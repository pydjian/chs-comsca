-- 0005: reverse a loan repayment, and expenses with a second-approver step.

create table public.repayment_allocations (
  repayment_id uuid not null references public.repayments(id),
  n int not null, penalty bigint not null, interest bigint not null, principal bigint not null,
  primary key (repayment_id, n)
);
create table public.repayment_reversals (
  repayment_id uuid primary key references public.repayments(id),
  reversed_by uuid not null references public.profiles(id), reversed_at timestamptz not null default now(),
  reason text not null, journal_id uuid not null references public.journal_entries(id)
);
create trigger repayment_alloc_immutable before update or delete on public.repayment_allocations for each row execute function public.forbid_change();
create trigger repayment_rev_immutable   before update or delete on public.repayment_reversals   for each row execute function public.forbid_change();

create table public.expenses (
  id uuid primary key default gen_random_uuid(),
  amount bigint not null check (amount > 0),
  method text not null check (method in ('cash','digital')),
  memo text not null check (length(trim(memo)) >= 3),
  exp_date date not null,
  cycle_id uuid not null references public.cycles(id),
  status text not null default 'pending' check (status in ('pending','posted','rejected','reversed')),
  requested_by uuid not null references public.profiles(id), requested_at timestamptz not null default now(),
  decided_by uuid references public.profiles(id), decided_at timestamptz, decision_note text,
  journal_id uuid references public.journal_entries(id),
  reversal_journal_id uuid references public.journal_entries(id), reversed_by uuid references public.profiles(id),
  reversed_at timestamptz, reversal_reason text,
  idempotency_key text not null unique
);
create trigger expenses_no_delete before delete on public.expenses for each row execute function public.forbid_delete();

create or replace function public.rpc_record_repayment(p_loan uuid, p_amount bigint, p_method text, p_reference text, p_date date, p_key text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); l public.loans; m public.members; v_id uuid; v_j uuid;
        d record; rem bigint; tp bigint := 0; ti bigint := 0; tn bigint := 0; a bigint; b bigint; c bigint; pol jsonb; v_owed bigint; v_alloc jsonb := '[]';
begin
  if p_key is null or length(p_key) < 8 then raise exception 'Missing idempotency key.'; end if;
  select id into v_id from public.repayments where idempotency_key = p_key;
  if found then return v_id; end if;
  select * into l from public.loans where id = p_loan for update;
  if l.id is null then raise exception 'Loan not found.'; end if;
  if l.status <> 'active' then raise exception 'This loan is % and cannot take payments.', l.status; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'Amount must be above zero.'; end if;
  if p_method not in ('cash','digital') then raise exception 'Method must be cash or digital.'; end if;
  if p_date is null or p_date > public.manila_today() or p_date < l.disbursed_at then raise exception 'Payment date must be between the release date and today.'; end if;
  pol := (public.policy_at(p_date)).values;
  if p_method = 'digital' and (pol->>'require_digital_ref')::boolean and length(trim(coalesce(p_reference,''))) = 0 then raise exception 'A reference number is required for digital payments.'; end if;
  select * into m from public.members where id = l.member_id;
  select coalesce(sum(penalty + interest + principal), 0) into v_owed from public.loan_due(p_loan, p_date);
  if p_amount > v_owed then raise exception 'Payment of % is more than the % owed. Overpayments are not accepted.', public.peso(p_amount), public.peso(v_owed); end if;
  rem := p_amount;
  for d in select * from public.loan_due(p_loan, p_date) loop      -- 1) every penalty currently due, oldest first
    exit when rem = 0;
    a := least(rem, d.penalty); rem := rem - a;
    if a > 0 then update public.loan_installments set paid_penalty = paid_penalty + a where loan_id = p_loan and n = d.n; end if;
    tn := tn + a;
    if a > 0 then v_alloc := v_alloc || jsonb_build_object('n', d.n, 'pen', a, 'int', 0, 'prin', 0); end if;
  end loop;
  for d in select * from public.loan_due(p_loan, p_date) loop      -- 2) then interest and principal, oldest instalment first
    exit when rem = 0;
    b := least(rem, d.interest);  rem := rem - b;
    c := least(rem, d.principal); rem := rem - c;
    if b + c > 0 then update public.loan_installments set paid_interest = paid_interest + b, paid_principal = paid_principal + c where loan_id = p_loan and n = d.n; end if;
    ti := ti + b; tp := tp + c;
    if b + c > 0 then v_alloc := v_alloc || jsonb_build_object('n', d.n, 'pen', 0, 'int', b, 'prin', c); end if;
  end loop;
  v_id := gen_random_uuid();
  v_j := public.post_journal(me.id, p_date, 'Loan payment - ' || m.member_no || ' ' || m.name, l.cycle_id, 'repayment', v_id,
          jsonb_build_array(jsonb_build_object('code', public.cash_account(p_method), 'dr', p_amount), jsonb_build_object('code','1100','cr', tp),
                            jsonb_build_object('code','4000','cr', ti), jsonb_build_object('code','4200','cr', tn)));
  insert into public.repayments(id, loan_id, member_id, amount, principal_paid, interest_paid, penalty_paid, method, reference, pay_date, journal_id, idempotency_key, created_by)
    values (v_id, p_loan, l.member_id, p_amount, tp, ti, tn, p_method, nullif(trim(p_reference),''), p_date, v_j, p_key, me.id);
  insert into public.repayment_allocations(repayment_id, n, penalty, interest, principal)
    select v_id, (e->>'n')::int, sum((e->>'pen')::bigint), sum((e->>'int')::bigint), sum((e->>'prin')::bigint) from jsonb_array_elements(v_alloc) e group by 1, 2;
  if not exists (select 1 from public.loan_installments where loan_id = p_loan and (paid_principal < principal or paid_interest < interest)) then
    update public.loans set status = 'closed', closed_at = p_date where id = p_loan;
  end if;
  perform public.audit_event(me, 'loan.repayment', jsonb_build_object('id', v_id, 'loan_id', p_loan, 'amount', p_amount, 'principal', tp, 'interest', ti, 'penalty', tn));
  return v_id;
