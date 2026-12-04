-- 0021 Loan extension (restructuring). Run AFTER 0020.
-- A member who cannot keep up with a loan can ask the council to stretch what is left over a longer period. An administrator or the
-- treasurer approves it (a second person for large balances, like any large loan decision), and the unpaid part of the schedule is
-- replaced. What is paid so far is never touched, and nothing is posted to the books: income is only recorded when money is paid.
--  * Instalment rows are never deleted: replaced ones are closed at what was already paid (and flagged 'restructured'); new rows follow them.
--  * Only the part still owing is rescheduled: the remaining principal, plus interest on instalments that have already fallen due.
--    Interest on instalments not yet due is dropped and re-calculated on the new schedule at the loan's own rate and method.
--  * Penalties that are owing on the replaced instalments are WAIVED, and approval requires ticking that box, so it is a conscious decision.
--  * The old and new schedules are kept in the request record, and every step is in the audit trail.
--  * Anyone can see the new schedule beforehand through rpc_preview_loan_change(); the figures shown are exactly what will be applied.

alter table public.loan_installments add column if not exists restructured boolean not null default false;
alter table public.loans add column if not exists restructure_count int not null default 0;

-- Late penalties are not charged on instalments that were closed out by a restructure.
create or replace function public.loan_due(p_loan uuid, p_date date) returns table(n int, due_date date, penalty bigint, interest bigint, principal bigint)
language sql stable security definer set search_path = public, pg_temp as $$
  select i.n, i.due_date,
    case when not i.restructured and p_date > i.grace_until and ((i.principal + i.interest - i.paid_principal - i.paid_interest) > 0 or i.paid_penalty > 0)
         then greatest(round((i.principal + i.interest) * l.penalty_rate_pct / 100)::bigint - i.paid_penalty, 0) else 0 end,
    i.interest - i.paid_interest, i.principal - i.paid_principal
  from public.loan_installments i join public.loans l on l.id = i.loan_id where i.loan_id = p_loan order by i.n $$;

create table public.loan_changes (
  id                  uuid primary key default gen_random_uuid(),
  loan_id             uuid not null references public.loans(id),
  kind                text not null default 'extension' check (kind = 'extension'),
  new_term            int  not null check (new_term between 1 and 60),
  reason              text not null,
  requested_by        uuid not null references public.profiles(id),
  requested_by_member boolean not null default false,
  requested_at        timestamptz not null default now(),
  status              text not null default 'pending' check (status in ('pending','approved','rejected','cancelled')),
  decided_by          uuid references public.profiles(id),
  decided_at          timestamptz,
  decision_note       text,
  first_due           date,
  remaining_principal bigint,
  carried_interest    bigint,
  penalties_waived    bigint,
  before_schedule     jsonb,
  after_schedule      jsonb
);
create unique index loan_changes_one_pending on public.loan_changes(loan_id) where status = 'pending';
alter table public.loan_changes enable row level security;
revoke all on public.loan_changes from anon, authenticated, public;
grant select on public.loan_changes to authenticated;
create policy loan_changes_read on public.loan_changes for select to authenticated using (
  public.app_role() in ('admin','treasurer','auditor') or exists (select 1 from public.loans l where l.id = loan_id and l.member_id = public.app_member_id()));

-- The one calculator behind both the preview and the approval.
create function public.restructure_calc(p_loan uuid, p_term int, p_first_due date) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare l public.loans; v_today date := public.manila_today(); v_first date := coalesce(p_first_due, (v_today + interval '1 month')::date);
        rem bigint; carried bigint; pen bigint; kept_max int; k int; bal bigint; pr bigint; it bigint; tot_int bigint; alloc bigint := 0; rows jsonb := '[]'::jsonb; d date;
