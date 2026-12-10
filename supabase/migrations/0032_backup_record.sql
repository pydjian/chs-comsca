-- 0032 Backup record. Run AFTER 0031. (The download itself is already written to the audit trail as backup.download.)
-- Remember, in the database, when an administrator last downloaded a backup, so the reminder works on every device
-- (until now it was kept only in the browser that made the backup).
insert into public.org_settings (key, value) values ('last_backup_at', 'null'::jsonb) on conflict (key) do nothing;

create or replace function public.rpc_record_backup() returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin');
begin
  update public.org_settings set value = to_jsonb(to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')), updated_by = me.id, updated_at = now()
   where key = 'last_backup_at';
end $$;

revoke all on function public.rpc_record_backup() from public, anon;
grant execute on function public.rpc_record_backup() to authenticated;
