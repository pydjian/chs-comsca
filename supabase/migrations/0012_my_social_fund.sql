-- 0012: "My Social Fund" in the member portal.
-- A member can already read their OWN contributions and share-outs (row-level security). This adds the few association-wide
-- numbers they are entitled to see: the fund balance, the cycle total (to estimate their share) and where the money went.
-- It never returns other members' names or amounts, and it never returns who a donation was for.
-- Run AFTER 0011. Run once.

create function public.rpc_my_social_summary() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('member'); c public.cycles := public.active_cycle();
begin
  return jsonb_build_object(
    'fund', public.social_fund_balance(),
    'cycle_total', coalesce((select sum(amount) from public.social_contributions where cycle_id = c.id and reversed_at is null), 0),
    'spent', coalesce((select jsonb_agg(jsonb_build_object('kind', x.kind, 'purpose', x.purpose, 'amount', x.amount, 'paid_at', x.paid_at) order by x.paid_at desc)
                         from (select kind, purpose, amount, paid_at from public.social_requests where status = 'paid' order by paid_at desc limit 20) x), '[]'::jsonb));
end $$;

revoke execute on function public.rpc_my_social_summary() from public, anon, authenticated;
grant execute on function public.rpc_my_social_summary() to authenticated;

notify pgrst, 'reload schema';
