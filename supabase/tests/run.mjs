// Database test-suite: runs the real migrations on Postgres (PGlite) and exercises roles, RLS and money rules.
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const db = new PGlite();
let pass = 0, fail = 0; const failures = [];

await db.exec(`
  create role anon nologin; create role authenticated nologin; create role service_role nologin;
  create schema auth;
  create table auth.users (id uuid primary key default gen_random_uuid());
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create table auth.mfa_factors (id uuid primary key default gen_random_uuid(), user_id uuid, status text);
  create function auth.jwt() returns jsonb language sql stable as $$ select jsonb_build_object('aal', coalesce(nullif(current_setting('request.jwt.claim.aal', true), ''), 'aal1')) $$;
  grant usage on schema public to anon, authenticated, service_role; grant usage on schema auth to authenticated;
`);
const dir = path.join(here, '..', 'migrations');
for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
  try { await db.exec(readFileSync(path.join(dir, f), 'utf8')); console.log('migrated', f); }
  catch (e) { console.error('MIGRATION FAILED', f, e.message); process.exit(1); }
}

const uid = async () => (await db.query('insert into auth.users default values returning id')).rows[0].id;
async function as(user, sql, params = []) {
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [user || '']);
  await db.exec('set role authenticated');
  try { return await db.query(sql, params); } finally { await db.exec('reset role'); }
}
const rpc = (u, fn, ...args) => as(u, `select public.${fn}(${args.map((_, i) => '$' + (i + 1)).join(',')}) as r`, args).then(r => r.rows[0].r);
const su = (sql, p = []) => db.query(sql, p).then(r => r.rows);
async function test(name, fn) { try { await fn(); pass++; console.log('  ok  ', name); } catch (e) { fail++; failures.push(name + ': ' + e.message); console.log('  FAIL', name, '->', e.message); } }
async function rejects(p, re) { try { await p; } catch (e) { if (re && !re.test(e.message)) throw new Error('wrong error: ' + e.message); return; } throw new Error('expected an error' + (re ? ' matching ' + re : '')); }
const eq = (a, b, m = '') => { if (String(a) !== String(b)) throw new Error(`${m} expected ${b}, got ${a}`); };
let k = 0; const key = () => 'key-' + (++k) + '-xxxxxxxx';
const today = (await su(`select public.manila_today()::text d`))[0].d;

// users
const A1 = await uid(), A2 = await uid(), T = await uid(), AU = await uid(), MU = await uid(), MU2 = await uid(), NOBODY = await uid();
const createUser = (id, name, role, member) => su(`select public.internal_create_profile($1,$2,$3,$4,$5,$6)`, [id, name, name, role, member, A1]);

console.log('\nSetup & access');
await test('only the first sign-in can bootstrap; second is refused', async () => {
  await su(`insert into app_setup values ('correct-horse-battery')`);
  eq((await as(null, `select public.rpc_is_setup() r`)).rows[0].r, false);
  await rejects(rpc(A1, 'rpc_bootstrap_admin', 'wrong-code-0000', 'admin1', 'Admin One', 'Cycle 1', '2026-01-01', 1, '{}'), /Wrong setup code/);
  await rpc(A1, 'rpc_bootstrap_admin', 'correct-horse-battery', 'admin1', 'Admin One', 'Cycle 1', '2026-01-01', 1, '{}');
  eq((await su(`select count(*)::int n from app_setup`))[0].n, 0, 'code consumed');
  await rejects(rpc(A2, 'rpc_bootstrap_admin', 'correct-horse-battery', 'hacker', 'Hacker', 'X', '2026-01-01', 1, '{}'), /already set up/);
});
await createUser(A2, 'admin2', 'admin', null);
await createUser(T, 'treasurer', 'treasurer', null);
await createUser(AU, 'auditor', 'auditor', null);

let M1, M2;
await test('treasurer creates members; auditor and strangers cannot', async () => {
  M1 = await rpc(T, 'rpc_create_member', 'M-001', 'Ana Reyes', null, null, null);
  M2 = await rpc(T, 'rpc_create_member', 'M-002', 'Ben Cruz', null, null, null);
  await rejects(rpc(AU, 'rpc_create_member', 'M-003', 'X', null, null, null), /denied/);
  await rejects(rpc(NOBODY, 'rpc_create_member', 'M-003', 'X', null, null, null), /Not signed in/);
  await rejects(rpc(T, 'rpc_create_member', 'M-001', 'Dup', null, null, null), /already in use/);
  eq(await rpc(T, 'rpc_next_member_no'), 'M-003');
});
await createUser(MU, 'ana', 'member', M1);
await createUser(MU2, 'ben', 'member', M2);

console.log('\nSavings');
await test('contribution posts a balanced journal entry and updates balances', async () => {
  await rpc(T, 'rpc_record_contribution', M1, 100000, 'cash', null, null, '2026-01-10', null, key());
  const b = await su(`select debit_total d, credit_total c from account_balances where code='1000'`); eq(b[0].d, 100000);
  const s = await su(`select credit_total c from account_balances where code='2000'`); eq(s[0].c, 100000);
});
await test('idempotency: same key twice posts once', async () => {
  const kk = key();
  const a = await rpc(T, 'rpc_record_contribution', M2, 50000, 'cash', null, null, '2026-01-11', null, kk);
  const b = await rpc(T, 'rpc_record_contribution', M2, 50000, 'cash', null, null, '2026-01-11', null, kk);
  eq(a, b); eq((await su(`select count(*)::int n from savings_transactions where idempotency_key=$1`, [kk]))[0].n, 1);
});
await test('policy limits and digital reference enforced', async () => {
  await rejects(rpc(T, 'rpc_record_contribution', M1, 100, 'cash', null, null, '2026-01-12', null, key()), /Minimum contribution/);
  await rejects(rpc(T, 'rpc_record_contribution', M1, 9999999999, 'cash', null, null, '2026-01-12', null, key()), /Maximum/);
  await rejects(rpc(T, 'rpc_record_contribution', M1, 10000, 'digital', 'GCash', '', '2026-01-12', null, key()), /reference/);
  await rejects(rpc(T, 'rpc_record_contribution', M1, 10000, 'cash', null, null, '2999-01-01', null, key()), /future/);
  await rejects(rpc(T, 'rpc_record_contribution', M1, 10000, 'cash', null, null, '2025-12-31', null, key()), /before this cycle/);
  await rpc(T, 'rpc_record_contribution', M1, 100000, 'digital', 'GCash', 'REF1', '2026-01-12', null, key());
});
await test('withdrawal cannot exceed savings or on-hand funds', async () => {
  await rejects(rpc(T, 'rpc_record_withdrawal', M2, 60000, 'cash', null, null, today, null, key()), /exceeds/);
  await rpc(T, 'rpc_record_withdrawal', M2, 10000, 'cash', null, null, today, null, key());
});
await test('reversal posts a mirror entry, flags original, cannot repeat', async () => {
  const id = await rpc(T, 'rpc_record_contribution', M2, 20000, 'cash', null, null, '2026-01-13', null, key());
  const before = (await su(`select credit_total c from account_balances where code='2000'`))[0].c;
  await rpc(T, 'rpc_reverse_savings', id, 'Entered in error');
  const after = (await su(`select credit_total - debit_total n from account_balances where code='2000'`))[0].n;
  eq(Number(after), 100000 + 100000 + 50000 - 10000, 'savings total');
  await rejects(rpc(T, 'rpc_reverse_savings', id, 'Again again'), /already reversed/);
  await rejects(rpc(T, 'rpc_reverse_savings', id, 'x'), /reason/);
  eq((await su(`select count(*)::int n from journal_entries where reverses_id is not null`))[0].n, 1);
});

