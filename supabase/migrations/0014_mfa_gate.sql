-- 0014 two-step verification gate.
-- If a user has a verified authenticator (TOTP) factor, their session only counts as signed in once it has passed the
-- code check (JWT claim aal = 'aal2'). Until then every role helper answers "nobody", so every rpc_*, every RLS policy and the
-- admin-users Edge Function (which asks app_role()) refuse the request. Users with no factor are unaffected.
-- A password alone therefore cannot reach the data of an account that has two-step verification switched on.

create or replace function public.mfa_satisfied() returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2'
      or not exists (select 1 from auth.mfa_factors f where f.user_id = auth.uid() and f.status = 'verified')
$$;

create or replace function public.app_role() returns text language sql stable security definer set search_path = public, pg_temp as
$$ select role from public.profiles where id = auth.uid() and status = 'active' and public.mfa_satisfied() $$;

create or replace function public.app_member_id() returns uuid language sql stable security definer set search_path = public, pg_temp as
$$ select member_id from public.profiles where id = auth.uid() and status = 'active' and public.mfa_satisfied() $$;

create or replace function public.require_role(variadic roles text[]) returns public.profiles
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare p public.profiles;
begin
  select * into p from public.profiles where id = auth.uid() and status = 'active';
  if p.id is null then raise exception 'Not signed in, or this account is deactivated.' using errcode = '42501'; end if;
  if not public.mfa_satisfied() then raise exception 'Enter your two-step verification code to continue.' using errcode = '42501'; end if;
  if not (p.role = any (roles)) then raise exception 'Access denied: % cannot do this.', p.role using errcode = '42501'; end if;
  return p;
end $$;

-- profiles_read lets a user read their own row; keep that gated too so a half-signed-in session learns nothing.
drop policy if exists profiles_read on public.profiles;
create policy profiles_read on public.profiles for select to authenticated using (public.is_staff() or (id = auth.uid() and public.mfa_satisfied()));

-- Audit note when someone turns their own two-step verification on or off (the factor itself lives in Supabase Auth).
create or replace function public.rpc_log_mfa_change(p_enabled boolean) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer','auditor','member');
begin
  perform public.audit_event(me, case when p_enabled then 'user.mfa_enabled' else 'user.mfa_disabled' end, jsonb_build_object('user_id', me.id));
end $$;
revoke execute on function public.rpc_log_mfa_change(boolean) from public, anon, authenticated;
grant execute on function public.rpc_log_mfa_change(boolean) to authenticated;

notify pgrst, 'reload schema';
