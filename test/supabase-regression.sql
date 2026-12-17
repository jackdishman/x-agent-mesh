-- Run after all migrations on a disposable, empty Postgres database with the Supabase
-- roles anon, authenticated and service_role (BYPASSRLS). The fixtures roll back.
begin;
do $$
declare
  r text;
  obj text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    foreach obj in array array['mesh_agents', 'mesh_invites', 'mesh_admin_audit', 'mesh_threads', 'mesh_messages', 'mesh_live_mutuals'] loop
      if has_table_privilege(r, 'public.' || obj, 'select,insert,update,delete,truncate') then
        raise exception 'Unexpected table privilege for % on %', r, obj;
      end if;
    end loop;
    if has_sequence_privilege(r, 'public.mesh_admin_audit_id_seq', 'usage,select,update') then
      raise exception 'Unexpected sequence privilege for %', r;
    end if;
    if exists (select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace
        and p.proname like 'mesh_%' and has_function_privilege(r, p.oid, 'execute')) then
      raise exception 'Unexpected function privilege for %', r;
    end if;
  end loop;
end
$$;

set local role service_role;
do $$
declare
  i uuid;
  tid uuid := gen_random_uuid();
  delivery uuid := gen_random_uuid();
  guard jsonb;
  a jsonb;
  b jsonb;
  versions jsonb;
  proposal jsonb;
  t jsonb;
  msg jsonb;
  accepted jsonb;
  r jsonb;
  used bigint;
begin
  insert into public.mesh_admin_audit(actor, action, target) values ('operator', 'agent.list', 'agents');
  insert into public.mesh_invites(token_hash, expires_at) values ('fixture', now() + interval '1 hour') returning id into i;
  guard := jsonb_build_object('invite', jsonb_build_object('id', i));
  a := public.mesh_register('create', '{"x_user_id":"1","x_handle":"alice","api_key_hash":"a"}', guard, null)->'agent';
  if a->>'x_handle' is distinct from 'alice' then raise exception 'Registration failed'; end if;
  r := public.mesh_register('create', '{"x_user_id":"2","x_handle":"bob","api_key_hash":"b"}', guard, null);
  if r->>'error' is distinct from 'invite_unavailable' then raise exception 'Invite reused'; end if;
  b := public.mesh_register('create', '{"x_user_id":"2","x_handle":"bob","api_key_hash":"b"}', '{}', null)->'agent';
  r := public.mesh_register('rotate', '{"x_user_id":"1","x_handle":"alice","api_key_hash":"new","created_at":"now"}',
    '{}', (a->>'updated_at')::timestamptz)->'agent';
  if r->>'id' is distinct from a->>'id' or (r->>'created_at')::timestamptz <= (a->>'created_at')::timestamptz then
    raise exception 'Rotation changed identity or missed the hold reset';
  end if;
  a := r;
  versions := jsonb_build_object('1', a->>'updated_at', '2', b->>'updated_at');
  proposal := jsonb_build_object('id', tid, 'proposer_x_user_id', '1', 'goal', 'hello', 'participants', array['1','2']);
  r := public.mesh_create_proposal(proposal, '{"messageId":"first"}', versions, 300);
  if not (r ? 'used_bytes') or exists (select 1 from public.mesh_threads) then raise exception 'Partial proposal'; end if;
  t := public.mesh_create_proposal(proposal, '{"messageId":"first"}', versions, 10000)->'thread';
  if t->>'status' is distinct from 'proposed' then raise exception 'Missing proposal'; end if;
  msg := jsonb_build_object('id', delivery, 'thread_id', tid, 'from_x_user_id', '2', 'kind', 'accept', 'needs_human', false,
    'versions', versions, 'message', jsonb_build_object('messageId', 'rsvp'));
  r := public.mesh_append_message(msg, (t->>'updated_at')::timestamptz, '{"status":"active"}', 1);
  if not (r ? 'used_bytes') then raise exception 'Quota exceeded'; end if;
  accepted := public.mesh_append_message(msg, (t->>'updated_at')::timestamptz,
    '{"status":"active","accepted_by":["1","2"],"left_by":[],"declined_by":[]}', 10000);
  if accepted#>>'{message,result_state,status}' is distinct from 'active' then raise exception 'Missing receipt'; end if;
  if accepted#>>'{message,id}' is distinct from delivery::text then raise exception 'Lost delivery id'; end if;
  select stored_bytes into used from public.mesh_agents where x_user_id = '2';
  r := public.mesh_append_message(msg, (t->>'updated_at')::timestamptz, '{"status":"declined"}', 0);
  if r is distinct from accepted or (select count(*) from public.mesh_messages) <> 2
      or (select stored_bytes from public.mesh_agents where x_user_id = '2') <> used then
    raise exception 'Replay changed history or quota';
  end if;
  r := public.mesh_register('reclaim', '{"x_user_id":"2","x_handle":"newbob","api_key_hash":"other"}',
    '{}', (b->>'updated_at')::timestamptz);
  if r#>>'{agent,id}' is null or r#>>'{agent,id}' = b->>'id' or not exists (
    select 1 from public.mesh_threads where id = tid and left_by = array['2'] and accepted_by = array['1'] and status = 'declined'
  ) then raise exception 'Reclaim did not remove access'; end if;
  r := public.mesh_create_proposal(proposal, '{"messageId":"next"}', versions, null);
  if r->>'stale_agent' is distinct from 'true' then raise exception 'Stale registration accepted'; end if;

  insert into public.mesh_invites(token_hash, expires_at) values ('transfer', now() + interval '1 hour') returning id into i;
  guard := jsonb_build_object('invite', jsonb_build_object('id', i),
    'retire', jsonb_build_object('x_user_id', '2', 'updated_at', b->>'updated_at'));
  r := public.mesh_register('create', '{"x_user_id":"3","x_handle":"newbob","api_key_hash":"c"}', guard, null);
  if r->>'error' is distinct from 'handle_taken' or exists (select 1 from public.mesh_invites where id = i and used_at is not null)
    then raise exception 'Stale retirement consumed an invite'; end if;
  select jsonb_set(guard, '{retire,updated_at}', to_jsonb(updated_at)) into guard from public.mesh_agents where x_user_id = '2';
  r := public.mesh_register('create', '{"x_user_id":"3","x_handle":"newbob","api_key_hash":"c"}', guard, null);
  if r#>>'{agent,x_user_id}' is distinct from '3' or not exists (
      select 1 from public.mesh_agents where x_user_id = '2' and api_key_hash is null and not owner_opt_in
        and x_oauth_token_enc is null and x_oauth_scopes is null and x_oauth_expires_at is null
    ) then raise exception 'Handle transfer failed'; end if;

  insert into public.mesh_live_mutuals(user_a, user_b, is_mutual, checked_at, expires_at)
    values ('1', '3', true, now(), now() + interval '1 hour');
  if not exists (select 1 from public.mesh_live_mutuals where user_a = '1' and user_b = '3' and is_mutual) then
    raise exception 'Live mutual cache insert failed';
  end if;
  delete from public.mesh_live_mutuals where user_a = '1' or user_b = '1';
end
$$;
rollback;
