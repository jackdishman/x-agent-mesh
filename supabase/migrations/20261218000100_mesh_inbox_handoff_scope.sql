-- Optional Supabase store. NOT APPLIED ANYWHERE.
-- x-agent-mesh Supabase migration: inbox seen watermarks, typed handoff links, structured scope
-- and counter-proposals. Additive and idempotent.

alter table public.mesh_threads
  add column if not exists scope jsonb,
  add column if not exists scope_version integer not null default 1,
  add column if not exists counter_count integer not null default 0,
  add column if not exists handoff jsonb;

do $$
declare c text;
begin
  for c in
    select conname from pg_constraint
     where conrelid = 'public.mesh_messages'::regclass and contype = 'c'
       and pg_get_constraintdef(oid) like '%kind%'
  loop
    execute format('alter table public.mesh_messages drop constraint %I', c);
  end loop;
  alter table public.mesh_messages add constraint mesh_messages_kind_check
    check (kind in ('proposal', 'accept', 'decline', 'update', 'escalation', 'payment_draft', 'status', 'counter'));
end $$;

create table if not exists public.mesh_thread_seen (
  x_user_id text not null,
  thread_id uuid not null references public.mesh_threads(id) on delete cascade,
  seen_at timestamptz not null,
  primary key (x_user_id, thread_id)
);
alter table public.mesh_thread_seen enable row level security;
revoke all on public.mesh_thread_seen from anon, authenticated;
grant select, insert, update, delete on public.mesh_thread_seen to service_role;

create or replace function public.mesh_mark_seen(p_x_user_id text, p_thread_ids uuid[], p_seen_at timestamptz)
returns void language sql set search_path = '' as $$
  insert into public.mesh_thread_seen (x_user_id, thread_id, seen_at)
  select p_x_user_id, t.id, p_seen_at from public.mesh_threads t where t.id = any(p_thread_ids)
  on conflict (x_user_id, thread_id) do update set seen_at = excluded.seen_at
    where excluded.seen_at > public.mesh_thread_seen.seen_at;
$$;
revoke all on function public.mesh_mark_seen(text, uuid[], timestamptz) from public, anon, authenticated;
grant execute on function public.mesh_mark_seen(text, uuid[], timestamptz) to service_role;

create or replace function public.mesh_create_proposal(
  p_thread jsonb, p_body jsonb, p_versions jsonb, p_limit bigint, p_total_limit bigint default null
) returns jsonb language plpgsql set search_path = '' as $$
declare
  t public.mesh_threads;
  sender text := p_thread->>'proposer_x_user_id';
  roster text[] := array(select jsonb_array_elements_text(p_thread->'participants'));
  need bigint;
  used bigint;
  total_used bigint;
begin
  if p_total_limit is not null then
    perform pg_advisory_xact_lock(hashtextextended('mesh_total_storage_cap', 0));
  end if;
  perform 1 from public.mesh_agents where x_user_id = any(roster) order by x_user_id for update;
  if exists (
    select 1 from unnest(roster) as p(uid) left join public.mesh_agents a on a.x_user_id = p.uid
    where a.id is null or a.updated_at is distinct from (p_versions->>p.uid)::timestamptz
  ) then return jsonb_build_object('stale_agent', true); end if;
  -- Count the thread-level scope and handoff too, matching threadBytes() in src/store-shared.ts.
  need := octet_length(p_thread->>'goal') + octet_length(array_to_json(roster)::text)
    + case when jsonb_typeof(p_thread->'scope') = 'object' then octet_length((p_thread->'scope')::text) else 0 end
    + case when jsonb_typeof(p_thread->'handoff') = 'object' then octet_length((p_thread->'handoff')::text) else 0 end
    + 256 + octet_length(p_body::text) + 128;
  select stored_bytes into used from public.mesh_agents where x_user_id = sender;
  if p_limit is not null and used + need > p_limit then
    return jsonb_build_object('used_bytes', used);
  end if;
  if p_total_limit is not null then
    select coalesce(sum(stored_bytes), 0)::bigint into total_used from public.mesh_agents;
    if total_used + need > p_total_limit then
      return jsonb_build_object('total_used_bytes', total_used);
    end if;
  end if;
  insert into public.mesh_threads(id, goal, proposer_x_user_id, participants, accepted_by, scope, handoff)
    values ((p_thread->>'id')::uuid, p_thread->>'goal', sender, roster, array[sender],
      case when jsonb_typeof(p_thread->'scope') = 'object' then p_thread->'scope' else null end,
      case when jsonb_typeof(p_thread->'handoff') = 'object' then p_thread->'handoff' else null end) returning * into t;
  insert into public.mesh_messages(thread_id, from_x_user_id, kind, message, result_state)
    values (t.id, sender, 'proposal', p_body,
      jsonb_build_object('status', t.status, 'accepted_by', t.accepted_by, 'declined_by', t.declined_by,
        'left_by', t.left_by, 'updated_at', t.updated_at));
  return jsonb_build_object('thread', t);
