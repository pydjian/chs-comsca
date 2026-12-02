-- 0011: Social Fund.
--  * Members give a fixed amount each meeting (policy "social_fund_amount", default PHP 50). It is NOT savings and NOT lendable.
--  * Spending it (donations, other expenses) needs a majority of ALL active members; an officer records the vote result.
--  * At the end of a cycle the administrator may share the fund out, in proportion to what each member paid in that cycle;
--    otherwise the balance simply carries over into the next cycle.
-- Everything is posted to the same tamper-evident ledger, in its own liability account 2200.
-- Run AFTER 0010. Safe to read top to bottom; it creates objects, so run it once.

/* ------------------------------------------------------------------ 1) account */
insert into public.accounts values ('2200', 'Social Fund', 'liability', 'credit');
insert into public.account_balances(code) values ('2200');

/* ------------------------------------------------------------------ 2) tables */
create table public.social_contributions (
  id              uuid primary key default gen_random_uuid(),
  member_id       uuid not null references public.members(id),
  cycle_id        uuid not null references public.cycles(id),
  amount          bigint not null check (amount > 0),
  method          text not null check (method in ('cash','digital')),
  channel         text,
  reference       text,
  tx_date         date not null,
  note            text,
  journal_id      uuid not null references public.journal_entries(id),
  idempotency_key text not null unique,
  created_by      uuid not null references public.profiles(id),
  created_at      timestamptz not null default now(),
  reversed_at          timestamptz,
  reversed_by          uuid references public.profiles(id),
  reversal_reason      text,
  reversal_journal_id  uuid references public.journal_entries(id)
);
create index social_contrib_member on public.social_contributions(member_id, tx_date);
create index social_contrib_cycle  on public.social_contributions(cycle_id);

create table public.social_requests (
  id              uuid primary key default gen_random_uuid(),
  cycle_id        uuid not null references public.cycles(id),
  kind            text not null check (kind in ('donation','expense')),
  purpose         text not null check (length(trim(purpose)) > 0),
  beneficiary     text,
  amount          bigint not null check (amount > 0),
  status          text not null default 'pending' check (status in ('pending','approved','rejected','paid')),
  requested_by    uuid not null references public.profiles(id),
  requested_at    timestamptz not null default now(),
  members_total   int,            -- active members when the vote was recorded
  votes_yes       int,
  votes_no        int,
  vote_note       text,           -- when / how the vote was held (e.g. "Regular meeting, 5 Dec, minutes p.2")
  decided_by      uuid references public.profiles(id),
  decided_at      timestamptz,
  paid_by         uuid references public.profiles(id),
  paid_at         timestamptz,
  method          text check (method in ('cash','digital')),
  reference       text,
  journal_id      uuid references public.journal_entries(id),
  idempotency_key text not null unique
);

create table public.social_shares (
  id          uuid primary key default gen_random_uuid(),
  cycle_id    uuid not null references public.cycles(id),
  member_id   uuid not null references public.members(id),
  contributed bigint not null,        -- what this member paid into the fund during the cycle
  share       bigint not null check (share >= 0),
  method      text not null check (method in ('cash','digital')),
  paid_by     uuid not null references public.profiles(id),
  paid_at     timestamptz not null default now(),
  journal_id  uuid not null references public.journal_entries(id),
  unique (cycle_id, member_id)
);

create trigger social_contrib_no_delete before delete on public.social_contributions for each row execute function public.forbid_delete();
create trigger social_requests_no_delete before delete on public.social_requests      for each row execute function public.forbid_delete();
create trigger social_shares_no_delete   before delete on public.social_shares        for each row execute function public.forbid_delete();

/* ---------------------------------------------------- 3) the fund is never lendable */
create function public.social_fund_balance() returns bigint language sql stable security definer set search_path = public, pg_temp as
$$ select coalesce(credit_total - debit_total, 0)::bigint from public.account_balances where code = '2200' $$;