console.log('\nLoans');
let L1;
await test('member requests own loan within capacity; over capacity refused; staff must name a member', async () => {
  await rejects(rpc(MU, 'rpc_request_loan', null, 10000000, 12, 'big', key()), /capacity/);
  L1 = await rpc(MU, 'rpc_request_loan', null, 120000, 12, 'tuition', key());
  const l = (await su(`select requested_by_member rbm, member_id, rate_pct r from loans where id=$1`, [L1]))[0];
  eq(l.rbm, true); eq(l.member_id, M1); eq(Number(l.r), 2);
  await rejects(rpc(T, 'rpc_request_loan', null, 10000, 6, null, key()), /Choose a member/);
});
await test('member cannot approve or release', async () => {
  await rejects(rpc(MU, 'rpc_decide_loan', L1, true, null), /denied/);
  await rejects(rpc(MU, 'rpc_release_loan', L1, 'cash'), /denied/);
});
await test('cannot release before approval; release builds exact schedule', async () => {
  await rejects(rpc(T, 'rpc_release_loan', L1, 'cash'), /approved/);
  await rpc(T, 'rpc_decide_loan', L1, true, null);
  await rpc(T, 'rpc_release_loan', L1, 'cash');
  const s = (await su(`select sum(principal)::int p, count(*)::int n from loan_installments where loan_id=$1`, [L1]))[0];
  eq(s.p, 120000); eq(s.n, 12);
  const j = (await su(`select debit_total - credit_total n from account_balances where code='1100'`))[0].n; eq(Number(j), 120000);
});
await test('dual control: requester cannot approve a loan at/above threshold', async () => {
  await su(`insert into account_balances values ('9999',0,0) on conflict do nothing`).catch(() => {});
  // threshold is PHP 5,000.00 = 500000 centavos; build a large saver
  await rpc(T, 'rpc_record_contribution', M2, 2000000, 'cash', null, null, '2026-01-14', null, key());
  const l = await rpc(T, 'rpc_request_loan', M2, 600000, 12, null, key());
  await rejects(rpc(T, 'rpc_decide_loan', l, true, null), /Dual control/);
  await rpc(A1, 'rpc_decide_loan', l, false, 'Not needed');
  eq((await su(`select status from loans where id=$1`, [l]))[0].status, 'rejected');
});
await test('overpayment is rejected, not silently kept', async () => {
  await rejects(rpc(T, 'rpc_record_repayment', L1, 99999999, 'cash', null, today, key()), /Overpayments/);
});
await test('repayment allocates interest then principal; ledger agrees', async () => {
  const id = await rpc(T, 'rpc_record_repayment', L1, 10000, 'cash', null, today, key());
  const r = (await su(`select principal_paid p, interest_paid i, penalty_paid n from repayments where id=$1`, [id]))[0];
  eq(r.i, 2400); eq(r.n, 0); eq(r.p, 7600);
  const v = await rpc(AU, 'rpc_verify_integrity'); eq(v.ok, true, JSON.stringify(v.errors));
});
await test('late instalment attracts a one-off penalty, paid first', async () => {
  await su(`update loan_installments set due_date = current_date - 60, grace_until = current_date - 45 where loan_id=$1 and n=2`, [L1]);
  const due = await as(T, `select * from public.rpc_loan_schedule($1) where n=2`, [L1]);
  const pen = Number(due.rows[0].penalty); if (pen <= 0) throw new Error('no penalty assessed');
  const id = await rpc(T, 'rpc_record_repayment', L1, pen + 100, 'cash', null, today, key());
  const r = (await su(`select penalty_paid n from repayments where id=$1`, [id]))[0]; eq(Number(r.n), pen);
});
await test('idempotent repayment retry does not double-post', async () => {
  const kk = key(); const a = await rpc(T, 'rpc_record_repayment', L1, 5000, 'cash', null, today, kk);
  const b = await rpc(T, 'rpc_record_repayment', L1, 5000, 'cash', null, today, kk); eq(a, b);
});
await test('paying a loan in full closes it', async () => {
  const owed = (await as(T, `select coalesce(sum(penalty+interest+principal),0)::bigint n from public.rpc_loan_schedule($1)`, [L1])).rows[0].n;
  await rpc(T, 'rpc_record_repayment', L1, Number(owed), 'cash', null, today, key());
  eq((await su(`select status from loans where id=$1`, [L1]))[0].status, 'closed');
  const v = await rpc(A1, 'rpc_verify_integrity'); eq(v.ok, true, JSON.stringify(v.errors));
});

console.log('\nReversals & expenses');
await test('a repayment can be reversed (latest first); loan reopens; books still agree', async () => {
  const reps = (await su(`select id from repayments where loan_id=$1 order by created_at desc, id`, [L1])).map(r => r.id);
  await rejects(rpc(T, 'rpc_reverse_repayment', reps[1], 'Wrong member paid'), /most recent/);
  await rejects(rpc(T, 'rpc_reverse_repayment', reps[0], 'x'), /reason/);
  const cashBefore = (await su(`select debit_total - credit_total n from account_balances where code='1000'`))[0].n;
  const amt = (await su(`select amount from repayments where id=$1`, [reps[0]]))[0].amount;
  await rpc(T, 'rpc_reverse_repayment', reps[0], 'Entered against wrong loan');
  eq((await su(`select status from loans where id=$1`, [L1]))[0].status, 'active', 'reopened');
  eq(Number((await su(`select debit_total - credit_total n from account_balances where code='1000'`))[0].n), Number(cashBefore) - Number(amt), 'cash reduced');
  await rejects(rpc(T, 'rpc_reverse_repayment', reps[0], 'Again and again'), /already reversed/);
  await rejects(as(MU, `select public.rpc_reverse_repayment($1,'member tries')`, [reps[0]]), /denied|permission/);
  const v = await rpc(AU, 'rpc_verify_integrity'); eq(v.ok, true, JSON.stringify(v.errors));
  const owed = (await as(T, `select coalesce(sum(penalty+interest+principal),0)::bigint n from public.rpc_loan_schedule($1)`, [L1])).rows[0].n;
  eq(Number(owed), Number(amt), 'owed equals the reversed amount again');
  await rpc(T, 'rpc_record_repayment', L1, Number(owed), 'cash', null, today, key());
  eq((await su(`select status from loans where id=$1`, [L1]))[0].status, 'closed');
});
await test('small expense posts at once; large expense needs a different approver', async () => {
  const small = await rpc(T, 'rpc_record_expense', 2500, 'cash', 'Printing receipts', today, key());
  eq((await su(`select status from expenses where id=$1`, [small]))[0].status, 'posted');
  const big = await rpc(T, 'rpc_record_expense', 600000, 'cash', 'Chairs for meeting hall', today, key());
  eq((await su(`select status from expenses where id=$1`, [big]))[0].status, 'pending');
  const e5 = (await su(`select debit_total d from account_balances where code='5000'`))[0].d; eq(Number(e5), 2500, 'pending is not posted');
  await rejects(rpc(T, 'rpc_decide_expense', big, true, null), /Dual control/);
  await rejects(rpc(AU, 'rpc_decide_expense', big, true, null), /denied/);
  await rpc(A1, 'rpc_decide_expense', big, true, null);
  eq(Number((await su(`select debit_total d from account_balances where code='5000'`))[0].d), 602500);
  await rejects(rpc(A1, 'rpc_decide_expense', big, true, null), /already/);
  await rpc(T, 'rpc_reverse_expense', big, 'Purchase cancelled by supplier');
  await rpc(T, 'rpc_reverse_expense', small, 'Duplicate of another entry');
  await rejects(rpc(T, 'rpc_reverse_expense', small, 'Again please ok'), /Only a posted/);
  const rej = await rpc(T, 'rpc_record_expense', 700000, 'cash', 'Sound system', today, key());
  await rejects(rpc(A1, 'rpc_decide_expense', rej, false, ''), /reason/);
  await rpc(A1, 'rpc_decide_expense', rej, false, 'Not budgeted');
  eq((await su(`select status from expenses where id=$1`, [rej]))[0].status, 'rejected');
  const kk = key(); const a = await rpc(T, 'rpc_record_expense', 1000, 'cash', 'Chalk', today, kk); const b = await rpc(T, 'rpc_record_expense', 1000, 'cash', 'Chalk', today, kk); eq(a, b);
  await rpc(T, 'rpc_reverse_expense', a, 'Entered twice by mistake');
  const v = await rpc(AU, 'rpc_verify_integrity'); eq(v.ok, true, JSON.stringify(v.errors));
});
await test('expense cannot exceed funds on hand', async () => {
  await rejects(rpc(A1, 'rpc_record_expense', 499999, 'digital', 'Big digital spend', today, key()), /Not enough/);
});

console.log('\nPolicy');
await test('two-person rule and effective dating', async () => {
  const p = await rpc(A1, 'rpc_propose_policy', JSON.stringify({ loan_rate_pct: 3 }), today, 'raise rate');
  await rejects(rpc(A1, 'rpc_decide_policy', p, true, null), /Two-person/);
  await rejects(rpc(T, 'rpc_decide_policy', p, true, null), /denied/);
  await rejects(rpc(A1, 'rpc_propose_policy', JSON.stringify({ loan_rate_pct: 99 }), today, null), /0-20/);
  await rpc(A2, 'rpc_decide_policy', p, true, null);
  const pol = await rpc(T, 'rpc_public_policy'); eq(pol.loan_rate_pct, 3);
  // earlier loan keeps its frozen 2%
  eq(Number((await su(`select rate_pct r from loans where id=$1`, [L1]))[0].r), 2);
});