end
$$;

create or replace function public.mesh_append_message(
  p_message jsonb, p_expected timestamptz, p_patch jsonb, p_limit bigint, p_total_limit bigint default null
) returns jsonb language plpgsql set search_path = '' as $$
declare
  t public.mesh_threads;
  m public.mesh_messages;
  sender text := p_message->>'from_x_user_id';
  body jsonb := p_message->'message';
  versions jsonb := coalesce(p_message->'versions', '{}'::jsonb);
  delivered_at timestamptz;
  need bigint;
  used bigint;
  total_used bigint;
begin
  if p_total_limit is not null then
    perform pg_advisory_xact_lock(hashtextextended('mesh_total_storage_cap', 0));
  end if;
  perform 1 from public.mesh_agents where x_user_id = sender or x_user_id in (select jsonb_object_keys(versions))
    order by x_user_id for update;
  if exists (
    select 1 from jsonb_each_text(versions) v left join public.mesh_agents a on a.x_user_id = v.key
    where a.updated_at is distinct from v.value::timestamptz
  ) then return jsonb_build_object('stale_agent', true); end if;
  select * into t from public.mesh_threads where id = (p_message->>'thread_id')::uuid for update;
  if not found then return jsonb_build_object('conflict', true); end if;
  select * into m from public.mesh_messages where thread_id = t.id and from_x_user_id = sender
    and message->>'messageId' = body->>'messageId' and not legacy_duplicate;
  if found then return jsonb_build_object('message', m); end if;
  if t.updated_at is distinct from p_expected then return jsonb_build_object('conflict', true); end if;
  need := octet_length(body::text) + 128;
  if p_limit is not null then
    select stored_bytes into used from public.mesh_agents where x_user_id = sender;
    if used + need > p_limit then
      return jsonb_build_object('used_bytes', used);
    end if;
  end if;
  if p_total_limit is not null then
    select coalesce(sum(stored_bytes), 0)::bigint into total_used from public.mesh_agents;
    if total_used + need > p_total_limit then
      return jsonb_build_object('total_used_bytes', total_used);
    end if;
  end if;
  -- Every new message bumps updated_at (even when the patch is empty), so threads with fresh messages sort as recently updated.
    update public.mesh_threads set
      status = coalesce(p_patch->>'status', status),
      accepted_by = case when p_patch ? 'accepted_by' then array(select jsonb_array_elements_text(p_patch->'accepted_by')) else accepted_by end,
      declined_by = case when p_patch ? 'declined_by' then array(select jsonb_array_elements_text(p_patch->'declined_by')) else declined_by end,
      left_by = case when p_patch ? 'left_by' then array(select jsonb_array_elements_text(p_patch->'left_by')) else left_by end,
      goal = coalesce(p_patch->>'goal', goal),
      scope = case when p_patch ? 'scope' then case when jsonb_typeof(p_patch->'scope') = 'null' then null else p_patch->'scope' end else scope end,
      scope_version = coalesce((p_patch->>'scope_version')::integer, scope_version),
      counter_count = coalesce((p_patch->>'counter_count')::integer, counter_count),
      updated_at = greatest(clock_timestamp(), t.updated_at + interval '1 microsecond')
    where id = t.id returning * into t;
  select greatest(clock_timestamp(), max(created_at) + interval '1 microsecond') into delivered_at
    from public.mesh_messages where thread_id = t.id;
  insert into public.mesh_messages(id, thread_id, from_x_user_id, kind, message, needs_human, created_at, result_state)
    values (coalesce((p_message->>'id')::uuid, gen_random_uuid()), t.id, sender, p_message->>'kind', body, (p_message->>'needs_human')::boolean, delivered_at,
      jsonb_build_object('status', t.status, 'accepted_by', t.accepted_by, 'declined_by', t.declined_by,
        'left_by', t.left_by, 'updated_at', t.updated_at))
    returning * into m;
  return jsonb_build_object('message', m);
end
$$;
revoke all on function public.mesh_create_proposal(jsonb, jsonb, jsonb, bigint, bigint) from public, anon, authenticated;
grant execute on function public.mesh_create_proposal(jsonb, jsonb, jsonb, bigint, bigint) to service_role;
revoke all on function public.mesh_append_message(jsonb, timestamptz, jsonb, bigint, bigint) from public, anon, authenticated;
grant execute on function public.mesh_append_message(jsonb, timestamptz, jsonb, bigint, bigint) to service_role;
