-- x-agent-mesh Neon Postgres migration 0002: atomic PL/pgSQL functions.
-- Keeps multi-step writes atomic in a single HTTPS round-trip over @neondatabase/serverless.

-- Millisecond-resolution strictly increasing timestamp helper so JS Date / ISO-8601
-- round-trips never lose precision during compare-and-set.
create or replace function mesh_next_ts(p_prev timestamptz default null)
returns timestamptz
language sql
as $$
  select greatest(
    date_trunc('milliseconds', clock_timestamp()),
    coalesce(date_trunc('milliseconds', p_prev) + interval '1 millisecond', '-infinity'::timestamptz)
  );
$$;

-- Atomic agent registration / key rotation / unverified reclaim with optional invite claim and handle retirement.
create or replace function mesh_register(
  p_mode text,
  p_agent jsonb,
  p_guard jsonb default null,
  p_expected timestamptz default null
) returns jsonb
language plpgsql
as $$
declare
  target text := p_agent->>'x_user_id';
  retiring text := p_guard->'retire'->>'x_user_id';
  retiring_at timestamptz := (p_guard->'retire'->>'updated_at')::timestamptz;
  invitation_text text := p_guard->'invite'->>'id';
  invitation uuid;
  invite_at timestamptz := coalesce((p_guard->'invite'->>'at')::timestamptz, date_trunc('milliseconds', clock_timestamp()));
  effective_handle text;
  a mesh_agents;
  t mesh_threads;
  remaining text[];
  stamp timestamptz;
