-- 0015 Assembly: announcements, meeting minutes, and secret-ballot votes for the general assembly.
--  * Administrators and treasurers post notices, record meetings and open votes; everyone signed in reads them.
--  * Minutes stay editable while a DRAFT; once marked FINAL they can no longer be changed (only members see FINAL minutes).
--  * A vote is a secret ballot: each active member has one ballot per question and may change it until the vote closes.
--    Nobody can read other people's ballots through the API. Totals are shown to staff as turnout only while a vote is open,
--    and to everyone, with the full breakdown, once it is closed.
-- Run AFTER 0014.

/* ------------------------------------------------------------------ tables */
create table public.announcements (
  id          uuid primary key default gen_random_uuid(),
  title       text not null check (length(trim(title)) between 1 and 140),
  body        text not null check (length(trim(body)) between 1 and 4000),
  pinned      boolean not null default false,
  expires_on  date,
  created_by  uuid not null references public.profiles(id),
  created_at  timestamptz not null default now(),
  archived_at timestamptz,
  archived_by uuid references public.profiles(id)
);

create table public.meetings (
  id            uuid primary key default gen_random_uuid(),
  title         text not null check (length(trim(title)) between 1 and 140),
  kind          text not null default 'regular' check (kind in ('regular','general_assembly','special','officers')),
  held_on       date not null,
  location      text,
  attendee_ids  uuid[] not null default '{}',
  agenda        text,
  minutes       text,
  status        text not null default 'draft' check (status in ('draft','final')),
  created_by    uuid not null references public.profiles(id),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  finalized_by  uuid references public.profiles(id),
  finalized_at  timestamptz
);

create table public.polls (
  id           uuid primary key default gen_random_uuid(),
  question     text not null check (length(trim(question)) between 1 and 300),
  description  text,
  options      jsonb not null check (jsonb_typeof(options) = 'array' and jsonb_array_length(options) between 2 and 8),
  status       text not null default 'open' check (status in ('open','closed')),
  closes_on    date,
  meeting_id   uuid references public.meetings(id),
  created_by   uuid not null references public.profiles(id),
  created_at   timestamptz not null default now(),
  closed_by    uuid references public.profiles(id),
  closed_at    timestamptz,
  eligible_at_close int
);

create table public.votes (
  poll_id     uuid not null references public.polls(id),
  member_id   uuid not null references public.members(id),
  option_idx  int not null check (option_idx >= 0),
  cast_at     timestamptz not null default now(),
  primary key (poll_id, member_id)
);

-- Final minutes cannot be edited or deleted; nothing here is ever deleted.
create function public.meetings_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'Meeting records cannot be deleted.' using errcode = '42501'; end if;
  if old.status = 'final' then raise exception 'Final minutes cannot be changed.' using errcode = '42501'; end if;
  return new;
end $$;
create trigger meetings_guard before update or delete on public.meetings for each row execute function public.meetings_guard();

/* ------------------------------------------------------------------ access */
alter table public.announcements enable row level security;
alter table public.meetings      enable row level security;
alter table public.polls         enable row level security;
alter table public.votes         enable row level security;
revoke all on public.announcements, public.meetings, public.polls, public.votes from anon, authenticated, public;
grant select on public.announcements, public.meetings, public.polls, public.votes to authenticated;

create policy announcements_read on public.announcements for select to authenticated using (
  public.is_staff() or (public.app_role() is not null and archived_at is null and (expires_on is null or expires_on >= public.manila_today())));
create policy meetings_read on public.meetings for select to authenticated using (public.is_staff() or (public.app_role() is not null and status = 'final'));
create policy polls_read on public.polls for select to authenticated using (public.app_role() is not null);
-- ballots: you can see only your own; staff cannot see anyone's choice
create policy votes_read on public.votes for select to authenticated using (member_id = public.app_member_id());

