-- Optional Supabase store. NOT APPLIED ANYWHERE.
-- x-agent-mesh Supabase migration:
--   1. Store charged byte_size on public.mesh_threads and compute it with one shared SQL function
--      covering goal, participants, scope, and handoff on insert, counter-proposal update, and delete.
--   2. Maintain a single-row transactional total counter (public.mesh_storage_totals) updated by the
--      same byte deltas as mesh_agents.stored_bytes, removing the mesh-wide advisory lock and full
--      sum(stored_bytes) table scan in mesh_create_proposal / mesh_append_message.
--   3. Provide public.mesh_reconcile_storage_totals() and run an idempotent backfill.
-- Additive and idempotent.

alter table public.mesh_threads
  add column if not exists byte_size bigint not null default 0;

create or replace function public.mesh_thread_byte_size(
  p_goal text,
  p_participants text[],
  p_scope jsonb,
  p_handoff jsonb
) returns bigint
language sql
immutable
set search_path = ''
as $$
  select (
    octet_length(coalesce(p_goal, ''))
    + octet_length(coalesce(array_to_json(p_participants)::text, '[]'))
    + case when p_scope is not null and jsonb_typeof(p_scope) = 'object' then octet_length(p_scope::text) else 0 end
    + case when p_handoff is not null and jsonb_typeof(p_handoff) = 'object' then octet_length(p_handoff::text) else 0 end
    + 256
  )::bigint;