begin
  if invitation_text is not null then
    if invitation_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      return jsonb_build_object('error', 'invite_unavailable');
    end if;
    invitation := invitation_text::uuid;
  end if;

  perform 1 from mesh_agents where x_user_id in (target, retiring) order by x_user_id for update;
  select * into a from mesh_agents where x_user_id = target;

  if p_mode = 'create' then
    if found then
      return jsonb_build_object('error', 'x_user_id_taken');
    end if;
  elsif p_mode = 'rotate' then
    if not found then
      if p_expected is not null then
        return jsonb_build_object('error', 'stale_agent');
      end if;
      return jsonb_build_object('error', 'not_found');
    end if;
    if p_expected is not null and a.updated_at is distinct from p_expected then
      return jsonb_build_object('error', 'stale_agent');
    end if;
  elsif p_mode = 'reclaim' then
    if not found or a.x_verified or a.ban_reason is not null
       or (p_expected is not null and a.updated_at is distinct from p_expected) then
      return jsonb_build_object('error', 'reclaim_none');
    end if;
  else
    raise exception 'Unknown registration mode: %', p_mode;
  end if;

  -- Check handle uniqueness and optional retirement when setting/changing handle.
  if retiring is not null and not (p_agent ? 'x_handle') then
    return jsonb_build_object('error', 'handle_taken');
  end if;

  effective_handle := case when p_agent ? 'x_handle' then p_agent->>'x_handle' else a.x_handle end;

  if p_agent ? 'x_handle' then
    if retiring is not null then
      if not exists (
        select 1 from mesh_agents
        where x_user_id = retiring
          and x_user_id <> target
          and updated_at = retiring_at
          and lower(x_handle) = lower(p_agent->>'x_handle')
          and not x_verified
          and ban_reason is null
      ) then
        return jsonb_build_object('error', 'handle_taken');
      end if;
    end if;

    perform pg_advisory_xact_lock(hashtextextended(lower(p_agent->>'x_handle'), 0));

    if exists (
      select 1 from mesh_agents
      where lower(x_handle) = lower(p_agent->>'x_handle')
        and x_user_id <> target
        and x_user_id is distinct from retiring
    ) then
      return jsonb_build_object('error', 'handle_taken');
    end if;
  end if;

  if invitation is not null then
    update mesh_invites
       set used_at = invite_at,
           used_by_x_user_id = target
     where id = invitation
       and used_at is null
       and revoked_at is null
       and expires_at > invite_at
       and (x_user_id is null or x_user_id = target)
       and (x_handle is null or lower(x_handle) = lower(effective_handle));
    if not found then
      return jsonb_build_object('error', 'invite_unavailable');
    end if;
  end if;

  if retiring is not null then
    update mesh_agents
       set x_handle = '~retired-' || id::text,
           api_key_hash = null,
           owner_opt_in = false,
           webhook_url = null,
           webhook_secret = null,
           updated_at = mesh_next_ts(updated_at)
     where x_user_id = retiring;
  end if;

  if p_mode = 'create' then
    stamp := mesh_next_ts(null);
    insert into mesh_agents (
      id, x_user_id, x_handle, agent_card_url, display_name,
      owner_opt_in, opted_in_at, api_key_hash, created_at, updated_at
    ) values (
      gen_random_uuid(),
      target,
      p_agent->>'x_handle',
      p_agent->>'agent_card_url',
      p_agent->>'display_name',
      coalesce((p_agent->>'owner_opt_in')::boolean, false),
      (p_agent->>'opted_in_at')::timestamptz,
      p_agent->>'api_key_hash',
      stamp,
      stamp
    ) returning * into a;
  elsif p_mode = 'reclaim' then
    -- Leave all threads belonging to the previous registration (including closed threads).
    for t in
      select * from mesh_threads
      where participants @> array[target]
        and not (target = any(left_by) or target = any(declined_by))
      order by id
      for update
    loop
      t.left_by := array_append(t.left_by, target);
      t.accepted_by := array_remove(t.accepted_by, target);
      remaining := array(
        select p from unnest(t.participants) p
        where p <> t.proposer_x_user_id
          and not (p = any(t.left_by) or p = any(t.declined_by))
      );
      if t.status in ('proposed', 'active', 'input_required') and cardinality(remaining) = 0 then
        t.status := 'declined';
      elsif t.status = 'proposed' and remaining <@ t.accepted_by then
        t.status := 'active';
      end if;
      update mesh_threads
         set left_by = t.left_by,
             accepted_by = t.accepted_by,
             status = t.status,
             updated_at = mesh_next_ts(t.updated_at)
       where id = t.id;
    end loop;

    stamp := mesh_next_ts(a.updated_at);
    update mesh_agents
       set id = gen_random_uuid(),
           x_handle = p_agent->>'x_handle',
           agent_card_url = p_agent->>'agent_card_url',
           display_name = p_agent->>'display_name',
           capabilities = null,
           webhook_url = null,
           webhook_secret = null,
           owner_opt_in = coalesce((p_agent->>'owner_opt_in')::boolean, false),
           opted_in_at = (p_agent->>'opted_in_at')::timestamptz,
           api_key_hash = p_agent->>'api_key_hash',
           x_verified = false,
           created_at = stamp,
           updated_at = stamp
     where x_user_id = target
     returning * into a;
  else
    -- mode = 'rotate' (general updateAgent patch)
    stamp := mesh_next_ts(a.updated_at);
    update mesh_agents
       set x_handle = case when p_agent ? 'x_handle' then p_agent->>'x_handle' else x_handle end,
           agent_card_url = case when p_agent ? 'agent_card_url' then p_agent->>'agent_card_url' else agent_card_url end,
           display_name = case when p_agent ? 'display_name' then p_agent->>'display_name' else display_name end,
           capabilities = case when p_agent ? 'capabilities' then (case when p_agent->'capabilities' = 'null'::jsonb then null else p_agent->'capabilities' end) else capabilities end,
           webhook_url = case when p_agent ? 'webhook_url' then p_agent->>'webhook_url' else webhook_url end,
           webhook_secret = case when p_agent ? 'webhook_secret' then p_agent->>'webhook_secret' else webhook_secret end,
           owner_opt_in = case when p_agent ? 'owner_opt_in' then (p_agent->>'owner_opt_in')::boolean else owner_opt_in end,
           opted_in_at = case when p_agent ? 'opted_in_at' then (p_agent->>'opted_in_at')::timestamptz else opted_in_at end,
           api_key_hash = case when p_agent ? 'api_key_hash' then p_agent->>'api_key_hash' else api_key_hash end,
           x_verified = case when p_agent ? 'x_verified' then (p_agent->>'x_verified')::boolean else x_verified end,
           ban_reason = case when p_agent ? 'ban_reason' then p_agent->>'ban_reason' else ban_reason end,
           quota_bytes = case when p_agent ? 'quota_bytes' then (p_agent->>'quota_bytes')::bigint else quota_bytes end,
           created_at = case when p_agent ? 'created_at' then (p_agent->>'created_at')::timestamptz else created_at end,
           updated_at = stamp
     where x_user_id = target
     returning * into a;
  end if;

  return jsonb_build_object('agent', to_jsonb(a));
