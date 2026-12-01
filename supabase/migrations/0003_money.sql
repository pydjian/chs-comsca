-- 0003 money: savings, withdrawals, reversals, loans, repayments, cycles, dividends.
-- One RPC = one transaction. Any exception rolls back journal, balances, audit and domain rows together.

create function public.peso(c bigint) returns text language sql immutable as
$$ select 'PHP ' || to_char(c / 100.0, 'FM999,999,999,990.00') $$;

create function public.active_cycle() returns public.cycles language sql stable security definer set search_path = public, pg_temp as
$$ select * from public.cycles where status = 'active' $$;

create function public.member_savings(p_member uuid) returns bigint language sql stable security definer set search_path = public, pg_temp as
$$ select coalesce(sum(case kind when 'contribution' then amount else -amount end), 0)::bigint
   from public.savings_transactions where member_id = p_member and reversed_at is null $$;

create function public.member_exposure(p_member uuid) returns bigint language sql stable security definer set search_path = public, pg_temp as
$$ select coalesce(sum(case when l.status = 'active'
          then l.principal - coalesce((select sum(i.paid_principal) from public.loan_installments i where i.loan_id = l.id), 0)
          else l.principal end), 0)::bigint
   from public.loans l where l.member_id = p_member and l.status in ('pending','approved','active') $$;

create function public.check_tx_inputs(p_cycle public.cycles, p_date date, p_method text, p_channel text, p_ref text) returns void
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare pol jsonb;
begin
  if p_cycle.id is null then raise exception 'There is no active cycle. An administrator must start one.'; end if;
  if p_date is null or p_date > public.manila_today() then raise exception 'The date cannot be in the future.'; end if;
  if p_date < p_cycle.start_date then raise exception 'The date is before this cycle started (%).', p_cycle.start_date; end if;
  if p_method not in ('cash','digital') then raise exception 'Method must be cash or digital.'; end if;
  if p_method = 'digital' then
    pol := (public.policy_at(p_date)).values;
    if not (pol->'digital_methods') ? coalesce(p_channel,'') then raise exception 'Choose a valid digital channel.'; end if;
    if (pol->>'require_digital_ref')::boolean and length(trim(coalesce(p_ref,''))) = 0 then raise exception 'A reference number is required for digital payments.'; end if;
  end if;
end $$;

/* ------------------------------------------------------------- savings */
create function public.rpc_record_contribution(p_member uuid, p_amount bigint, p_method text, p_channel text, p_reference text,
                                               p_date date, p_note text, p_key text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); c public.cycles := public.active_cycle(); pol jsonb;
        v_id uuid; v_j uuid; m public.members;
begin
  if p_key is null or length(p_key) < 8 then raise exception 'Missing idempotency key.'; end if;
  select id into v_id from public.savings_transactions where idempotency_key = p_key;
  if found then return v_id; end if;
  select * into m from public.members where id = p_member;
  if m.id is null then raise exception 'Member not found.'; end if;
  if m.status <> 'active' then raise exception 'This member is inactive.'; end if;
  perform public.check_tx_inputs(c, p_date, p_method, p_channel, p_reference);
  pol := (public.policy_at(p_date)).values;
  if p_amount is null or p_amount < (pol->>'min_contribution')::bigint then raise exception 'Minimum contribution is %.', public.peso((pol->>'min_contribution')::bigint); end if;
  if p_amount > (pol->>'max_contribution')::bigint then raise exception 'Maximum single contribution is %.', public.peso((pol->>'max_contribution')::bigint); end if;
  v_id := gen_random_uuid();
  v_j := public.post_journal(me.id, p_date, 'Contribution - ' || m.member_no || ' ' || m.name, c.id, 'savings', v_id,
          jsonb_build_array(jsonb_build_object('code', public.cash_account(p_method), 'dr', p_amount), jsonb_build_object('code','2000','cr', p_amount)));
  insert into public.savings_transactions(id, member_id, cycle_id, kind, amount, method, channel, reference, tx_date, note, journal_id, idempotency_key, created_by)
    values (v_id, p_member, c.id, 'contribution', p_amount, p_method, nullif(p_channel,''), nullif(trim(p_reference),''), p_date, nullif(trim(p_note),''), v_j, p_key, me.id);
  perform public.audit_event(me, 'savings.contribution', jsonb_build_object('id', v_id, 'member_id', p_member, 'amount', p_amount, 'method', p_method));
  return v_id;
