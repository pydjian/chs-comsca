-- 0023 Remove a member entered by mistake, and merge a duplicate member. Run AFTER 0022. Administrators only.
-- The books stay permanent: the ledger itself holds no member names, and the audit trail records every removal and merge with a snapshot.
--  * Remove: only a member with NO records anywhere (no savings, loans, payments, share-outs, votes or login account). Confirmed by typing their name.
--  * Merge: moves a duplicate's savings, Social Fund contributions and requests (and rejected loans) onto the member you keep, then removes the
--    duplicate. Refused when the duplicate has loan payments, an approved/active loan, a dividend or share-out, votes or a login account, because
--    those records are permanent and can't be moved. In that case, deactivate the duplicate instead.

create or replace function public.forbid_member_delete() returns trigger language plpgsql as $$
begin
  if coalesce(current_setting('app.allow_member_delete', true), '') = 'on' then return old; end if;
  raise exception 'DELETE on members is not allowed' using errcode = '42501';
end $$;
drop trigger if exists members_no_delete on public.members;
create trigger members_no_delete before delete on public.members for each row execute function public.forbid_member_delete();

create function public.member_ref_label(p_table text) returns text language sql immutable as $$
  select case regexp_replace(p_table, '^public\.', '')
    when 'profiles' then 'a login account' when 'savings_transactions' then 'savings transactions' when 'loans' then 'loans'
    when 'repayments' then 'loan payments' when 'dividends' then 'dividends' when 'social_contributions' then 'Social Fund contributions'
    when 'social_shares' then 'Social Fund share-outs' when 'social_requests' then 'Social Fund requests' when 'votes' then 'votes'
    else regexp_replace(p_table, '^public\.', '') end $$;

create function public.rpc_delete_member(p_id uuid, p_confirm text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin'); m public.members; r record; n bigint;
begin
  select * into m from public.members where id = p_id for update;
  if m.id is null then raise exception 'Member not found.'; end if;
  if lower(trim(coalesce(p_confirm, ''))) <> lower(trim(m.name)) then raise exception 'Type the member''s full name to confirm.'; end if;
  for r in select c.conrelid::regclass::text tbl, a.attname::text col from pg_constraint c
           join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1] where c.contype = 'f' and c.confrelid = 'public.members'::regclass loop
    execute format('select count(*) from %s where %I = $1', r.tbl, r.col) into n using p_id;
    if n > 0 then raise exception '% has % on record, so the entry can''t be removed. Deactivate the member instead.', m.name, public.member_ref_label(r.tbl); end if;
  end loop;
  perform public.audit_event(me, 'member.delete', jsonb_build_object('member_id', m.id, 'member_no', m.member_no, 'name', m.name, 'contact', m.contact, 'status', m.status));
  perform set_config('app.allow_member_delete', 'on', true);
  delete from public.members where id = p_id;
  perform set_config('app.allow_member_delete', 'off', true);
end $$;

create function public.rpc_merge_member(p_dup uuid, p_keep uuid, p_confirm text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin'); d public.members; k public.members; r record; n bigint; moved jsonb := '{}'::jsonb; mv bigint;
        movable text[] := array['savings_transactions','social_contributions','social_requests','loans'];
begin
  if p_dup = p_keep then raise exception 'Choose two different members.'; end if;
  select * into d from public.members where id = p_dup for update;
  select * into k from public.members where id = p_keep for update;
  if d.id is null or k.id is null then raise exception 'Member not found.'; end if;
  if trim(coalesce(p_confirm, '')) <> d.member_no then raise exception 'Type the duplicate''s member number (%) to confirm.', d.member_no; end if;
  if k.status <> 'active' then raise exception 'The member you keep must be active.'; end if;
  if exists (select 1 from public.loans where member_id = p_dup and status <> 'rejected') then
    raise exception '% has loans that are not rejected, which can''t be moved. Deactivate the duplicate instead.', d.name; end if;
  for r in select c.conrelid::regclass::text tbl, a.attname::text col from pg_constraint c
           join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1] where c.contype = 'f' and c.confrelid = 'public.members'::regclass loop
    execute format('select count(*) from %s where %I = $1', r.tbl, r.col) into n using p_dup;
    if n > 0 and not (regexp_replace(r.tbl, '^public\.', '') = any (movable)) then
      raise exception '% has % on record, which are permanent and can''t be moved. Deactivate the duplicate instead.', d.name, public.member_ref_label(r.tbl); end if;
  end loop;
  for r in select c.conrelid::regclass::text tbl, a.attname::text col from pg_constraint c
           join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1] where c.contype = 'f' and c.confrelid = 'public.members'::regclass loop
    if regexp_replace(r.tbl, '^public\.', '') = any (movable) then
      execute format('update %s set %I = $1 where %I = $2', r.tbl, r.col, r.col) using p_keep, p_dup;
      get diagnostics mv = row_count;
      if mv > 0 then moved := moved || jsonb_build_object(regexp_replace(r.tbl, '^public\.', ''), mv); end if;
    end if;
  end loop;
  perform public.audit_event(me, 'member.merge', jsonb_build_object('removed_member_id', d.id, 'removed_member_no', d.member_no, 'removed_name', d.name, 'removed_contact', d.contact, 'kept_member_id', k.id, 'kept_member_no', k.member_no, 'moved', moved));
  perform set_config('app.allow_member_delete', 'on', true);
  delete from public.members where id = p_dup;
  perform set_config('app.allow_member_delete', 'off', true);
  return moved;
end $$;

revoke all on function public.rpc_delete_member(uuid, text), public.rpc_merge_member(uuid, uuid, text), public.member_ref_label(text) from public, anon;
grant execute on function public.rpc_delete_member(uuid, text), public.rpc_merge_member(uuid, uuid, text) to authenticated;
notify pgrst, 'reload schema';