end;
$$;

-- Atomic thread creation (with optional initial proposal message, agent version checks, quota and total cap).
create or replace function mesh_insert_thread(
  p_thread jsonb,
  p_thread_bytes integer,
  p_proposal jsonb default null,
  p_msg_bytes integer default 0,
  p_limit bigint default null,
  p_total_limit bigint default null
) returns jsonb
language plpgsql
as $$
declare
  t mesh_threads;
  sender text := p_thread->>'proposer_x_user_id';
  roster text[] := array(select jsonb_array_elements_text(p_thread->'participants'));
  accepted text[] := array(select jsonb_array_elements_text(p_thread->'accepted_by'));
  versions jsonb := p_proposal->'versions';
  need bigint := p_thread_bytes + case when p_proposal is not null then coalesce(p_msg_bytes, 0) else 0 end;
  used bigint;
  total_used bigint;
  stamp timestamptz;
  msg_stamp timestamptz;
begin
  if p_total_limit is not null then
    perform pg_advisory_xact_lock(hashtextextended('mesh_total_storage_cap', 0));
  end if;

  if p_proposal is not null then
    perform 1 from mesh_agents where x_user_id = any(roster) or x_user_id = sender order by x_user_id for update;
    if exists (
      select 1
        from unnest(roster) as p(uid)
        left join mesh_agents a on a.x_user_id = p.uid
       where a.id is null or a.updated_at is distinct from (versions->>p.uid)::timestamptz
    ) then
      return jsonb_build_object('stale_agent', true);
    end if;
  else
    perform 1 from mesh_agents where x_user_id = sender for update;
  end if;

  select coalesce(stored_bytes, 0) into used from mesh_agents where x_user_id = sender;
  used := coalesce(used, 0);

  if p_limit is not null and used + need > p_limit then
    return jsonb_build_object('used_bytes', used);
  end if;

  if p_total_limit is not null then
    select coalesce(sum(stored_bytes), 0)::bigint into total_used from mesh_agents;
    if total_used + need > p_total_limit then
      return jsonb_build_object('total_used_bytes', total_used);
    end if;
  end if;

  select mesh_next_ts(max(updated_at)) into stamp from mesh_threads;

  insert into mesh_threads (
    id, goal, proposer_x_user_id, participants, accepted_by, status, byte_size, created_at, updated_at
  ) values (
    coalesce((p_proposal->>'id')::uuid, (p_thread->>'id')::uuid, gen_random_uuid()),
    p_thread->>'goal',
    sender,
    roster,
    accepted,
    coalesce(p_thread->>'status', 'proposed'),
    p_thread_bytes,
    stamp,
    stamp
  ) returning * into t;

  if p_proposal is not null then
    msg_stamp := mesh_next_ts(stamp);
    insert into mesh_messages (
      id, thread_id, from_x_user_id, kind, message, needs_human, byte_size, created_at, result_state
    ) values (
      gen_random_uuid(),
      t.id,
      sender,
      'proposal',
      p_proposal->'message',
      false,
      p_msg_bytes,
      msg_stamp,
      jsonb_build_object(
        'status', t.status,
        'accepted_by', t.accepted_by,
        'declined_by', t.declined_by,
        'left_by', t.left_by,
        'updated_at', t.updated_at
      )
    );
  end if;

  update mesh_agents
     set stored_bytes = stored_bytes + need
   where x_user_id = sender;

  return jsonb_build_object('thread', to_jsonb(t));