exception when unique_violation then
  select id into v_id from public.savings_transactions where idempotency_key = p_key;
  if found then return v_id; end if; raise;
end $$;

create function public.rpc_record_withdrawal(p_member uuid, p_amount bigint, p_method text, p_channel text, p_reference text,
                                             p_date date, p_note text, p_key text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); c public.cycles := public.active_cycle();
        v_id uuid; v_j uuid; m public.members;
begin
  if p_key is null or length(p_key) < 8 then raise exception 'Missing idempotency key.'; end if;
  select id into v_id from public.savings_transactions where idempotency_key = p_key;
  if found then return v_id; end if;
  select * into m from public.members where id = p_member for update;
  if m.id is null then raise exception 'Member not found.'; end if;
  perform public.check_tx_inputs(c, p_date, p_method, p_channel, p_reference);
  if p_amount is null or p_amount <= 0 then raise exception 'Amount must be above zero.'; end if;
  if p_amount > public.member_savings(p_member) then raise exception 'Withdrawal exceeds the member''s savings (%).', public.peso(public.member_savings(p_member)); end if;
  if public.member_savings(p_member) - p_amount < public.member_exposure(p_member) / 3 and public.member_exposure(p_member) > 0 then
    raise exception 'Withdrawal would leave too little savings to cover this member''s loan.'; end if;
  perform public.assert_funds(public.cash_account(p_method), p_amount, case p_method when 'cash' then 'cash' else 'digital funds' end);
  v_id := gen_random_uuid();
  v_j := public.post_journal(me.id, p_date, 'Withdrawal - ' || m.member_no || ' ' || m.name, c.id, 'savings', v_id,
          jsonb_build_array(jsonb_build_object('code','2000','dr', p_amount), jsonb_build_object('code', public.cash_account(p_method), 'cr', p_amount)));
  insert into public.savings_transactions(id, member_id, cycle_id, kind, amount, method, channel, reference, tx_date, note, journal_id, idempotency_key, created_by)
    values (v_id, p_member, c.id, 'withdrawal', p_amount, p_method, nullif(p_channel,''), nullif(trim(p_reference),''), p_date, nullif(trim(p_note),''), v_j, p_key, me.id);
  perform public.audit_event(me, 'savings.withdrawal', jsonb_build_object('id', v_id, 'member_id', p_member, 'amount', p_amount, 'method', p_method));
  return v_id;
exception when unique_violation then
  select id into v_id from public.savings_transactions where idempotency_key = p_key;
  if found then return v_id; end if; raise;
end $$;