console.log('\nRow-level security & immutability');
await test('members see only their own rows; cannot write directly', async () => {
  eq((await as(MU, 'select count(*)::int n from members')).rows[0].n, 1);
  eq((await as(MU, 'select count(*)::int n from savings_transactions where member_id <> $1', [M1])).rows[0].n, 0);
  eq((await as(MU, 'select count(*)::int n from journal_entries')).rows[0].n, 0);
  eq((await as(MU, 'select count(*)::int n from audit_log')).rows[0].n, 0);
  await rejects(as(MU, `update savings_transactions set amount = 1`), /permission denied/);
  await rejects(as(T, `insert into members(member_no,name) values ('X','Y')`), /permission denied/);
  await rejects(as(MU, `select public.post_journal(null, current_date, 'x', null, null, null, '[]')`), /permission denied/);
  await rejects(as(MU, `select public.member_savings($1)`, [M2]), /permission denied/);
});
await test('treasurer cannot read audit log; auditor can; auditor cannot write', async () => {
  eq((await as(T, 'select count(*)::int n from audit_log')).rows[0].n, 0);
  if ((await as(AU, 'select count(*)::int n from audit_log')).rows[0].n < 5) throw new Error('auditor cannot read audit log');
  await rejects(rpc(AU, 'rpc_record_contribution', M1, 10000, 'cash', null, null, today, null, key()), /denied/);
});
await test('posted records cannot be edited or deleted, even by the owner', async () => {
  await rejects(su(`update journal_entries set memo='x'`), /permanent/);
  await rejects(su(`delete from journal_lines`), /permanent/);
  await rejects(su(`delete from audit_log`), /permanent/);
  await rejects(su(`delete from savings_transactions`), /not allowed/);
  await rejects(su(`update repayments set amount = 1`), /permanent/);
});
await test('an unbalanced entry cannot be committed', async () => {
  await rejects(su(`do $$ declare e uuid := gen_random_uuid(); begin
    insert into journal_entries(id,seq,entry_date,memo,prev_hash,hash) values (e,999999,current_date,'bad','x','y');
    insert into journal_lines(entry_id,line_no,account_code,debit) values (e,1,'1000',5);
    insert into journal_lines(entry_id,line_no,account_code,credit) values (e,2,'2000',4); end $$`), /Unbalanced/);
});
await test('a failed operation leaves no partial writes', async () => {
  const j = (await su('select count(*)::int n from journal_entries'))[0].n, a = (await su('select count(*)::int n from audit_log'))[0].n;
  await rejects(rpc(T, 'rpc_record_withdrawal', M1, 99999999, 'cash', null, null, today, null, key()));
  eq((await su('select count(*)::int n from journal_entries'))[0].n, j); eq((await su('select count(*)::int n from audit_log'))[0].n, a);
});

console.log('\nCycle close & share-out');
await test('close refused while loans open; then splits the pool to the exact centavo', async () => {
  const lo = await rpc(MU2, 'rpc_request_loan', null, 50000, 3, null, key());
  await rejects(rpc(A1, 'rpc_close_cycle', (await su(`select id from cycles where status='active'`))[0].id), /open loan/);
  await rpc(T, 'rpc_decide_loan', lo, false, 'test');
  await rpc(T, 'rpc_record_expense', 777, 'cash', 'Printing', today, key());
  const cid = (await su(`select id from cycles where status='active'`))[0].id;
  await rejects(rpc(T, 'rpc_close_cycle', cid), /denied/);
  const res = await rpc(A1, 'rpc_close_cycle', cid);
  const sum = (await su(`select coalesce(sum(share),0)::bigint s, count(*)::int n from dividends where cycle_id=$1`, [cid]))[0];
  eq(Number(sum.s), Number(res.pool), 'shares sum'); if (res.pool <= 0) throw new Error('expected a pool');
  eq((await su(`select status from cycles where id=$1`, [cid]))[0].status, 'closed');
  const dp = (await su(`select credit_total - debit_total n from account_balances where code='2100'`))[0].n; eq(Number(dp), Number(res.pool));
  await rejects(rpc(A1, 'rpc_close_cycle', cid), /already closed/);
  const v = await rpc(AU, 'rpc_verify_integrity'); eq(v.ok, true, JSON.stringify(v.errors));
});
await test('dividend payout moves Dividends Payable to cash, once', async () => {
  const d = (await su(`select id from dividends order by id limit 1`))[0].id;
  await rpc(T, 'rpc_pay_dividend', d, 'cash');
  await rejects(rpc(T, 'rpc_pay_dividend', d, 'cash'), /Already paid/);
  const v = await rpc(AU, 'rpc_verify_integrity'); eq(v.ok, true, JSON.stringify(v.errors));
});
await test('closed cycle accepts no more transactions until a new one starts', async () => {
  await rejects(rpc(T, 'rpc_record_contribution', M1, 10000, 'cash', null, null, today, null, key()), /no active cycle/);
  await rpc(A1, 'rpc_start_cycle', 'Cycle 2', today, 12);
  await rpc(T, 'rpc_record_contribution', M1, 10000, 'cash', null, null, today, null, key());
});

console.log('\nAssembly: announcements, minutes, votes');
let ANN, MEET, POLL;
const sel = (u, sql, p = []) => as(u, sql, p).then(r => r.rows);
await test('treasurer posts an announcement; members and staff can read it', async () => {
  ANN = await rpc(T, 'rpc_post_announcement', 'General assembly on Friday', 'Bring your passbooks.', true, null);
  eq((await sel(MU, `select count(*)::int n from announcements`))[0].n, 1); eq((await sel(AU, `select count(*)::int n from announcements`))[0].n, 1);
});
await test('members and auditors cannot post announcements', async () => {
  await rejects(rpc(MU, 'rpc_post_announcement', 'x', 'y', false, null), /Access denied/); await rejects(rpc(AU, 'rpc_post_announcement', 'x', 'y', false, null), /Access denied/);
});
await test('archived and expired notices disappear for members but staff keep them', async () => {
  const old = await rpc(T, 'rpc_post_announcement', 'Old news', 'gone soon', false, null); await rpc(T, 'rpc_archive_announcement', old);
  const exp = await rpc(T, 'rpc_post_announcement', 'Short notice', 'expires', false, today); await su(`update announcements set expires_on = expires_on - 2 where id = $1`, [exp]);
  eq((await sel(MU, `select count(*)::int n from announcements`))[0].n, 1); eq((await sel(T, `select count(*)::int n from announcements`))[0].n, 3);
  await rejects(rpc(T, 'rpc_post_announcement', 'late', 'x', false, '2000-01-01'), /past/);
});
await test('meeting minutes: draft is editable, must have minutes to finalise, final is immutable', async () => {
  MEET = await rpc(T, 'rpc_save_meeting', null, 'Regular meeting', 'regular', today, 'Room 4', [M1, M2], 'Agenda', null);
  await rpc(T, 'rpc_save_meeting', MEET, 'Regular meeting', 'regular', today, 'Room 4', [M1, M2], 'Agenda', 'Called to order at 3pm.');
  await rejects(rpc(MU, 'rpc_save_meeting', null, 'x', 'regular', today, null, [], null, 'm'), /Access denied/);
  const blank = await rpc(T, 'rpc_save_meeting', null, 'Blank', 'special', today, null, [], null, '  ');
  await rejects(rpc(T, 'rpc_finalize_meeting', blank), /minutes/i);
  eq((await sel(MU, `select count(*)::int n from meetings`))[0].n, 0, 'members see drafts:');
  await rpc(T, 'rpc_finalize_meeting', MEET);
  eq((await sel(MU, `select count(*)::int n from meetings`))[0].n, 1, 'members see final:');
  await rejects(rpc(T, 'rpc_save_meeting', MEET, 'Edited', 'regular', today, null, [], null, 'changed'), /Final minutes cannot be changed/);
  await rejects(su(`delete from meetings where id = $1`, [MEET]), /cannot be deleted/);
  await rejects(rpc(T, 'rpc_save_meeting', null, 'Future', 'regular', '2999-01-01', null, [], null, 'm'), /future/);
});
await test('vote options are validated', async () => {
  await rejects(rpc(T, 'rpc_create_poll', 'Q?', null, JSON.stringify(['Only one']), null, null), /between 2 and 8/);
  await rejects(rpc(T, 'rpc_create_poll', 'Q?', null, JSON.stringify(['Yes', ' yes ']), null, null), /different/);
  await rejects(rpc(T, 'rpc_create_poll', 'Q?', null, JSON.stringify(['Yes', '']), null, null), /blank/);
  await rejects(rpc(MU, 'rpc_create_poll', 'Q?', null, JSON.stringify(['Yes', 'No']), null, null), /Access denied/);
});
await test('secret ballot: one vote each, changeable while open, invisible to others and to staff', async () => {
  POLL = await rpc(T, 'rpc_create_poll', 'Raise the minimum contribution?', 'From ₱50 to ₱100', JSON.stringify(['Yes', 'No', 'Abstain']), null, MEET);
  await rpc(MU, 'rpc_cast_vote', POLL, 0); await rpc(MU, 'rpc_cast_vote', POLL, 1); await rpc(MU2, 'rpc_cast_vote', POLL, 1);
  eq((await su(`select count(*)::int n from votes where poll_id = $1`, [POLL]))[0].n, 2, 'one ballot per member:');
  eq((await sel(MU, `select count(*)::int n, min(option_idx) o from votes`))[0].n, 1, 'member sees only own:');
  eq((await sel(MU, `select min(option_idx) o from votes`))[0].o, 1, 'changed choice kept:');
  eq((await sel(T, `select count(*)::int n from votes`))[0].n, 0, 'treasurer sees ballots:');
  eq((await sel(AU, `select count(*)::int n from votes`))[0].n, 0, 'auditor sees ballots:');
  await rejects(rpc(T, 'rpc_cast_vote', POLL, 0), /Access denied/);
  await rejects(rpc(MU, 'rpc_cast_vote', POLL, 7), /listed options/);
});
await test('while open, results show turnout only; the breakdown stays hidden', async () => {
  const r = await rpc(MU, 'rpc_poll_results', POLL); eq(r.status, 'open'); eq(r.total_votes, 2); eq(r.counts, null);
  eq((await rpc(T, 'rpc_poll_results', POLL)).counts, null);
});
await test('inactive members cannot vote', async () => {
  const MU3 = await uid(), M3 = await rpc(T, 'rpc_create_member', 'M-003', 'Cora Dee', null, null, null); await createUser(MU3, 'cora', 'member', M3);
  await su(`update members set status = 'inactive' where id = $1`, [M3]);
  await rejects(rpc(MU3, 'rpc_cast_vote', POLL, 0), /active members/);
  await su(`update members set status = 'active' where id = $1`, [M3]);
});
await test('closing publishes the breakdown to everyone and locks voting', async () => {
  await rejects(rpc(MU, 'rpc_close_poll', POLL), /Access denied/);
  await rpc(T, 'rpc_close_poll', POLL);
  const r = await rpc(MU, 'rpc_poll_results', POLL); eq(r.status, 'closed'); eq(JSON.stringify(r.counts), '[0,2,0]'); eq(r.total_votes, 2);
  await rejects(rpc(MU, 'rpc_cast_vote', POLL, 0), /closed/);
});
await test('a vote past its closing date is closed even if nobody pressed Close', async () => {
  const P2 = await rpc(T, 'rpc_create_poll', 'Venue?', null, JSON.stringify(['Hall', 'Gym']), today, null);
  await rpc(MU, 'rpc_cast_vote', P2, 0); await su(`update polls set closes_on = closes_on - 1 where id = $1`, [P2]);
  await rejects(rpc(MU2, 'rpc_cast_vote', P2, 1), /closed/); eq(JSON.stringify((await rpc(MU, 'rpc_poll_results', P2)).counts), '[1,0]');
});
await test('audit trail records who voted, never what', async () => {
  const rows = await su(`select detail::text d from audit_log where action = 'poll.vote'`);
  if (!rows.length) throw new Error('no vote audit rows'); if (rows.some(r => /option/i.test(r.d))) throw new Error('choice leaked into audit');
  eq((await su(`select count(*)::int n from audit_log where action in ('announcement.post','meeting.finalize','poll.create','poll.close')`))[0].n >= 4, true);
});
await test('nobody is signed in: nothing is readable', async () => { eq((await sel(NOBODY, `select count(*)::int n from polls`))[0].n, 0); });

