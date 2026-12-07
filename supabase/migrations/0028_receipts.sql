-- 0028 Acknowledgement Receipts. Run AFTER 0027.
-- Every payment can have one numbered receipt (AR-2026-000123). The number is issued the first time the receipt is opened and then
-- never changes. Numbers come from a counter locked inside the same transaction, so there are no gaps and no duplicates.
-- A receipt always shows the live record: if the payment is later reversed, the receipt reads VOID.
-- A short check code is printed with the number so a made-up number can be told apart from a real one.

create table public.receipt_counter (year int primary key, last int not null default 0);
create table public.receipts (
  no         text primary key,
  code       text not null,
  kind       text not null check (kind in ('contribution','withdrawal','repayment','social','dividend')),
  ref_id     uuid not null,
  member_id  uuid not null references public.members(id),
  issued_at  timestamptz not null default now(),
  issued_by  uuid not null references public.profiles(id),
  unique (kind, ref_id)
);
alter table public.receipt_counter enable row level security;
alter table public.receipts enable row level security;
revoke all on public.receipt_counter, public.receipts from anon, authenticated, public;

-- Gathers the live facts for one payment. Internal: callers check who may see it first.
create function public.internal_receipt_facts(p_kind text, p_ref uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare s public.savings_transactions; c public.social_contributions; r public.repayments; d public.dividends; l public.loans;
        v_by uuid; v_bal bigint; v_pb bigint; v jsonb; rv public.repayment_reversals;
begin
  if p_kind in ('contribution','withdrawal') then
    select * into s from public.savings_transactions where id = p_ref and kind = p_kind;
    if s.id is null then raise exception 'Payment not found.'; end if;
    select coalesce(sum(case when kind = 'withdrawal' then -amount else amount end), 0) into v_bal from public.savings_transactions x
      where x.member_id = s.member_id and x.reversed_at is null and (x.tx_date < s.tx_date or (x.tx_date = s.tx_date and x.created_at <= s.created_at));
    return jsonb_build_object('member_id', s.member_id, 'amount', s.amount, 'tx_date', s.tx_date, 'method', s.method, 'reference', s.reference, 'note', s.note,
      'by', s.created_by, 'void', s.reversed_at is not null, 'void_at', s.reversed_at, 'void_reason', s.reversal_reason, 'balance_after', v_bal);
  elsif p_kind = 'social' then
    select * into c from public.social_contributions where id = p_ref;
    if c.id is null then raise exception 'Payment not found.'; end if;
    return jsonb_build_object('member_id', c.member_id, 'amount', c.amount, 'tx_date', c.tx_date, 'method', c.method, 'reference', c.reference, 'note', c.note,
      'by', c.created_by, 'void', c.reversed_at is not null, 'void_at', c.reversed_at, 'void_reason', c.reversal_reason);
  elsif p_kind = 'repayment' then
    select * into r from public.repayments where id = p_ref;
    if r.id is null then raise exception 'Payment not found.'; end if;
    select * into l from public.loans where id = r.loan_id;
    select * into rv from public.repayment_reversals where repayment_id = r.id;
    select l.principal - coalesce(sum(x.principal_paid), 0) into v_pb from public.repayments x
      where x.loan_id = r.loan_id and x.created_at <= r.created_at
        and not exists (select 1 from public.repayment_reversals q where q.repayment_id = x.id);
    return jsonb_build_object('member_id', r.member_id, 'amount', r.amount, 'tx_date', r.pay_date, 'method', r.method, 'reference', r.reference,
      'by', r.created_by, 'void', rv.repayment_id is not null, 'void_at', rv.reversed_at, 'void_reason', rv.reason,
      'principal_paid', r.principal_paid, 'interest_paid', r.interest_paid, 'penalty_paid', r.penalty_paid, 'waived', r.waived_interest,
      'loan_principal', l.principal, 'term_months', l.term_months, 'principal_balance_after', greatest(v_pb, 0), 'payoff', r.waived_interest > 0);
  elsif p_kind = 'dividend' then
    select * into d from public.dividends where id = p_ref;
    if d.id is null or d.paid_at is null then raise exception 'This dividend has not been paid out yet.'; end if;
    return jsonb_build_object('member_id', d.member_id, 'amount', d.share, 'tx_date', (d.paid_at at time zone 'Asia/Manila')::date, 'method', d.paid_method,
      'by', d.paid_by, 'void', false, 'cycle', (select name from public.cycles where id = d.cycle_id));
  end if;
  raise exception 'Unknown payment type.';
end $$;

create function public.rpc_receipt(p_kind text, p_ref uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles; f jsonb; rc public.receipts; v_year int; v_n int; v_no text; v_code text; m public.members; b public.profiles;
begin
  if public.app_role() is null then raise exception 'Not signed in.' using errcode = '42501'; end if;
  select * into me from public.profiles where id = auth.uid();
  f := public.internal_receipt_facts(p_kind, p_ref);
  if not public.is_staff() and (f->>'member_id')::uuid is distinct from public.app_member_id() then raise exception 'You can only open receipts for your own payments.' using errcode = '42501'; end if;
  select * into rc from public.receipts where kind = p_kind and ref_id = p_ref;
  if rc.no is null then
    v_year := extract(year from (f->>'tx_date')::date)::int;
    insert into public.receipt_counter(year, last) values (v_year, 0) on conflict (year) do nothing;
    update public.receipt_counter set last = last + 1 where year = v_year returning last into v_n;
    v_no := 'AR-' || v_year || '-' || lpad(v_n::text, 6, '0');
    v_code := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
    insert into public.receipts(no, code, kind, ref_id, member_id, issued_by) values (v_no, v_code, p_kind, p_ref, (f->>'member_id')::uuid, me.id) returning * into rc;
    perform public.audit_event(me, 'receipt.issue', jsonb_build_object('no', v_no, 'kind', p_kind, 'amount', (f->>'amount')::bigint, 'member_id', f->>'member_id'));
  end if;
  select * into m from public.members where id = (f->>'member_id')::uuid;
  select * into b from public.profiles where id = (f->>'by')::uuid;
  return f || jsonb_build_object('no', rc.no, 'code', rc.code, 'kind', p_kind, 'issued_at', rc.issued_at,
    'member_no', m.member_no, 'member_name', m.name,
    'received_by', b.full_name, 'received_office', b.office);
end $$;

-- Staff only: type the number and the code from a paper receipt; learn whether it is real and what it says.
create function public.rpc_check_receipt(p_no text, p_code text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare rc public.receipts; f jsonb; m public.members;
begin
  perform public.require_role('admin','treasurer','auditor');
  select * into rc from public.receipts where no = upper(trim(coalesce(p_no, ''))) and code = upper(trim(coalesce(p_code, '')));
  if rc.no is null then return jsonb_build_object('valid', false); end if;
  f := public.internal_receipt_facts(rc.kind, rc.ref_id);
  select * into m from public.members where id = rc.member_id;
  return jsonb_build_object('valid', true, 'no', rc.no, 'kind', rc.kind, 'issued_at', rc.issued_at, 'member_no', m.member_no, 'member_name', m.name,
    'amount', (f->>'amount')::bigint, 'tx_date', f->>'tx_date', 'void', (f->>'void')::boolean, 'void_reason', f->>'void_reason');
end $$;

revoke all on function public.internal_receipt_facts(text, uuid) from public, anon, authenticated;
revoke all on function public.rpc_receipt(text, uuid), public.rpc_check_receipt(text, text) from public, anon;
grant execute on function public.rpc_receipt(text, uuid), public.rpc_check_receipt(text, text) to authenticated;
notify pgrst, 'reload schema';
