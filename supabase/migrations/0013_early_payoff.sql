-- 0013: early payoff. A member who settles the WHOLE loan early pays interest only for the months used:
--   months used = whole months elapsed since release, plus 1 if a month has started (e.g. 1 month 10 days = 2), at least 1, at most the term.
-- Interest of instalments up to that month is paid; interest of later instalments is waived (it was never booked as income).
-- Principal and any late penalties are always paid in full. Run AFTER 0011/0012. Run once.

alter table public.repayments            add column waived_interest bigint not null default 0;
alter table public.repayment_allocations add column waived bigint not null default 0;

create function public.loan_payoff(p_loan uuid, p_date date)
returns table(months_used int, term int, principal_due bigint, interest_due bigint, penalty_due bigint, waived bigint)
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare l public.loans; e int; u int;
begin
  select * into l from public.loans where id = p_loan;
  if l.id is null then raise exception 'Loan not found.'; end if;
  e := (extract(year from age(p_date, l.disbursed_at)) * 12 + extract(month from age(p_date, l.disbursed_at)))::int;
  u := e + case when p_date > (l.disbursed_at + make_interval(months => e))::date then 1 else 0 end;
  u := least(greatest(u, 1), l.term_months);
  return query select u, l.term_months,
    coalesce(sum(i.principal - i.paid_principal), 0)::bigint,
    coalesce(sum(case when i.n <= u then i.interest - i.paid_interest else 0 end), 0)::bigint,
    coalesce((select sum(d.penalty) from public.loan_due(p_loan, p_date) d), 0)::bigint,
    coalesce(sum(case when i.n > u then i.interest - i.paid_interest else 0 end), 0)::bigint
  from public.loan_installments i where i.loan_id = p_loan;
end $$;

create function public.rpc_loan_payoff_quote(p_loan uuid, p_date date default null) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); q record; d date := coalesce(p_date, public.manila_today());
begin
  select * into q from public.loan_payoff(p_loan, d);
  return jsonb_build_object('months_used', q.months_used, 'term', q.term, 'principal', q.principal_due, 'interest', q.interest_due,
                            'penalty', q.penalty_due, 'waived', q.waived, 'total', q.principal_due + q.interest_due + q.penalty_due);
end $$;

create function public.rpc_payoff_loan(p_loan uuid, p_method text, p_reference text, p_date date, p_key text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); l public.loans; m public.members; q record; v_id uuid; v_j uuid; total bigint;
        r record; pen bigint; it bigint; wv bigint; pr bigint; pol jsonb; v_alloc jsonb := '[]';
begin
  if p_key is null or length(p_key) < 8 then raise exception 'Missing idempotency key.'; end if;
  select id into v_id from public.repayments where idempotency_key = p_key;
  if found then return v_id; end if;
  select * into l from public.loans where id = p_loan for update;
  if l.id is null then raise exception 'Loan not found.'; end if;
  if l.status <> 'active' then raise exception 'This loan is % and cannot take payments.', l.status; end if;
  if p_method not in ('cash','digital') then raise exception 'Method must be cash or digital.'; end if;
  if p_date is null or p_date > public.manila_today() or p_date < l.disbursed_at then raise exception 'Payment date must be between the release date and today.'; end if;
  pol := (public.policy_at(p_date)).values;
  if p_method = 'digital' and (pol->>'require_digital_ref')::boolean and length(trim(coalesce(p_reference,''))) = 0 then raise exception 'A reference number is required for digital payments.'; end if;
  select * into m from public.members where id = l.member_id;
  select * into q from public.loan_payoff(p_loan, p_date);
  total := q.principal_due + q.interest_due + q.penalty_due;
  if total <= 0 then raise exception 'Nothing is owed on this loan.'; end if;
  v_id := gen_random_uuid();
  v_j := public.post_journal(me.id, p_date, 'Loan payoff - ' || m.member_no || ' ' || m.name, l.cycle_id, 'repayment', v_id,
          jsonb_build_array(jsonb_build_object('code', public.cash_account(p_method), 'dr', total), jsonb_build_object('code','1100','cr', q.principal_due),
                            jsonb_build_object('code','4000','cr', q.interest_due), jsonb_build_object('code','4200','cr', q.penalty_due)));
  insert into public.repayments(id, loan_id, member_id, amount, principal_paid, interest_paid, penalty_paid, waived_interest, method, reference, pay_date, journal_id, idempotency_key, created_by)
    values (v_id, p_loan, l.member_id, total, q.principal_due, q.interest_due, q.penalty_due, q.waived, p_method, nullif(trim(p_reference),''), p_date, v_j, p_key, me.id);
  for r in select i.n, i.principal, i.interest, i.paid_principal, i.paid_interest, (select d.penalty from public.loan_due(p_loan, p_date) d where d.n = i.n) as pen
           from public.loan_installments i where i.loan_id = p_loan order by i.n loop
    pen := coalesce(r.pen, 0); pr := r.principal - r.paid_principal;
    if r.n <= q.months_used then it := r.interest - r.paid_interest; wv := 0; else it := 0; wv := r.interest - r.paid_interest; end if;
    if pen + pr + it + wv > 0 then
      update public.loan_installments set paid_penalty = paid_penalty + pen, paid_principal = paid_principal + pr, paid_interest = paid_interest + it,
             interest = interest - wv where loan_id = p_loan and n = r.n;
      insert into public.repayment_allocations(repayment_id, n, penalty, interest, principal, waived) values (v_id, r.n, pen, it, pr, wv);
    end if;
  end loop;
  update public.loans set status = 'closed', closed_at = p_date where id = p_loan;
  perform public.audit_event(me, 'loan.payoff', jsonb_build_object('id', v_id, 'loan_id', p_loan, 'amount', total, 'principal', q.principal_due,
          'interest', q.interest_due, 'penalty', q.penalty_due, 'waived_interest', q.waived, 'months_used', q.months_used, 'term', q.term));
  return v_id;