console.log('\nTransparency alerts');
await test('off by default: the feed is empty for everyone', async () => {
  const r = await as(MU, `select * from public.rpc_transparency_feed()`); eq(r.rows.length, 0);
});
await test('only an administrator can switch it', async () => {
  await rejects(rpc(T, 'rpc_set_transparency', true), /denied|permission|role|allowed/i);
  await rejects(rpc(MU, 'rpc_set_transparency', true), /denied|permission|role|allowed/i);
  await rpc(A1, 'rpc_set_transparency', true);
  eq((await sel(MU, `select value from org_settings where key = 'transparency_alerts'`))[0].value, true);
  await rejects(as(A1, `update org_settings set value = 'false'::jsonb`), /permission denied/);
});
await test('on: a member sees everyone\'s posted payments and loans, names and amounts only', async () => {
  const r = await sel(MU, `select * from public.rpc_transparency_feed()`);
  const kinds = new Set(r.map(x => x.kind));
  for (const k of ['contribution', 'repayment', 'loan']) if (!kinds.has(k)) throw new Error('missing ' + k + ' in feed');
  if (!r.some(x => x.member_name && x.amount > 0)) throw new Error('no names/amounts');
  eq(Object.keys(r[0]).sort().join(), 'amount,at,id,kind,member_name,tx_date');
  if (!r.every(x => /^\d{4}-\d\d-\d\d/.test(String(x.tx_date instanceof Date ? x.tx_date.toISOString() : x.tx_date)))) throw new Error('every feed row needs its transaction date');
  const sv = await su(`select tx_date from savings_transactions where id = $1`, [r.find(x => x.id.startsWith('c:')).id.slice(2)]);
  eq(String(r.find(x => x.id.startsWith('c:')).tx_date instanceof Date ? r.find(x => x.id.startsWith('c:')).tx_date.toISOString().slice(0, 10) : r.find(x => x.id.startsWith('c:')).tx_date).slice(0, 10), String(sv[0].tx_date instanceof Date ? sv[0].tx_date.toISOString().slice(0, 10) : sv[0].tx_date).slice(0, 10), 'contribution date is the transaction date:');
  eq((await su(`select public.date_text(date '2026-12-05') t`))[0].t, 'Dec 5, 2026');
  const own = r.filter(x => x.id.startsWith('c:')).length, all = (await su(`select count(*)::int n from savings_transactions where kind='contribution' and reversed_at is null`))[0].n;
  eq(own, Math.min(all, 100), 'contributions in feed:');
});
await test('reversed payments are not announced', async () => {
  const rv = await su(`select r.id from repayments r join repayment_reversals x on x.repayment_id = r.id limit 1`);
  if (rv.length) { const f = await sel(MU, `select id from public.rpc_transparency_feed()`); if (f.some(x => x.id === 'r:' + rv[0].id)) throw new Error('reversed repayment announced'); }
});
await test('signed-out callers get nothing, and the change is audited', async () => {
  await rejects(as(NOBODY, `select * from public.rpc_transparency_feed()`), /signed in|denied/i);
  eq((await su(`select count(*)::int n from audit_log where action = 'settings.transparency'`))[0].n, 1);
});
await test('off again: the feed is empty', async () => {
  await rpc(A1, 'rpc_set_transparency', false); eq((await sel(MU, `select * from public.rpc_transparency_feed()`)).length, 0);
});

console.log('\nEmergency loan');
let M9, E1;
await test('a member with no savings cannot borrow normally but can take an emergency loan up to the limit', async () => {
  M9 = await rpc(T, 'rpc_create_member', 'M-009', 'Emma Santos', null, null, null);
  await rejects(rpc(T, 'rpc_request_loan', M9, 100000, 3, 'regular', key()), /capacity/);
  await rejects(rpc(T, 'rpc_request_loan', M9, 3000001, 3, 'too much', key(), true), /at most/);
  E1 = await rpc(T, 'rpc_request_loan', M9, 3000000, 6, 'Hospital bill', key(), true);
  const l = (await su(`select is_emergency e, principal::int p, status from loans where id=$1`, [E1]))[0];
  eq(l.e, true); eq(l.p, 3000000); eq(l.status, 'pending');
  eq((await su(`select count(*)::int n from audit_log where action='loan.request' and detail->>'emergency' = 'true'`))[0].n >= 1, true);
});
await test('only one emergency loan per member per cycle', async () => {
  await rejects(rpc(T, 'rpc_request_loan', M9, 100000, 3, 'again', key(), true), /once per cycle/);
});
await test('a rejected emergency request does not use up the privilege; another member is unaffected', async () => {
  await rpc(A1, 'rpc_decide_loan', E1, false, 'Please attach the bill');
  const E2 = await rpc(T, 'rpc_request_loan', M9, 2000000, 6, 'Hospital bill', key(), true);
  eq((await su(`select is_emergency e from loans where id=$1`, [E2]))[0].e, true);
  const E3 = await rpc(T, 'rpc_request_loan', M1, 1500000, 3, 'Typhoon repairs', key(), true);
  eq((await su(`select is_emergency e from loans where id=$1`, [E3]))[0].e, true);
});
await test('a member can request their own emergency loan, and ordinary loans are never flagged', async () => {
  const mine = await rpc(MU2, 'rpc_request_loan', null, 1000000, 3, 'Family emergency', key(), true);
  eq((await su(`select is_emergency e, requested_by_member r from loans where id=$1`, [mine]))[0].e, true);
  eq((await su(`select count(*)::int n from loans where is_emergency = false and principal = 120000`))[0].n >= 1, true);
});
await test('approving an emergency loan skips the savings-cover rule (member has no savings); the loan can then be released', async () => {
  const L = (await su(`select id from loans where member_id=$1 and is_emergency and status='pending' limit 1`, [M9]))[0].id;
  eq((await su(`select public.member_savings($1)::int s`, [M9]))[0].s, 0);
  await rpc(A1, 'rpc_decide_loan', L, true, null);
  eq((await su(`select status from loans where id=$1`, [L]))[0].status, 'approved');
  eq((await su(`select count(*)::int n from audit_log where action='loan.approve' and detail->>'emergency'='true'`))[0].n, 1);
});
await test('members see the emergency limit in the public policy; the policy rejects a silly value', async () => {
  eq((await rpc(MU, 'rpc_public_policy')).emergency_loan_max, 3000000);
  await rejects(rpc(A1, 'rpc_propose_policy', JSON.stringify({ emergency_loan_max: -1 }), (await su(`select (current_date + 1)::text d`))[0].d, null), /Emergency loan limit/);
});

