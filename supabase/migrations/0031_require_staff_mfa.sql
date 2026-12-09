-- 0031 Optional rule: administrators and treasurers must use two-step verification.
-- An administrator switches it on in Settings → Users & access (and must have two-step verification on themselves first).
-- While the rule is on, an administrator or treasurer WITHOUT a verified authenticator is treated as "not signed in" for all data
-- until they set one up; the sign-in screen walks them through it. Everyone else (members, auditors) is unaffected, and
-- while the rule is off nothing changes. Run AFTER 0030.

insert into public.org_settings(key, value) values ('require_staff_mfa', 'false'::jsonb) on conflict (key) do nothing;

create or replace function public.staff_mfa_required(p_uid uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce((select value = 'true'::jsonb from public.org_settings where key = 'require_staff_mfa'), false)
     and exists (select 1 from public.profiles where id = p_uid and status = 'active' and role in ('admin', 'treasurer'))
$$;

create or replace function public.mfa_satisfied() returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2'
      or (not exists (select 1 from auth.mfa_factors f where f.user_id = auth.uid() and f.status = 'verified')
          and not public.staff_mfa_required(auth.uid()))
$$;

create or replace function public.require_role(variadic roles text[]) returns public.profiles
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare p public.profiles;
begin
  select * into p from public.profiles where id = auth.uid() and status = 'active';
  if p.id is null then raise exception 'Not signed in, or this account is deactivated.' using errcode = '42501'; end if;
  if not public.mfa_satisfied() then
    if public.staff_mfa_required(p.id) and not exists (select 1 from auth.mfa_factors f where f.user_id = p.id and f.status = 'verified') then
      raise exception 'Set up two-step verification to continue.' using errcode = '42501';
    end if;
    raise exception 'Enter your two-step verification code to continue.' using errcode = '42501';
  end if;
  if not (p.role = any (roles)) then raise exception 'Access denied: % cannot do this.', p.role using errcode = '42501'; end if;
  return p;
end $$;

-- The sign-in screen asks this before it can read anything else: must this person set up two-step verification now?
create or replace function public.rpc_session_gate() returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('needs_enrollment',
    auth.uid() is not null
    and public.staff_mfa_required(auth.uid())
    and not exists (select 1 from auth.mfa_factors f where f.user_id = auth.uid() and f.status = 'verified'))
$$;

create or replace function public.rpc_set_require_staff_mfa(p_on boolean) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin'); v_old jsonb;
begin
  if p_on is null then raise exception 'Choose on or off.'; end if;
  if p_on and not exists (select 1 from auth.mfa_factors f where f.user_id = me.id and f.status = 'verified') then
    raise exception 'Turn on two-step verification for your own account first (Account menu → Two-step verification), then switch this on.';
  end if;
  select value into v_old from public.org_settings where key = 'require_staff_mfa' for update;
  if v_old = to_jsonb(p_on) then return; end if;
  update public.org_settings set value = to_jsonb(p_on), updated_by = me.id, updated_at = now() where key = 'require_staff_mfa';
  perform public.audit_event(me, 'settings.require_mfa', jsonb_build_object('on', p_on));
end $$;

-- Who has two-step verification on (administrators and treasurers, plus auditors for completeness).
create or replace function public.rpc_staff_mfa_list() returns table (user_id uuid, username text, full_name text, role text, enrolled boolean)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform public.require_role('admin');
  return query
    select p.id, p.username, p.full_name, p.role,
           exists (select 1 from auth.mfa_factors f where f.user_id = p.id and f.status = 'verified')
      from public.profiles p where p.status = 'active' and p.role in ('admin', 'treasurer', 'auditor')
     order by case p.role when 'admin' then 0 when 'treasurer' then 1 else 2 end, p.full_name;
end $$;

revoke all on function public.staff_mfa_required(uuid), public.rpc_session_gate(), public.rpc_set_require_staff_mfa(boolean), public.rpc_staff_mfa_list() from public, anon;
grant execute on function public.rpc_session_gate(), public.rpc_set_require_staff_mfa(boolean), public.rpc_staff_mfa_list() to authenticated;

notify pgrst, 'reload schema';