exception when unique_violation then
  select id into v_id from public.repayments where idempotency_key = p_key;
  if found then return v_id; end if; raise;
end $$;

-- Reversal must also restore any waived interest, otherwise a reversed payoff would leave the loan short.
create or replace function public.rpc_reverse_repayment(p_id uuid, p_reason text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); r public.repayments; l public.loans; v_j uuid;
begin
  if length(trim(coalesce(p_reason,''))) < 5 then raise exception 'Give a clear reason (at least 5 characters).'; end if;
  select * into r from public.repayments where id = p_id for update;
  if r.id is null then raise exception 'Payment not found.'; end if;
  select * into l from public.loans where id = r.loan_id for update;
  if exists (select 1 from public.repayment_reversals where repayment_id = p_id) then raise exception 'This payment was already reversed.'; end if;
  if exists (select 1 from public.repayments x where x.loan_id = r.loan_id and x.created_at > r.created_at
             and not exists (select 1 from public.repayment_reversals v where v.repayment_id = x.id)) then
    raise exception 'Reverse the most recent payment on this loan first.'; end if;
  if (select status from public.cycles where id = l.cycle_id) <> 'active' then raise exception 'That cycle is closed; its records can no longer be reversed.'; end if;
  perform public.assert_funds(public.cash_account(r.method), r.amount, 'funds');
  v_j := public.reverse_entry(me.id, r.journal_id, p_reason);
  update public.loan_installments i set paid_penalty = i.paid_penalty - a.penalty, paid_interest = i.paid_interest - a.interest, paid_principal = i.paid_principal - a.principal,
         interest = i.interest + a.waived
    from public.repayment_allocations a where a.repayment_id = p_id and i.loan_id = r.loan_id and i.n = a.n;
  insert into public.repayment_reversals(repayment_id, reversed_by, reason, journal_id) values (p_id, me.id, p_reason, v_j);
  if l.status = 'closed' then update public.loans set status = 'active', closed_at = null where id = l.id; end if;
  perform public.audit_event(me, 'loan.repayment_reverse', jsonb_build_object('id', p_id, 'loan_id', r.loan_id, 'amount', r.amount, 'reason', p_reason));
  return v_j;
end $$;

revoke execute on function public.loan_payoff(uuid, date), public.rpc_loan_payoff_quote(uuid, date), public.rpc_payoff_loan(uuid, text, text, date, text),
  public.rpc_reverse_repayment(uuid, text) from public, anon, authenticated;
grant execute on function public.rpc_loan_payoff_quote(uuid, date), public.rpc_payoff_loan(uuid, text, text, date, text), public.rpc_reverse_repayment(uuid, text) to authenticated;

notify pgrst, 'reload schema';