end;
$$;

-- Atomic message append (with messageId dedupe, optional thread state transition, agent version checks, quota and total cap).
create or replace function mesh_insert_message(
  p_message jsonb,
  p_msg_bytes integer,
  p_expected timestamptz default null,
  p_patch jsonb default null,
  p_versions jsonb default null,
  p_limit bigint default null,
  p_total_limit bigint default null
) returns jsonb
language plpgsql
as $$
declare
  t mesh_threads;
  m mesh_messages;
  tid uuid := (p_message->>'thread_id')::uuid;
  sender text := p_message->>'from_x_user_id';
  body jsonb := p_message->'message';
  msg_id text := case when jsonb_typeof(body->'messageId') = 'string' then body->>'messageId' else null end;
  has_transition boolean := p_expected is not null;
  used bigint;
  total_used bigint;
  delivered_at timestamptz;
  v_result_state jsonb;
begin
  if p_total_limit is not null then
    perform pg_advisory_xact_lock(hashtextextended('mesh_total_storage_cap', 0));
  end if;

  -- Lock agents in a consistent order before the thread (matches mesh_register / reclaim).
  perform 1 from mesh_agents
   where x_user_id = sender
      or (p_versions is not null and x_user_id in (select jsonb_object_keys(p_versions)))
   order by x_user_id
   for update;

  select * into t from mesh_threads where id = tid for update;

  -- Dedupe check first: a replay of an already-recorded messageId returns the original row.
  if msg_id is not null then
    select * into m from mesh_messages
     where thread_id = tid
       and from_x_user_id = sender
       and jsonb_typeof(message->'messageId') = 'string'
       and message->>'messageId' = msg_id
       and not legacy_duplicate;
    if found then
      return jsonb_build_object('message', to_jsonb(m));
    end if;
  end if;

  if p_versions is not null then
    if exists (
      select 1
        from jsonb_each_text(p_versions) v
        left join mesh_agents a on a.x_user_id = v.key
       where a.id is null or a.updated_at is distinct from v.value::timestamptz
    ) then
      return jsonb_build_object('stale_agent', true);
    end if;
  end if;

  if has_transition then
    if t.id is null or t.updated_at is distinct from p_expected then
      return jsonb_build_object('conflict', true);
    end if;
  end if;

  select coalesce(stored_bytes, 0) into used from mesh_agents where x_user_id = sender;
  used := coalesce(used, 0);

  if p_limit is not null and used + p_msg_bytes > p_limit then
    return jsonb_build_object('used_bytes', used);
  end if;

  if p_total_limit is not null then
    select coalesce(sum(stored_bytes), 0)::bigint into total_used from mesh_agents;
    if total_used + p_msg_bytes > p_total_limit then
      return jsonb_build_object('total_used_bytes', total_used);
    end if;
  end if;

  if has_transition and p_patch is not null and p_patch <> '{}'::jsonb then
    update mesh_threads
       set status = coalesce(p_patch->>'status', status),
           accepted_by = case when p_patch ? 'accepted_by' then array(select jsonb_array_elements_text(p_patch->'accepted_by')) else accepted_by end,
           declined_by = case when p_patch ? 'declined_by' then array(select jsonb_array_elements_text(p_patch->'declined_by')) else declined_by end,
           left_by = case when p_patch ? 'left_by' then array(select jsonb_array_elements_text(p_patch->'left_by')) else left_by end,
           updated_at = mesh_next_ts((select max(updated_at) from mesh_threads))
     where id = t.id
     returning * into t;
  end if;

  if has_transition then
    v_result_state := jsonb_build_object(
      'status', t.status,
      'accepted_by', t.accepted_by,
      'declined_by', t.declined_by,
      'left_by', t.left_by,
      'updated_at', t.updated_at
    );
  elsif p_message ? 'result_state' and p_message->'result_state' <> 'null'::jsonb then
    v_result_state := p_message->'result_state';
  else
    v_result_state := null;
  end if;

  select mesh_next_ts(max(created_at)) into delivered_at
    from mesh_messages
   where thread_id = tid;

  insert into mesh_messages (
    id, thread_id, from_x_user_id, kind, message, needs_human, byte_size, created_at, result_state
  ) values (
    coalesce((p_message->>'id')::uuid, gen_random_uuid()),
    tid,
    sender,
    p_message->>'kind',
    body,
    coalesce((p_message->>'needs_human')::boolean, false),
    p_msg_bytes,
    delivered_at,
    v_result_state
  ) returning * into m;

  update mesh_agents
     set stored_bytes = stored_bytes + p_msg_bytes
   where x_user_id = sender;

  return jsonb_build_object('message', to_jsonb(m));
