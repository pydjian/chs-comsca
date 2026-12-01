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
