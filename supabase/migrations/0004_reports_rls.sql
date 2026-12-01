-- 0004 reports, integrity verification, row-level security and grants.

/* ------------------------------------------------------------- reports */
create function public.rpc_verify_integrity() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare e record; a record; prev text := 'GENESIS'; v_text text; errs jsonb := '[]'; n_j int := 0; n_a int := 0; exp_seq bigint := 0; b record;
begin
  perform public.require_role('admin','treasurer','auditor');
  for e in select * from public.journal_entries order by seq loop
    n_j := n_j + 1; exp_seq := exp_seq + 1;
    select string_agg(account_code || ':' || debit || ':' || credit, ';' order by line_no) into v_text from public.journal_lines where entry_id = e.id;
    if e.seq <> exp_seq then errs := errs || jsonb_build_object('where','journal','seq',e.seq,'problem','sequence gap'); exp_seq := e.seq; end if;
    if e.prev_hash <> prev then errs := errs || jsonb_build_object('where','journal','seq',e.seq,'problem','chain link broken'); end if;
    if e.hash <> public.chain_hash(e.prev_hash, public.entry_payload(e.seq, e.id, e.entry_date, e.memo, e.cycle_id, e.ref_type, e.ref_id, e.reverses_id, e.created_by, v_text)) then
      errs := errs || jsonb_build_object('where','journal','seq',e.seq,'problem','entry content does not match its hash'); end if;
    prev := e.hash;
  end loop;
  prev := 'GENESIS'; exp_seq := 0;
  for a in select * from public.audit_log order by seq loop
    n_a := n_a + 1; exp_seq := exp_seq + 1;
    if a.seq <> exp_seq then errs := errs || jsonb_build_object('where','audit','seq',a.seq,'problem','sequence gap'); exp_seq := a.seq; end if;
    if a.prev_hash <> prev then errs := errs || jsonb_build_object('where','audit','seq',a.seq,'problem','chain link broken'); end if;
    if a.hash <> public.chain_hash(a.prev_hash, public.audit_payload(a.seq, a.at, a.actor_id, a.action, a.detail)) then
      errs := errs || jsonb_build_object('where','audit','seq',a.seq,'problem','record does not match its hash'); end if;
    prev := a.hash;
  end loop;
  for b in select ab.code, ab.debit_total, ab.credit_total, coalesce(sum(l.debit),0) d, coalesce(sum(l.credit),0) c
           from public.account_balances ab left join public.journal_lines l on l.account_code = ab.code group by ab.code, ab.debit_total, ab.credit_total loop
    if b.d <> b.debit_total or b.c <> b.credit_total then errs := errs || jsonb_build_object('where','balances','account',b.code,'problem','running total differs from journal'); end if;
  end loop;
  if (select coalesce(sum(debit_total),0) <> coalesce(sum(credit_total),0) from public.account_balances) then errs := errs || jsonb_build_object('where','balances','problem','ledger is out of balance'); end if;
  if exists (select 1 from public.chain_heads h where h.name = 'journal' and (h.last_seq <> n_j or h.last_hash <> coalesce((select hash from public.journal_entries order by seq desc limit 1),'GENESIS'))) then
    errs := errs || jsonb_build_object('where','journal','problem','chain head mismatch (records removed?)'); end if;
  if exists (select 1 from public.chain_heads h where h.name = 'audit' and (h.last_seq <> n_a or h.last_hash <> coalesce((select hash from public.audit_log order by seq desc limit 1),'GENESIS'))) then
    errs := errs || jsonb_build_object('where','audit','problem','chain head mismatch (records removed?)'); end if;
  -- subsidiary ledgers must agree with the general ledger
  if (select coalesce(sum(case kind when 'contribution' then amount else -amount end),0) from public.savings_transactions where reversed_at is null)
     <> (select credit_total - debit_total from public.account_balances where code = '2000') then
    errs := errs || jsonb_build_object('where','subledger','problem','member savings do not equal the Member Savings account'); end if;
  if (select coalesce(sum(i.principal - i.paid_principal),0) from public.loan_installments i join public.loans l on l.id = i.loan_id where l.status = 'active')
     <> (select debit_total - credit_total from public.account_balances where code = '1100') then
    errs := errs || jsonb_build_object('where','subledger','problem','loan balances do not equal Loans Receivable'); end if;
  if (select coalesce(sum(share),0) from public.dividends where paid_at is null) <> (select credit_total - debit_total from public.account_balances where code = '2100') then
    errs := errs || jsonb_build_object('where','subledger','problem','unpaid dividends do not equal Dividends Payable'); end if;
  return jsonb_build_object('ok', jsonb_array_length(errs) = 0, 'journal_entries', n_j, 'audit_events', n_a, 'errors', errs, 'checked_at', now());
end $$;

create function public.rpc_trial_balance() returns table(code text, name text, type text, debit bigint, credit bigint)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform public.require_role('admin','treasurer','auditor');
  return query select a.code, a.name, a.type, b.debit_total, b.credit_total from public.accounts a join public.account_balances b using (code) order by a.code;