console.log('\nPush queue and device subscriptions');
const PK = 'B' + 'A'.repeat(86), TD = (await su(`select public.manila_today()::text d`))[0].d;
const outbox = () => su(`select * from push_outbox order by id`);
await test('nothing is queued while transparency is off or no push key is saved', async () => {
  await rpc(T, 'rpc_record_contribution', M1, 20000, 'cash', null, null, TD, null, key());
  eq((await outbox()).length, 0);
  await rpc(A1, 'rpc_set_transparency', true);
  await rpc(T, 'rpc_record_contribution', M1, 20000, 'cash', null, null, TD, null, key());
  eq((await outbox()).length, 0, 'transparency on but no key:');
});
await test('only an administrator can save the push key, and it must look like one', async () => {
  await rejects(rpc(T, 'rpc_set_push_key', PK), /denied|permission|role|allowed/i);
  await rejects(rpc(A1, 'rpc_set_push_key', 'not a key'), /VAPID/);
  await rpc(A1, 'rpc_set_push_key', PK);
  eq((await sel(MU, `select value from org_settings where key = 'push_public_key'`))[0].value, PK);
});
await test('with both on, a posted contribution is queued with the name and amount', async () => {
  await rpc(T, 'rpc_record_contribution', M1, 31245, 'cash', null, null, TD, null, key());
  const o = await outbox(); eq(o.length, 1);
  eq(o[0].title, 'Contribution posted'); if (!/contributed ₱312\.45 to savings on [A-Z][a-z]{2} \d{1,2}, \d{4}\.$/.test(o[0].body)) throw new Error('body: ' + o[0].body);
  eq(o[0].tag, 't:' + o[0].ref); eq(o[0].sent_at, null);
});
await test('a loan release and a loan payment are queued too', async () => {
  const L = await rpc(MU2, 'rpc_request_loan', null, 50000, 3, 'Queue test', key());
  await rpc(T, 'rpc_decide_loan', L, true, null); await rpc(T, 'rpc_release_loan', L, 'cash');
  const today = (await su(`select public.manila_today()::text d`))[0].d;
  await rpc(T, 'rpc_record_repayment', L, 10000, 'cash', null, today, key());
  const o = await outbox(); const rel = o.find(r => r.ref === 'l:' + L), pay = o.find(r => r.ref.startsWith('r:'));
  if (!rel || rel.title !== 'Loan released' || !/received a loan of ₱500\.00 on [A-Z][a-z]{2} \d{1,2}, \d{4}\.$/.test(rel.body)) throw new Error('release row: ' + JSON.stringify(rel));
  if (!pay || pay.title !== 'Loan payment posted' || !/paid ₱100\.00 towards/.test(pay.body)) throw new Error('payment row: ' + JSON.stringify(pay));
});
await test('the queue is private: members and officers cannot read it', async () => {
  await rejects(as(MU, `select * from push_outbox`), /permission denied/);
  await rejects(as(T, `select * from push_outbox`), /permission denied/);
  await rejects(as(A1, `insert into push_outbox(ref,title,body,tag) values ('x','x','x','x')`), /permission denied/);
});
await test('devices: subscribe, see only your own, move on re-subscribe, unsubscribe', async () => {
  await rejects(rpc(MU, 'rpc_push_subscribe', 'http://insecure', 'k', 'a'), /not valid/);
  await rpc(MU, 'rpc_push_subscribe', 'https://fcm.googleapis.com/fcm/send/abc', 'p256', 'authsecret', 'TestPhone');
  await rpc(T, 'rpc_push_subscribe', 'https://fcm.googleapis.com/fcm/send/def', 'p256', 'authsecret', 'TreasurerPC');
  eq((await sel(MU, `select endpoint from push_subscriptions`)).map(r => r.endpoint).join(), 'https://fcm.googleapis.com/fcm/send/abc');
  await rpc(MU2, 'rpc_push_subscribe', 'https://fcm.googleapis.com/fcm/send/abc', 'p256b', 'authb', 'SamePhone');
  eq((await sel(MU, `select * from push_subscriptions`)).length, 0, 'old owner still sees it:');
  eq((await sel(MU2, `select user_agent from push_subscriptions`))[0].user_agent, 'SamePhone');
  await rpc(MU, 'rpc_push_unsubscribe', 'https://fcm.googleapis.com/fcm/send/abc');
  eq((await sel(MU2, `select * from push_subscriptions`)).length, 1, 'unsubscribe removed someone else\'s device:');
  await rpc(MU2, 'rpc_push_unsubscribe', 'https://fcm.googleapis.com/fcm/send/abc'); eq((await sel(MU2, `select * from push_subscriptions`)).length, 0);
  await rejects(as(NOBODY, `select public.rpc_push_subscribe('https://x.example/a','k','a')`), /signed in|denied/i);
  // self-reported audit lines are capped at 5 an hour per person and kind
  for (let i = 0; i < 8; i++) { await rpc(MU, 'rpc_log_password_change'); await rpc(MU, 'rpc_log_mfa_change', true); }
  eq(Number((await su(`select count(*) n from audit_log where action='user.password_change' and actor_id='${MU}'`))[0].n), 5, 'password-change log lines are capped at 5 an hour:');
  eq(Number((await su(`select count(*) n from audit_log where action='user.mfa_enabled' and actor_id='${MU}'`))[0].n), 5, 'two-step log lines are capped at 5 an hour:');
  await rejects(rpc(MU, 'rpc_push_subscribe', 'https://169.254.169.254/latest', 'k', 'a'), /not valid/);
  await rejects(rpc(MU, 'rpc_push_subscribe', 'https://evil.example/fcm.googleapis.com/x', 'k', 'a'), /not valid/);
  await rejects(rpc(MU, 'rpc_push_subscribe', 'https://fcm.googleapis.com.evil.example/x', 'k', 'a'), /not valid/);
  await rpc(MU, 'rpc_push_subscribe', 'https://updates.push.services.mozilla.com/wpush/v2/abc', 'k', 'a', 'Firefox');
  await rpc(MU, 'rpc_push_unsubscribe', 'https://updates.push.services.mozilla.com/wpush/v2/abc');
});
await test('push status is for administrators only', async () => {
  await rejects(rpc(T, 'rpc_push_status'), /denied|permission|role|allowed/i);
  const st = await rpc(A1, 'rpc_push_status'); eq(st.pending >= 1, true); eq(st.devices, 1);
});
await rpc(A1, 'rpc_set_transparency', false); await rpc(A1, 'rpc_set_push_key', '');

console.log('\nPayment reminders');
let RL, RU;
await test('reminders queue privately for the member: due soon, due today, overdue; each once', async () => {
  RL = (await su(`select id from loans where member_id=$1 and status='active' and purpose='Queue test'`, [M2]))[0].id;
  RU = (await su(`select id from profiles where member_id=$1`, [M2]))[0].id;
  await rpc(A1, 'rpc_set_push_key', PK);
  await su(`delete from push_outbox`);
  await su(`update loan_installments set due_date = current_date + 2, grace_until = current_date + 5 where loan_id=$1 and n=1`, [RL]);
  await su(`update loan_installments set due_date = current_date + 90, grace_until = current_date + 93 where loan_id=$1 and n>1`, [RL]);
  eq((await su(`select public.run_payment_reminders() n`))[0].n, 1);
  let o = (await su(`select * from push_outbox`))[0];
  eq(o.ref, `rem:${RL}:1:pre`); eq(o.user_id, RU); eq(o.title, 'Payment due soon');
  if (!/Your loan payment of ₱\d[\d,]*\.\d\d is due on /.test(o.body)) throw new Error(o.body);
  eq((await su(`select public.run_payment_reminders() n`))[0].n, 0, 'sent twice:');
  await su(`update loan_installments set due_date = current_date, grace_until = current_date + 3 where loan_id=$1 and n=1`, [RL]);
  eq((await su(`select public.run_payment_reminders() n`))[0].n, 1);
  await su(`update loan_installments set due_date = current_date - 10, grace_until = current_date - 7 where loan_id=$1 and n=1`, [RL]);
  eq((await su(`select public.run_payment_reminders() n`))[0].n, 1);
  eq((await su(`select string_agg(split_part(ref, ':', 4), ',' order by id) k from push_outbox`))[0].k, 'pre,due,late7');
});
await test('reminders respect the on/off switch and the push key; only administrators change the settings', async () => {
  await rejects(rpc(T, 'rpc_set_reminders', false, 3), /denied|permission|role|allowed/i);
  await rejects(rpc(A1, 'rpc_set_reminders', true, 99), /0 to 14/);
  await su(`delete from push_outbox`);
  await su(`update loan_installments set due_date = current_date + 1, grace_until = current_date + 4 where loan_id=$1 and n=1`, [RL]);
  await rpc(A1, 'rpc_set_reminders', false, 3); eq((await su(`select public.run_payment_reminders() n`))[0].n, 0, 'off:');
  await rpc(A1, 'rpc_set_reminders', true, 3); await rpc(A1, 'rpc_set_push_key', '');
  eq((await su(`select public.run_payment_reminders() n`))[0].n, 0, 'no key:');
  await rpc(A1, 'rpc_set_push_key', PK); eq((await su(`select public.run_payment_reminders() n`))[0].n, 1);
});
await test('an officer can remind one member now (once a day); members cannot send reminders; run_payment_reminders is not callable by the app', async () => {
  await su(`delete from push_outbox`);
  const r = await rpc(T, 'rpc_send_reminder', RL); eq(r.queued, true);
  eq((await su(`select user_id from push_outbox`))[0].user_id, RU);
  const r2 = await rpc(T, 'rpc_send_reminder', RL); eq(r2.queued, false); eq(r2.reason, 'already_today');
  await rejects(rpc(MU, 'rpc_send_reminder', RL), /denied|permission|role|allowed/i);
  await rejects(as(T, `select public.run_payment_reminders()`), /permission denied/);
  eq((await su(`select count(*)::int n from audit_log where action='loan.reminder'`))[0].n, 2);
  await rpc(A1, 'rpc_set_push_key', '');
});

