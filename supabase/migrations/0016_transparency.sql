-- 0016 Transparency alerts: an administrator can switch on a shared activity feed so that every signed-in member is
-- notified of each posted contribution, each posted loan payment and each loan released, whoever the member is.
--  * The switch lives in org_settings (one row per setting). Only an administrator can change it, and the change is audited.
--    It is deliberately NOT part of the versioned policy, which needs a second administrator to approve changes.
--  * Members still cannot read other people's rows. They get a narrow, read-only feed through rpc_transparency_feed():
--    what happened (kind), how much, whose name, and when. No reference numbers, notes, balances or contact details.
--  * When the switch is off the feed returns nothing, even to administrators.
--  * Reversed (voided) transactions are left out. Run AFTER 0015.

create table public.org_settings (
  key        text primary key,
  value      jsonb not null,
  updated_by uuid references public.profiles(id),
  updated_at timestamptz not null default now()
);
insert into public.org_settings(key, value) values ('transparency_alerts', 'false'::jsonb);

alter table public.org_settings enable row level security;
revoke all on public.org_settings from anon, authenticated, public;
grant select on public.org_settings to authenticated;
create policy org_settings_read on public.org_settings for select to authenticated using (public.app_role() is not null);

create function public.rpc_set_transparency(p_on boolean) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin'); v_old jsonb;
begin
  if p_on is null then raise exception 'Choose on or off.'; end if;
  select value into v_old from public.org_settings where key = 'transparency_alerts' for update;
  if v_old = to_jsonb(p_on) then return; end if;
  update public.org_settings set value = to_jsonb(p_on), updated_by = me.id, updated_at = now() where key = 'transparency_alerts';
  perform public.audit_event(me, 'settings.transparency', jsonb_build_object('on', p_on));
end $$;

create function public.rpc_transparency_feed(p_since timestamptz default null) returns table (id text, kind text, amount bigint, member_name text, at timestamptz)
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_since timestamptz := greatest(coalesce(p_since, now() - interval '7 days'), now() - interval '30 days');
begin
  if public.app_role() is null then raise exception 'Not signed in.' using errcode = '42501'; end if;
  if not coalesce((select (value)::text = 'true' from public.org_settings where key = 'transparency_alerts'), false) then return; end if;
  return query
    select * from (
      select 'c:' || s.id, 'contribution'::text, s.amount, m.name, s.created_at
        from public.savings_transactions s join public.members m on m.id = s.member_id
       where s.kind = 'contribution' and s.reversed_at is null and s.created_at > v_since
      union all
      select 'r:' || r.id, 'repayment', r.amount, m.name, r.created_at
        from public.repayments r join public.members m on m.id = r.member_id
       where r.created_at > v_since and not exists (select 1 from public.repayment_reversals x where x.repayment_id = r.id)
      union all
      select 'l:' || l.id, 'loan', l.principal, m.name, je.created_at
        from public.loans l join public.members m on m.id = l.member_id join public.journal_entries je on je.id = l.release_journal_id
       where l.disbursed_at is not null and je.created_at > v_since
    ) f order by 5 desc limit 100;
end $$;

revoke all on function public.rpc_set_transparency(boolean), public.rpc_transparency_feed(timestamptz) from public, anon;
grant execute on function public.rpc_set_transparency(boolean), public.rpc_transparency_feed(timestamptz) to authenticated;
notify pgrst, 'reload schema';