-- Posts the mirror image of an entry. The original is never touched.
create function public.reverse_entry(p_actor uuid, p_entry uuid, p_reason text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare e public.journal_entries; v_lines jsonb;
begin
  select * into e from public.journal_entries where id = p_entry;
  select jsonb_agg(jsonb_build_object('code', account_code, 'dr', credit, 'cr', debit) order by line_no) into v_lines from public.journal_lines where entry_id = p_entry;
  return public.post_journal(p_actor, public.manila_today(), 'REVERSAL of #' || e.seq || ': ' || p_reason, e.cycle_id, e.ref_type, e.ref_id, v_lines, p_entry);
end $$;

create function public.rpc_reverse_savings(p_id uuid, p_reason text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); s public.savings_transactions; cy public.cycles; v_j uuid;
begin
  if length(trim(coalesce(p_reason,''))) < 5 then raise exception 'Give a clear reason (at least 5 characters).'; end if;
  select * into s from public.savings_transactions where id = p_id for update;
  if s.id is null then raise exception 'Transaction not found.'; end if;
  if s.reversed_at is not null then raise exception 'This transaction was already reversed.'; end if;
  select * into cy from public.cycles where id = s.cycle_id;
  if cy.status <> 'active' then raise exception 'That cycle is closed; its records can no longer be reversed.'; end if;
  perform 1 from public.members where id = s.member_id for update;
  if s.kind = 'contribution' then
    if public.member_savings(s.member_id) < s.amount then raise exception 'Cannot reverse: the member has already withdrawn this money.'; end if;
    perform public.assert_funds(public.cash_account(s.method), s.amount, 'funds');
  end if;
  v_j := public.reverse_entry(me.id, s.journal_id, p_reason);
  update public.savings_transactions set reversed_at = now(), reversed_by = me.id, reversal_reason = p_reason, reversal_journal_id = v_j where id = p_id;
  perform public.audit_event(me, 'savings.reverse', jsonb_build_object('id', p_id, 'amount', s.amount, 'reason', p_reason));
  return v_j;
end $$;

/* --------------------------------------------------------------- loans */
create function public.rpc_request_loan(p_member uuid, p_principal bigint, p_term int, p_purpose text, p_key text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer','member'); c public.cycles := public.active_cycle();
        pe public.policy_versions := public.policy_at(public.manila_today()); v_member uuid; v_id uuid; v_cap bigint; v_term int;
begin
  if p_key is null or length(p_key) < 8 then raise exception 'Missing idempotency key.'; end if;
  select id into v_id from public.loans where idempotency_key = p_key;
  if found then return v_id; end if;
  if c.id is null then raise exception 'There is no active cycle.'; end if;
  v_member := case when me.role = 'member' then me.member_id else p_member end;
  if v_member is null then raise exception 'Choose a member.'; end if;
  if not exists (select 1 from public.members where id = v_member and status = 'active') then raise exception 'Member not found or inactive.'; end if;
  if p_principal is null or p_principal <= 0 then raise exception 'Enter a loan amount.'; end if;
  v_term := coalesce(p_term, (pe.values->>'loan_term_months')::int);
  if v_term < 1 or v_term > (pe.values->>'loan_term_months')::int then raise exception 'Term must be 1 to % months.', pe.values->>'loan_term_months'; end if;
  perform 1 from public.members where id = v_member for update;
  v_cap := floor(public.member_savings(v_member) * (pe.values->>'loan_multiplier')::numeric)::bigint - public.member_exposure(v_member);
  if p_principal > v_cap then raise exception 'Loan exceeds borrowing capacity % (% x savings % less loans outstanding).',
      public.peso(greatest(v_cap,0)), pe.values->>'loan_multiplier', public.peso(public.member_savings(v_member)); end if;
  v_id := gen_random_uuid();
  insert into public.loans(id, member_id, cycle_id, policy_id, principal, term_months, rate_pct, grace_days, penalty_rate_pct, purpose, requested_by, requested_by_member, idempotency_key)
    values (v_id, v_member, c.id, pe.id, p_principal, v_term, (pe.values->>'loan_rate_pct')::numeric, (pe.values->>'grace_days')::int,
            (pe.values->>'penalty_rate_pct')::numeric, nullif(trim(p_purpose),''), me.id, me.role = 'member', p_key);
  perform public.audit_event(me, 'loan.request', jsonb_build_object('loan_id', v_id, 'member_id', v_member, 'principal', p_principal, 'policy_version', pe.version, 'by_member', me.role = 'member'));
  return v_id;
exception when unique_violation then
  select id into v_id from public.loans where idempotency_key = p_key;
  if found then return v_id; end if; raise;
end $$;

create function public.rpc_decide_loan(p_id uuid, p_approve boolean, p_reason text default null) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); l public.loans; pol jsonb;
begin
  select * into l from public.loans where id = p_id for update;
  if l.id is null then raise exception 'Loan not found.'; end if;
  if l.status <> 'pending' then raise exception 'This loan is already %.', l.status; end if;
  pol := (select values from public.policy_versions where id = l.policy_id);
  if p_approve then
    if l.principal >= (pol->>'dual_control_threshold')::bigint and l.requested_by = me.id then
      raise exception 'Dual control: loans of % or more must be approved by someone other than the requester.', public.peso((pol->>'dual_control_threshold')::bigint); end if;
    if public.member_savings(l.member_id) * (pol->>'loan_multiplier')::numeric < l.principal then
      raise exception 'The member''s savings no longer cover this loan.'; end if;
  elsif length(trim(coalesce(p_reason,''))) = 0 then raise exception 'Give a reason for rejecting.'; end if;
  update public.loans set status = case when p_approve then 'approved' else 'rejected' end, decided_by = me.id, decided_at = now(), rejection_reason = case when p_approve then null else p_reason end where id = p_id;
  perform public.audit_event(me, case when p_approve then 'loan.approve' else 'loan.reject' end, jsonb_build_object('loan_id', p_id, 'principal', l.principal, 'reason', p_reason));
end $$;

create function public.rpc_release_loan(p_id uuid, p_method text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); l public.loans; m public.members; v_j uuid; v_today date := public.manila_today();
        n int; bal bigint; pr bigint; it bigint; due date;
begin
  if p_method not in ('cash','digital') then raise exception 'Method must be cash or digital.'; end if;
  select * into l from public.loans where id = p_id for update;
  if l.id is null then raise exception 'Loan not found.'; end if;
  if l.status <> 'approved' then raise exception 'Only approved loans can be released (this one is %).', l.status; end if;
  if (select status from public.cycles where id = l.cycle_id) <> 'active' then raise exception 'This loan''s cycle is closed.'; end if;
  select * into m from public.members where id = l.member_id;
  perform public.assert_funds(public.cash_account(p_method), l.principal, case p_method when 'cash' then 'cash' else 'digital funds' end);
  v_j := public.post_journal(me.id, v_today, 'Loan release - ' || m.member_no || ' ' || m.name, l.cycle_id, 'loan', l.id,
          jsonb_build_array(jsonb_build_object('code','1100','dr', l.principal), jsonb_build_object('code', public.cash_account(p_method), 'cr', l.principal)));
  bal := l.principal;
  for n in 1 .. l.term_months loop            -- equal principal; last instalment absorbs the remainder so principal sums exactly
    pr := case when n = l.term_months then bal else l.principal / l.term_months end;
    it := round(bal * l.rate_pct / 100)::bigint;
    due := (v_today + make_interval(months => n))::date;
    insert into public.loan_installments(loan_id, n, due_date, grace_until, principal, interest) values (l.id, n, due, due + l.grace_days, pr, it);
    bal := bal - pr;
  end loop;
  update public.loans set status = 'active', disbursed_at = v_today, disbursed_by = me.id, disbursement_method = p_method, release_journal_id = v_j where id = p_id;
  perform public.audit_event(me, 'loan.release', jsonb_build_object('loan_id', p_id, 'principal', l.principal, 'method', p_method));
end $$;

-- What is owed on a loan as of a date (read-only helper used by the UI and by repayment allocation).
create function public.loan_due(p_loan uuid, p_date date) returns table(n int, due_date date, penalty bigint, interest bigint, principal bigint)
language sql stable security definer set search_path = public, pg_temp as $$
  select i.n, i.due_date,
    case when p_date > i.grace_until and ((i.principal + i.interest - i.paid_principal - i.paid_interest) > 0 or i.paid_penalty > 0)
         then greatest(round((i.principal + i.interest) * l.penalty_rate_pct / 100)::bigint - i.paid_penalty, 0) else 0 end,
    i.interest - i.paid_interest, i.principal - i.paid_principal
  from public.loan_installments i join public.loans l on l.id = i.loan_id where i.loan_id = p_loan order by i.n $$;

create function public.rpc_record_repayment(p_loan uuid, p_amount bigint, p_method text, p_reference text, p_date date, p_key text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); l public.loans; m public.members; v_id uuid; v_j uuid;
        d record; rem bigint; tp bigint := 0; ti bigint := 0; tn bigint := 0; a bigint; b bigint; c bigint; pol jsonb; v_owed bigint;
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
  end loop;
  for d in select * from public.loan_due(p_loan, p_date) loop      -- 2) then interest and principal, oldest instalment first
    exit when rem = 0;
    b := least(rem, d.interest);  rem := rem - b;
    c := least(rem, d.principal); rem := rem - c;
    if b + c > 0 then update public.loan_installments set paid_interest = paid_interest + b, paid_principal = paid_principal + c where loan_id = p_loan and n = d.n; end if;
    ti := ti + b; tp := tp + c;
  end loop;
  v_id := gen_random_uuid();
  v_j := public.post_journal(me.id, p_date, 'Loan payment - ' || m.member_no || ' ' || m.name, l.cycle_id, 'repayment', v_id,
          jsonb_build_array(jsonb_build_object('code', public.cash_account(p_method), 'dr', p_amount), jsonb_build_object('code','1100','cr', tp),
                            jsonb_build_object('code','4000','cr', ti), jsonb_build_object('code','4200','cr', tn)));
  insert into public.repayments(id, loan_id, member_id, amount, principal_paid, interest_paid, penalty_paid, method, reference, pay_date, journal_id, idempotency_key, created_by)
    values (v_id, p_loan, l.member_id, p_amount, tp, ti, tn, p_method, nullif(trim(p_reference),''), p_date, v_j, p_key, me.id);
  if not exists (select 1 from public.loan_installments where loan_id = p_loan and (paid_principal < principal or paid_interest < interest)) then
    update public.loans set status = 'closed', closed_at = p_date where id = p_loan;
  end if;
  perform public.audit_event(me, 'loan.repayment', jsonb_build_object('id', v_id, 'loan_id', p_loan, 'amount', p_amount, 'principal', tp, 'interest', ti, 'penalty', tn));
  return v_id;
