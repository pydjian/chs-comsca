-- CoMSCA CHS · online edition · 0001 schema
-- All money is bigint CENTAVOS. All business dates are Asia/Manila calendar dates.
-- Clients NEVER write these tables directly: they call rpc_* functions (0002+), which run
-- as one transaction each and check the caller's role. See 0004 for grants + row-level security.

create or replace function public.manila_today() returns date
language sql stable as $$ select (now() at time zone 'Asia/Manila')::date $$;

/* ------------------------------------------------------------------ people */

create table public.members (
  id          uuid primary key default gen_random_uuid(),
  member_no   text not null unique,
  name        text not null check (length(trim(name)) > 0),
  contact     text,
  address     text,
  joined_at   date not null default public.manila_today(),
  status      text not null default 'active' check (status in ('active','inactive')),
  created_by  uuid,
  created_at  timestamptz not null default now()
);

-- One profile per Supabase Auth user. Members log in too; their profile points at their member record.
create table public.profiles (
  id          uuid primary key references auth.users(id) on delete restrict,
  username    text not null unique check (username = lower(username) and length(username) >= 3),
  full_name   text not null,
  role        text not null check (role in ('admin','treasurer','auditor','member')),
  member_id   uuid unique references public.members(id),
  status      text not null default 'active' check (status in ('active','inactive')),
  created_at  timestamptz not null default now(),
  check ((role = 'member') = (member_id is not null))
);
alter table public.members add constraint members_created_by_fk foreign key (created_by) references public.profiles(id);

/* ----------------------------------------------------------------- policy */
-- Versioned, effective-dated, approved by a different admin than the proposer.
create table public.policy_versions (
  id             uuid primary key default gen_random_uuid(),
  version        int generated always as identity unique,
  effective_from date not null,
  status         text not null default 'pending' check (status in ('pending','approved','rejected')),
  values         jsonb not null,
  note           text,
  proposed_by    uuid references public.profiles(id),   -- null only for the bootstrap policy
  proposed_at    timestamptz not null default now(),
  decided_by     uuid references public.profiles(id),
  decided_at     timestamptz,
  decision_note  text
);

/* ----------------------------------------------------------------- cycles */
create table public.cycles (
  id            uuid primary key default gen_random_uuid(),
  name          text not null,
  start_date    date not null,
  end_date      date not null check (end_date > start_date),
  months        int  not null check (months between 1 and 60),
  status        text not null default 'active' check (status in ('active','closed')),
  created_by    uuid references public.profiles(id),
  created_at    timestamptz not null default now(),
  closed_at     timestamptz,
  closed_by     uuid references public.profiles(id),
  net_income    bigint,
  dividend_pool bigint
);
create unique index one_active_cycle on public.cycles ((true)) where status = 'active';

/* ----------------------------------------------------------------- ledger */
create table public.accounts (
  code   text primary key,
  name   text not null,
  type   text not null check (type in ('asset','liability','equity','income','expense')),
  normal text not null check (normal in ('debit','credit'))
);
insert into public.accounts values
 ('1000','Cash on Hand','asset','debit'),          ('1010','Digital Wallet / Bank','asset','debit'),
 ('1100','Loans Receivable','asset','debit'),      ('2000','Member Savings','liability','credit'),
 ('2100','Dividends Payable','liability','credit'),('3000','Retained Earnings','equity','credit'),
 ('4000','Interest Income','income','credit'),     ('4100','Membership Fees','income','credit'),
 ('4200','Penalty Income','income','credit'),      ('5000','Operating Expenses','expense','debit');

create table public.chain_heads (name text primary key, last_seq bigint not null default 0, last_hash text not null default 'GENESIS');
insert into public.chain_heads(name) values ('journal'), ('audit');

-- Running totals, maintained under the journal chain lock; lets us check cash sufficiency in O(1).
create table public.account_balances (
  code text primary key references public.accounts(code),
  debit_total bigint not null default 0, credit_total bigint not null default 0
);
insert into public.account_balances(code) select code from public.accounts;

