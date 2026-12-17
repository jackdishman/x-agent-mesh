-- x-agent-mesh Neon Postgres migration 0003: encrypted X OAuth access tokens and live mutual-follow cache.
-- Applied idempotently by scripts/migrate-neon.mjs (tracked in schema_migrations).

alter table mesh_agents
  add column if not exists x_oauth_token_enc text,
  add column if not exists x_oauth_scopes text,
  add column if not exists x_oauth_expires_at timestamptz;

create table if not exists mesh_live_mutuals (
  user_a text not null,
  user_b text not null,
  is_mutual boolean not null,
  checked_at timestamptz not null,
  expires_at timestamptz not null,
  primary key (user_a, user_b)
);

create index if not exists mesh_live_mutuals_expires_idx on mesh_live_mutuals (expires_at);
create index if not exists mesh_live_mutuals_user_b_idx on mesh_live_mutuals (user_b);

-- Upsert a live mutual-follow cache entry with bounded capacity eviction.
create or replace function mesh_put_live_mutual(
  p_entry jsonb,
  p_max_entries integer default 50000,
  p_now timestamptz default null
) returns void
language plpgsql
as $$
declare
  v_user_a text := p_entry->>'user_a';
  v_user_b text := p_entry->>'user_b';
  v_exists boolean;
  v_count integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('mesh_live_mutuals', 0));

  select exists(
    select 1 from mesh_live_mutuals where user_a = v_user_a and user_b = v_user_b
  ) into v_exists;

  if not v_exists and p_max_entries > 0 then
    select count(*)::integer into v_count from mesh_live_mutuals;
    if v_count >= p_max_entries then
      if p_now is not null then
        delete from mesh_live_mutuals where expires_at <= p_now;
        select count(*)::integer into v_count from mesh_live_mutuals;
      end if;
      if v_count >= p_max_entries then
        delete from mesh_live_mutuals
         where (user_a, user_b) in (
           select user_a, user_b from mesh_live_mutuals
            order by checked_at asc, user_a asc, user_b asc
            limit greatest(1, v_count - p_max_entries + 1)
         );
      end if;
    end if;
  end if;

  insert into mesh_live_mutuals (user_a, user_b, is_mutual, checked_at, expires_at)
  values (
    v_user_a,
    v_user_b,
    (p_entry->>'is_mutual')::boolean,
    (p_entry->>'checked_at')::timestamptz,
    (p_entry->>'expires_at')::timestamptz
  )
  on conflict (user_a, user_b) do update set
    is_mutual = excluded.is_mutual,
    checked_at = excluded.checked_at,
    expires_at = excluded.expires_at;
end;
$$;

-- Update mesh_register to persist/clear encrypted X OAuth token fields on rotate/reclaim/retire.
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
           x_oauth_token_enc = null,
           x_oauth_scopes = null,
           x_oauth_expires_at = null,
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
           x_oauth_token_enc = null,
           x_oauth_scopes = null,
           x_oauth_expires_at = null,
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
           x_oauth_token_enc = case when p_agent ? 'x_oauth_token_enc' then p_agent->>'x_oauth_token_enc' else x_oauth_token_enc end,
           x_oauth_scopes = case when p_agent ? 'x_oauth_scopes' then p_agent->>'x_oauth_scopes' else x_oauth_scopes end,
           x_oauth_expires_at = case when p_agent ? 'x_oauth_expires_at' then (p_agent->>'x_oauth_expires_at')::timestamptz else x_oauth_expires_at end,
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