console.log('\nOfficer signatures on large loans');
await test('offices can be assigned by an administrator only, and only to administrators or treasurers', async () => {
  await rejects(rpc(T, 'rpc_set_office', T, 'treasurer'), /denied/);
  await rejects(rpc(A1, 'rpc_set_office', AU, 'chairman'), /administrator or treasurer/);
  await rpc(A1, 'rpc_set_office', A1, 'chairman'); await rpc(A1, 'rpc_set_office', A2, 'recorder'); await rpc(A1, 'rpc_set_office', T, 'treasurer');
  await rpc(A1, 'rpc_set_office', A2, 'chairman');   // moves the office
  eq((await su(`select office from profiles where id=$1`, [A1]))[0].office, null);
  await rpc(A1, 'rpc_set_office', A1, 'recorder');
});
await test('a large loan needs two different officers to sign; the preparer cannot', async () => {
  const l = await rpc(T, 'rpc_request_loan', M2, 600000, 12, null, key());
  await rejects(rpc(T, 'rpc_decide_loan', l, true, null), /Dual control/);
  await rpc(A1, 'rpc_decide_loan', l, true, null);
  eq((await su(`select status from loans where id=$1`, [l]))[0].status, 'pending', 'one signature is not enough:');
  await rejects(rpc(A1, 'rpc_decide_loan', l, true, null), /already signed/);
  eq((await su(`select count(*)::int n from loan_signoffs where loan_id=$1`, [l]))[0].n, 1);
  await rpc(A2, 'rpc_decide_loan', l, true, null);
  eq((await su(`select status from loans where id=$1`, [l]))[0].status, 'approved');
  eq((await su(`select string_agg(office, ',' order by office) o from loan_signoffs where loan_id=$1`, [l]))[0].o, 'chairman,recorder');
  eq((await su(`select count(*)::int n from audit_log where action = 'loan.sign'`))[0].n, 2);
});
await test('a member can read the signatures on their own loan only', async () => {
  eq((await sel(MU2, `select * from loan_signoffs`)).length, 2);
  eq((await sel(MU, `select * from loan_signoffs`)).length, 0);
});

console.log('\nRemoving and merging members');
await test('a member with no records can be removed by an administrator after typing their name', async () => {
  const X = await rpc(T, 'rpc_create_member', 'M-090', 'Mistake Entry', null, null, null);
  await rejects(rpc(T, 'rpc_delete_member', X, 'Mistake Entry'), /denied/);
  await rejects(rpc(A1, 'rpc_delete_member', X, 'wrong'), /full name/);
  await rpc(A1, 'rpc_delete_member', X, 'mistake entry');
  eq((await su(`select count(*)::int n from members where id=$1`, [X]))[0].n, 0);
  eq((await su(`select count(*)::int n from audit_log where action='member.delete'`))[0].n, 1);
  await rejects(su(`delete from members where id=$1`, [M1]), /not allowed/);
});
await test('a member with records cannot be removed', async () => {
  await rejects(rpc(A1, 'rpc_delete_member', M1, 'Ana Reyes'), /on record/);
});
await test('merging moves savings onto the member you keep and removes the duplicate', async () => {
  const K = await rpc(T, 'rpc_create_member', 'M-091', 'Keep Me', null, null, null), D = await rpc(T, 'rpc_create_member', 'M-092', 'Keep Me Duplicate', null, null, null);
  await rpc(T, 'rpc_record_contribution', K, 100000, 'cash', null, null, TD, null, key());
  await rpc(T, 'rpc_record_contribution', D, 50000, 'cash', null, null, TD, null, key());
  await rejects(rpc(T, 'rpc_merge_member', D, K, 'M-092'), /denied/);
  await rejects(rpc(A1, 'rpc_merge_member', D, K, 'nope'), /member number/);
  await rejects(rpc(A1, 'rpc_merge_member', D, D, 'M-092'), /different/);
  const moved = await rpc(A1, 'rpc_merge_member', D, K, 'M-092');
  eq(moved.savings_transactions, 1);
  eq(Number((await su(`select member_savings($1) s`, [K]))[0].s), 150000, 'combined savings:');
  eq((await su(`select count(*)::int n from members where id=$1`, [D]))[0].n, 0);
  eq((await su(`select count(*)::int n from audit_log where action='member.merge'`))[0].n, 1);
});
await test('a duplicate with permanent records cannot be merged', async () => {
  await rejects(rpc(A1, 'rpc_merge_member', M2, M1, 'M-002'), /Deactivate|permanent|not rejected/);
});

console.log('\nRemoving members who have a login');
await test('a member with an unused login is removed together with the login', async () => {
  const U = await uid(), X = await rpc(T, 'rpc_create_member', 'M-095', 'Login Mistake', null, null, null); await createUser(U, 'loginmistake', 'member', X);
  await rpc(A1, 'rpc_delete_member', X, 'Login Mistake');
  eq((await su(`select count(*)::int n from profiles where id=$1`, [U]))[0].n, 0);
  eq((await su(`select count(*)::int n from auth.users where id=$1`, [U]))[0].n, 0);
  eq((await su(`select count(*)::int n from members where id=$1`, [X]))[0].n, 0);
});
await test('a login that has been used blocks removal; deactivation is still possible', async () => {
  const U = await uid(), X = await rpc(T, 'rpc_create_member', 'M-096', 'Used Login', null, null, null); await createUser(U, 'usedlogin', 'member', X);
  await su(`select audit_event((select p from profiles p where id=$1), 'test.activity', '{}'::jsonb)`, [U]);
  await rejects(rpc(A1, 'rpc_delete_member', X, 'Used Login'), /login has been used/);
  await rpc(T, 'rpc_set_member_status', X, 'inactive');
});
await test('a duplicate with an unused login can be merged away', async () => {
  const U = await uid(), K = await rpc(T, 'rpc_create_member', 'M-097', 'Merge Keep', null, null, null), D = await rpc(T, 'rpc_create_member', 'M-098', 'Merge Dup', null, null, null); await createUser(U, 'mergedup', 'member', D);
  await rpc(T, 'rpc_record_contribution', D, 25000, 'cash', null, null, TD, null, key());
  await rpc(A1, 'rpc_merge_member', D, K, 'M-098');
  eq(Number((await su(`select member_savings($1) s`, [K]))[0].s), 25000);
  eq((await su(`select count(*)::int n from profiles where id=$1`, [U]))[0].n, 0);
});