/* ------------------------------------------------------------------ announcements */
create function public.rpc_post_announcement(p_title text, p_body text, p_pinned boolean default false, p_expires date default null) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); v_id uuid;
begin
  if p_expires is not null and p_expires < public.manila_today() then raise exception 'The expiry date is in the past.'; end if;
  insert into public.announcements(title, body, pinned, expires_on, created_by) values (trim(p_title), trim(p_body), coalesce(p_pinned, false), p_expires, me.id) returning id into v_id;
  perform public.audit_event(me, 'announcement.post', jsonb_build_object('id', v_id, 'title', trim(p_title)));
  return v_id;
end $$;

create function public.rpc_archive_announcement(p_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); a public.announcements;
begin
  select * into a from public.announcements where id = p_id for update;
  if a.id is null then raise exception 'Announcement not found.'; end if;
  if a.archived_at is not null then return; end if;
  update public.announcements set archived_at = now(), archived_by = me.id where id = p_id;
  perform public.audit_event(me, 'announcement.archive', jsonb_build_object('id', p_id, 'title', a.title));
end $$;

/* ------------------------------------------------------------------ meetings */
create function public.rpc_save_meeting(p_id uuid, p_title text, p_kind text, p_held_on date, p_location text, p_attendees uuid[], p_agenda text, p_minutes text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); v_id uuid := p_id; v_att uuid[] := coalesce(p_attendees, '{}');
begin
  if p_held_on > public.manila_today() + 1 then raise exception 'A meeting record cannot be dated in the future.'; end if;
  if exists (select 1 from unnest(v_att) a where not exists (select 1 from public.members m where m.id = a)) then raise exception 'Unknown member in the attendance list.'; end if;
  if v_id is null then
    insert into public.meetings(title, kind, held_on, location, attendee_ids, agenda, minutes, created_by)
    values (trim(p_title), p_kind, p_held_on, nullif(trim(coalesce(p_location, '')), ''), v_att, p_agenda, p_minutes, me.id) returning id into v_id;
    perform public.audit_event(me, 'meeting.create', jsonb_build_object('id', v_id, 'title', trim(p_title), 'held_on', p_held_on));
  else
    update public.meetings set title = trim(p_title), kind = p_kind, held_on = p_held_on, location = nullif(trim(coalesce(p_location, '')), ''),
      attendee_ids = v_att, agenda = p_agenda, minutes = p_minutes, updated_at = now() where id = v_id;
    if not found then raise exception 'Meeting not found.'; end if;
    perform public.audit_event(me, 'meeting.update', jsonb_build_object('id', v_id));
  end if;
  return v_id;
end $$;

create function public.rpc_finalize_meeting(p_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); m public.meetings;
begin
  select * into m from public.meetings where id = p_id for update;
  if m.id is null then raise exception 'Meeting not found.'; end if;
  if m.status = 'final' then return; end if;
  if length(trim(coalesce(m.minutes, ''))) = 0 then raise exception 'Write the minutes before finalising.'; end if;
  update public.meetings set status = 'final', finalized_by = me.id, finalized_at = now() where id = p_id;
  perform public.audit_event(me, 'meeting.finalize', jsonb_build_object('id', p_id, 'title', m.title));
end $$;

/* ------------------------------------------------------------------ votes */
create function public.rpc_create_poll(p_question text, p_description text, p_options jsonb, p_closes_on date default null, p_meeting uuid default null) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); v_id uuid; n int;
begin
  if jsonb_typeof(p_options) <> 'array' then raise exception 'Options must be a list.'; end if;
  n := jsonb_array_length(p_options);
  if n < 2 or n > 8 then raise exception 'A vote needs between 2 and 8 options.'; end if;
  if exists (select 1 from jsonb_array_elements_text(p_options) o where length(trim(o)) = 0) then raise exception 'Options cannot be blank.'; end if;
  if (select count(distinct lower(trim(o))) from jsonb_array_elements_text(p_options) o) <> n then raise exception 'Options must all be different.'; end if;
  if p_closes_on is not null and p_closes_on < public.manila_today() then raise exception 'The closing date is in the past.'; end if;
  insert into public.polls(question, description, options, closes_on, meeting_id, created_by)
  values (trim(p_question), nullif(trim(coalesce(p_description, '')), ''), (select jsonb_agg(trim(o) order by ord) from jsonb_array_elements_text(p_options) with ordinality t(o, ord)), p_closes_on, p_meeting, me.id) returning id into v_id;
  perform public.audit_event(me, 'poll.create', jsonb_build_object('id', v_id, 'question', trim(p_question)));
  return v_id;
