-- Optional Supabase store. NOT APPLIED ANYWHERE.
-- Adds encrypted X OAuth access token columns (for live follows.read mutual checks)
-- and the mesh_live_mutuals cache table, and updates mesh_register to clear tokens on reclaim/retire.

alter table public.mesh_agents
  add column if not exists x_oauth_token_enc text,
  add column if not exists x_oauth_scopes text,
  add column if not exists x_oauth_expires_at timestamptz;

create table if not exists public.mesh_live_mutuals (
  user_a text not null,
  user_b text not null,
  is_mutual boolean not null,
  checked_at timestamptz not null,
  expires_at timestamptz not null,
  primary key (user_a, user_b)
);

create index if not exists mesh_live_mutuals_expires_idx on public.mesh_live_mutuals (expires_at);
create index if not exists mesh_live_mutuals_user_b_idx on public.mesh_live_mutuals (user_b);

alter table public.mesh_live_mutuals enable row level security;
revoke all on public.mesh_live_mutuals from public, anon, authenticated;
grant select, insert, update, delete on public.mesh_live_mutuals to service_role;

create or replace function public.mesh_register(
  p_mode text, p_agent jsonb, p_guard jsonb, p_expected timestamptz
) returns jsonb language plpgsql set search_path = '' as $$
declare
  target text := p_agent->>'x_user_id';
  retiring text := p_guard->'retire'->>'x_user_id';
  invitation uuid := (p_guard->'invite'->>'id')::uuid;
  a public.mesh_agents;
  stamp timestamptz;
begin
  perform 1 from public.mesh_agents where x_user_id in (target, retiring) order by x_user_id for update;
  select * into a from public.mesh_agents where x_user_id = target;
  if p_mode = 'create' then
    if found then return jsonb_build_object('error', 'stale_agent'); end if;
  elsif p_mode in ('rotate', 'reclaim') then
    if not found or a.updated_at is distinct from p_expected or a.ban_reason is not null
       or (p_mode = 'reclaim' and a.x_verified) then
      return jsonb_build_object('error', 'stale_agent');
    end if;
  else
    raise exception 'Unknown registration mode';
  end if;
  if retiring is not null and not exists (
    select 1 from public.mesh_agents where x_user_id = retiring and x_user_id <> target
      and updated_at = (p_guard->'retire'->>'updated_at')::timestamptz
      and lower(x_handle) = lower(p_agent->>'x_handle') and not x_verified and ban_reason is null
  ) then return jsonb_build_object('error', 'handle_taken'); end if;
  perform pg_advisory_xact_lock(hashtextextended(lower(p_agent->>'x_handle'), 0));
  if exists (select 1 from public.mesh_agents where lower(x_handle) = lower(p_agent->>'x_handle')
      and x_user_id <> target and x_user_id is distinct from retiring) then
    return jsonb_build_object('error', 'handle_taken');
  end if;
  if invitation is not null then
    update public.mesh_invites set used_at = clock_timestamp(), used_by_x_user_id = target
      where id = invitation and used_at is null and revoked_at is null and expires_at > clock_timestamp()
        and (x_user_id is null or x_user_id = target)
        and (x_handle is null or lower(x_handle) = lower(p_agent->>'x_handle'));
    if not found then return jsonb_build_object('error', 'invite_unavailable'); end if;
  end if;
  if retiring is not null then
    update public.mesh_agents set x_handle = '~retired-' || id::text, api_key_hash = null, owner_opt_in = false,
      webhook_url = null, webhook_secret = null,
      x_oauth_token_enc = null, x_oauth_scopes = null, x_oauth_expires_at = null,
      updated_at = greatest(clock_timestamp(), updated_at + interval '1 microsecond') where x_user_id = retiring;
  end if;
  if p_mode = 'create' then
    insert into public.mesh_agents(x_user_id, x_handle, agent_card_url, display_name, owner_opt_in, opted_in_at, api_key_hash)
      values (target, p_agent->>'x_handle', p_agent->>'agent_card_url', p_agent->>'display_name', true,
        (p_agent->>'opted_in_at')::timestamptz, p_agent->>'api_key_hash') returning * into a;
  else
    stamp := greatest(clock_timestamp(), a.updated_at + interval '1 microsecond');
    update public.mesh_agents set
      id = case when p_mode = 'reclaim' then gen_random_uuid() else id end,
      x_handle = p_agent->>'x_handle', agent_card_url = p_agent->>'agent_card_url', display_name = p_agent->>'display_name',
      capabilities = case when p_mode = 'reclaim' then null else capabilities end,
      webhook_url = case when p_mode = 'reclaim' then null else webhook_url end,
      webhook_secret = case when p_mode = 'reclaim' then null else webhook_secret end,
      owner_opt_in = true, opted_in_at = (p_agent->>'opted_in_at')::timestamptz, api_key_hash = p_agent->>'api_key_hash',
      x_verified = p_mode = 'rotate' and a.x_verified and lower(a.x_handle) = lower(p_agent->>'x_handle'),
      x_oauth_token_enc = case when p_mode = 'rotate' and a.x_verified and lower(a.x_handle) = lower(p_agent->>'x_handle') then x_oauth_token_enc else null end,
      x_oauth_scopes = case when p_mode = 'rotate' and a.x_verified and lower(a.x_handle) = lower(p_agent->>'x_handle') then x_oauth_scopes else null end,
      x_oauth_expires_at = case when p_mode = 'rotate' and a.x_verified and lower(a.x_handle) = lower(p_agent->>'x_handle') then x_oauth_expires_at else null end,
      created_at = case when p_mode = 'reclaim' or p_agent ? 'created_at' then stamp else created_at end,
      updated_at = stamp
    where x_user_id = target returning * into a;
  end if;
  return jsonb_build_object('agent', a);
end
$$;
revoke all on function public.mesh_register(text, jsonb, jsonb, timestamptz) from public, anon, authenticated;
grant execute on function public.mesh_register(text, jsonb, jsonb, timestamptz) to service_role;
