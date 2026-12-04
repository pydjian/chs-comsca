-- 0019 Approving an emergency loan skips the "savings no longer cover this loan" check. Run AFTER 0018.
-- A normal loan is re-checked at approval against the member's current savings (x the borrowing multiplier). An emergency loan is
-- by design allowed to exceed that, so the check does not apply to it. It is instead held to the emergency limit that was in force
-- when it was requested. Everything else (two-person rule for large loans, reasons for rejection, audit trail) is unchanged.
create or replace function public.rpc_decide_loan(p_id uuid, p_approve boolean, p_reason text default null) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); l public.loans; pol jsonb; v_emax bigint;
begin
  select * into l from public.loans where id = p_id for update;
  if l.id is null then raise exception 'Loan not found.'; end if;
  if l.status <> 'pending' then raise exception 'This loan is already %.', l.status; end if;
  pol := (select values from public.policy_versions where id = l.policy_id);
  if p_approve then
    if l.principal >= (pol->>'dual_control_threshold')::bigint and l.requested_by = me.id then
      raise exception 'Dual control: loans of % or more must be approved by someone other than the requester.', public.peso((pol->>'dual_control_threshold')::bigint); end if;
    if l.is_emergency then
      v_emax := coalesce((pol->>'emergency_loan_max')::bigint, 3000000);
      if l.principal > v_emax then raise exception 'This emergency loan is above the emergency limit of %.', public.peso(v_emax); end if;
    elsif public.member_savings(l.member_id) * (pol->>'loan_multiplier')::numeric < l.principal then
      raise exception 'The member''s savings no longer cover this loan.'; end if;
  elsif length(trim(coalesce(p_reason,''))) = 0 then raise exception 'Give a reason for rejecting.'; end if;
  update public.loans set status = case when p_approve then 'approved' else 'rejected' end, decided_by = me.id, decided_at = now(), rejection_reason = case when p_approve then null else p_reason end where id = p_id;
  perform public.audit_event(me, case when p_approve then 'loan.approve' else 'loan.reject' end, jsonb_build_object('loan_id', p_id, 'principal', l.principal, 'reason', p_reason, 'emergency', l.is_emergency));
end $$;
revoke all on function public.rpc_decide_loan(uuid, boolean, text) from public, anon;
grant execute on function public.rpc_decide_loan(uuid, boolean, text) to authenticated;
notify pgrst, 'reload schema';
