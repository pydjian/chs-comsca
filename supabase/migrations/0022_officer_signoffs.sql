-- 0022 Two named officer signatures on large loans. Run AFTER 0021.
-- An administrator assigns the council offices (Chairman, Record-keeper, Treasurer) to people in Settings -> People.
-- A loan at or above the dual-control amount then needs the signatures of TWO DIFFERENT offices before it is approved. The person who
-- prepared the loan cannot sign it. Smaller loans still need one approval. Rejecting needs only one officer (and a reason).
-- If fewer than two offices are filled, the old rule (approver differs from the requester) applies so the association is never locked out.

alter table public.profiles add column if not exists office text check (office in ('chairman','recorder','treasurer'));
create unique index if not exists profiles_one_holder on public.profiles(office) where office is not null and status = 'active';

create table public.loan_signoffs (
  loan_id    uuid not null references public.loans(id),
  office     text not null check (office in ('chairman','recorder','treasurer')),
  profile_id uuid not null references public.profiles(id),
  signed_at  timestamptz not null default now(),
  primary key (loan_id, office),
  unique (loan_id, profile_id)
);
alter table public.loan_signoffs enable row level security;
revoke all on public.loan_signoffs from anon, authenticated, public;
grant select on public.loan_signoffs to authenticated;
create policy loan_signoffs_read on public.loan_signoffs for select to authenticated using (
  public.is_staff() or exists (select 1 from public.loans l where l.id = loan_id and l.member_id = public.app_member_id()));

create function public.rpc_set_office(p_user uuid, p_office text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin'); u public.profiles; prev uuid;
begin
  if p_office is not null and p_office not in ('chairman','recorder','treasurer') then raise exception 'Unknown office.'; end if;
  select * into u from public.profiles where id = p_user for update;
  if u.id is null then raise exception 'User not found.'; end if;
  if p_office is not null and (u.role not in ('admin','treasurer') or u.status <> 'active') then raise exception 'Only an active administrator or treasurer can hold an office.'; end if;
  if p_office is not null then
    select id into prev from public.profiles where office = p_office and status = 'active' and id <> p_user;
    if prev is not null then update public.profiles set office = null where id = prev; end if;
  end if;
  update public.profiles set office = p_office where id = p_user;
  perform public.audit_event(me, 'user.office', jsonb_build_object('user_id', p_user, 'office', p_office, 'replaced', prev));
end $$;

create or replace function public.rpc_decide_loan(p_id uuid, p_approve boolean, p_reason text default null) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); l public.loans; pol jsonb; v_emax bigint; big boolean; two boolean; signed int;
begin
  select * into l from public.loans where id = p_id for update;
  if l.id is null then raise exception 'Loan not found.'; end if;
  if l.status <> 'pending' then raise exception 'This loan is already %.', l.status; end if;
  pol := (select values from public.policy_versions where id = l.policy_id);
  big := l.principal >= (pol->>'dual_control_threshold')::bigint;
  if p_approve then
    if big and l.requested_by = me.id then
      raise exception 'Dual control: loans of % or more must be approved by someone other than the requester.', public.peso((pol->>'dual_control_threshold')::bigint); end if;
    if l.is_emergency then
      v_emax := coalesce((pol->>'emergency_loan_max')::bigint, 3000000);
      if l.principal > v_emax then raise exception 'This emergency loan is above the emergency limit of %.', public.peso(v_emax); end if;
    elsif public.member_savings(l.member_id) * (pol->>'loan_multiplier')::numeric < l.principal then
      raise exception 'The member''s savings no longer cover this loan.'; end if;
    two := big and (select count(*) from public.profiles where office is not null and status = 'active' and role in ('admin','treasurer')) >= 2;
    if two then
      if me.office is null then raise exception 'Loans of % or more need the signatures of two council officers. Ask an administrator to assign you an office (Chairman, Record-keeper or Treasurer) in Settings.', public.peso((pol->>'dual_control_threshold')::bigint); end if;
      if exists (select 1 from public.loan_signoffs where loan_id = p_id and profile_id = me.id) then raise exception 'You have already signed this loan. Another officer must sign it.'; end if;
      insert into public.loan_signoffs(loan_id, office, profile_id) values (p_id, me.office, me.id);
      select count(*) into signed from public.loan_signoffs where loan_id = p_id;
      perform public.audit_event(me, 'loan.sign', jsonb_build_object('loan_id', p_id, 'office', me.office, 'signatures', signed));
      if signed < 2 then return; end if;
    elsif me.office is not null then
      insert into public.loan_signoffs(loan_id, office, profile_id) values (p_id, me.office, me.id) on conflict do nothing;
    end if;
  elsif length(trim(coalesce(p_reason,''))) = 0 then raise exception 'Give a reason for rejecting.'; end if;
  update public.loans set status = case when p_approve then 'approved' else 'rejected' end, decided_by = me.id, decided_at = now(), rejection_reason = case when p_approve then null else p_reason end where id = p_id;
  perform public.audit_event(me, case when p_approve then 'loan.approve' else 'loan.reject' end, jsonb_build_object('loan_id', p_id, 'principal', l.principal, 'reason', p_reason, 'emergency', l.is_emergency));
end $$;

revoke all on function public.rpc_set_office(uuid, text) from public, anon;
grant execute on function public.rpc_set_office(uuid, text) to authenticated;
revoke all on function public.rpc_decide_loan(uuid, boolean, text) from public, anon;
grant execute on function public.rpc_decide_loan(uuid, boolean, text) to authenticated;
notify pgrst, 'reload schema';
