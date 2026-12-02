-- 0010: let an administrator rename the ACTIVE cycle and change its start date / length (Settings -> Cycles -> Edit).
-- Guards: closed cycles are final; the new period must still contain every record already posted to the cycle
-- (otherwise contributions or loans would fall outside it and distort the share-out). Every edit is audited.

create or replace function public.rpc_update_cycle(p_id uuid, p_name text, p_start date, p_months int) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin'); c public.cycles; v_end date; v_min date; v_max date;
begin
  select * into c from public.cycles where id = p_id for update;
  if c.id is null then raise exception 'Cycle not found.'; end if;
  if c.status <> 'active' then raise exception 'Only the active cycle can be edited. Closed cycles are final.'; end if;
  if length(trim(coalesce(p_name,''))) = 0 then raise exception 'Name the cycle.'; end if;
  if p_start is null then raise exception 'Choose a start date.'; end if;
  if p_months is null or p_months not between 1 and 60 then raise exception 'Cycle length must be 1-60 months.'; end if;
  v_end := (p_start + make_interval(months => p_months))::date;

  -- earliest and latest date of anything already recorded in this cycle
  select min(d), max(d) into v_min, v_max from (
    select tx_date as d from public.savings_transactions where cycle_id = c.id
    union all select entry_date from public.journal_entries where cycle_id = c.id
    union all select disbursed_at from public.loans where cycle_id = c.id and disbursed_at is not null
  ) x;
  if v_min is not null and p_start > v_min then
    raise exception 'The start date cannot be after %, the first record already in this cycle.', v_min; end if;
  if v_max is not null and v_end < v_max then
    raise exception 'The cycle would end on %, before the latest record in it (%). Choose a longer length.', v_end, v_max; end if;

  update public.cycles set name = trim(p_name), start_date = p_start, end_date = v_end, months = p_months where id = c.id;
  perform public.audit_event(me, 'cycle.update', jsonb_build_object('cycle_id', c.id,
    'from', jsonb_build_object('name', c.name, 'start', c.start_date, 'end', c.end_date, 'months', c.months),
    'to',   jsonb_build_object('name', trim(p_name), 'start', p_start, 'end', v_end, 'months', p_months)));
end $$;

revoke execute on function public.rpc_update_cycle(uuid, text, date, int) from public, anon, authenticated;
grant execute on function public.rpc_update_cycle(uuid, text, date, int) to authenticated;

notify pgrst, 'reload schema';