end $$;

create function public.rpc_member_summaries() returns table(member_id uuid, savings bigint, exposure bigint)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform public.require_role('admin','treasurer','auditor');
  return query select m.id, public.member_savings(m.id), public.member_exposure(m.id) from public.members m;
end $$;

create function public.rpc_my_summary() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('member'); pol jsonb := (public.policy_at(public.manila_today())).values; s bigint;
begin
  s := public.member_savings(me.member_id);
  return jsonb_build_object('savings', s, 'exposure', public.member_exposure(me.member_id),
    'capacity', greatest(floor(s * (pol->>'loan_multiplier')::numeric)::bigint - public.member_exposure(me.member_id), 0));
end $$;

create function public.rpc_loan_schedule(p_loan uuid) returns table(n int, due_date date, penalty bigint, interest bigint, principal bigint)
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer','auditor','member');
begin
  if me.role = 'member' and not exists (select 1 from public.loans where id = p_loan and member_id = me.member_id) then raise exception 'Loan not found.' using errcode = '42501'; end if;
  return query select * from public.loan_due(p_loan, public.manila_today());
end $$;

/* --------------------------------------------------------- RLS + grants */
-- Clients never write tables. Reads are limited by role; every write goes through an rpc_* function.
do $$ declare t text; begin
  for t in select unnest(array['members','profiles','policy_versions','cycles','accounts','chain_heads','account_balances','journal_entries','journal_lines',
                               'audit_log','savings_transactions','loans','loan_installments','repayments','dividends']) loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated, public', t);
  end loop;
end $$;

grant select on public.members, public.profiles, public.policy_versions, public.cycles, public.accounts, public.account_balances,
  public.journal_entries, public.journal_lines, public.audit_log, public.savings_transactions, public.loans, public.loan_installments,
  public.repayments, public.dividends to authenticated;

create policy members_read   on public.members for select to authenticated using (public.is_staff() or id = public.app_member_id());
create policy profiles_read  on public.profiles for select to authenticated using (public.is_staff() or id = auth.uid());
create policy policy_read    on public.policy_versions for select to authenticated using (public.is_staff());
create policy cycles_read    on public.cycles for select to authenticated using (public.app_role() is not null);
create policy accounts_read  on public.accounts for select to authenticated using (public.app_role() is not null);
create policy balances_read  on public.account_balances for select to authenticated using (public.is_staff());
create policy journal_read   on public.journal_entries for select to authenticated using (public.is_staff());
create policy jlines_read    on public.journal_lines for select to authenticated using (public.is_staff());
create policy audit_read     on public.audit_log for select to authenticated using (public.app_role() in ('admin','auditor'));
create policy savings_read   on public.savings_transactions for select to authenticated using (public.is_staff() or member_id = public.app_member_id());
create policy loans_read     on public.loans for select to authenticated using (public.is_staff() or member_id = public.app_member_id());
create policy inst_read      on public.loan_installments for select to authenticated using (public.is_staff() or exists (select 1 from public.loans l where l.id = loan_id and l.member_id = public.app_member_id()));
create policy repay_read     on public.repayments for select to authenticated using (public.is_staff() or member_id = public.app_member_id());
create policy dividends_read on public.dividends for select to authenticated using (public.is_staff() or member_id = public.app_member_id());

-- Functions: nothing is callable by default. Open only the public API.
revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on function public.app_role(), public.app_member_id(), public.is_staff(), public.manila_today() to authenticated;
grant execute on function
  public.rpc_public_policy(), public.rpc_propose_policy(jsonb, date, text), public.rpc_decide_policy(uuid, boolean, text),
  public.rpc_bootstrap_admin(text, text, text, text, date, int, jsonb), public.rpc_set_user_status(uuid, text),
  public.rpc_next_member_no(), public.rpc_create_member(text, text, text, text, date), public.rpc_update_member(uuid, text, text, text),
  public.rpc_set_member_status(uuid, text),
  public.rpc_record_contribution(uuid, bigint, text, text, text, date, text, text), public.rpc_record_withdrawal(uuid, bigint, text, text, text, date, text, text),
  public.rpc_reverse_savings(uuid, text), public.rpc_request_loan(uuid, bigint, int, text, text), public.rpc_decide_loan(uuid, boolean, text),
  public.rpc_release_loan(uuid, text), public.rpc_record_repayment(uuid, bigint, text, text, date, text),
  public.rpc_start_cycle(text, date, int), public.rpc_close_cycle(uuid), public.rpc_pay_dividend(uuid, text),
  public.rpc_record_expense(bigint, text, text, date, text),
  public.rpc_verify_integrity(), public.rpc_trial_balance(), public.rpc_member_summaries(), public.rpc_my_summary(), public.rpc_loan_schedule(uuid)
  to authenticated;
grant execute on function public.rpc_is_setup() to anon, authenticated;
-- internal_create_profile is for the service role (Edge Function) only.
grant execute on function public.internal_create_profile(uuid, text, text, text, uuid, uuid), public.internal_audit(uuid, text, jsonb) to service_role;
