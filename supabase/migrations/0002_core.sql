-- 0002 core: caller identity, policy, audit chain, journal posting, members, profiles.
-- Every rpc_* function is SECURITY DEFINER, pins search_path, and checks the caller's role itself.

/* ------------------------------------------------------------ identity */
create function public.app_role() returns text language sql stable security definer set search_path = public, pg_temp as
$$ select role from public.profiles where id = auth.uid() and status = 'active' $$;

create function public.app_member_id() returns uuid language sql stable security definer set search_path = public, pg_temp as
$$ select member_id from public.profiles where id = auth.uid() and status = 'active' $$;

create function public.is_staff() returns boolean language sql stable security definer set search_path = public, pg_temp as
$$ select coalesce(public.app_role() in ('admin','treasurer','auditor'), false) $$;

create function public.require_role(variadic roles text[]) returns public.profiles
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare p public.profiles;
begin
  select * into p from public.profiles where id = auth.uid() and status = 'active';
  if p.id is null then raise exception 'Not signed in, or this account is deactivated.' using errcode = '42501'; end if;
  if not (p.role = any (roles)) then raise exception 'Access denied: % cannot do this.', p.role using errcode = '42501'; end if;
  return p;
end $$;

/* --------------------------------------------------------- hash chains */
create function public.chain_hash(prev text, payload text) returns text language sql immutable as
$$ select encode(sha256(convert_to(prev || payload, 'UTF8')), 'hex') $$;