console.log('\nAcknowledgement receipts (0028)');
{
  const mine = (await su(`select s.id, s.amount from savings_transactions s join profiles p on p.member_id = s.member_id where p.id = $1 and s.kind = 'contribution' and s.reversed_at is null order by s.created_at limit 2`, [MU]));
  const theirs = (await su(`select s.id from savings_transactions s where s.member_id <> (select member_id from profiles where id = $1) and s.kind = 'contribution' limit 1`, [MU]))[0];
  await test('staff issue a numbered receipt for a contribution', async () => {
    const r = await rpc(T, 'rpc_receipt', 'contribution', mine[0].id);
    if (!/^AR-\d{4}-\d{6}$/.test(r.no)) throw new Error('bad number ' + r.no);
    if (!/^[0-9A-F]{6}$/.test(r.code)) throw new Error('bad code ' + r.code);
    eq(Number(r.amount), Number(mine[0].amount)); eq(r.kind, 'contribution'); eq(r.void, false);
    if (!r.member_name || !r.received_by) throw new Error('missing names');
    if (typeof r.balance_after !== 'number' || r.balance_after < r.amount) throw new Error('balance after ' + r.balance_after);
  });
  await test('opening it again gives the same number and code; the next payment gets the next number', async () => {
    const a = await rpc(T, 'rpc_receipt', 'contribution', mine[0].id), b = await rpc(A1, 'rpc_receipt', 'contribution', mine[0].id);
    eq(a.no, b.no); eq(a.code, b.code);
    if (mine[1]) { const c = await rpc(T, 'rpc_receipt', 'contribution', mine[1].id); const [y1, n1] = a.no.split('-').slice(1), [y2, n2] = c.no.split('-').slice(1);
      if (y1 === y2) eq(Number(n2), Number(n1) + 1, 'consecutive:'); }
    eq((await su(`select count(*)::int n from receipts where kind='contribution' and ref_id = $1`, [mine[0].id]))[0].n, 1);
  });
  await test('a member opens receipts for their own payments only', async () => {
    const r = await rpc(MU, 'rpc_receipt', 'contribution', mine[0].id); eq(r.no.slice(0, 3), 'AR-');
    if (theirs) await rejects(rpc(MU, 'rpc_receipt', 'contribution', theirs.id), /own payments/);
    await rejects(rpc(NOBODY, 'rpc_receipt', 'contribution', mine[0].id), /signed in|denied/i);
  });
  await test('a loan payment receipt shows the split and the principal left', async () => {
    const rp = (await su(`select id from repayments order by created_at limit 1`))[0]; if (!rp) return;
    const r = await rpc(T, 'rpc_receipt', 'repayment', rp.id);
    eq(Number(r.principal_paid) + Number(r.interest_paid) + Number(r.penalty_paid), Number(r.amount));
    if (typeof r.principal_balance_after !== 'number' || r.principal_balance_after < 0) throw new Error('principal left ' + r.principal_balance_after);
  });
  await test('a reversed payment reads VOID', async () => {
    const rv = (await su(`select id, reversal_reason from savings_transactions where reversed_at is not null limit 1`))[0]; if (!rv) return;
    const r = await rpc(T, 'rpc_receipt', 'contribution', rv.id); eq(r.void, true);
  });
  await test('checking a receipt needs the number and its code, and is for officers only', async () => {
    const r = await rpc(T, 'rpc_receipt', 'contribution', mine[0].id);
    const ok = await rpc(T, 'rpc_check_receipt', r.no, r.code); eq(ok.valid, true); eq(Number(ok.amount), Number(r.amount));
    eq((await rpc(T, 'rpc_check_receipt', r.no, 'ZZZZZZ')).valid, false);
    eq((await rpc(T, 'rpc_check_receipt', 'AR-1999-000001', r.code)).valid, false);
    await rejects(rpc(MU, 'rpc_check_receipt', r.no, r.code), /denied|permission|role|allowed/i);
  });
  await test('issuing is audited and nobody can write receipts directly', async () => {
    if (!(await su(`select 1 from audit_log where action = 'receipt.issue' limit 1`)).length) throw new Error('no audit row');
    await rejects(as(T, `insert into receipts(no, code, kind, ref_id, member_id, issued_by) select 'AR-2026-999999','AAAAAA','contribution', gen_random_uuid(), member_id, $1 from savings_transactions limit 1`, [T]), /permission denied/);
    await rejects(as(MU, `select * from receipts`), /permission denied/);
  });
  await test('an unpaid dividend has no receipt', async () => {
    const dv = (await su(`select id from dividends where paid_at is null limit 1`))[0]; if (!dv) return;
    await rejects(rpc(T, 'rpc_receipt', 'dividend', dv.id), /not been paid/);
  });
}

console.log('\nOperations improvements (0026)');
await test('a duplicate whose login has been used is merged: records move, login switched off, entry kept as merged', async () => {
  const U = await uid(), K = await rpc(T, 'rpc_create_member', 'M-101', 'Real Person', null, null, null), D = await rpc(T, 'rpc_create_member', 'M-102', 'Real Person Dup', null, null, null);
  await createUser(U, 'realdup', 'member', D);
  await rpc(T, 'rpc_record_contribution', D, 40000, 'cash', null, null, TD, null, key());
  await su(`select audit_event((select p from profiles p where id=$1), 'test.activity', '{}'::jsonb)`, [U]);
  await rejects(rpc(A1, 'rpc_delete_member', D, 'Real Person Dup'), /login has been used|on record/);
  const r = await rpc(A1, 'rpc_merge_member', D, K, 'M-102');
  eq(r._login, 'retired'); eq(r.savings_transactions, 1);
  eq(Number((await su(`select member_savings($1) s`, [K]))[0].s), 40000, 'savings moved:');
  eq((await su(`select status s from profiles where id=$1`, [U]))[0].s, 'inactive');
  const m = (await su(`select status, name from members where id=$1`, [D]))[0];
  eq(m.status, 'inactive'); if (!/merged into M-101/.test(m.name)) throw new Error('not labelled: ' + m.name);
  await rejects(rpc(A1, 'rpc_merge_member', D, K, 'M-102'), /already merged/);
  const a = (await su(`select detail from audit_log where action='member.merge' order by seq desc limit 1`))[0].detail;
  eq(a.login, 'retired'); eq(a.kept_member_no, 'M-101');
});
await test('a plain duplicate still reports no login', async () => {
  const K = await rpc(T, 'rpc_create_member', 'M-103', 'Plain Keep', null, null, null), D = await rpc(T, 'rpc_create_member', 'M-104', 'Plain Dup', null, null, null);
  const r = await rpc(A1, 'rpc_merge_member', D, K, 'M-104'); eq(r._login, 'none');
});
await test('remembered-device limit: administrators only, 0 to 365 days, audited', async () => {
  await rejects(rpc(T, 'rpc_set_remember_days', 30), /denied|permission|role|allowed/i);
  await rejects(rpc(A1, 'rpc_set_remember_days', -1), /0 \(no limit\) and 365/);
  await rejects(rpc(A1, 'rpc_set_remember_days', 400), /0 \(no limit\) and 365/);
  eq((await su(`select value #>> '{}' v from org_settings where key='remember_days'`))[0].v, '0', 'default:');
  await rpc(A1, 'rpc_set_remember_days', 30);
  eq((await su(`select value #>> '{}' v from org_settings where key='remember_days'`))[0].v, '30');
  eq((await su(`select detail->>'days' d from audit_log where action='settings.remember_days' order by seq desc limit 1`))[0].d, '30');
  await rpc(A1, 'rpc_set_remember_days', 0);
});
await test('alert coverage lists active members with device counts and their latest reminder', async () => {
  await rejects(rpc(MU, 'rpc_alert_coverage'), /denied|permission|role|allowed/i);
  const c = await rpc(T, 'rpc_alert_coverage');
  if (!Array.isArray(c.members) || !c.members.length) throw new Error('no members listed');
  const one = c.members[0]; for (const k of ['name', 'member_no', 'devices']) if (!(k in one)) throw new Error('missing ' + k);
  if (c.members.some(x => /merged into/.test(x.name))) throw new Error('merged entries must not be listed');
  eq(typeof c.configured, 'boolean');
});
await test('every signed-in member can read shared updates; sharing needs an officer; no one else can read them raw', async () => {
  await rpc(T, 'rpc_log_share', 'collections', 'Collection update: 5 of 6 members paid.', '{"names":false}');
  const list = await rpc(MU, 'rpc_group_updates', 10);
  if (!list.length || !/5 of 6/.test(list[0].text) || list[0].kind !== 'collections') throw new Error('update not visible to a member');
  if ('actor' in list[0] || 'by' in list[0]) throw new Error('who shared it must not be exposed');
  await rejects(rpc(NOBODY, 'rpc_group_updates', 10), /Not signed in|denied|permission/i);
});
await test('backup downloads are recorded by an administrator only', async () => {
  await rejects(rpc(T, 'rpc_log_backup', 'excel', '{}'), /denied|permission|role|allowed/i);
  await rejects(rpc(A1, 'rpc_log_backup', 'zip', '{}'), /Unknown backup/);
  await rpc(A1, 'rpc_log_backup', 'excel', '{"sheets":12}');
  eq((await su(`select detail->>'kind' k from audit_log where action='backup.download' order by seq desc limit 1`))[0].k, 'excel');
});

