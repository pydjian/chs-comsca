-- 0007: choose how loan interest is charged, in Settings -> Policy.
--   flat      = principal x monthly rate x term, split evenly across the instalments
--   declining = monthly rate x the balance still owed that month
-- The method is frozen on each loan when it is requested (like the rate), so changing policy never rewrites a live loan.
-- Run AFTER 0006. Safe to re-run. create or replace keeps existing grants.

/* ---- 1) per-loan method -------------------------------------------------------------------------------------- */
alter table public.loans add column if not exists interest_method text not null default 'flat' check (interest_method in ('flat','declining'));

-- Back-fill loans that were already released: label them by how their schedule was actually built.
update public.loans l set interest_method = 'declining'
 where l.status in ('active','closed')
   and (select coalesce(sum(i.interest),0) from public.loan_installments i where i.loan_id = l.id)
       <> round(l.principal * l.rate_pct / 100 * l.term_months)::bigint;

/* ---- 2) policy: validate, default, and expose to members ----------------------------------------------------- */
create or replace function public.validate_policy(v jsonb) returns void language plpgsql immutable as $$
declare k text;
begin
  foreach k in array array['org_name','share_value','min_contribution','max_contribution','cycle_months','loan_rate_pct','loan_multiplier',
                           'loan_term_months','grace_days','penalty_rate_pct','payout_pct','dual_control_threshold','digital_methods','require_digital_ref'] loop
    if not v ? k then raise exception 'Policy is missing "%".', k; end if;
  end loop;
  if (v->>'min_contribution')::bigint <= 0 or (v->>'min_contribution')::bigint > (v->>'max_contribution')::bigint then raise exception 'Minimum contribution must be positive and not above the maximum.'; end if;
  if (v->>'share_value')::bigint <= 0 then raise exception 'Share value must be positive.'; end if;
  if (v->>'cycle_months')::int not between 1 and 60 then raise exception 'Cycle length must be 1-60 months.'; end if;
  if (v->>'loan_rate_pct')::numeric not between 0 and 20 then raise exception 'Loan interest must be 0-20%% per month.'; end if;
  if v ? 'loan_interest_method' and (v->>'loan_interest_method') not in ('flat','declining') then raise exception 'Interest method must be flat or declining.'; end if;
  if (v->>'loan_multiplier')::numeric not between 0.5 and 10 then raise exception 'Borrowing limit must be 0.5-10x savings.'; end if;
  if (v->>'loan_term_months')::int not between 1 and 60 then raise exception 'Loan term must be 1-60 months.'; end if;
  if (v->>'grace_days')::int not between 0 and 60 then raise exception 'Grace period must be 0-60 days.'; end if;
  if (v->>'penalty_rate_pct')::numeric < 0 then raise exception 'Penalty cannot be negative.'; end if;
  if (v->>'payout_pct')::numeric not between 0 and 100 then raise exception 'Share-out must be 0-100%% of net income.'; end if;
  if jsonb_typeof(v->'digital_methods') <> 'array' or jsonb_array_length(v->'digital_methods') = 0 then raise exception 'Add at least one digital channel.'; end if;
end $$;

create or replace function public.default_policy() returns jsonb language sql immutable as $$
  select jsonb_build_object('org_name','Cabalinadan High School CoMSCA','share_value',10000,'min_contribution',5000,'max_contribution',5000000,
    'cycle_months',12,'loan_rate_pct',2,'loan_interest_method','flat','loan_multiplier',3,'loan_term_months',12,'grace_days',15,'penalty_rate_pct',1,'payout_pct',70,
    'dual_control_threshold',500000,'digital_methods',jsonb_build_array('GCash','Maya','Bank Transfer'),'require_digital_ref',true) $$;

create or replace function public.rpc_public_policy() returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v jsonb;
begin
  perform public.require_role('admin','treasurer','auditor','member');
  v := (public.policy_at(public.manila_today())).values;
  return jsonb_build_object('org_name', v->'org_name','loan_multiplier', v->'loan_multiplier','loan_rate_pct', v->'loan_rate_pct',
    'loan_interest_method', coalesce(v->'loan_interest_method', to_jsonb('flat'::text)),
    'loan_term_months', v->'loan_term_months','min_contribution', v->'min_contribution','max_contribution', v->'max_contribution',
    'share_value', v->'share_value','digital_methods', v->'digital_methods','require_digital_ref', v->'require_digital_ref','grace_days', v->'grace_days');
end $$;

/* ---- 3) request: freeze the method on the loan ---------------------------------------------------------------- */
create or replace function public.rpc_request_loan(p_member uuid, p_principal bigint, p_term int, p_purpose text, p_key text) returns uuid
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
  insert into public.loans(id, member_id, cycle_id, policy_id, principal, term_months, rate_pct, interest_method, grace_days, penalty_rate_pct, purpose, requested_by, requested_by_member, idempotency_key)
    values (v_id, v_member, c.id, pe.id, p_principal, v_term, (pe.values->>'loan_rate_pct')::numeric, coalesce(pe.values->>'loan_interest_method', 'flat'), (pe.values->>'grace_days')::int,
            (pe.values->>'penalty_rate_pct')::numeric, nullif(trim(p_purpose),''), me.id, me.role = 'member', p_key);
  perform public.audit_event(me, 'loan.request', jsonb_build_object('loan_id', v_id, 'member_id', v_member, 'principal', p_principal, 'policy_version', pe.version, 'by_member', me.role = 'member'));
  return v_id;
exception when unique_violation then
  select id into v_id from public.loans where idempotency_key = p_key;
  if found then return v_id; end if; raise;
end $$;

/* ---- 4) release: build the schedule with the loan's own method ------------------------------------------------ */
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
  tot_int := round(l.principal * l.rate_pct / 100 * l.term_months)::bigint;   -- used by the flat method only
  for n in 1 .. l.term_months loop            -- equal principal; last instalment absorbs the remainder so principal sums exactly
    pr := case when n = l.term_months then bal else l.principal / l.term_months end;
    if l.interest_method = 'declining' then
      it := round(bal * l.rate_pct / 100)::bigint;                                   -- on the balance still owed
    else
      it := case when n = l.term_months then tot_int - int_alloc else tot_int / l.term_months end;   -- flat, even split
      int_alloc := int_alloc + it;
    end if;
    due := (v_today + make_interval(months => n))::date;
    insert into public.loan_installments(loan_id, n, due_date, grace_until, principal, interest) values (l.id, n, due, due + l.grace_days, pr, it);
    bal := bal - pr;
  end loop;
  update public.loans set status = 'active', disbursed_at = v_today, disbursed_by = me.id, disbursement_method = p_method, release_journal_id = v_j where id = p_id;
  perform public.audit_event(me, 'loan.release', jsonb_build_object('loan_id', p_id, 'principal', l.principal, 'method', p_method, 'interest_method', l.interest_method));
end $$;

notify pgrst, 'reload schema';
