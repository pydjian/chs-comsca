-- 0027 Notifications now say the date of the transaction (the date it was recorded for), not only when it was posted.
drop function if exists public.rpc_transparency_feed(timestamptz);
create function public.rpc_transparency_feed(p_since timestamptz default null)
returns table (id text, kind text, amount bigint, member_name text, at timestamptz, tx_date date)
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_since timestamptz := greatest(coalesce(p_since, now() - interval '7 days'), now() - interval '30 days');
begin
  if public.app_role() is null then raise exception 'Not signed in.' using errcode = '42501'; end if;
  if not coalesce((select (value)::text = 'true' from public.org_settings where key = 'transparency_alerts'), false) then return; end if;
  return query
    select * from (
      select 'c:' || s.id, 'contribution'::text, s.amount, m.name, s.created_at, s.tx_date
        from public.savings_transactions s join public.members m on m.id = s.member_id
       where s.kind = 'contribution' and s.reversed_at is null and s.created_at > v_since
      union all
      select 'r:' || r.id, 'repayment', r.amount, m.name, r.created_at, r.pay_date
        from public.repayments r join public.members m on m.id = r.member_id
       where r.created_at > v_since and not exists (select 1 from public.repayment_reversals x where x.repayment_id = r.id)
      union all
      select 'l:' || l.id, 'loan', l.principal, m.name, je.created_at, l.disbursed_at
        from public.loans l join public.members m on m.id = l.member_id join public.journal_entries je on je.id = l.release_journal_id
       where l.disbursed_at is not null and je.created_at > v_since
    ) f order by 5 desc limit 100;
end $$;
revoke all on function public.rpc_transparency_feed(timestamptz) from public, anon;
grant execute on function public.rpc_transparency_feed(timestamptz) to authenticated;

create or replace function public.date_text(p_d date) returns text language sql immutable as
$$ select to_char(p_d, 'FMMon FMDD, YYYY') $$;

create or replace function public.push_on_contribution() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.kind = 'contribution' then
    perform public.push_enqueue('c:' || new.id, 'Contribution posted',
      (select name from public.members where id = new.member_id) || ' contributed ' || public.peso_text(new.amount) || ' to savings on ' || public.date_text(new.tx_date) || '.');
  end if; return null;
end $$;
create or replace function public.push_on_repayment() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.push_enqueue('r:' || new.id, 'Loan payment posted',
    (select name from public.members where id = new.member_id) || ' paid ' || public.peso_text(new.amount) || ' towards a loan instalment on ' || public.date_text(new.pay_date) || '.');
  return null;
end $$;
create or replace function public.push_on_loan_release() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.push_enqueue('l:' || new.id, 'Loan released',
    (select name from public.members where id = new.member_id) || ' received a loan of ' || public.peso_text(new.principal) || ' on ' || public.date_text(new.disbursed_at) || '.');
  return null;
end $$;
revoke all on function public.date_text(date), public.push_on_contribution(), public.push_on_repayment(), public.push_on_loan_release() from public, anon, authenticated;
notify pgrst, 'reload schema';