create table public.journal_entries (
  id          uuid primary key default gen_random_uuid(),
  seq         bigint not null unique,
  entry_date  date not null,
  memo        text not null check (length(trim(memo)) > 0),
  cycle_id    uuid references public.cycles(id),
  ref_type    text,
  ref_id      uuid,
  reverses_id uuid references public.journal_entries(id),
  created_by  uuid references public.profiles(id),
  created_at  timestamptz not null default now(),
  prev_hash   text not null,
  hash        text not null
);
create unique index journal_one_reversal on public.journal_entries(reverses_id) where reverses_id is not null;

create table public.journal_lines (
  entry_id     uuid not null references public.journal_entries(id),
  line_no      int  not null,
  account_code text not null references public.accounts(code),
  debit        bigint not null default 0 check (debit  >= 0),
  credit       bigint not null default 0 check (credit >= 0),
  primary key (entry_id, line_no),
  check ((debit > 0) <> (credit > 0))
);
create index journal_lines_account on public.journal_lines(account_code);
create index journal_entries_cycle on public.journal_entries(cycle_id, entry_date);

create table public.audit_log (
  seq        bigint primary key,
  at         timestamptz not null default now(),
  actor_id   uuid,
  actor_name text not null,
  action     text not null,
  detail     jsonb not null default '{}',
  prev_hash  text not null,
  hash       text not null
);
create index audit_log_action on public.audit_log(action);

/* ----------------------------------------------------------------- savings */
create table public.savings_transactions (
  id              uuid primary key default gen_random_uuid(),
  member_id       uuid not null references public.members(id),
  cycle_id        uuid not null references public.cycles(id),
  kind            text not null check (kind in ('contribution','withdrawal')),
  amount          bigint not null check (amount > 0),
  method          text not null check (method in ('cash','digital')),
  channel         text,
  reference       text,
  tx_date         date not null,
  note            text,
  journal_id      uuid not null references public.journal_entries(id),
  idempotency_key text not null unique,
  created_by      uuid not null references public.profiles(id),
  created_at      timestamptz not null default now(),
  -- Corrections are compensating journal entries; the original row is flagged, never edited or deleted.
  reversed_at          timestamptz,
  reversed_by          uuid references public.profiles(id),
  reversal_reason      text,
  reversal_journal_id  uuid references public.journal_entries(id)
);
create index savings_member on public.savings_transactions(member_id, tx_date);
create index savings_cycle  on public.savings_transactions(cycle_id);

/* ------------------------------------------------------------------- loans */
create table public.loans (
  id                  uuid primary key default gen_random_uuid(),
  member_id           uuid not null references public.members(id),
  cycle_id            uuid not null references public.cycles(id),
  policy_id           uuid not null references public.policy_versions(id),   -- terms are frozen at request time
  principal           bigint not null check (principal > 0),
  term_months         int not null check (term_months between 1 and 60),
  rate_pct            numeric(7,3) not null check (rate_pct between 0 and 20),
  grace_days          int not null check (grace_days >= 0),
  penalty_rate_pct    numeric(7,3) not null check (penalty_rate_pct >= 0),
  purpose             text,
  status              text not null default 'pending' check (status in ('pending','approved','rejected','active','closed')),
  requested_by        uuid not null references public.profiles(id),
  requested_by_member boolean not null default false,
  requested_at        timestamptz not null default now(),
  decided_by          uuid references public.profiles(id),
  decided_at          timestamptz,
  rejection_reason    text,
  disbursed_at        date,
  disbursed_by        uuid references public.profiles(id),
  disbursement_method text check (disbursement_method in ('cash','digital')),
  release_journal_id  uuid references public.journal_entries(id),
  closed_at           date,
  idempotency_key     text unique
);
create index loans_member on public.loans(member_id);
create index loans_status on public.loans(status);

