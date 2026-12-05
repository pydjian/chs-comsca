-- 0024 Removing or merging a member who has a login account. Run AFTER 0023.
-- Every member gets a login when added, so 0023 could never remove a mistaken entry. Now the member's login is removed together with the
-- entry, but ONLY if it has never been used: no sign-in or other activity under that login (nothing in the audit trail done by it, and no
-- record anywhere created, approved or posted by it). If the login has any history, the member can only be deactivated.

-- Raises an error when the member's login has any history.
create function public.internal_check_login_unused(p_member uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare pr public.profiles; r record; n bigint;
begin
  select * into pr from public.profiles where member_id = p_member;
  if pr.id is null then return; end if;
  if exists (select 1 from public.audit_log where actor_id = pr.id) then
    raise exception 'This member''s login has been used (it has activity in the audit trail), so the entry can''t be removed. Deactivate the member instead.'; end if;
  for r in select c.conrelid::regclass::text tbl, a.attname::text col from pg_constraint c
           join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
           where c.contype = 'f' and c.confrelid = 'public.profiles'::regclass and c.conrelid <> 'public.profiles'::regclass loop
    execute format('select count(*) from %s where %I = $1', r.tbl, r.col) into n using pr.id;
    if n > 0 then raise exception 'This member''s login has been used (it has records in %), so the entry can''t be removed. Deactivate the member instead.', regexp_replace(r.tbl, '^public\.', ''); end if;
  end loop;
end $$;

-- Removes the member's (unused) login: the profile and the sign-in account behind it.
create function public.internal_drop_login(p_member uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare pr public.profiles;
begin
  select * into pr from public.profiles where member_id = p_member;
  if pr.id is null then return; end if;
  delete from public.profiles where id = pr.id;
  delete from auth.users where id = pr.id;
end $$;
revoke all on function public.internal_check_login_unused(uuid), public.internal_drop_login(uuid) from public, anon, authenticated;

create or replace function public.rpc_delete_member(p_id uuid, p_confirm text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin'); m public.members; r record; n bigint;
begin
  select * into m from public.members where id = p_id for update;
  if m.id is null then raise exception 'Member not found.'; end if;
  if lower(trim(coalesce(p_confirm, ''))) <> lower(trim(m.name)) then raise exception 'Type the member''s full name to confirm.'; end if;
  for r in select c.conrelid::regclass::text tbl, a.attname::text col from pg_constraint c
           join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1] where c.contype = 'f' and c.confrelid = 'public.members'::regclass loop
    continue when regexp_replace(r.tbl, '^public\.', '') = 'profiles';
    execute format('select count(*) from %s where %I = $1', r.tbl, r.col) into n using p_id;
    if n > 0 then raise exception '% has % on record, so the entry can''t be removed. Deactivate the member instead.', m.name, public.member_ref_label(r.tbl); end if;
  end loop;
  perform public.internal_check_login_unused(p_id);
  perform public.audit_event(me, 'member.delete', jsonb_build_object('member_id', m.id, 'member_no', m.member_no, 'name', m.name, 'contact', m.contact, 'status', m.status, 'login_removed', (select username from public.profiles where member_id = p_id)));
  perform public.internal_drop_login(p_id);
  perform set_config('app.allow_member_delete', 'on', true);
  delete from public.members where id = p_id;
  perform set_config('app.allow_member_delete', 'off', true);
end $$;

create or replace function public.rpc_merge_member(p_dup uuid, p_keep uuid, p_confirm text) returns jsonb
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
    continue when regexp_replace(r.tbl, '^public\.', '') = 'profiles';
    execute format('select count(*) from %s where %I = $1', r.tbl, r.col) into n using p_dup;
    if n > 0 and not (regexp_replace(r.tbl, '^public\.', '') = any (movable)) then
      raise exception '% has % on record, which are permanent and can''t be moved. Deactivate the duplicate instead.', d.name, public.member_ref_label(r.tbl); end if;
  end loop;
  perform public.internal_check_login_unused(p_dup);
  for r in select c.conrelid::regclass::text tbl, a.attname::text col from pg_constraint c
           join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1] where c.contype = 'f' and c.confrelid = 'public.members'::regclass loop
    if regexp_replace(r.tbl, '^public\.', '') = any (movable) then
      execute format('update %s set %I = $1 where %I = $2', r.tbl, r.col, r.col) using p_keep, p_dup;
      get diagnostics mv = row_count;
      if mv > 0 then moved := moved || jsonb_build_object(regexp_replace(r.tbl, '^public\.', ''), mv); end if;
    end if;
  end loop;
  perform public.audit_event(me, 'member.merge', jsonb_build_object('removed_member_id', d.id, 'removed_member_no', d.member_no, 'removed_name', d.name, 'removed_contact', d.contact, 'login_removed', (select username from public.profiles where member_id = p_dup), 'kept_member_id', k.id, 'kept_member_no', k.member_no, 'moved', moved));
  perform public.internal_drop_login(p_dup);
  perform set_config('app.allow_member_delete', 'on', true);
  delete from public.members where id = p_dup;
  perform set_config('app.allow_member_delete', 'off', true);
  return moved;
end $$;


revoke all on function public.rpc_delete_member(uuid, text), public.rpc_merge_member(uuid, uuid, text) from public, anon;
grant execute on function public.rpc_delete_member(uuid, text), public.rpc_merge_member(uuid, uuid, text) to authenticated;
notify pgrst, 'reload schema';