end;
$$;

-- Atomic token-bucket rate limit step with bounded per-scope key eviction.
create or replace function mesh_rate_limit(
  p_scope text,
  p_key text,
  p_capacity double precision,
  p_refill_per_sec double precision,
  p_cost double precision,
  p_now bigint,
  p_mode text,
  p_max_keys integer default 10000
) returns integer
language plpgsql
as $$
declare
  v_tokens double precision;
  v_updated bigint;
  v_found boolean := false;
  v_now bigint;
  v_avail double precision;
  v_next double precision;
  v_expires bigint;
  v_wait integer;
  v_count integer;
  v_drop integer;
begin
  if p_mode not in ('peek', 'take', 'refund') then
    raise exception 'Unknown rate-limit mode';
  end if;

  if p_mode <> 'peek' then
    perform pg_advisory_xact_lock(hashtextextended(length(p_scope)::text || ':' || p_scope || ':' || p_key, 0));
    select tokens, updated_at into v_tokens, v_updated
      from mesh_rate_limits
     where scope = p_scope and key = p_key
       for update;
  else
    select tokens, updated_at into v_tokens, v_updated
      from mesh_rate_limits
     where scope = p_scope and key = p_key;
  end if;
  v_found := found;

  v_now := case when v_found then greatest(p_now, v_updated) else p_now end;

  if v_found then
    v_avail := least(p_capacity, v_tokens + greatest(0, v_now - v_updated) / 1000.0 * greatest(0, p_refill_per_sec));
  else
    v_avail := p_capacity;
  end if;

  if p_mode = 'peek' then
    if v_avail >= p_cost then return 0; end if;
    return case when p_refill_per_sec > 0
      then least(2147483647, greatest(1, ceil((p_cost - v_avail) / p_refill_per_sec)))::integer
      else 86400 end;
  end if;

  if p_mode = 'refund' then
    if not v_found then return 0; end if;
    v_next := least(p_capacity, v_avail + greatest(0, p_cost));
    v_expires := case when p_refill_per_sec > 0
      then v_now + ceil(((p_capacity - v_next) / p_refill_per_sec) * 1000.0)::bigint
      else v_now + 86400000 end;
    update mesh_rate_limits
       set tokens = v_next, updated_at = v_now, expires_at = v_expires
     where scope = p_scope and key = p_key;
    return 0;
  end if;

  -- mode = 'take'
  if v_avail >= p_cost then
    v_next := v_avail - p_cost;
    v_expires := case when p_refill_per_sec > 0
      then v_now + ceil(((p_capacity - v_next) / p_refill_per_sec) * 1000.0)::bigint
      else v_now + 86400000 end;

    if not v_found then
      select count(*) into v_count from mesh_rate_limits where scope = p_scope;
      if v_count >= p_max_keys then
        delete from mesh_rate_limits where scope = p_scope and expires_at <= p_now;
        select count(*) into v_count from mesh_rate_limits where scope = p_scope;
        if v_count >= p_max_keys then
          v_drop := greatest(1, ceil(p_max_keys / 10.0)::integer);
          delete from mesh_rate_limits
           where scope = p_scope
             and key in (
               select key from mesh_rate_limits
                where scope = p_scope
                order by updated_at asc
                limit v_drop
             );
        end if;
      end if;
    end if;

    insert into mesh_rate_limits (scope, key, tokens, updated_at, expires_at)
      values (p_scope, p_key, v_next, v_now, v_expires)
      on conflict (scope, key) do update
        set tokens = excluded.tokens, updated_at = excluded.updated_at, expires_at = excluded.expires_at;
    return 0;
  end if;

  v_wait := case when p_refill_per_sec > 0
    then least(2147483647, greatest(1, ceil((p_cost - v_avail) / p_refill_per_sec)))::integer
    else 86400 end;
  if v_found then
    v_expires := case when p_refill_per_sec > 0
      then v_now + ceil(((p_capacity - v_avail) / p_refill_per_sec) * 1000.0)::bigint
      else v_now + 86400000 end;
    update mesh_rate_limits
       set tokens = v_avail, updated_at = v_now, expires_at = v_expires
     where scope = p_scope and key = p_key;
  end if;
  return v_wait;
