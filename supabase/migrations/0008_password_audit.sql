-- 0008: audit trail for users changing their OWN password (Account -> Change password).
-- The password itself is changed by Supabase Auth in the browser; this only records that it happened.
-- It records nothing about the password, only who and when. Any signed-in staff or member may call it for themselves.

create or replace function public.rpc_log_password_change() returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer','auditor','member');
begin
  perform public.audit_event(me, 'user.password_change', jsonb_build_object('user_id', me.id));
end $$;

revoke execute on function public.rpc_log_password_change() from public, anon, authenticated;
grant execute on function public.rpc_log_password_change() to authenticated;

notify pgrst, 'reload schema';