create function public.audit_payload(seq bigint, at timestamptz, actor uuid, action text, detail jsonb) returns text language sql immutable as
$$ select seq || '|' || to_char(at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') || '|' || coalesce(actor::text,'') || '|' || action || '|' || detail::text $$;

create function public.audit_event(p_actor public.profiles, p_action text, p_detail jsonb default '{}') returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare h public.chain_heads; v_seq bigint; v_at timestamptz := clock_timestamp(); v_hash text;
begin
  select * into h from public.chain_heads where name = 'audit' for update;
  v_seq := h.last_seq + 1;
  v_hash := public.chain_hash(h.last_hash, public.audit_payload(v_seq, v_at, p_actor.id, p_action, p_detail));
  insert into public.audit_log(seq, at, actor_id, actor_name, action, detail, prev_hash, hash)
    values (v_seq, v_at, p_actor.id, coalesce(p_actor.full_name, 'System'), p_action, p_detail, h.last_hash, v_hash);
  update public.chain_heads set last_seq = v_seq, last_hash = v_hash where name = 'audit';
end $$;

/* ------------------------------------------------------------- journal */
create function public.entry_payload(p_seq bigint, p_id uuid, p_date date, p_memo text, p_cycle uuid, p_ref_type text,
                                     p_ref_id uuid, p_reverses uuid, p_by uuid, p_lines text) returns text language sql immutable as
$$ select p_seq || '|' || p_id || '|' || p_date || '|' || p_memo || '|' || coalesce(p_cycle::text,'') || '|' || coalesce(p_ref_type,'') || '|' ||
          coalesce(p_ref_id::text,'') || '|' || coalesce(p_reverses::text,'') || '|' || coalesce(p_by::text,'') || '|' || p_lines $$;

-- Internal: not granted to clients. p_lines = [{"code":"1000","dr":5000},{"code":"2000","cr":5000}]
create function public.post_journal(p_actor uuid, p_date date, p_memo text, p_cycle uuid, p_ref_type text, p_ref_id uuid,
                                    p_lines jsonb, p_reverses uuid default null) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare h public.chain_heads; v_id uuid := gen_random_uuid(); v_seq bigint; v_text text; v_hash text;
        r record; v_dr bigint := 0; v_cr bigint := 0; v_n int := 0;
begin
  if p_memo is null or length(trim(p_memo)) = 0 then raise exception 'A journal entry requires a memo.'; end if;
  create temp table if not exists _pj_lines (n int, code text, dr bigint, cr bigint) on commit drop;
  delete from _pj_lines;
  insert into _pj_lines
    select row_number() over (), l->>'code', coalesce((l->>'dr')::bigint, 0), coalesce((l->>'cr')::bigint, 0)
    from jsonb_array_elements(p_lines) l
    where coalesce((l->>'dr')::bigint, 0) <> 0 or coalesce((l->>'cr')::bigint, 0) <> 0;
  for r in select * from _pj_lines loop
    if r.dr < 0 or r.cr < 0 then raise exception 'Amounts cannot be negative.'; end if;
    if r.dr > 0 and r.cr > 0 then raise exception 'A line cannot be both debit and credit.'; end if;
    if not exists (select 1 from public.accounts where code = r.code) then raise exception 'Unknown account code: %', r.code; end if;
    v_dr := v_dr + r.dr; v_cr := v_cr + r.cr; v_n := v_n + 1;
  end loop;
  if v_n < 2 then raise exception 'A journal entry needs at least two lines.'; end if;
  if v_dr <> v_cr then raise exception 'Unbalanced entry: debits % <> credits %.', v_dr, v_cr; end if;
  if v_dr = 0 then raise exception 'Zero-value entries are not permitted.'; end if;

  select * into h from public.chain_heads where name = 'journal' for update;   -- serialises all postings
  v_seq := h.last_seq + 1;
  select string_agg(code || ':' || dr || ':' || cr, ';' order by n) into v_text from _pj_lines;
  v_hash := public.chain_hash(h.last_hash, public.entry_payload(v_seq, v_id, p_date, p_memo, p_cycle, p_ref_type, p_ref_id, p_reverses, p_actor, v_text));

  insert into public.journal_entries(id, seq, entry_date, memo, cycle_id, ref_type, ref_id, reverses_id, created_by, prev_hash, hash)
    values (v_id, v_seq, p_date, p_memo, p_cycle, p_ref_type, p_ref_id, p_reverses, p_actor, h.last_hash, v_hash);
  insert into public.journal_lines(entry_id, line_no, account_code, debit, credit) select v_id, n, code, dr, cr from _pj_lines;
  for r in select * from _pj_lines loop
    update public.account_balances set debit_total = debit_total + r.dr, credit_total = credit_total + r.cr where code = r.code;
  end loop;
  update public.chain_heads set last_seq = v_seq, last_hash = v_hash where name = 'journal';
  return v_id;
end $$;

create function public.assert_funds(p_code text, p_amount bigint, p_label text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v bigint;
begin
  select debit_total - credit_total into v from public.account_balances where code = p_code;
  if v < p_amount then raise exception 'Not enough % on hand: available %, needed %.', p_label, to_char(v/100.0,'FM999,999,990.00'), to_char(p_amount/100.0,'FM999,999,990.00'); end if;
end $$;

create function public.cash_account(p_method text) returns text language sql immutable as
$$ select case p_method when 'cash' then '1000' else '1010' end $$;

/* -------------------------------------------------------------- policy */
create function public.validate_policy(v jsonb) returns void language plpgsql immutable as $$
declare k text;
begin
  foreach k in array array['org_name','share_value','min_contribution','max_contribution','cycle_months','loan_rate_pct','loan_multiplier',
                           'loan_term_months','grace_days','penalty_rate_pct','payout_pct','dual_control_threshold','digital_methods','require_digital_ref'] loop
    if not v ? k then raise exception 'Policy is missing "%".', k; end if;
  end loop;
  if (v->>'min_contribution')::bigint <= 0 or (v->>'min_contribution')::bigint > (v->>'max_contribution')::bigint then raise exception 'Minimum contribution must be positive and not above the maximum.'; end if;
  if (v->>'share_value')::bigint <= 0 then raise exception 'Share value must be positive.'; end if;
  if (v->>'cycle_months')::int not between 1 and 60 then raise exception 'Cycle length must be 1-60 months.'; end if;
  if (v->>'loan_rate_pct')::numeric not between 0 and 20 then raise exception 'Loan interest must be 0-20%% per month.'; end if;
  if (v->>'loan_multiplier')::numeric not between 0.5 and 10 then raise exception 'Borrowing limit must be 0.5-10x savings.'; end if;
  if (v->>'loan_term_months')::int not between 1 and 60 then raise exception 'Loan term must be 1-60 months.'; end if;
  if (v->>'grace_days')::int not between 0 and 60 then raise exception 'Grace period must be 0-60 days.'; end if;
  if (v->>'penalty_rate_pct')::numeric < 0 then raise exception 'Penalty cannot be negative.'; end if;
  if (v->>'payout_pct')::numeric not between 0 and 100 then raise exception 'Share-out must be 0-100%% of net income.'; end if;
  if jsonb_typeof(v->'digital_methods') <> 'array' or jsonb_array_length(v->'digital_methods') = 0 then raise exception 'Add at least one digital channel.'; end if;
end $$;

create function public.default_policy() returns jsonb language sql immutable as $$
  select jsonb_build_object('org_name','Cabalinadan High School CoMSCA','share_value',10000,'min_contribution',5000,'max_contribution',5000000,
    'cycle_months',12,'loan_rate_pct',2,'loan_multiplier',3,'loan_term_months',12,'grace_days',15,'penalty_rate_pct',1,'payout_pct',70,
    'dual_control_threshold',500000,'digital_methods',jsonb_build_array('GCash','Maya','Bank Transfer'),'require_digital_ref',true) $$;

create function public.policy_at(p_date date) returns public.policy_versions language sql stable security definer set search_path = public, pg_temp as
$$ select * from public.policy_versions where status = 'approved' and effective_from <= p_date order by effective_from desc, version desc limit 1 $$;

-- The few settings every signed-in user may know (member loan estimator, forms).
create function public.rpc_public_policy() returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v jsonb;
begin
  perform public.require_role('admin','treasurer','auditor','member');
  v := (public.policy_at(public.manila_today())).values;
  return jsonb_build_object('org_name', v->'org_name','loan_multiplier', v->'loan_multiplier','loan_rate_pct', v->'loan_rate_pct',
    'loan_term_months', v->'loan_term_months','min_contribution', v->'min_contribution','max_contribution', v->'max_contribution',
    'share_value', v->'share_value','digital_methods', v->'digital_methods','require_digital_ref', v->'require_digital_ref','grace_days', v->'grace_days');
end $$;

create function public.rpc_propose_policy(p_values jsonb, p_effective date, p_note text default null) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin'); v jsonb; v_id uuid;
begin
  if p_effective < public.manila_today() then raise exception 'The effective date cannot be in the past.'; end if;
  v := (public.policy_at(public.manila_today())).values || coalesce(p_values, '{}');
  perform public.validate_policy(v);
  insert into public.policy_versions(effective_from, values, note, proposed_by) values (p_effective, v, p_note, me.id) returning id into v_id;
  perform public.audit_event(me, 'policy.propose', jsonb_build_object('policy_id', v_id, 'effective_from', p_effective, 'changes', p_values));
  return v_id;
end $$;

create function public.rpc_decide_policy(p_id uuid, p_approve boolean, p_note text default null) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin'); p public.policy_versions;
begin
  select * into p from public.policy_versions where id = p_id for update;
  if p.id is null then raise exception 'Policy proposal not found.'; end if;
  if p.status <> 'pending' then raise exception 'This proposal was already %.', p.status; end if;
  if p.proposed_by = me.id then raise exception 'Two-person rule: a different administrator must decide on your proposal.'; end if;
  if p_approve and p.effective_from < public.manila_today() then raise exception 'The effective date has passed. Propose it again with a current date.'; end if;
  if not p_approve and (p_note is null or length(trim(p_note)) = 0) then raise exception 'Give a reason for rejecting.'; end if;
  update public.policy_versions set status = case when p_approve then 'approved' else 'rejected' end, decided_by = me.id, decided_at = now(), decision_note = p_note where id = p_id;
  perform public.audit_event(me, case when p_approve then 'policy.approve' else 'policy.reject' end, jsonb_build_object('policy_id', p_id, 'version', p.version));
end $$;

/* ------------------------------------------------------ bootstrap + users */
-- One-time setup code, inserted by the project owner in the SQL editor (see README). Stops a stranger who finds the
-- site first from claiming the administrator account.
create table public.app_setup (code text primary key check (length(code) >= 12));
alter table public.app_setup enable row level security;
revoke all on public.app_setup from anon, authenticated, public;

create function public.rpc_is_setup() returns boolean language sql stable security definer set search_path = public, pg_temp as
$$ select exists (select 1 from public.profiles) $$;

-- The first account to present the setup code becomes the administrator. Refuses once any profile exists.
create function public.rpc_bootstrap_admin(p_code text, p_username text, p_full_name text, p_cycle_name text, p_start date, p_months int, p_policy jsonb default '{}')
returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare v_uid uuid := auth.uid(); me public.profiles; v_pol jsonb; v_pid uuid; v_cycle uuid;
begin
  if v_uid is null then raise exception 'Sign in first.' using errcode = '42501'; end if;
  lock table public.profiles in share row exclusive mode;
  if exists (select 1 from public.profiles) then raise exception 'This association is already set up.' using errcode = '42501'; end if;
  if not exists (select 1 from public.app_setup where code = p_code) then raise exception 'Wrong setup code.' using errcode = '42501'; end if;
  delete from public.app_setup;
  insert into public.profiles(id, username, full_name, role) values (v_uid, lower(trim(p_username)), trim(p_full_name), 'admin') returning * into me;
  v_pol := public.default_policy() || coalesce(p_policy, '{}') || jsonb_build_object('cycle_months', p_months);
  perform public.validate_policy(v_pol);
  insert into public.policy_versions(effective_from, values, status, proposed_by, decided_by, decided_at, note)
    values (least(p_start, public.manila_today()), v_pol, 'approved', me.id, me.id, now(), 'Initial policy set at setup') returning id into v_pid;
  insert into public.cycles(name, start_date, end_date, months, created_by) values (p_cycle_name, p_start, (p_start + make_interval(months => p_months))::date, p_months, me.id) returning id into v_cycle;
  perform public.audit_event(me, 'system.setup', jsonb_build_object('org', v_pol->>'org_name'));
  return me.id;
end $$;

-- Service-role only (called by the create-user Edge Function after it makes the Auth user).
create function public.internal_create_profile(p_id uuid, p_username text, p_full_name text, p_role text, p_member_id uuid, p_actor uuid)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare actor public.profiles;
begin
  select * into actor from public.profiles where id = p_actor and role = 'admin' and status = 'active';
  if actor.id is null then raise exception 'Only an active administrator can create users.'; end if;
  if p_role = 'member' and p_member_id is null then raise exception 'A member login must be linked to a member record.'; end if;
  insert into public.profiles(id, username, full_name, role, member_id) values (p_id, lower(trim(p_username)), trim(p_full_name), p_role, case when p_role = 'member' then p_member_id end);
  perform public.audit_event(actor, 'user.create', jsonb_build_object('user_id', p_id, 'username', lower(trim(p_username)), 'role', p_role));
exception when unique_violation then raise exception 'That username (or member) already has a login.';
end $$;

create function public.rpc_set_user_status(p_user uuid, p_status text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin'); u public.profiles;
begin
  if p_status not in ('active','inactive') then raise exception 'Invalid status.'; end if;
  select * into u from public.profiles where id = p_user for update;
  if u.id is null then raise exception 'User not found.'; end if;
  if u.id = me.id then raise exception 'You cannot change your own status.'; end if;
  if p_status = 'inactive' and u.role = 'admin' and (select count(*) from public.profiles where role = 'admin' and status = 'active') <= 1 then
    raise exception 'You cannot deactivate the only active administrator.'; end if;
  update public.profiles set status = p_status where id = p_user;
  perform public.audit_event(me, 'user.status', jsonb_build_object('user_id', p_user, 'status', p_status));
end $$;

/* ------------------------------------------------------------- members */
create function public.rpc_next_member_no() returns text language plpgsql stable security definer set search_path = public, pg_temp as $$
declare best record;
begin
  perform public.require_role('admin','treasurer');
  select m[1] as prefix, m[2] as digits into best from (select regexp_match(member_no, '^(.*?)(\d+)$') m from public.members) s
    where m is not null order by m[2]::numeric desc limit 1;
  if best is null then return 'M-001'; end if;
  return best.prefix || lpad((best.digits::numeric + 1)::text, length(best.digits), '0');
end $$;

create function public.rpc_create_member(p_member_no text, p_name text, p_contact text default null, p_address text default null, p_joined date default null)
returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer'); v_id uuid;
begin
  if length(trim(coalesce(p_member_no,''))) = 0 or length(trim(coalesce(p_name,''))) = 0 then raise exception 'Member number and name are required.'; end if;
  insert into public.members(member_no, name, contact, address, joined_at, created_by)
    values (trim(p_member_no), trim(p_name), nullif(trim(p_contact),''), nullif(trim(p_address),''), coalesce(p_joined, public.manila_today()), me.id) returning id into v_id;
  perform public.audit_event(me, 'member.create', jsonb_build_object('member_id', v_id, 'member_no', trim(p_member_no)));
  return v_id;
exception when unique_violation then raise exception 'That member number is already in use.';
end $$;

create function public.rpc_update_member(p_id uuid, p_name text, p_contact text, p_address text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer');
begin
  if length(trim(coalesce(p_name,''))) = 0 then raise exception 'Name cannot be empty.'; end if;
  update public.members set name = trim(p_name), contact = nullif(trim(p_contact),''), address = nullif(trim(p_address),'') where id = p_id;
  if not found then raise exception 'Member not found.'; end if;
  perform public.audit_event(me, 'member.update', jsonb_build_object('member_id', p_id));
end $$;

create function public.rpc_set_member_status(p_id uuid, p_status text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare me public.profiles := public.require_role('admin','treasurer');
begin
  if p_status not in ('active','inactive') then raise exception 'Invalid status.'; end if;
  update public.members set status = p_status where id = p_id;
  if not found then raise exception 'Member not found.'; end if;
  perform public.audit_event(me, 'member.status', jsonb_build_object('member_id', p_id, 'status', p_status));
end $$;

-- Service-role only: lets the Edge Function leave an audit trail for actions that happen outside SQL.
create function public.internal_audit(p_actor uuid, p_action text, p_detail jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare actor public.profiles;
begin
  select * into actor from public.profiles where id = p_actor and role = 'admin' and status = 'active';
  if actor.id is null then raise exception 'Only an active administrator can log this.'; end if;
  perform public.audit_event(actor, p_action, coalesce(p_detail, '{}'));
end $$;
