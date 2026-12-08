-- 0029 Push endpoints may only point at the real browser push services.
-- The push-notify Edge Function POSTs to every stored endpoint. Until now any https:// address was accepted, so a signed-in
-- user could make that server send requests to an address of their choosing. Only the push services browsers actually use are allowed.

create or replace function public.push_endpoint_ok(p_endpoint text) returns boolean
language sql immutable set search_path = public, pg_temp as $$
  select p_endpoint ~* '^https://([a-z0-9-]+\.)*(googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)(:443)?/[^[:space:]]*$'
$$;

create or replace function public.rpc_push_subscribe(p_endpoint text, p_p256dh text, p_auth text, p_ua text default null) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare uid uuid := auth.uid();
begin
  if public.app_role() is null or uid is null then raise exception 'Not signed in.' using errcode = '42501'; end if;
  if p_endpoint is null or length(p_endpoint) > 2000 or not public.push_endpoint_ok(p_endpoint) or coalesce(p_p256dh, '') = '' or coalesce(p_auth, '') = '' then
    raise exception 'That device subscription is not valid.'; end if;
  insert into public.push_subscriptions(user_id, endpoint, p256dh, auth, user_agent)
    values (uid, p_endpoint, p_p256dh, p_auth, left(p_ua, 300))
  on conflict (endpoint) do update set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth,
    user_agent = excluded.user_agent, last_seen_at = now();
end $$;
revoke all on function public.rpc_push_subscribe(text, text, text, text), public.push_endpoint_ok(text) from public, anon;
grant execute on function public.rpc_push_subscribe(text, text, text, text) to authenticated;

-- Remove any subscription already stored that points somewhere else.
delete from public.push_subscriptions where not public.push_endpoint_ok(endpoint);

notify pgrst, 'reload schema';
