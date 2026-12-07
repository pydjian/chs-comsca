-- 0026 Remembered-device limit, merging a duplicate that has a used login, alert coverage, group-chat history for members, backup log. Run AFTER 0025.

/* ---------------------------------------------------------------- #5 remembered devices */
-- 0 = a remembered device stays signed in until the person signs out. Any other number = that many days after the last password sign-in.
insert into public.org_settings(key, value) values ('remember_days', '0'::jsonb) on conflict do nothing;

create function public.rpc_set_remember_days(p_days int) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin');
begin
  if p_days is null or p_days < 0 or p_days > 365 then raise exception 'Choose between 0 (no limit) and 365 days.'; end if;
  insert into public.org_settings(key, value, updated_by, updated_at) values ('remember_days', to_jsonb(p_days), me.id, now())
    on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at;
  perform public.audit_event(me, 'settings.remember_days', jsonb_build_object('days', p_days));
end $$;

/* ---------------------------------------------------------------- #6 duplicate with a used login */
create function public.internal_login_used(p_member uuid) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  begin perform public.internal_check_login_unused(p_member); return false;
  exception when others then return true; end;
end $$;

-- A used login can't be deleted (the audit trail and other records point at it), and a member login can't exist without its member
-- (database rule). So the duplicate's records move to the real member, its login is switched off, and the duplicate stays on file as
-- inactive and labelled "merged into ...". Nothing permanent is rewritten.
create or replace function public.rpc_merge_member(p_dup uuid, p_keep uuid, p_confirm text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin'); d public.members; k public.members; r record; n bigint; moved jsonb := '{}'::jsonb; mv bigint;
        movable text[] := array['savings_transactions','social_contributions','social_requests','loans'];
        pr public.profiles; used boolean; login_state text := 'none';
begin
  if p_dup = p_keep then raise exception 'Choose two different members.'; end if;
  select * into d from public.members where id = p_dup for update;
  select * into k from public.members where id = p_keep for update;
  if d.id is null or k.id is null then raise exception 'Member not found.'; end if;
  if trim(coalesce(p_confirm, '')) <> d.member_no then raise exception 'Type the duplicate''s member number (%) to confirm.', d.member_no; end if;
  if k.status <> 'active' then raise exception 'The member you keep must be active.'; end if;
  if d.status = 'inactive' and d.name like '% (merged into %)' then raise exception 'This entry was already merged.'; end if;
  if exists (select 1 from public.loans where member_id = p_dup and status <> 'rejected') then
    raise exception '% has loans that are not rejected, which can''t be moved. Deactivate the duplicate instead.', d.name; end if;
  for r in select c.conrelid::regclass::text tbl, a.attname::text col from pg_constraint c
           join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1] where c.contype = 'f' and c.confrelid = 'public.members'::regclass loop
    continue when regexp_replace(r.tbl, '^public\.', '') = 'profiles';
    execute format('select count(*) from %s where %I = $1', r.tbl, r.col) into n using p_dup;
    if n > 0 and not (regexp_replace(r.tbl, '^public\.', '') = any (movable)) then
      raise exception '% has % on record, which are permanent and can''t be moved. Deactivate the duplicate instead.', d.name, public.member_ref_label(r.tbl); end if;
  end loop;
  select * into pr from public.profiles where member_id = p_dup;
  used := pr.id is not null and public.internal_login_used(p_dup);
  for r in select c.conrelid::regclass::text tbl, a.attname::text col from pg_constraint c
           join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1] where c.contype = 'f' and c.confrelid = 'public.members'::regclass loop
    if regexp_replace(r.tbl, '^public\.', '') = any (movable) then
      execute format('update %s set %I = $1 where %I = $2', r.tbl, r.col, r.col) using p_keep, p_dup;
      get diagnostics mv = row_count;
      if mv > 0 then moved := moved || jsonb_build_object(regexp_replace(r.tbl, '^public\.', ''), mv); end if;
    end if;
  end loop;
  if pr.id is null then login_state := 'none'; elsif used then login_state := 'retired'; else login_state := 'removed'; end if;
  perform public.audit_event(me, 'member.merge', jsonb_build_object('removed_member_id', d.id, 'removed_member_no', d.member_no, 'removed_name', d.name, 'removed_contact', d.contact,
    'login', login_state, 'login_username', pr.username, 'kept_member_id', k.id, 'kept_member_no', k.member_no, 'moved', moved));
  if used then
    update public.profiles set status = 'inactive' where id = pr.id;
    update public.members set status = 'inactive', name = d.name || ' (merged into ' || k.member_no || ')' where id = p_dup;
  else
    perform public.internal_drop_login(p_dup);
    perform set_config('app.allow_member_delete', 'on', true);
    delete from public.members where id = p_dup;
    perform set_config('app.allow_member_delete', 'off', true);
  end if;
  return moved || jsonb_build_object('_login', login_state);
