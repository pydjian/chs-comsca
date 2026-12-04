-- 0020 Payment reminders. Run AFTER 0019 (and 0017, which added the push queue).
-- Members with the app get a reminder on their own device (push, even when the app is closed) before a loan payment is due,
-- on the day, and when it is overdue. Officers can also send a reminder to one member at any time from the follow-up list.
--  * Automatic reminders are queued by run_payment_reminders(), which the push-notify Edge Function calls on each run (every minute
--    via Cron). Each reminder is queued once per instalment and kind, so nobody is nagged twice for the same thing.
--  * They only go to members who have an app account, and only while payment reminders are on and a push key has been saved.
--  * Reminders are private: push_outbox rows now carry a user_id and are delivered only to that person's devices.
--  * Administrators switch reminders on/off and choose how many days ahead to remind (Settings -> Alerts).

alter table public.push_outbox add column if not exists user_id uuid references public.profiles(id) on delete cascade;
insert into public.org_settings(key, value) values ('reminders_on', 'true'::jsonb), ('reminders_lead_days', '3'::jsonb) on conflict do nothing;

create function public.rpc_set_reminders(p_on boolean, p_days int) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin');
begin
  if p_on is null or p_days is null or p_days not between 0 and 14 then raise exception 'Choose on or off and 0 to 14 days ahead.'; end if;
  update public.org_settings set value = to_jsonb(p_on), updated_by = me.id, updated_at = now() where key = 'reminders_on';
  update public.org_settings set value = to_jsonb(p_days), updated_by = me.id, updated_at = now() where key = 'reminders_lead_days';
  perform public.audit_event(me, 'settings.reminders', jsonb_build_object('on', p_on, 'lead_days', p_days));
end $$;

-- Queue a private notice for one person. Does nothing unless a push key has been saved.
create function public.push_enqueue_user(p_ref text, p_user uuid, p_title text, p_body text) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare n int;
begin
  if coalesce((select value #>> '{}' from public.org_settings where key = 'push_public_key'), '') = '' then return false; end if;
  insert into public.push_outbox(ref, title, body, tag, user_id) values (p_ref, p_title, p_body, 'u:' || p_ref, p_user) on conflict (ref) do nothing;
  get diagnostics n = row_count; return n > 0;
end $$;

create function public.reminder_text(p_kind text, p_amount bigint, p_due date) returns table(title text, body text) language sql immutable as $$
  select case p_kind when 'pre' then 'Payment due soon' when 'due' then 'Payment due today' when 'late1' then 'Payment overdue' else 'Payment still overdue' end,
         case p_kind
           when 'pre'  then 'Your loan payment of ' || public.peso_text(p_amount) || ' is due on ' || to_char(p_due, 'Mon FMDD, YYYY') || '.'
           when 'due'  then 'Your loan payment of ' || public.peso_text(p_amount) || ' is due today.'
           when 'late1' then 'Your loan payment of ' || public.peso_text(p_amount) || ' was due on ' || to_char(p_due, 'Mon FMDD, YYYY') || '. Please pay soon to avoid a penalty.'
           else 'Your loan payment of ' || public.peso_text(p_amount) || ' (due ' || to_char(p_due, 'Mon FMDD, YYYY') || ') is still unpaid. Please see the treasurer.' end $$;

-- Called by the push-notify Edge Function (service role). Returns how many reminders were queued.
create function public.run_payment_reminders() returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_today date := public.manila_today(); v_lead int; r record; k text; q int := 0;
begin
  if not coalesce((select value = 'true'::jsonb from public.org_settings where key = 'reminders_on'), false) then return 0; end if;
  v_lead := coalesce((select (value #>> '{}')::int from public.org_settings where key = 'reminders_lead_days'), 3);
  for r in
    select l.id loan_id, i.n, i.due_date, i.grace_until, (i.principal + i.interest - i.paid_principal - i.paid_interest) owed, p.id user_id
      from public.loans l join public.loan_installments i on i.loan_id = l.id join public.profiles p on p.member_id = l.member_id and p.status = 'active'
     where l.status = 'active' and (i.principal + i.interest - i.paid_principal - i.paid_interest) > 0
       and v_today >= i.due_date - v_lead and v_today < i.grace_until + 30
  loop
    k := case when v_today >= r.grace_until + 7 then 'late7' when v_today > r.grace_until then 'late1' when v_today >= r.due_date then 'due'
              when v_lead > 0 and v_today >= r.due_date - v_lead then 'pre' end;
    continue when k is null;
    if public.push_enqueue_user('rem:' || r.loan_id || ':' || r.n || ':' || k, r.user_id, (public.reminder_text(k, r.owed, r.due_date)).title, (public.reminder_text(k, r.owed, r.due_date)).body) then q := q + 1; end if;
  end loop;
  return q;
end $$;

-- An officer reminds one member now. Returns what happened so the screen can say so.
create function public.rpc_send_reminder(p_loan uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); l public.loans; i record; v_user uuid; v_dev int; v_kind text; v_sent boolean := false; v_today date := public.manila_today();
begin
  select * into l from public.loans where id = p_loan; if l.id is null or l.status <> 'active' then raise exception 'Only loans being repaid can be reminded.'; end if;
  select n, due_date, grace_until, (principal + interest - paid_principal - paid_interest) owed into i from public.loan_installments
   where loan_id = p_loan and (principal + interest - paid_principal - paid_interest) > 0 order by n limit 1;
  if i.n is null then raise exception 'Nothing is owing on this loan.'; end if;
  select id into v_user from public.profiles where member_id = l.member_id and status = 'active';
  if v_user is null then return jsonb_build_object('queued', false, 'reason', 'no_account'); end if;
  select count(*) into v_dev from public.push_subscriptions where user_id = v_user;
  v_kind := case when v_today > i.grace_until then 'late1' when v_today >= i.due_date then 'due' else 'pre' end;
  v_sent := public.push_enqueue_user('rem:m:' || p_loan || ':' || v_today, v_user, (public.reminder_text(v_kind, i.owed, i.due_date)).title, (public.reminder_text(v_kind, i.owed, i.due_date)).body);
  perform public.audit_event(me, 'loan.reminder', jsonb_build_object('loan_id', p_loan, 'queued', v_sent, 'devices', v_dev));
  return jsonb_build_object('queued', v_sent, 'devices', v_dev, 'reason', case when v_sent then null when exists (select 1 from public.push_outbox where ref = 'rem:m:' || p_loan || ':' || v_today) then 'already_today' else 'no_key' end);
end $$;

revoke all on function public.rpc_set_reminders(boolean, int), public.rpc_send_reminder(uuid) from public, anon;
grant execute on function public.rpc_set_reminders(boolean, int), public.rpc_send_reminder(uuid) to authenticated;
revoke all on function public.push_enqueue_user(text, uuid, text, text), public.reminder_text(text, bigint, date), public.run_payment_reminders() from public, anon, authenticated;
do $$ begin if exists (select 1 from pg_roles where rolname = 'service_role') then grant execute on function public.run_payment_reminders() to service_role; end if; end $$;
notify pgrst, 'reload schema';