exception when unique_violation then
  select id into v_id from public.repayments where idempotency_key = p_key;
  if found then return v_id; end if; raise;
end $$;

/* ------------------------------------------------------ cycle + dividends */
create function public.rpc_start_cycle(p_name text, p_start date, p_months int) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin'); v_id uuid;
begin
  if exists (select 1 from public.cycles where status = 'active') then raise exception 'A cycle is already active. Close it first.'; end if;
  if length(trim(coalesce(p_name,''))) = 0 then raise exception 'Name the cycle.'; end if;
  insert into public.cycles(name, start_date, end_date, months, created_by) values (trim(p_name), p_start, (p_start + make_interval(months => p_months))::date, p_months, me.id) returning id into v_id;
  perform public.audit_event(me, 'cycle.start', jsonb_build_object('cycle_id', v_id, 'name', p_name));
  return v_id;
end $$;

-- Closes the books for the cycle: moves net income to Retained Earnings, then sets aside the share-out pool and
-- splits it exactly (largest remainder) in proportion to each member's time-weighted savings.
create function public.rpc_close_cycle(p_cycle uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin'); c public.cycles; pol jsonb; v_inc bigint; v_exp bigint; v_net bigint; v_pool bigint := 0;
        v_lines jsonb := '[]'; r record; v_total numeric; v_days int; v_sum bigint; v_count int := 0;
begin
  select * into c from public.cycles where id = p_cycle for update;
  if c.id is null then raise exception 'Cycle not found.'; end if;
  if c.status <> 'active' then raise exception 'This cycle is already closed.'; end if;
  if public.manila_today() < c.end_date then raise exception 'The cycle ends on %. It cannot be closed earlier.', c.end_date; end if;
  if exists (select 1 from public.loans where status in ('pending','approved','active')) then
    raise exception 'Settle or reject every open loan before closing the cycle.'; end if;
  pol := (public.policy_at(public.manila_today())).values;
  perform 1 from public.chain_heads where name = 'journal' for update;

  -- net income for this cycle from its (non-closing) journal lines
  for r in
    select a.code, a.type, sum(l.credit - l.debit)::bigint as bal
    from public.journal_lines l join public.journal_entries e on e.id = l.entry_id join public.accounts a on a.code = l.account_code
    where e.cycle_id = c.id and a.type in ('income','expense') group by a.code, a.type having sum(l.credit - l.debit) <> 0
  loop
    v_lines := v_lines || case when r.bal > 0 then jsonb_build_object('code', r.code, 'dr', r.bal) else jsonb_build_object('code', r.code, 'cr', -r.bal) end;
    v_net := coalesce(v_net, 0) + r.bal;
  end loop;
  v_net := coalesce(v_net, 0);
  if v_net > 0 then v_lines := v_lines || jsonb_build_object('code','3000','cr', v_net);
  elsif v_net < 0 then v_lines := v_lines || jsonb_build_object('code','3000','dr', -v_net); end if;
  if jsonb_array_length(v_lines) >= 2 then
    perform public.post_journal(me.id, public.manila_today(), 'Close cycle ' || c.name || ': net income to retained earnings', c.id, 'cycle_close', c.id, v_lines);
  end if;

  if v_net > 0 then v_pool := floor(v_net * (pol->>'payout_pct')::numeric / 100)::bigint; end if;
  v_days := (c.end_date - c.start_date) + 1;
  create temp table _w on commit drop as
    select member_id, sum((case kind when 'contribution' then amount else -amount end)::numeric * ((c.end_date - greatest(tx_date, c.start_date)) + 1)) as wt
    from public.savings_transactions where reversed_at is null and tx_date <= c.end_date group by member_id;
  delete from _w where wt <= 0;
  select coalesce(sum(wt), 0) into v_total from _w;

  if v_pool > 0 and v_total > 0 then
    create temp table _alloc on commit drop as
      select member_id, wt, trunc(v_pool * wt / v_total)::bigint as base, (v_pool * wt) - trunc(v_pool * wt / v_total) * v_total as frac from _w;
    select v_pool - sum(base) into v_sum from _alloc;      -- leftover centavos, handed out one each by largest remainder
    insert into public.dividends(cycle_id, member_id, avg_balance, rate, share)
      select c.id, member_id, round(wt / v_days)::bigint, round(v_pool * v_days / v_total, 10),
             base + case when row_number() over (order by frac desc, member_id) <= v_sum then 1 else 0 end
      from _alloc;
    delete from public.dividends where cycle_id = c.id and share <= 0;
    select count(*), coalesce(sum(share), 0) into v_count, v_sum from public.dividends where cycle_id = c.id;
    if v_sum <> v_pool then raise exception 'Share-out does not add up (% vs %). Close aborted.', v_sum, v_pool; end if;
    perform public.post_journal(me.id, public.manila_today(), 'Share-out set aside for ' || c.name, c.id, 'dividend_declare', c.id,
            jsonb_build_array(jsonb_build_object('code','3000','dr', v_pool), jsonb_build_object('code','2100','cr', v_pool)));
  else v_pool := 0; end if;

  update public.cycles set status = 'closed', closed_at = now(), closed_by = me.id, net_income = v_net, dividend_pool = v_pool where id = c.id;
  perform public.audit_event(me, 'cycle.close', jsonb_build_object('cycle_id', c.id, 'net_income', v_net, 'pool', v_pool, 'recipients', v_count));
  return jsonb_build_object('net_income', v_net, 'pool', v_pool, 'recipients', v_count);
end $$;

create function public.rpc_pay_dividend(p_id uuid, p_method text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); d public.dividends; m public.members; v_j uuid;
begin
  if p_method not in ('cash','digital') then raise exception 'Method must be cash or digital.'; end if;
  select * into d from public.dividends where id = p_id for update;
  if d.id is null then raise exception 'Dividend not found.'; end if;
  if d.paid_at is not null then raise exception 'Already paid.'; end if;
  select * into m from public.members where id = d.member_id;
  perform public.assert_funds(public.cash_account(p_method), d.share, case p_method when 'cash' then 'cash' else 'digital funds' end);
  v_j := public.post_journal(me.id, public.manila_today(), 'Dividend payout - ' || m.member_no || ' ' || m.name, d.cycle_id, 'dividend_pay', d.id,
          jsonb_build_array(jsonb_build_object('code','2100','dr', d.share), jsonb_build_object('code', public.cash_account(p_method), 'cr', d.share)));
  update public.dividends set paid_at = now(), paid_by = me.id, paid_method = p_method, paid_journal_id = v_j where id = p_id;
  perform public.audit_event(me, 'dividend.pay', jsonb_build_object('id', p_id, 'member_id', d.member_id, 'amount', d.share));
end $$;

-- Operating expense (needed so the books can show real net income).
create function public.rpc_record_expense(p_amount bigint, p_method text, p_memo text, p_date date, p_key text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); c public.cycles := public.active_cycle(); v_j uuid; pol jsonb;
begin
  if p_key is null or length(p_key) < 8 then raise exception 'Missing idempotency key.'; end if;
  select id into v_j from public.journal_entries where ref_type = 'expense' and ref_id = uuid_generate_from_key(p_key);
  if found then return v_j; end if;
  perform public.check_tx_inputs(c, p_date, p_method, (select (values->'digital_methods'->>0) from public.policy_at(p_date)), coalesce(p_key,'x'));
  if p_amount is null or p_amount <= 0 then raise exception 'Amount must be above zero.'; end if;
  if length(trim(coalesce(p_memo,''))) < 3 then raise exception 'Describe the expense.'; end if;
  pol := (public.policy_at(p_date)).values;
  if p_amount >= (pol->>'dual_control_threshold')::bigint then raise exception 'Expenses of % or more need a second approver (not yet supported online).', public.peso((pol->>'dual_control_threshold')::bigint); end if;
  perform public.assert_funds(public.cash_account(p_method), p_amount, 'funds');
  v_j := public.post_journal(me.id, p_date, 'Expense: ' || trim(p_memo), c.id, 'expense', uuid_generate_from_key(p_key),
          jsonb_build_array(jsonb_build_object('code','5000','dr', p_amount), jsonb_build_object('code', public.cash_account(p_method), 'cr', p_amount)));
  perform public.audit_event(me, 'expense.record', jsonb_build_object('journal_id', v_j, 'amount', p_amount, 'memo', p_memo));
  return v_j;
end $$;

create function public.uuid_generate_from_key(k text) returns uuid language sql immutable as
$$ select encode(substring(sha256(convert_to(k, 'UTF8')) from 1 for 16), 'hex')::uuid $$;
