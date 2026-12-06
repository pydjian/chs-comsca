-- 0025 Group-chat updates. Run AFTER 0024.
-- Officers can write a ready-made summary (collections, loan payments, loans granted, who hasn't paid) and send it to the Messenger
-- group chat from their own phone. The app can't post into Messenger itself, so the officer reviews the text and sends it.
-- This records each time an officer copies or sends one, with the final text, so the audit trail shows what the group was told.

create function public.rpc_log_share(p_kind text, p_text text, p_detail jsonb default '{}') returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin', 'treasurer');
begin
  if p_kind is null or p_kind not in ('collections', 'payments', 'loans', 'unpaid') then raise exception 'Unknown update type.'; end if;
  if coalesce(btrim(p_text), '') = '' then raise exception 'There is no message to record.'; end if;
  perform public.audit_event(me, 'share.update', jsonb_build_object('kind', p_kind, 'text', left(p_text, 3000)) || coalesce(p_detail, '{}'));
end $$;
revoke all on function public.rpc_log_share(text, text, jsonb) from public, anon;
grant execute on function public.rpc_log_share(text, text, jsonb) to authenticated;