end;
$$;

-- Atomic pruning of closed threads with exact stored_bytes decrements.
-- Locks affected mesh_agents (in x_user_id order) before mesh_threads (in id order) to match
-- mesh_register/mesh_insert_message lock ordering and prevent deadlocks.
create or replace function mesh_prune_closed_threads(p_before timestamptz)
returns integer
language plpgsql
as $$
declare
  v_deleted integer := 0;
begin
  perform 1 from mesh_agents
   where x_user_id in (
     select t.proposer_x_user_id
       from mesh_threads t
      where t.status in ('completed', 'declined', 'canceled')
        and t.updated_at <= p_before
     union
     select m.from_x_user_id
       from mesh_messages m
       join mesh_threads t on t.id = m.thread_id
      where t.status in ('completed', 'declined', 'canceled')
        and t.updated_at <= p_before
   )
   order by x_user_id
   for update;

  with doomed as (
    select id, proposer_x_user_id,
           coalesce(byte_size, octet_length(goal) + octet_length(array_to_json(participants)::text) + 256) as b
      from mesh_threads
     where status in ('completed', 'declined', 'canceled')
       and updated_at <= p_before
     order by id
     for update
  ),
  msg_bytes as (
    select m.from_x_user_id as x_user_id,
           sum(coalesce(m.byte_size, octet_length(m.message::text) + 128))::bigint as b
      from mesh_messages m
      join doomed d on d.id = m.thread_id
     group by m.from_x_user_id
  ),
  thread_bytes as (
    select d.proposer_x_user_id as x_user_id, sum(d.b)::bigint as b
      from doomed d
     group by d.proposer_x_user_id
  ),
  freed as (
    select x_user_id, sum(b)::bigint as b
      from (
        select x_user_id, b from thread_bytes
        union all
        select x_user_id, b from msg_bytes
      ) u
     group by x_user_id
  ),
  del as (
    delete from mesh_threads
     where id in (select id from doomed)
     returning id
  ),
  upd as (
    update mesh_agents a
       set stored_bytes = greatest(0, a.stored_bytes - f.b)
      from freed f
     where a.x_user_id = f.x_user_id
     returning a.x_user_id
  )
  select (select count(*) from del) + 0 * (select count(*) from upd) into v_deleted;

  return v_deleted;
end;
$$;

-- Atomic bounded upsert for verification tickets.
create or replace function mesh_put_verify_ticket(
  p_ticket jsonb,
  p_max integer default 10000,
  p_expire_before timestamptz default null
) returns void
language plpgsql
as $$
declare
  v_count integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('mesh_verify_tickets', 0));
  delete from mesh_verify_tickets where agent_id = (p_ticket->>'agent_id')::uuid;
  select count(*) into v_count from mesh_verify_tickets;
  if v_count >= p_max then
    if p_expire_before is not null then
      delete from mesh_verify_tickets where expires_at <= p_expire_before;
      select count(*) into v_count from mesh_verify_tickets;
    end if;
    if v_count >= p_max then
      delete from mesh_verify_tickets
       where ticket_hash in (
         select ticket_hash from mesh_verify_tickets
          order by created_at asc, ticket_hash asc
          limit (v_count - p_max + 1)
       );
    end if;
  end if;
  insert into mesh_verify_tickets (
    ticket_hash, agent_id, x_user_id, x_handle, display_name, agent_version, expires_at, created_at
  ) values (
    p_ticket->>'ticket_hash',
    (p_ticket->>'agent_id')::uuid,
    p_ticket->>'x_user_id',
    p_ticket->>'x_handle',
    p_ticket->>'display_name',
    (p_ticket->>'agent_version')::timestamptz,
    (p_ticket->>'expires_at')::timestamptz,
    (p_ticket->>'created_at')::timestamptz
  );
