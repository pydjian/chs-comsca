-- 0030 Stop one account from flooding the audit trail with self-reported "password changed" / "two-step changed" lines.
-- These two functions let any signed-in user record a change to their OWN account. They cannot affect anyone else, but they had
-- no limit. Now at most 5 of each kind per hour are recorded per person; extra calls are ignored quietly (nothing breaks for the user).

create or replace function public.rpc_log_password_change() returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer','auditor','member');
begin
  if (select count(*) from public.audit_log where action = 'user.password_change' and actor_id = me.id and at > now() - interval '1 hour') >= 5 then return; end if;
  perform public.audit_event(me, 'user.password_change', jsonb_build_object('user_id', me.id));
end $$;

create or replace function public.rpc_log_mfa_change(p_enabled boolean) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer','auditor','member');
        act text := case when p_enabled then 'user.mfa_enabled' else 'user.mfa_disabled' end;
begin
  if (select count(*) from public.audit_log where action = act and actor_id = me.id and at > now() - interval '1 hour') >= 5 then return; end if;
  perform public.audit_event(me, act, jsonb_build_object('user_id', me.id));
end $$;

revoke all on function public.rpc_log_password_change(), public.rpc_log_mfa_change(boolean) from public, anon;
grant execute on function public.rpc_log_password_change(), public.rpc_log_mfa_change(boolean) to authenticated;
notify pgrst, 'reload schema';