begin
  select * into l from public.loans where id = p_loan;
  if l.id is null or l.status <> 'active' then raise exception 'Only a loan that is being repaid can be extended.'; end if;
  if p_term is null or p_term < 1 or p_term > ((public.policy_at(v_today)).values->>'loan_term_months')::int then
    raise exception 'The new term must be 1 to % months.', (public.policy_at(v_today)).values->>'loan_term_months'; end if;
  if v_first <= v_today or v_first > v_today + 62 then raise exception 'The first payment must be after today and within about two months.'; end if;
  select coalesce(sum(principal - paid_principal), 0) into rem from public.loan_installments
    where loan_id = p_loan and (principal + interest - paid_principal - paid_interest) > 0;
  if rem <= 0 then raise exception 'There is no unpaid principal to reschedule.'; end if;
  select coalesce(sum(interest - paid_interest), 0) into carried from public.loan_installments
    where loan_id = p_loan and due_date <= v_today and (principal + interest - paid_principal - paid_interest) > 0;
  select coalesce(sum(penalty), 0) into pen from public.loan_due(p_loan, v_today);
  select coalesce(max(n), 0) into kept_max from public.loan_installments where loan_id = p_loan;
  bal := rem; tot_int := round(rem * l.rate_pct / 100 * p_term)::bigint;
  for k in 1 .. p_term loop
    pr := case when k = p_term then bal else rem / p_term end;
    if l.interest_method = 'declining' then it := round(bal * l.rate_pct / 100)::bigint;
    else it := case when k = p_term then tot_int - alloc else tot_int / p_term end; alloc := alloc + it; end if;
    if k = 1 then it := it + carried; end if;
    d := (v_first + make_interval(months => k - 1))::date;
    rows := rows || jsonb_build_object('n', kept_max + k, 'due_date', d, 'grace_until', d + l.grace_days, 'principal', pr, 'interest', it);
    bal := bal - pr;
  end loop;
  return jsonb_build_object('remaining_principal', rem, 'carried_interest', carried, 'penalties', pen, 'first_due', v_first, 'term', p_term, 'rows', rows,
    'new_interest', (select sum((x->>'interest')::bigint) from jsonb_array_elements(rows) x),
    'old_interest_left', (select coalesce(sum(interest - paid_interest), 0) from public.loan_installments where loan_id = p_loan and (principal + interest - paid_principal - paid_interest) > 0));
end $$;

create function public.rpc_preview_loan_change(p_loan uuid, p_term int, p_first_due date default null) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if public.app_role() is null then raise exception 'Not signed in.' using errcode = '42501'; end if;
  if public.app_role() = 'member' and not exists (select 1 from public.loans where id = p_loan and member_id = public.app_member_id()) then raise exception 'Loan not found.'; end if;
  return public.restructure_calc(p_loan, p_term, p_first_due);
end $$;

