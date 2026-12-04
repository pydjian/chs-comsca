-- 0017 Push to closed apps. Run AFTER 0016.
-- Phones and computers that turned on "Device alerts" register a Web Push subscription here. When transparency alerts are on
-- (0016) and a push key has been saved, every posted contribution, posted loan payment and released loan is queued in
-- push_outbox by a trigger. The `push-notify` Edge Function (see README) drains the queue and sends the notifications,
-- so devices are alerted even when the app is closed.
--  * push_outbox is private: no one can read it from the app. Only the Edge Function (service role) touches it.
--  * A person can only see and remove their own device subscriptions. Subscribing goes through rpc_push_subscribe.
--  * The VAPID *public* key lives in org_settings (it is public by design). The private key never touches the database.

create table public.push_subscriptions (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references public.profiles(id) on delete cascade,
  endpoint     text not null unique check (endpoint like 'https://%'),
  p256dh       text not null,
  auth         text not null,
  user_agent   text,
  created_at   timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);
create index push_subscriptions_user on public.push_subscriptions(user_id);
alter table public.push_subscriptions enable row level security;
revoke all on public.push_subscriptions from anon, authenticated, public;
grant select, delete on public.push_subscriptions to authenticated;
create policy push_sub_own_read   on public.push_subscriptions for select to authenticated using (user_id = auth.uid());
create policy push_sub_own_delete on public.push_subscriptions for delete to authenticated using (user_id = auth.uid());

create table public.push_outbox (
  id         bigserial primary key,
  ref        text not null unique,          -- same id the in-app feed uses ('c:..', 'r:..', 'l:..'), so duplicates are impossible
  title      text not null,
  body       text not null,
  tag        text not null,
  created_at timestamptz not null default now(),
  sent_at    timestamptz,
  attempts   int not null default 0
);
create index push_outbox_pending on public.push_outbox(id) where sent_at is null;
alter table public.push_outbox enable row level security;
revoke all on public.push_outbox from anon, authenticated, public;

insert into public.org_settings(key, value) values ('push_public_key', '""'::jsonb) on conflict do nothing;

create function public.rpc_push_subscribe(p_endpoint text, p_p256dh text, p_auth text, p_ua text default null) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare uid uuid := auth.uid();
begin
  if public.app_role() is null or uid is null then raise exception 'Not signed in.' using errcode = '42501'; end if;
  if p_endpoint is null or p_endpoint not like 'https://%' or length(p_endpoint) > 2000 or coalesce(p_p256dh, '') = '' or coalesce(p_auth, '') = '' then
    raise exception 'That device subscription is not valid.'; end if;
  -- An endpoint identifies one browser on one device. If someone else signs in there, the subscription follows the current user.
  insert into public.push_subscriptions(user_id, endpoint, p256dh, auth, user_agent)
    values (uid, p_endpoint, p_p256dh, p_auth, left(p_ua, 300))
  on conflict (endpoint) do update set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth,
    user_agent = excluded.user_agent, last_seen_at = now();
end $$;

create function public.rpc_push_unsubscribe(p_endpoint text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if public.app_role() is null then raise exception 'Not signed in.' using errcode = '42501'; end if;
  delete from public.push_subscriptions where endpoint = p_endpoint and user_id = auth.uid();
end $$;

create function public.rpc_set_push_key(p_key text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin'); k text := btrim(coalesce(p_key, ''));
begin
  if k <> '' and k !~ '^[A-Za-z0-9_-]{80,100}$' then raise exception 'That does not look like a VAPID public key (about 87 letters and numbers).'; end if;
  update public.org_settings set value = to_jsonb(k), updated_by = me.id, updated_at = now() where key = 'push_public_key';
  perform public.audit_event(me, 'settings.push_key', jsonb_build_object('set', k <> ''));
end $$;

create function public.rpc_push_status() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin');
begin
  return jsonb_build_object(
    'devices',   (select count(*) from public.push_subscriptions),
    'people',    (select count(distinct user_id) from public.push_subscriptions),
    'pending',   (select count(*) from public.push_outbox where sent_at is null),
    'last_sent', (select max(sent_at) from public.push_outbox));
end $$;

-- Queue one notification. Does nothing unless transparency alerts are on AND a push key has been saved.
create function public.push_enqueue(p_ref text, p_title text, p_body text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not coalesce((select value = 'true'::jsonb from public.org_settings where key = 'transparency_alerts'), false) then return; end if;
  if coalesce((select value #>> '{}' from public.org_settings where key = 'push_public_key'), '') = '' then return; end if;
  insert into public.push_outbox(ref, title, body, tag) values (p_ref, p_title, p_body, 't:' || p_ref) on conflict (ref) do nothing;
end $$;

create function public.peso_text(p_centavos bigint) returns text language sql immutable as
$$ select '₱' || to_char(p_centavos / 100.0, 'FM999,999,999,990.00') $$;

create function public.push_on_contribution() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.kind = 'contribution' then
    perform public.push_enqueue('c:' || new.id, 'Contribution posted',
      (select name from public.members where id = new.member_id) || ' contributed ' || public.peso_text(new.amount) || ' to savings.');
  end if; return null;
end $$;
create trigger push_contribution after insert on public.savings_transactions for each row execute function public.push_on_contribution();

create function public.push_on_repayment() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.push_enqueue('r:' || new.id, 'Loan payment posted',
    (select name from public.members where id = new.member_id) || ' paid ' || public.peso_text(new.amount) || ' towards a loan instalment.');
  return null;
end $$;
create trigger push_repayment after insert on public.repayments for each row execute function public.push_on_repayment();

create function public.push_on_loan_release() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.push_enqueue('l:' || new.id, 'Loan released',
    (select name from public.members where id = new.member_id) || ' received a loan of ' || public.peso_text(new.principal) || '.');
  return null;
end $$;
create trigger push_loan_release after update on public.loans for each row
  when (old.disbursed_at is null and new.disbursed_at is not null) execute function public.push_on_loan_release();

revoke all on function public.push_enqueue(text, text, text), public.push_on_contribution(), public.push_on_repayment(), public.push_on_loan_release() from public, anon, authenticated;
revoke all on function public.rpc_push_subscribe(text, text, text, text), public.rpc_push_unsubscribe(text), public.rpc_set_push_key(text), public.rpc_push_status() from public, anon;
grant execute on function public.rpc_push_subscribe(text, text, text, text), public.rpc_push_unsubscribe(text), public.rpc_set_push_key(text), public.rpc_push_status() to authenticated;
notify pgrst, 'reload schema';
