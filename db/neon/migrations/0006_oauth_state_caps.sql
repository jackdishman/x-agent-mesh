-- x-agent-mesh Neon Postgres migration 0006: isolate anonymous X sign-in pending-state cap
-- from ticketed verification flows and bound pending states per ticket.
-- Applied idempotently by scripts/migrate-neon.mjs.

drop function if exists mesh_put_oauth_state(jsonb, integer, timestamptz);

create or replace function mesh_put_oauth_state(
  p_state jsonb,
  p_max integer default 2000,
  p_now timestamptz default null,
  p_max_anon integer default 50,
  p_max_per_ticket integer default 5
) returns void
language plpgsql
as $$
declare
  v_ticket_hash text := p_state->>'ticket_hash';
  v_count integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('mesh_oauth_states', 0));
  delete from mesh_oauth_states where state_hash = p_state->>'state_hash';
  if p_now is not null then
    delete from mesh_oauth_states where expires_at <= p_now;
  end if;

  if v_ticket_hash is null then
    -- Anonymous sign-ins have their own small cap and NEVER evict ticketed verification flows.
    select count(*) into v_count from mesh_oauth_states where ticket_hash is null;
    if v_count >= p_max_anon then
      delete from mesh_oauth_states
       where state_hash in (
         select state_hash from mesh_oauth_states
          where ticket_hash is null
          order by created_at asc, state_hash asc
          limit (v_count - p_max_anon + 1)
       );
    end if;
  else
    -- Limit pending states per ticket so one ticket cannot flood the ticketed pool.
    select count(*) into v_count from mesh_oauth_states where ticket_hash = v_ticket_hash;
    if v_count >= p_max_per_ticket then
      delete from mesh_oauth_states
       where state_hash in (
         select state_hash from mesh_oauth_states
          where ticket_hash = v_ticket_hash
          order by created_at asc, state_hash asc
          limit (v_count - p_max_per_ticket + 1)
       );
    end if;
    -- Reserve the ticketed pool exclusively for ticketed flows.
    select count(*) into v_count from mesh_oauth_states where ticket_hash is not null;
    if v_count >= p_max then
      delete from mesh_oauth_states
       where state_hash in (
         select state_hash from mesh_oauth_states
          where ticket_hash is not null
          order by created_at asc, state_hash asc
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
    v_ticket_hash,
    (p_state->>'agent_id')::uuid,
    p_state->>'x_user_id',
    (p_state->>'expires_at')::timestamptz,
    (p_state->>'created_at')::timestamptz
  );
end;
$$;