-- Plain "does this cash/digital account hold enough" check (used by the Social Fund's own payouts).
create function public.assert_account_funds(p_code text, p_amount bigint) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v bigint;
begin
  select debit_total - credit_total into v from public.account_balances where code = p_code;
  if v < p_amount then raise exception 'Not enough % on hand: available %, needed %.', case p_code when '1000' then 'cash' else 'digital funds' end,
      to_char(v/100.0,'FM999,999,990.00'), to_char(p_amount/100.0,'FM999,999,990.00'); end if;
end $$;

-- Every other use of cash (loan releases, withdrawals, dividends, expenses...) may only touch money OUTSIDE the Social Fund.
create or replace function public.assert_funds(p_code text, p_amount bigint, p_label text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v bigint; v_liquid bigint; v_social bigint;
begin
  select debit_total - credit_total into v from public.account_balances where code = p_code;
  if v < p_amount then raise exception 'Not enough % on hand: available %, needed %.', p_label, to_char(v/100.0,'FM999,999,990.00'), to_char(p_amount/100.0,'FM999,999,990.00'); end if;
  select coalesce(sum(debit_total - credit_total), 0) into v_liquid from public.account_balances where code in ('1000','1010');
  select coalesce(credit_total - debit_total, 0) into v_social from public.account_balances where code = '2200';
  if v_liquid - v_social < p_amount then
    raise exception 'The Social Fund (%) is kept separate and cannot be lent or spent here. Money outside the fund: %, needed %.',
      to_char(v_social/100.0,'FM999,999,990.00'), to_char(greatest(v_liquid - v_social, 0)/100.0,'FM999,999,990.00'), to_char(p_amount/100.0,'FM999,999,990.00'); end if;
end $$;

/* ------------------------------------------------------------ 4) policy: amount per meeting */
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
  if (v->>'loan_multiplier')::numeric not between 0.5 and 100 then raise exception 'Borrowing limit must be 0.5-100x savings.'; end if;
  if (v->>'loan_term_months')::int not between 1 and 60 then raise exception 'Loan term must be 1-60 months.'; end if;
  if (v->>'grace_days')::int not between 0 and 60 then raise exception 'Grace period must be 0-60 days.'; end if;
  if (v->>'penalty_rate_pct')::numeric < 0 then raise exception 'Penalty cannot be negative.'; end if;
  if (v->>'payout_pct')::numeric not between 0 and 100 then raise exception 'Share-out must be 0-100%% of net income.'; end if;
  if jsonb_typeof(v->'digital_methods') <> 'array' or jsonb_array_length(v->'digital_methods') = 0 then raise exception 'Add at least one digital channel.'; end if;
end $$;

create or replace function public.default_policy() returns jsonb language sql immutable as $$
  select jsonb_build_object('org_name','Cabalinadan High School CoMSCA','share_value',10000,'min_contribution',5000,'max_contribution',5000000,
    'cycle_months',12,'loan_rate_pct',2,'loan_interest_method','flat','social_fund_amount',5000,'loan_multiplier',3,'loan_term_months',12,'grace_days',15,'penalty_rate_pct',1,'payout_pct',70,
    'dual_control_threshold',500000,'digital_methods',jsonb_build_array('GCash','Maya','Bank Transfer'),'require_digital_ref',true) $$;

create or replace function public.rpc_public_policy() returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v jsonb;
begin
  perform public.require_role('admin','treasurer','auditor','member');
  v := (public.policy_at(public.manila_today())).values;
  return jsonb_build_object('org_name', v->'org_name','loan_multiplier', v->'loan_multiplier','loan_rate_pct', v->'loan_rate_pct',
    'loan_interest_method', coalesce(v->'loan_interest_method', to_jsonb('flat'::text)),
    'social_fund_amount', coalesce(v->'social_fund_amount', to_jsonb(5000)),
    'loan_term_months', v->'loan_term_months','min_contribution', v->'min_contribution','max_contribution', v->'max_contribution',
    'share_value', v->'share_value','digital_methods', v->'digital_methods','require_digital_ref', v->'require_digital_ref','grace_days', v->'grace_days');
end $$;

/* ----------------------------------------------------------- 5) contributions */
create function public.rpc_record_social_contribution(p_member uuid, p_amount bigint, p_method text, p_channel text, p_reference text,
                                                      p_date date, p_note text, p_key text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); c public.cycles := public.active_cycle(); v_id uuid; v_j uuid; m public.members;
begin
  if p_key is null or length(p_key) < 8 then raise exception 'Missing idempotency key.'; end if;
  select id into v_id from public.social_contributions where idempotency_key = p_key;
  if found then return v_id; end if;
  select * into m from public.members where id = p_member;
  if m.id is null then raise exception 'Member not found.'; end if;
  if m.status <> 'active' then raise exception 'This member is inactive.'; end if;
  perform public.check_tx_inputs(c, p_date, p_method, p_channel, p_reference);
  if p_amount is null or p_amount <= 0 then raise exception 'Enter a Social Fund amount above zero.'; end if;
  if p_amount > 100000000 then raise exception 'That amount is too large for one Social Fund contribution.'; end if;
  v_id := gen_random_uuid();
  v_j := public.post_journal(me.id, p_date, 'Social Fund - ' || m.member_no || ' ' || m.name, c.id, 'social', v_id,
          jsonb_build_array(jsonb_build_object('code', public.cash_account(p_method), 'dr', p_amount), jsonb_build_object('code','2200','cr', p_amount)));
  insert into public.social_contributions(id, member_id, cycle_id, amount, method, channel, reference, tx_date, note, journal_id, idempotency_key, created_by)
    values (v_id, p_member, c.id, p_amount, p_method, nullif(p_channel,''), nullif(trim(p_reference),''), p_date, nullif(trim(p_note),''), v_j, p_key, me.id);
  perform public.audit_event(me, 'social.contribution', jsonb_build_object('id', v_id, 'member_id', p_member, 'amount', p_amount, 'method', p_method));
  return v_id;
exception when unique_violation then
  select id into v_id from public.social_contributions where idempotency_key = p_key;
  if found then return v_id; end if; raise;
end $$;

create function public.rpc_reverse_social_contribution(p_id uuid, p_reason text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); s public.social_contributions; v_j uuid;
begin
  if length(trim(coalesce(p_reason,''))) < 5 then raise exception 'Give a clear reason (at least 5 characters).'; end if;
  select * into s from public.social_contributions where id = p_id for update;
  if s.id is null then raise exception 'Contribution not found.'; end if;
  if s.reversed_at is not null then raise exception 'This contribution was already reversed.'; end if;
  if (select status from public.cycles where id = s.cycle_id) <> 'active' then raise exception 'That cycle is closed; its records can no longer be reversed.'; end if;
  if public.social_fund_balance() < s.amount then raise exception 'Cannot reverse: the Social Fund has already been spent below this amount.'; end if;
  perform public.assert_account_funds(public.cash_account(s.method), s.amount);
  v_j := public.reverse_entry(me.id, s.journal_id, p_reason);
  update public.social_contributions set reversed_at = now(), reversed_by = me.id, reversal_reason = p_reason, reversal_journal_id = v_j where id = p_id;
  perform public.audit_event(me, 'social.reverse', jsonb_build_object('id', p_id, 'amount', s.amount, 'reason', p_reason));
  return v_j;
end $$;

/* -------------------------------------------- 6) spending: request -> vote -> pay */
create function public.rpc_create_social_request(p_kind text, p_purpose text, p_beneficiary text, p_amount bigint, p_key text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); c public.cycles := public.active_cycle(); v_id uuid;
begin
  if p_key is null or length(p_key) < 8 then raise exception 'Missing idempotency key.'; end if;
  select id into v_id from public.social_requests where idempotency_key = p_key;
  if found then return v_id; end if;
  if c.id is null then raise exception 'There is no active cycle.'; end if;
  if p_kind not in ('donation','expense') then raise exception 'Choose donation or expense.'; end if;
  if length(trim(coalesce(p_purpose,''))) < 3 then raise exception 'Say what the money is for.'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'Enter an amount above zero.'; end if;
  if p_amount > public.social_fund_balance() then raise exception 'The request is more than the Social Fund holds (%).', public.peso(public.social_fund_balance()); end if;
  v_id := gen_random_uuid();
  insert into public.social_requests(id, cycle_id, kind, purpose, beneficiary, amount, requested_by, idempotency_key)
    values (v_id, c.id, p_kind, trim(p_purpose), nullif(trim(p_beneficiary),''), p_amount, me.id, p_key);
  perform public.audit_event(me, 'social.request', jsonb_build_object('id', v_id, 'kind', p_kind, 'amount', p_amount, 'purpose', trim(p_purpose)));
  return v_id;
exception when unique_violation then
  select id into v_id from public.social_requests where idempotency_key = p_key;
  if found then return v_id; end if; raise;
end $$;

-- Records the outcome of the members' vote. Approved only when YES is more than half of ALL active members.
create function public.rpc_record_social_vote(p_id uuid, p_yes int, p_no int, p_note text) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); r public.social_requests; v_total int; v_ok boolean;
begin
  select * into r from public.social_requests where id = p_id for update;
  if r.id is null then raise exception 'Request not found.'; end if;
  if r.status <> 'pending' then raise exception 'This request is already %.', r.status; end if;
  select count(*) into v_total from public.members where status = 'active';
  if p_yes is null or p_no is null or p_yes < 0 or p_no < 0 then raise exception 'Enter the Yes and No counts.'; end if;
  if p_yes + p_no > v_total then raise exception 'Yes + No (%) is more than the % active members.', p_yes + p_no, v_total; end if;
  if length(trim(coalesce(p_note,''))) < 3 then raise exception 'Note when and how the vote was held (for example the meeting date).'; end if;
  v_ok := p_yes * 2 > v_total;
  update public.social_requests set status = case when v_ok then 'approved' else 'rejected' end, members_total = v_total, votes_yes = p_yes, votes_no = p_no,
         vote_note = trim(p_note), decided_by = me.id, decided_at = now() where id = p_id;
  perform public.audit_event(me, 'social.vote', jsonb_build_object('id', p_id, 'yes', p_yes, 'no', p_no, 'members', v_total, 'approved', v_ok, 'note', trim(p_note)));
  return case when v_ok then 'approved' else 'rejected' end;
end $$;

create function public.rpc_pay_social_request(p_id uuid, p_method text, p_reference text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); r public.social_requests; v_j uuid; v_cycle uuid;
begin
  if p_method not in ('cash','digital') then raise exception 'Method must be cash or digital.'; end if;
  select * into r from public.social_requests where id = p_id for update;
  if r.id is null then raise exception 'Request not found.'; end if;
  if r.status <> 'approved' then raise exception 'Only an approved request can be paid (this one is %).', r.status; end if;
  if public.social_fund_balance() < r.amount then raise exception 'The Social Fund now holds only %.', public.peso(public.social_fund_balance()); end if;
  perform public.assert_account_funds(public.cash_account(p_method), r.amount);
  v_cycle := coalesce((public.active_cycle()).id, r.cycle_id);
  v_j := public.post_journal(me.id, public.manila_today(), 'Social Fund ' || r.kind || ' - ' || left(r.purpose, 80), v_cycle, 'social_request', r.id,
          jsonb_build_array(jsonb_build_object('code','2200','dr', r.amount), jsonb_build_object('code', public.cash_account(p_method), 'cr', r.amount)));
  update public.social_requests set status = 'paid', paid_by = me.id, paid_at = now(), method = p_method, reference = nullif(trim(p_reference),''), journal_id = v_j where id = p_id;
  perform public.audit_event(me, 'social.pay', jsonb_build_object('id', p_id, 'amount', r.amount, 'method', p_method, 'purpose', r.purpose));
end $$;

/* ------------------------------------------------------------ 7) cycle-end share-out */
-- Shares the WHOLE fund among members in proportion to what each paid in during p_cycle (largest remainder: the shares add up to the centavo).
-- Only for a closed cycle, only before the next cycle is opened, only once, and only when no request is waiting.
create function public.rpc_social_shareout(p_cycle uuid, p_method text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin'); cy public.cycles; v_total bigint; v_w numeric; v_j uuid; v_n int; v_sum bigint;
begin
  if p_method not in ('cash','digital') then raise exception 'Method must be cash or digital.'; end if;
  select * into cy from public.cycles where id = p_cycle for update;
  if cy.id is null then raise exception 'Cycle not found.'; end if;
  if cy.status <> 'closed' then raise exception 'Close the cycle first, then share out the Social Fund.'; end if;
  if exists (select 1 from public.cycles where start_date > cy.start_date) then raise exception 'A newer cycle has already been opened. The Social Fund can only be shared out before that.'; end if;
  if exists (select 1 from public.social_shares where cycle_id = p_cycle) then raise exception 'The Social Fund was already shared out for this cycle.'; end if;
  if exists (select 1 from public.social_requests where status in ('pending','approved')) then raise exception 'Pay or reject every open Social Fund request first.'; end if;
  v_total := public.social_fund_balance();
  if v_total <= 0 then raise exception 'The Social Fund is empty.'; end if;
  select sum(amount) into v_w from public.social_contributions where cycle_id = p_cycle and reversed_at is null;
  if coalesce(v_w, 0) = 0 then raise exception 'No member paid into the Social Fund during this cycle.'; end if;
  perform public.assert_account_funds(public.cash_account(p_method), v_total);
  v_j := public.post_journal(me.id, public.manila_today(), 'Social Fund share-out - ' || cy.name, cy.id, 'social_shareout', cy.id,
          jsonb_build_array(jsonb_build_object('code','2200','dr', v_total), jsonb_build_object('code', public.cash_account(p_method), 'cr', v_total)));
  with w as (select member_id, sum(amount)::numeric as w from public.social_contributions where cycle_id = p_cycle and reversed_at is null group by member_id),
       b as (select member_id, w, floor(v_total * w / v_w)::bigint as s, (v_total * w / v_w) - floor(v_total * w / v_w) as frac from w),
       r as (select b.*, row_number() over (order by frac desc, member_id) as rn, v_total - sum(s) over () as rem from b)
  insert into public.social_shares(cycle_id, member_id, contributed, share, method, paid_by, journal_id)
    select p_cycle, member_id, w::bigint, s + case when rn <= rem then 1 else 0 end, p_method, me.id, v_j from r;
  get diagnostics v_n = row_count;
  select sum(share) into v_sum from public.social_shares where cycle_id = p_cycle;
  if v_sum <> v_total then raise exception 'Share-out did not add up (% vs %).', v_sum, v_total; end if;
  perform public.audit_event(me, 'social.shareout', jsonb_build_object('cycle_id', p_cycle, 'total', v_total, 'recipients', v_n, 'method', p_method));
  return jsonb_build_object('total', v_total, 'recipients', v_n);
end $$;

/* ------------------------------------------------------------ 8) security */
alter table public.social_contributions enable row level security;
alter table public.social_requests enable row level security;
alter table public.social_shares enable row level security;
revoke all on public.social_contributions, public.social_requests, public.social_shares from anon, authenticated, public;
grant select on public.social_contributions, public.social_requests, public.social_shares to authenticated;
create policy social_contrib_read on public.social_contributions for select to authenticated using (public.is_staff() or member_id = public.app_member_id());
create policy social_requests_read on public.social_requests for select to authenticated using (public.is_staff());
create policy social_shares_read on public.social_shares for select to authenticated using (public.is_staff() or member_id = public.app_member_id());

revoke execute on function public.social_fund_balance(), public.assert_account_funds(text, bigint),
  public.rpc_record_social_contribution(uuid, bigint, text, text, text, date, text, text), public.rpc_reverse_social_contribution(uuid, text),
  public.rpc_create_social_request(text, text, text, bigint, text), public.rpc_record_social_vote(uuid, int, int, text),
  public.rpc_pay_social_request(uuid, text, text), public.rpc_social_shareout(uuid, text) from public, anon, authenticated;
grant execute on function public.rpc_record_social_contribution(uuid, bigint, text, text, text, date, text, text), public.rpc_reverse_social_contribution(uuid, text),
  public.rpc_create_social_request(text, text, text, bigint, text), public.rpc_record_social_vote(uuid, int, int, text),
  public.rpc_pay_social_request(uuid, text, text), public.rpc_social_shareout(uuid, text) to authenticated;

notify pgrst, 'reload schema';