end $$;

create function public.rpc_cast_vote(p_poll uuid, p_option int) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('member'); p public.polls;
begin
  if me.member_id is null or not exists (select 1 from public.members m where m.id = me.member_id and m.status = 'active') then raise exception 'Only active members can vote.' using errcode = '42501'; end if;
  select * into p from public.polls where id = p_poll;
  if p.id is null then raise exception 'Vote not found.'; end if;
  if p.status <> 'open' or (p.closes_on is not null and p.closes_on < public.manila_today()) then raise exception 'This vote is closed.'; end if;
  if p_option is null or p_option < 0 or p_option >= jsonb_array_length(p.options) then raise exception 'Choose one of the listed options.'; end if;
  insert into public.votes(poll_id, member_id, option_idx) values (p_poll, me.member_id, p_option)
  on conflict (poll_id, member_id) do update set option_idx = excluded.option_idx, cast_at = now();
  -- audit records THAT the member voted, never what they chose
  perform public.audit_event(me, 'poll.vote', jsonb_build_object('poll_id', p_poll));
end $$;

create function public.rpc_close_poll(p_poll uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); p public.polls;
begin
  select * into p from public.polls where id = p_poll for update;
  if p.id is null then raise exception 'Vote not found.'; end if;
  if p.status = 'closed' then return; end if;
  update public.polls set status = 'closed', closed_by = me.id, closed_at = now(), eligible_at_close = (select count(*) from public.members where status = 'active') where id = p_poll;
  perform public.audit_event(me, 'poll.close', jsonb_build_object('id', p_poll, 'question', p.question));
end $$;

-- Results. While a vote is open only turnout is shown (so early totals cannot sway the rest). Once closed, everyone sees the breakdown.
create function public.rpc_poll_results(p_poll uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare p public.polls; v_total int; v_elig int; v_counts jsonb; v_closed boolean;
begin
  perform public.require_role('admin','treasurer','auditor','member');
  select * into p from public.polls where id = p_poll;
  if p.id is null then raise exception 'Vote not found.'; end if;
  v_closed := p.status = 'closed' or (p.closes_on is not null and p.closes_on < public.manila_today());
  select count(*) into v_total from public.votes where poll_id = p_poll;
  v_elig := coalesce(p.eligible_at_close, (select count(*) from public.members where status = 'active'));
  if v_closed then
    select jsonb_agg(coalesce(c.n, 0) order by o.ord) into v_counts
      from jsonb_array_elements(p.options) with ordinality o(opt, ord)
      left join (select option_idx, count(*)::int n from public.votes where poll_id = p_poll group by option_idx) c on c.option_idx = o.ord - 1;
  end if;
  return jsonb_build_object('poll_id', p.id, 'status', case when v_closed then 'closed' else 'open' end, 'total_votes', v_total, 'eligible', v_elig, 'counts', v_counts);
end $$;

revoke execute on function public.meetings_guard() from public, anon, authenticated;
revoke execute on function public.rpc_post_announcement(text, text, boolean, date), public.rpc_archive_announcement(uuid),
  public.rpc_save_meeting(uuid, text, text, date, text, uuid[], text, text), public.rpc_finalize_meeting(uuid),
  public.rpc_create_poll(text, text, jsonb, date, uuid), public.rpc_cast_vote(uuid, int), public.rpc_close_poll(uuid), public.rpc_poll_results(uuid) from public, anon, authenticated;
grant execute on function public.rpc_post_announcement(text, text, boolean, date), public.rpc_archive_announcement(uuid),
  public.rpc_save_meeting(uuid, text, text, date, text, uuid[], text, text), public.rpc_finalize_meeting(uuid),
  public.rpc_create_poll(text, text, jsonb, date, uuid), public.rpc_cast_vote(uuid, int), public.rpc_close_poll(uuid), public.rpc_poll_results(uuid) to authenticated;

notify pgrst, 'reload schema';