end $$;

/* ---------------------------------------------------------------- #7 who receives alerts */
-- One row per active member who has a login: how many devices have alerts on, and what happened to the latest reminder meant for them.
-- "Sent" means the push service accepted it; the phone may still be off or have notifications muted, so this is a guide, not proof of reading.
create function public.rpc_alert_coverage() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin', 'treasurer', 'auditor');
begin
  return jsonb_build_object(
    'configured', coalesce((select value #>> '{}' from public.org_settings where key = 'push_public_key'), '') <> '',
    'members', coalesce((select jsonb_agg(x order by (x->>'devices')::int, x->>'name') from (
      select jsonb_build_object('member_id', m.id, 'member_no', m.member_no, 'name', m.name, 'user_id', p.id,
        'devices', (select count(*) from public.push_subscriptions s where s.user_id = p.id),
        'last_seen', (select max(last_seen_at) from public.push_subscriptions s where s.user_id = p.id),
        'last_title', o.title, 'last_queued', o.created_at, 'last_sent', o.sent_at, 'last_attempts', o.attempts) x
      from public.members m join public.profiles p on p.member_id = m.id and p.status = 'active'
      left join lateral (select title, created_at, sent_at, attempts from public.push_outbox where user_id = p.id order by id desc limit 1) o on true
      where m.status = 'active') t), '[]'::jsonb));
end $$;

/* ---------------------------------------------------------------- #8 what the group was told */
-- Every signed-in member can read the updates officers shared to the group chat (text and date only, not who shared them).
create function public.rpc_group_updates(p_limit int default 40) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if public.app_role() is null then raise exception 'Not signed in.' using errcode = '42501'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('seq', seq, 'at', at, 'kind', detail->>'kind', 'text', detail->>'text') order by seq desc)
    from (select seq, at, detail from public.audit_log where action = 'share.update' order by seq desc limit greatest(1, least(coalesce(p_limit, 40), 200))) a), '[]'::jsonb);
end $$;

/* ---------------------------------------------------------------- #9 backup log */
create function public.rpc_log_backup(p_kind text, p_detail jsonb default '{}') returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin');
begin
  if p_kind not in ('json', 'excel') then raise exception 'Unknown backup type.'; end if;
  perform public.audit_event(me, 'backup.download', jsonb_build_object('kind', p_kind) || coalesce(p_detail, '{}'));
end $$;

revoke all on function public.rpc_set_remember_days(int), public.rpc_merge_member(uuid, uuid, text), public.rpc_alert_coverage(), public.rpc_group_updates(int),
  public.rpc_log_backup(text, jsonb), public.internal_login_used(uuid) from public, anon;
grant execute on function public.rpc_set_remember_days(int), public.rpc_merge_member(uuid, uuid, text), public.rpc_alert_coverage(), public.rpc_group_updates(int),
  public.rpc_log_backup(text, jsonb) to authenticated;
notify pgrst, 'reload schema';