create table public.loan_installments (
  loan_id        uuid not null references public.loans(id),
  n              int  not null,
  due_date       date not null,
  grace_until    date not null,
  principal      bigint not null check (principal >= 0),
  interest       bigint not null check (interest >= 0),
  paid_principal bigint not null default 0 check (paid_principal >= 0),
  paid_interest  bigint not null default 0 check (paid_interest >= 0),
  paid_penalty   bigint not null default 0 check (paid_penalty >= 0),
  primary key (loan_id, n),
  check (paid_principal <= principal and paid_interest <= interest)
);

create table public.repayments (
  id              uuid primary key default gen_random_uuid(),
  loan_id         uuid not null references public.loans(id),
  member_id       uuid not null references public.members(id),
  amount          bigint not null check (amount > 0),
  principal_paid  bigint not null,
  interest_paid   bigint not null,
  penalty_paid    bigint not null,
  method          text not null check (method in ('cash','digital')),
  reference       text,
  pay_date        date not null,
  journal_id      uuid not null references public.journal_entries(id),
  idempotency_key text not null unique,
  created_by      uuid not null references public.profiles(id),
  created_at      timestamptz not null default now(),
  check (principal_paid + interest_paid + penalty_paid = amount)
);
create index repayments_loan on public.repayments(loan_id);

/* --------------------------------------------------------------- dividends */
create table public.dividends (
  id              uuid primary key default gen_random_uuid(),
  cycle_id        uuid not null references public.cycles(id),
  member_id       uuid not null references public.members(id),
  avg_balance     bigint not null,
  rate            numeric(14,10) not null,
  share           bigint not null check (share > 0),
  created_at      timestamptz not null default now(),
  paid_at         timestamptz,
  paid_by         uuid references public.profiles(id),
  paid_method     text check (paid_method in ('cash','digital')),
  paid_journal_id uuid references public.journal_entries(id),
  unique (cycle_id, member_id)
);

/* ------------------------------------------------------- integrity guards */
create function public.forbid_change() returns trigger language plpgsql as $$
begin raise exception '% on % is not allowed: posted financial records are permanent (use a compensating entry)', tg_op, tg_table_name using errcode = '42501'; end $$;

create trigger journal_entries_immutable before update or delete on public.journal_entries for each row execute function public.forbid_change();
create trigger journal_lines_immutable   before update or delete on public.journal_lines   for each row execute function public.forbid_change();
create trigger audit_log_immutable       before update or delete on public.audit_log       for each row execute function public.forbid_change();
create trigger repayments_immutable      before update or delete on public.repayments      for each row execute function public.forbid_change();

create function public.forbid_delete() returns trigger language plpgsql as $$
begin raise exception 'DELETE on % is not allowed', tg_table_name using errcode = '42501'; end $$;
create trigger savings_no_delete   before delete on public.savings_transactions for each row execute function public.forbid_delete();
create trigger loans_no_delete     before delete on public.loans               for each row execute function public.forbid_delete();
create trigger inst_no_delete      before delete on public.loan_installments    for each row execute function public.forbid_delete();
create trigger dividends_no_delete before delete on public.dividends           for each row execute function public.forbid_delete();
create trigger members_no_delete   before delete on public.members             for each row execute function public.forbid_delete();

-- Every journal entry must balance and have >= 2 lines, checked at commit.
create function public.check_entry_balanced() returns trigger language plpgsql as $$
declare d bigint; c bigint; n int;
begin
  select coalesce(sum(debit),0), coalesce(sum(credit),0), count(*) into d, c, n from public.journal_lines where entry_id = new.entry_id;
  if n < 2 or d <> c or d = 0 then raise exception 'Unbalanced journal entry % (debits %, credits %, lines %)', new.entry_id, d, c, n; end if;
  return null;
end $$;
create constraint trigger journal_balanced after insert on public.journal_lines
  deferrable initially deferred for each row execute function public.check_entry_balanced();