end;
$$;

-- Atomic bounded upsert for OAuth PKCE states (evicting unbound states before bound ones).
create or replace function mesh_put_oauth_state(
  p_state jsonb,
  p_max integer default 2000,
  p_now timestamptz default null
) returns void
language plpgsql
as $$
declare
  v_count integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('mesh_oauth_states', 0));
  delete from mesh_oauth_states where state_hash = p_state->>'state_hash';
  select count(*) into v_count from mesh_oauth_states;
  if v_count >= p_max then
    if p_now is not null then
      delete from mesh_oauth_states where expires_at <= p_now;
      select count(*) into v_count from mesh_oauth_states;
    end if;
    if v_count >= p_max then
      delete from mesh_oauth_states
       where state_hash in (
         select state_hash from mesh_oauth_states
          order by case when ticket_hash is null then 0 else 1 end asc, created_at asc, state_hash asc
          limit (v_count - p_max + 1)
       );
    end if;
  end if;
  insert into mesh_oauth_states (
    state_hash, verifier, cookie_hash, ticket_hash, agent_id, x_user_id, expires_at, created_at
  ) values (
    p_state->>'state_hash',
    p_state->>'verifier',
    p_state->>'cookie_hash',
    p_state->>'ticket_hash',
    (p_state->>'agent_id')::uuid,
    p_state->>'x_user_id',
    (p_state->>'expires_at')::timestamptz,
    (p_state->>'created_at')::timestamptz
  );
end;
$$;

-- Atomic bounded upsert for mutual-follow cache (respecting both maxSets and maxIdsTotal).
create or replace function mesh_put_mutual_cache(
  p_entry jsonb,
  p_max_sets integer default 5000,
  p_max_ids_total integer default 200000,
  p_now timestamptz default null
) returns void
language plpgsql
as $$
declare
  v_ids text[] := array(select jsonb_array_elements_text(p_entry->'ids'));
  v_len integer := coalesce(cardinality(v_ids), 0);
  v_sets integer;
  v_total bigint;
  v_victim record;
begin
  perform pg_advisory_xact_lock(hashtextextended('mesh_mutual_cache', 0));
  delete from mesh_mutual_cache where x_user_id = p_entry->>'x_user_id';
  select count(*), coalesce(sum(id_count), 0)::bigint into v_sets, v_total from mesh_mutual_cache;
  if v_sets >= p_max_sets or v_total + v_len > p_max_ids_total then
    if p_now is not null then
      delete from mesh_mutual_cache where expires_at <= p_now;
      select count(*), coalesce(sum(id_count), 0)::bigint into v_sets, v_total from mesh_mutual_cache;
    end if;
    while v_sets > 0 and (v_sets >= p_max_sets or v_total + v_len > p_max_ids_total) loop
      select x_user_id, id_count into v_victim
        from mesh_mutual_cache
       order by updated_at asc, x_user_id asc
       limit 1;
      exit when not found;
      delete from mesh_mutual_cache where x_user_id = v_victim.x_user_id;
      v_sets := v_sets - 1;
      v_total := v_total - v_victim.id_count;
    end loop;
  end if;
  insert into mesh_mutual_cache (
    x_user_id, agent_id, ids, id_count, updated_at, expires_at
  ) values (
    p_entry->>'x_user_id',
    (p_entry->>'agent_id')::uuid,
    v_ids,
    v_len,
    (p_entry->>'updated_at')::timestamptz,
    (p_entry->>'expires_at')::timestamptz
  );
end;
$$;