console.log('\nLoan extension');
let CH;
await test('a member can preview and ask to extend their own loan; the preview matches what is applied', async () => {
  await su(`update loan_installments set due_date = current_date - 20, grace_until = current_date - 17 where loan_id=$1 and n=1`, [RL]);
  const pv = await rpc(MU2, 'rpc_preview_loan_change', RL, 6, null);
  eq(pv.rows.length, 6); eq(pv.remaining_principal > 0, true);
  eq(pv.rows.reduce((a, x) => a + x.principal, 0), pv.remaining_principal, 'principal adds up:');
  await rejects(rpc(MU, 'rpc_preview_loan_change', RL, 6, null), /not found/i);
  await rejects(rpc(MU2, 'rpc_request_loan_change', RL, 6, ' '), /why/i);
  await rejects(rpc(MU2, 'rpc_request_loan_change', RL, 99, 'Need more time'), /months/);
  CH = await rpc(MU2, 'rpc_request_loan_change', RL, 6, 'Crop failed this season');
  await rejects(rpc(MU2, 'rpc_request_loan_change', RL, 5, 'Again please'), /already waiting/);
  eq((await sel(MU2, `select * from loan_changes`)).length, 1);
  eq((await sel(MU, `select * from loan_changes`)).length, 0);
});
await test('members cannot decide; approval needs the penalty waiver, then replaces only the unpaid schedule', async () => {
  await rejects(rpc(MU2, 'rpc_decide_loan_change', CH, true, null, true, null), /denied|permission|role|allowed/i);
  const pen = (await su(`select coalesce(sum(penalty),0)::bigint p from loan_due($1, current_date)`, [RL]))[0].p;
  if (Number(pen) > 0) await rejects(rpc(T, 'rpc_decide_loan_change', CH, true, null, false, null), /waive/i);
  const pv = await rpc(T, 'rpc_preview_loan_change', RL, 6, null);
  await rpc(T, 'rpc_decide_loan_change', CH, true, null, true, 'Approved by council');
  const rows = await su(`select * from loan_installments where loan_id=$1 order by n`, [RL]);
  eq(rows.filter(x => Number(x.principal) > Number(x.paid_principal)).length, 6, 'new rows:');
  eq(rows.filter(x => x.restructured).length, 3, 'closed rows:');
  eq(rows.reduce((a, x) => a + Number(x.principal), 0) > 0, true);
  eq(rows.reduce((a, x) => a + Number(x.principal), 0), Number(pv.remaining_principal) + rows.reduce((a, x) => a + Number(x.paid_principal), 0), 'principal kept:');
  eq((await su(`select coalesce(sum(penalty),0)::bigint p from loan_due($1, current_date + 400)`, [RL]))[0].p > 0, true, 'future instalments still carry penalties:');
  const c = (await su(`select * from loan_changes where id=$1`, [CH]))[0];
  eq(c.status, 'approved'); eq(c.after_schedule.length >= 6, true); eq(c.before_schedule.length > 0, true);
  eq((await su(`select term_months, restructure_count from loans where id=$1`, [RL]))[0].restructure_count, 1);
  await rejects(rpc(T, 'rpc_decide_loan_change', CH, true, null, true, null), /not waiting/);
  eq((await su(`select count(*)::int n from audit_log where action like 'loan.change.%'`))[0].n, 2);
});
await test('a request can be declined only with a reason, and cancelled by the member', async () => {
  const C2 = await rpc(MU2, 'rpc_request_loan_change', RL, 4, 'Still short');
  await rejects(rpc(T, 'rpc_decide_loan_change', C2, false, null, false, ''), /reason/i);
  await rpc(MU2, 'rpc_cancel_loan_change', C2);
  eq((await su(`select status from loan_changes where id=$1`, [C2]))[0].status, 'cancelled');
  const C3 = await rpc(MU2, 'rpc_request_loan_change', RL, 4, 'Still short');
  await rpc(T, 'rpc_decide_loan_change', C3, false, null, false, 'Pay the arrears first');
  eq((await su(`select status from loan_changes where id=$1`, [C3]))[0].status, 'rejected');
});

console.log('\nTwo-step verification gate');
const aal = v => db.query(`select set_config('request.jwt.claim.aal', $1, false)`, [v]);
await test('no factor: a password session works as before', async () => { await aal('aal1'); eq(await rpc(AU, 'app_role'), 'auditor'); });
await test('unverified factor does not lock the account', async () => {
  await su(`insert into auth.mfa_factors (user_id, status) values ($1, 'unverified')`, [AU]); await aal('aal1'); eq(await rpc(AU, 'app_role'), 'auditor');
});
await test('verified factor + password-only session sees nothing and cannot call rpc', async () => {
  await su(`update auth.mfa_factors set status = 'verified' where user_id = $1`, [AU]); await aal('aal1');
  eq(await rpc(AU, 'app_role'), null);
  await rejects(rpc(AU, 'rpc_verify_integrity'), /two-step/i);
  eq((await as(AU, `select count(*)::int n from public.profiles`)).rows[0].n, 0, 'profiles visible at aal1:');
});
await test('verified factor + code-checked session (aal2) works', async () => {
  await aal('aal2'); eq(await rpc(AU, 'app_role'), 'auditor'); eq((await rpc(AU, 'rpc_verify_integrity')).ok, true);
});
await test('other users are unaffected by someone else\'s factor', async () => { await aal('aal1'); eq(await rpc(T, 'app_role'), 'treasurer'); });
await test('removing the factor (admin reset) restores password sign-in', async () => {
  await su(`delete from auth.mfa_factors where user_id = $1`, [AU]); await aal('aal1'); eq(await rpc(AU, 'app_role'), 'auditor');
});
await aal('');

console.log('\nRequired two-step verification for administrators and treasurers');
await test('off by default: staff without two-step work as before', async () => {
  await aal('aal1'); eq(await rpc(T, 'app_role'), 'treasurer'); eq((await rpc(T, 'rpc_session_gate')).needs_enrollment, false);
});
await test('an administrator without two-step cannot switch the rule on', async () => {
  await rejects(rpc(A1, 'rpc_set_require_staff_mfa', true), /your own account first/);
  await rejects(rpc(T, 'rpc_set_require_staff_mfa', true), /Access denied/);
});
await test('with the rule on, staff without two-step are held at the gate; others are not', async () => {
  await su(`insert into auth.mfa_factors (user_id, status) values ($1, 'verified')`, [A1]); await aal('aal2');
  await rpc(A1, 'rpc_set_require_staff_mfa', true);
  eq((await su(`select count(*)::int n from audit_log where action = 'settings.require_mfa'`))[0].n, 1);
  await aal('aal1');
  eq(await rpc(T, 'app_role'), null); eq((await rpc(T, 'rpc_session_gate')).needs_enrollment, true);
  await rejects(rpc(T, 'rpc_verify_integrity'), /Set up two-step verification/);
  eq((await as(T, `select count(*)::int n from public.profiles`)).rows[0].n, 0, 'profiles visible while held at the gate:');
  eq(await rpc(MU, 'app_role'), 'member'); eq(await rpc(AU, 'app_role'), 'auditor');
  eq((await rpc(MU, 'rpc_session_gate')).needs_enrollment, false);
  eq(await rpc(A1, 'app_role'), null);                       // has a factor, password-only session: asked for the code instead
  await rejects(rpc(A1, 'rpc_verify_integrity'), /Enter your two-step verification code/);
});
await test('after setting up and passing the code check, the treasurer is in', async () => {
  await su(`insert into auth.mfa_factors (user_id, status) values ($1, 'verified')`, [T]); await aal('aal2');
  eq(await rpc(T, 'app_role'), 'treasurer'); eq((await rpc(T, 'rpc_session_gate')).needs_enrollment, false);
});
await test('the administrator sees who has two-step verification', async () => {
  const rows = (await as(A1, `select * from public.rpc_staff_mfa_list()`)).rows;
  eq(rows.find(r => r.role === 'admin').enrolled, true); eq(rows.some(r => r.role === 'member'), false);
  await rejects(rpc(T, 'rpc_staff_mfa_list'), /Access denied/);
});
await test('switching the rule off releases staff without two-step', async () => {
  await rpc(A1, 'rpc_set_require_staff_mfa', false);
  await su(`delete from auth.mfa_factors where user_id in ($1, $2)`, [A1, T]); await aal('aal1');
  eq(await rpc(T, 'app_role'), 'treasurer'); eq(await rpc(A1, 'app_role'), 'admin');
});
await aal('');

console.log('\nBackup record');
await test('an administrator records a backup; others cannot; every signed-in role can read when it was', async () => {
  await rpc(A1, 'rpc_record_backup');
  const v = (await as(T, `select value from public.org_settings where key = 'last_backup_at'`)).rows[0]?.value;
  eq(typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v), true);
  await rejects(rpc(T, 'rpc_record_backup'), /./);
  await rejects(rpc(MU, 'rpc_record_backup'), /./);
});

console.log('\nGroup-chat updates');
await test('officers can log a shared update; others cannot; text is kept in the audit trail', async () => {
  await rpc(T, 'rpc_log_share', 'collections', 'Collection update: 3 of 4 members paid.', '{"names":false}');
  const r = (await su(`select detail from audit_log where action='share.update' order by seq desc limit 1`))[0].detail;
  eq(r.kind, 'collections'); eq(r.names, false); if (!/3 of 4/.test(r.text)) throw new Error('text not kept');
  await rejects(rpc(AU, 'rpc_log_share', 'loans', 'x', '{}'), /Access denied/);
  await rejects(rpc(MU, 'rpc_log_share', 'loans', 'x', '{}'), /Access denied/);
  await rejects(rpc(T, 'rpc_log_share', 'gossip', 'x', '{}'), /Unknown update type/);
  await rejects(rpc(T, 'rpc_log_share', 'loans', '   ', '{}'), /no message/);
});

console.log('\nTamper detection');
await test('verify_integrity detects an edited ledger entry and a deleted audit record', async () => {
  await su(`alter table journal_entries disable trigger journal_entries_immutable`);
  await su(`update journal_entries set memo = 'tampered' where seq = 2`);
  await su(`alter table journal_entries enable trigger journal_entries_immutable`);
  let v = await rpc(AU, 'rpc_verify_integrity'); eq(v.ok, false);
  if (!v.errors.some(e => e.where === 'journal' && e.seq === 2)) throw new Error('edit at seq 2 not pinpointed');
  await su(`alter table audit_log disable trigger audit_log_immutable`);
  await su(`delete from audit_log where seq = (select max(seq) from audit_log)`);
  await su(`alter table audit_log enable trigger audit_log_immutable`);
  v = await rpc(AU, 'rpc_verify_integrity'); if (!v.errors.some(e => e.where === 'audit')) throw new Error('audit deletion not detected');
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) { console.log('\n' + failures.join('\n')); process.exit(1); }