exception when unique_violation then
  select id into v_id from public.repayments where idempotency_key = p_key;
  if found then return v_id; end if; raise;
end $$;

create function public.rpc_reverse_repayment(p_id uuid, p_reason text) returns uuid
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
  update public.loan_installments i set paid_penalty = i.paid_penalty - a.penalty, paid_interest = i.paid_interest - a.interest, paid_principal = i.paid_principal - a.principal
    from public.repayment_allocations a where a.repayment_id = p_id and i.loan_id = r.loan_id and i.n = a.n;
  insert into public.repayment_reversals(repayment_id, reversed_by, reason, journal_id) values (p_id, me.id, p_reason, v_j);
  if l.status = 'closed' then update public.loans set status = 'active', closed_at = null where id = l.id; end if;
  perform public.audit_event(me, 'loan.repayment_reverse', jsonb_build_object('id', p_id, 'loan_id', r.loan_id, 'amount', r.amount, 'reason', p_reason));
  return v_j;
end $$;

/* ---------------------------------------------------------------- expenses */
create or replace function public.post_expense(p_actor public.profiles, e public.expenses) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_j uuid;
begin
  perform public.assert_funds(public.cash_account(e.method), e.amount, 'funds');
  v_j := public.post_journal(p_actor.id, e.exp_date, 'Expense: ' || trim(e.memo), e.cycle_id, 'expense', e.id,
          jsonb_build_array(jsonb_build_object('code','5000','dr', e.amount), jsonb_build_object('code', public.cash_account(e.method), 'cr', e.amount)));
  return v_j;
end $$;

drop function if exists public.rpc_record_expense(bigint, text, text, date, text);
create function public.rpc_record_expense(p_amount bigint, p_method text, p_memo text, p_date date, p_key text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); c public.cycles := public.active_cycle(); v_id uuid; e public.expenses; pol jsonb; v_j uuid;
begin
  if p_key is null or length(p_key) < 8 then raise exception 'Missing idempotency key.'; end if;
  select id into v_id from public.expenses where idempotency_key = p_key;
  if found then return v_id; end if;
  perform public.check_tx_inputs(c, p_date, p_method, (select (values->'digital_methods'->>0) from public.policy_at(p_date)), 'n/a');
  if p_amount is null or p_amount <= 0 then raise exception 'Amount must be above zero.'; end if;
  if length(trim(coalesce(p_memo,''))) < 3 then raise exception 'Describe the expense.'; end if;
  pol := (public.policy_at(p_date)).values;
  insert into public.expenses(amount, method, memo, exp_date, cycle_id, requested_by, idempotency_key)
    values (p_amount, p_method, trim(p_memo), p_date, c.id, me.id, p_key) returning * into e;
  if p_amount < (pol->>'dual_control_threshold')::bigint then
    v_j := public.post_expense(me, e);
    update public.expenses set status = 'posted', decided_by = me.id, decided_at = now(), journal_id = v_j where id = e.id;
    perform public.audit_event(me, 'expense.record', jsonb_build_object('id', e.id, 'amount', p_amount, 'memo', trim(p_memo)));
  else
    perform public.audit_event(me, 'expense.request', jsonb_build_object('id', e.id, 'amount', p_amount, 'memo', trim(p_memo)));
  end if;
  return e.id;
