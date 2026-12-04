-- 0018 Emergency loan. Run AFTER 0017.
-- Every member may take ONE emergency loan per cycle, up to a maximum set by the administrators in the policy
-- (Settings -> Policy -> "Emergency loan limit", default 30,000 pesos; 0 switches it off). An emergency loan may be larger than
-- the member's normal borrowing limit (x savings), but never larger than the emergency limit. Everything else about it is an
-- ordinary loan: council approval, release, schedule, interest, penalties. A rejected request does not use up the privilege.
-- The limit lives in the versioned policy, so changing it needs a second administrator to approve (the two-person rule).

alter table public.loans add column if not exists is_emergency boolean not null default false;
create index if not exists loans_emergency_member_cycle on public.loans(member_id, cycle_id) where is_emergency;

-- Policy validation: same rules as before, plus the emergency limit (centavos, 0 to 1,000,000 pesos).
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
  if v ? 'social_fund_amount' and ((v->>'social_fund_amount')::bigint < 0 or (v->>'social_fund_amount')::bigint > 100000000) then raise exception 'Social Fund amount per meeting must be between 0 and 1,000,000 pesos.'; end if;
  if v ? 'emergency_loan_max' and ((v->>'emergency_loan_max')::bigint < 0 or (v->>'emergency_loan_max')::bigint > 100000000) then raise exception 'Emergency loan limit must be between 0 and 1,000,000 pesos.'; end if;
  if (v->>'loan_multiplier')::numeric not between 0.5 and 100 then raise exception 'Borrowing limit must be 0.5-100x savings.'; end if;
  if (v->>'loan_term_months')::int not between 1 and 60 then raise exception 'Loan term must be 1-60 months.'; end if;
  if (v->>'grace_days')::int not between 0 and 60 then raise exception 'Grace period must be 0-60 days.'; end if;
  if (v->>'penalty_rate_pct')::numeric < 0 then raise exception 'Penalty cannot be negative.'; end if;
  if (v->>'payout_pct')::numeric not between 0 and 100 then raise exception 'Share-out must be 0-100%% of net income.'; end if;
  if jsonb_typeof(v->'digital_methods') <> 'array' or jsonb_array_length(v->'digital_methods') = 0 then raise exception 'Add at least one digital channel.'; end if;
end $$;

-- Members read the public subset of the policy; it now includes the emergency limit.
create or replace function public.rpc_public_policy() returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v jsonb;
begin
  perform public.require_role('admin','treasurer','auditor','member');
  v := (public.policy_at(public.manila_today())).values;
  return jsonb_build_object('org_name', v->'org_name','loan_multiplier', v->'loan_multiplier','loan_rate_pct', v->'loan_rate_pct',
    'loan_interest_method', coalesce(v->'loan_interest_method', to_jsonb('flat'::text)),
    'social_fund_amount', coalesce(v->'social_fund_amount', to_jsonb(5000)),
    'emergency_loan_max', coalesce(v->'emergency_loan_max', to_jsonb(3000000)),
    'loan_term_months', v->'loan_term_months','min_contribution', v->'min_contribution','max_contribution', v->'max_contribution',
    'share_value', v->'share_value','digital_methods', v->'digital_methods','require_digital_ref', v->'require_digital_ref','grace_days', v->'grace_days');
end $$;

-- Request a loan. p_emergency = true asks for the once-per-cycle emergency loan.
drop function if exists public.rpc_request_loan(uuid, bigint, int, text, text);
create function public.rpc_request_loan(p_member uuid, p_principal bigint, p_term int, p_purpose text, p_key text, p_emergency boolean default false) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer','member'); c public.cycles := public.active_cycle();
        pe public.policy_versions := public.policy_at(public.manila_today()); v_member uuid; v_id uuid; v_cap bigint; v_term int; v_emax bigint;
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
  if coalesce(p_emergency, false) then
    v_emax := coalesce((pe.values->>'emergency_loan_max')::bigint, 3000000);
    if v_emax <= 0 then raise exception 'Emergency loans are not available right now.'; end if;
    if p_principal > v_emax then raise exception 'An emergency loan can be at most %.', public.peso(v_emax); end if;
    if exists (select 1 from public.loans where member_id = v_member and cycle_id = c.id and is_emergency and status <> 'rejected') then
      raise exception 'This member has already used the emergency loan for this cycle. It can be used once per cycle.'; end if;
  else
    v_cap := floor(public.member_savings(v_member) * (pe.values->>'loan_multiplier')::numeric)::bigint - public.member_exposure(v_member);
    if p_principal > v_cap then raise exception 'Loan exceeds borrowing capacity % (% x savings % less loans outstanding).',
        public.peso(greatest(v_cap,0)), pe.values->>'loan_multiplier', public.peso(public.member_savings(v_member)); end if;
  end if;
  v_id := gen_random_uuid();
  insert into public.loans(id, member_id, cycle_id, policy_id, principal, term_months, rate_pct, interest_method, grace_days, penalty_rate_pct, purpose, requested_by, requested_by_member, idempotency_key, is_emergency)
    values (v_id, v_member, c.id, pe.id, p_principal, v_term, (pe.values->>'loan_rate_pct')::numeric, coalesce(pe.values->>'loan_interest_method', 'flat'), (pe.values->>'grace_days')::int,
            (pe.values->>'penalty_rate_pct')::numeric, nullif(trim(p_purpose),''), me.id, me.role = 'member', p_key, coalesce(p_emergency, false));
  perform public.audit_event(me, 'loan.request', jsonb_build_object('loan_id', v_id, 'member_id', v_member, 'principal', p_principal, 'policy_version', pe.version, 'by_member', me.role = 'member', 'emergency', coalesce(p_emergency, false)));
  return v_id;
exception when unique_violation then
  select id into v_id from public.loans where idempotency_key = p_key;
  if found then return v_id; end if; raise;
end $$;
revoke all on function public.rpc_request_loan(uuid, bigint, int, text, text, boolean) from public, anon;
grant execute on function public.rpc_request_loan(uuid, bigint, int, text, text, boolean) to authenticated;
notify pgrst, 'reload schema';