create function public.rpc_request_loan_change(p_loan uuid, p_new_term int, p_reason text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer','member'); l public.loans; v_id uuid := gen_random_uuid();
begin
  select * into l from public.loans where id = p_loan;
  if l.id is null or (me.role = 'member' and l.member_id is distinct from me.member_id) then raise exception 'Loan not found.'; end if;
  if length(trim(coalesce(p_reason, ''))) < 5 then raise exception 'Please say why more time is needed.'; end if;
  if exists (select 1 from public.loan_changes where loan_id = p_loan and status = 'pending') then raise exception 'An extension request for this loan is already waiting.'; end if;
  perform public.restructure_calc(p_loan, p_new_term, null);   -- validates the loan and the term
  insert into public.loan_changes(id, loan_id, new_term, reason, requested_by, requested_by_member) values (v_id, p_loan, p_new_term, trim(p_reason), me.id, me.role = 'member');
  perform public.audit_event(me, 'loan.change.request', jsonb_build_object('change_id', v_id, 'loan_id', p_loan, 'new_term', p_new_term, 'by_member', me.role = 'member'));
  return v_id;
end $$;

create function public.rpc_cancel_loan_change(p_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer','member'); c public.loan_changes;
begin
  select * into c from public.loan_changes where id = p_id for update;
  if c.id is null or c.status <> 'pending' then raise exception 'That request is not waiting.'; end if;
  if me.role = 'member' and c.requested_by <> me.id then raise exception 'Request not found.'; end if;
  update public.loan_changes set status = 'cancelled', decided_by = me.id, decided_at = now() where id = p_id;
  perform public.audit_event(me, 'loan.change.cancel', jsonb_build_object('change_id', p_id, 'loan_id', c.loan_id));
end $$;

create function public.rpc_decide_loan_change(p_id uuid, p_approve boolean, p_first_due date default null, p_waive_penalties boolean default false, p_note text default null) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); c public.loan_changes; l public.loans; calc jsonb; before jsonb; after jsonb; thr bigint;
begin
  select * into c from public.loan_changes where id = p_id for update;
  if c.id is null or c.status <> 'pending' then raise exception 'That request is not waiting.'; end if;
  select * into l from public.loans where id = c.loan_id for update;
  if not p_approve then
    if length(trim(coalesce(p_note, ''))) = 0 then raise exception 'Give a reason for declining.'; end if;
    update public.loan_changes set status = 'rejected', decided_by = me.id, decided_at = now(), decision_note = trim(p_note) where id = p_id;
    perform public.audit_event(me, 'loan.change.reject', jsonb_build_object('change_id', p_id, 'loan_id', c.loan_id, 'reason', p_note)); return;
  end if;
  calc := public.restructure_calc(c.loan_id, c.new_term, p_first_due);
  thr := (select (values->>'dual_control_threshold')::bigint from public.policy_versions where id = l.policy_id);
  if (calc->>'remaining_principal')::bigint >= thr and c.requested_by = me.id then
    raise exception 'Dual control: extending a balance of % or more must be approved by someone other than the requester.', public.peso(thr); end if;
  if (calc->>'penalties')::bigint > 0 and not coalesce(p_waive_penalties, false) then
    raise exception 'Penalties of % are owing on this loan. An extension waives them. Tick "waive penalties" to confirm.', public.peso((calc->>'penalties')::bigint); end if;
  select coalesce(jsonb_agg(to_jsonb(i) order by i.n), '[]') into before from public.loan_installments i where loan_id = c.loan_id;
  update public.loan_installments set principal = paid_principal, interest = paid_interest, restructured = true
    where loan_id = c.loan_id and (principal + interest - paid_principal - paid_interest) > 0;
  insert into public.loan_installments(loan_id, n, due_date, grace_until, principal, interest)
    select c.loan_id, (x->>'n')::int, (x->>'due_date')::date, (x->>'grace_until')::date, (x->>'principal')::bigint, (x->>'interest')::bigint from jsonb_array_elements(calc->'rows') x;
  update public.loans set restructure_count = restructure_count + 1, term_months = (select count(*) from public.loan_installments where loan_id = c.loan_id and principal + interest > 0) where id = c.loan_id;
  select coalesce(jsonb_agg(to_jsonb(i) order by i.n), '[]') into after from public.loan_installments i where loan_id = c.loan_id;
  update public.loan_changes set status = 'approved', decided_by = me.id, decided_at = now(), decision_note = nullif(trim(coalesce(p_note, '')), ''), first_due = (calc->>'first_due')::date,
    remaining_principal = (calc->>'remaining_principal')::bigint, carried_interest = (calc->>'carried_interest')::bigint, penalties_waived = (calc->>'penalties')::bigint,
    before_schedule = before, after_schedule = after where id = p_id;
  perform public.audit_event(me, 'loan.change.approve', jsonb_build_object('change_id', p_id, 'loan_id', c.loan_id, 'new_term', c.new_term, 'remaining_principal', calc->'remaining_principal', 'penalties_waived', calc->'penalties'));
end $$;

revoke all on function public.restructure_calc(uuid, int, date) from public, anon, authenticated;
revoke all on function public.rpc_preview_loan_change(uuid, int, date), public.rpc_request_loan_change(uuid, int, text), public.rpc_cancel_loan_change(uuid),
  public.rpc_decide_loan_change(uuid, boolean, date, boolean, text) from public, anon;
grant execute on function public.rpc_preview_loan_change(uuid, int, date), public.rpc_request_loan_change(uuid, int, text), public.rpc_cancel_loan_change(uuid),
  public.rpc_decide_loan_change(uuid, boolean, date, boolean, text) to authenticated;
notify pgrst, 'reload schema';