exception when unique_violation then
  select id into v_id from public.expenses where idempotency_key = p_key;
  if found then return v_id; end if; raise;
end $$;

create function public.rpc_decide_expense(p_id uuid, p_approve boolean, p_note text default null) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); e public.expenses; v_j uuid;
begin
  select * into e from public.expenses where id = p_id for update;
  if e.id is null then raise exception 'Expense not found.'; end if;
  if e.status <> 'pending' then raise exception 'This expense is already %.', e.status; end if;
  if e.requested_by = me.id then raise exception 'Dual control: a different person must approve this expense.'; end if;
  if p_approve then
    if (select status from public.cycles where id = e.cycle_id) <> 'active' then raise exception 'That cycle is closed.'; end if;
    v_j := public.post_expense(me, e);
    update public.expenses set status = 'posted', decided_by = me.id, decided_at = now(), journal_id = v_j where id = p_id;
  else
    if length(trim(coalesce(p_note,''))) = 0 then raise exception 'Give a reason for rejecting.'; end if;
    update public.expenses set status = 'rejected', decided_by = me.id, decided_at = now(), decision_note = p_note where id = p_id;
  end if;
  perform public.audit_event(me, case when p_approve then 'expense.approve' else 'expense.reject' end, jsonb_build_object('id', p_id, 'amount', e.amount, 'reason', p_note));
end $$;

create function public.rpc_reverse_expense(p_id uuid, p_reason text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); e public.expenses; v_j uuid;
begin
  if length(trim(coalesce(p_reason,''))) < 5 then raise exception 'Give a clear reason (at least 5 characters).'; end if;
  select * into e from public.expenses where id = p_id for update;
  if e.id is null then raise exception 'Expense not found.'; end if;
  if e.status <> 'posted' then raise exception 'Only a posted expense can be reversed (this one is %).', e.status; end if;
  if (select status from public.cycles where id = e.cycle_id) <> 'active' then raise exception 'That cycle is closed; its records can no longer be reversed.'; end if;
  v_j := public.reverse_entry(me.id, e.journal_id, p_reason);
  update public.expenses set status = 'reversed', reversed_by = me.id, reversed_at = now(), reversal_reason = p_reason, reversal_journal_id = v_j where id = p_id;
  perform public.audit_event(me, 'expense.reverse', jsonb_build_object('id', p_id, 'amount', e.amount, 'reason', p_reason));
  return v_j;
end $$;

/* ------------------------------------------------------- RLS + grants */
alter table public.repayment_allocations enable row level security;
alter table public.repayment_reversals enable row level security;
alter table public.expenses enable row level security;
revoke all on public.repayment_allocations, public.repayment_reversals, public.expenses from anon, authenticated, public;
grant select on public.repayment_reversals, public.expenses to authenticated;
create policy rev_read on public.repayment_reversals for select to authenticated
  using (public.is_staff() or exists (select 1 from public.repayments r where r.id = repayment_id and r.member_id = public.app_member_id()));
create policy expenses_read on public.expenses for select to authenticated using (public.is_staff());

revoke execute on function public.post_expense(public.profiles, public.expenses), public.rpc_reverse_repayment(uuid, text), public.rpc_decide_expense(uuid, boolean, text),
  public.rpc_reverse_expense(uuid, text), public.rpc_record_expense(bigint, text, text, date, text) from public, anon;
grant execute on function public.rpc_reverse_repayment(uuid, text), public.rpc_decide_expense(uuid, boolean, text),
  public.rpc_reverse_expense(uuid, text), public.rpc_record_expense(bigint, text, text, date, text) to authenticated;