$$;
revoke all on function public.mesh_thread_byte_size(text, text[], jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.mesh_thread_byte_size(text, text[], jsonb, jsonb) to service_role;

create table if not exists public.mesh_storage_totals (
  id smallint primary key default 1 check (id = 1),
  total_bytes bigint not null default 0,
  updated_at timestamptz not null default now()
);
alter table public.mesh_storage_totals enable row level security;
revoke all on public.mesh_storage_totals from anon, authenticated;
grant select, insert, update on public.mesh_storage_totals to service_role;

insert into public.mesh_storage_totals (id, total_bytes, updated_at)
values (1, 0, now())
on conflict (id) do nothing;

-- Thread BEFORE INSERT / UPDATE: keep byte_size authoritative via the single size function.
create or replace function public.mesh_set_thread_byte_size() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.byte_size := public.mesh_thread_byte_size(new.goal, new.participants, new.scope, new.handoff);
  return new;
end
$$;
revoke all on function public.mesh_set_thread_byte_size() from public, anon, authenticated;

drop trigger if exists mesh_threads_set_byte_size on public.mesh_threads;
create trigger mesh_threads_set_byte_size
  before insert or update of goal, participants, scope, handoff on public.mesh_threads
  for each row execute function public.mesh_set_thread_byte_size();

-- Thread AFTER INSERT: charge exact new.byte_size to proposer and global counter.
create or replace function public.mesh_count_thread_bytes() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  update public.mesh_agents
     set stored_bytes = stored_bytes + new.byte_size
   where x_user_id = new.proposer_x_user_id;
  update public.mesh_storage_totals
     set total_bytes = total_bytes + new.byte_size,
         updated_at = now()
   where id = 1;
  return new;
end
$$;
revoke all on function public.mesh_count_thread_bytes() from public, anon, authenticated;

-- Thread AFTER UPDATE: apply exact byte_size delta when counter-proposals change goal/scope.
create or replace function public.mesh_update_thread_bytes() returns trigger
language plpgsql
set search_path = ''
as $$
declare
  delta bigint := new.byte_size - old.byte_size;
begin
  if delta <> 0 then
    update public.mesh_agents
       set stored_bytes = greatest(0, stored_bytes + delta)
     where x_user_id = new.proposer_x_user_id;
    update public.mesh_storage_totals
       set total_bytes = greatest(0, total_bytes + delta),
           updated_at = now()
     where id = 1;
  end if;
  return new;
end
$$;
revoke all on function public.mesh_update_thread_bytes() from public, anon, authenticated;

drop trigger if exists mesh_threads_update_bytes on public.mesh_threads;
create trigger mesh_threads_update_bytes
  after update of goal, participants, scope, handoff on public.mesh_threads
  for each row execute function public.mesh_update_thread_bytes();

-- Thread AFTER DELETE: subtract exact old.byte_size that was originally charged.
create or replace function public.mesh_thread_deleted_bytes() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  update public.mesh_agents
     set stored_bytes = greatest(0, stored_bytes - old.byte_size)
   where x_user_id = old.proposer_x_user_id;
  update public.mesh_storage_totals
     set total_bytes = greatest(0, total_bytes - old.byte_size),
         updated_at = now()
   where id = 1;
  return old;
end
$$;
revoke all on function public.mesh_thread_deleted_bytes() from public, anon, authenticated;

-- Message AFTER INSERT / DELETE: update both per-agent stored_bytes and global counter.
create or replace function public.mesh_count_message_bytes() returns trigger
language plpgsql
set search_path = ''
as $$
declare
  sz bigint := octet_length(new.message::text) + 128;
begin
  update public.mesh_agents
     set stored_bytes = stored_bytes + sz
   where x_user_id = new.from_x_user_id;
  update public.mesh_storage_totals
     set total_bytes = total_bytes + sz,
         updated_at = now()
   where id = 1;
  return new;
end
$$;
revoke all on function public.mesh_count_message_bytes() from public, anon, authenticated;

create or replace function public.mesh_message_deleted_bytes() returns trigger
language plpgsql
set search_path = ''
as $$
declare
  sz bigint := octet_length(old.message::text) + 128;
begin
  update public.mesh_agents
     set stored_bytes = greatest(0, stored_bytes - sz)
   where x_user_id = old.from_x_user_id;
  update public.mesh_storage_totals
     set total_bytes = greatest(0, total_bytes - sz),
         updated_at = now()
   where id = 1;
  return old;
end
$$;
revoke all on function public.mesh_message_deleted_bytes() from public, anon, authenticated;

-- Update mesh_create_proposal to use mesh_thread_byte_size and the single-row counter (no full table scan).
create or replace function public.mesh_create_proposal(
  p_thread jsonb, p_body jsonb, p_versions jsonb, p_limit bigint, p_total_limit bigint default null
) returns jsonb language plpgsql set search_path = '' as $$
declare
  t public.mesh_threads;
  sender text := p_thread->>'proposer_x_user_id';
  roster text[] := array(select jsonb_array_elements_text(p_thread->'participants'));
  v_scope jsonb := case when jsonb_typeof(p_thread->'scope') = 'object' then p_thread->'scope' else null end;
  v_handoff jsonb := case when jsonb_typeof(p_thread->'handoff') = 'object' then p_thread->'handoff' else null end;
  need bigint;
  used bigint;
  total_used bigint;
begin
  perform 1 from public.mesh_agents where x_user_id = any(roster) order by x_user_id for update;
  if exists (
    select 1 from unnest(roster) as p(uid) left join public.mesh_agents a on a.x_user_id = p.uid
    where a.id is null or a.updated_at is distinct from (p_versions->>p.uid)::timestamptz
  ) then return jsonb_build_object('stale_agent', true); end if;
  need := public.mesh_thread_byte_size(p_thread->>'goal', roster, v_scope, v_handoff)
    + octet_length(p_body::text) + 128;
  select stored_bytes into used from public.mesh_agents where x_user_id = sender;
  if p_limit is not null and used + need > p_limit then
    return jsonb_build_object('used_bytes', used);
  end if;
  if p_total_limit is not null then
    select total_bytes into total_used from public.mesh_storage_totals where id = 1 for update;
    if coalesce(total_used, 0) + need > p_total_limit then
      return jsonb_build_object('total_used_bytes', coalesce(total_used, 0));
    end if;
  end if;
  insert into public.mesh_threads(id, goal, proposer_x_user_id, participants, accepted_by, scope, handoff)
    values ((p_thread->>'id')::uuid, p_thread->>'goal', sender, roster, array[sender], v_scope, v_handoff)
    returning * into t;
  insert into public.mesh_messages(thread_id, from_x_user_id, kind, message, result_state)
    values (t.id, sender, 'proposal', p_body,
      jsonb_build_object('status', t.status, 'accepted_by', t.accepted_by, 'declined_by', t.declined_by,
        'left_by', t.left_by, 'updated_at', t.updated_at));
  return jsonb_build_object('thread', t);
end
$$;
revoke all on function public.mesh_create_proposal(jsonb, jsonb, jsonb, bigint, bigint) from public, anon, authenticated;
grant execute on function public.mesh_create_proposal(jsonb, jsonb, jsonb, bigint, bigint) to service_role;

-- Update mesh_append_message to account for counter-proposal thread byte delta and use the single-row counter.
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
  next_goal text;
  next_scope jsonb;
  thread_delta bigint := 0;
  need bigint;
  used bigint;
  total_used bigint;
begin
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
  next_goal := coalesce(p_patch->>'goal', t.goal);
  next_scope := case when p_patch ? 'scope' then case when jsonb_typeof(p_patch->'scope') = 'null' then null else p_patch->'scope' end else t.scope end;
  thread_delta := greatest(0, public.mesh_thread_byte_size(next_goal, t.participants, next_scope, t.handoff) - t.byte_size);
  need := octet_length(body::text) + 128 + thread_delta;
  if p_limit is not null then
    select stored_bytes into used from public.mesh_agents where x_user_id = sender;
    if used + need > p_limit then
      return jsonb_build_object('used_bytes', used);
    end if;
  end if;
  if p_total_limit is not null then
    select total_bytes into total_used from public.mesh_storage_totals where id = 1 for update;
    if coalesce(total_used, 0) + need > p_total_limit then
      return jsonb_build_object('total_used_bytes', coalesce(total_used, 0));
    end if;
  end if;
  update public.mesh_threads set
    status = coalesce(p_patch->>'status', status),
    accepted_by = case when p_patch ? 'accepted_by' then array(select jsonb_array_elements_text(p_patch->'accepted_by')) else accepted_by end,
    declined_by = case when p_patch ? 'declined_by' then array(select jsonb_array_elements_text(p_patch->'declined_by')) else declined_by end,
    left_by = case when p_patch ? 'left_by' then array(select jsonb_array_elements_text(p_patch->'left_by')) else left_by end,
    goal = next_goal,
    scope = next_scope,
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
revoke all on function public.mesh_append_message(jsonb, timestamptz, jsonb, bigint, bigint) from public, anon, authenticated;
grant execute on function public.mesh_append_message(jsonb, timestamptz, jsonb, bigint, bigint) to service_role;

-- Periodic reconciliation helper: recomputes byte_size, per-agent stored_bytes, and global total_bytes.
create or replace function public.mesh_reconcile_storage_totals() returns bigint
language plpgsql
set search_path = ''
as $$
declare
  v_total bigint;
begin
  update public.mesh_threads
     set byte_size = public.mesh_thread_byte_size(goal, participants, scope, handoff)
   where byte_size is distinct from public.mesh_thread_byte_size(goal, participants, scope, handoff);

  update public.mesh_agents a
     set stored_bytes = coalesce(t.bytes, 0) + coalesce(m.bytes, 0)
    from public.mesh_agents b
    left join (
      select proposer_x_user_id as x_user_id, sum(byte_size)::bigint as bytes
        from public.mesh_threads
       group by proposer_x_user_id
    ) t on t.x_user_id = b.x_user_id
    left join (
      select from_x_user_id as x_user_id, sum(octet_length(message::text) + 128)::bigint as bytes
        from public.mesh_messages
       group by from_x_user_id
    ) m on m.x_user_id = b.x_user_id
   where a.x_user_id = b.x_user_id
     and a.stored_bytes is distinct from coalesce(t.bytes, 0) + coalesce(m.bytes, 0);

  select coalesce(sum(stored_bytes), 0)::bigint into v_total from public.mesh_agents;
  insert into public.mesh_storage_totals (id, total_bytes, updated_at)
  values (1, v_total, now())
  on conflict (id) do update
    set total_bytes = excluded.total_bytes,
        updated_at = excluded.updated_at;
  return v_total;
end
$$;
revoke all on function public.mesh_reconcile_storage_totals() from public, anon, authenticated;
grant execute on function public.mesh_reconcile_storage_totals() to service_role;

-- Backfill existing rows idempotently.
select public.mesh_reconcile_storage_totals();
