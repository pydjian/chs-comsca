-- 0006: loan interest is a FLAT monthly rate on the original principal.
-- Total interest = principal x rate_pct/100 x term_months, split evenly across instalments
-- (the last instalment absorbs any rounding). Previously it was charged on the declining balance.
-- Only loans released AFTER this runs are affected; existing schedules are not touched.
-- create or replace keeps the existing grants on the function.

create or replace function public.rpc_release_loan(p_id uuid, p_method text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); l public.loans; m public.members; v_j uuid; v_today date := public.manila_today();
        n int; bal bigint; pr bigint; it bigint; due date; tot_int bigint; int_alloc bigint := 0;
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
  tot_int := round(l.principal * l.rate_pct / 100 * l.term_months)::bigint;   -- flat interest for the whole term
  for n in 1 .. l.term_months loop            -- equal principal and equal interest; last instalment absorbs the remainder
    pr := case when n = l.term_months then bal else l.principal / l.term_months end;
    it := case when n = l.term_months then tot_int - int_alloc else tot_int / l.term_months end;
    int_alloc := int_alloc + it;
    due := (v_today + make_interval(months => n))::date;
    insert into public.loan_installments(loan_id, n, due_date, grace_until, principal, interest) values (l.id, n, due, due + l.grace_days, pr, it);
    bal := bal - pr;
  end loop;
  update public.loans set status = 'active', disbursed_at = v_today, disbursed_by = me.id, disbursement_method = p_method, release_journal_id = v_j where id = p_id;
  perform public.audit_event(me, 'loan.release', jsonb_build_object('loan_id', p_id, 'principal', l.principal, 'method', p_method));
end $$;

notify pgrst, 'reload schema';
