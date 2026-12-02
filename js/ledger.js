/* Ledger read-side. All posting happens inside the database (post_journal); here we only read and present. */
import { all } from './db.js';
import { rpc } from './supa.js';

export const COA = [
  { code: '1000', name: 'Cash on Hand',          type: 'asset',     normal: 'debit'  },
  { code: '1010', name: 'Digital Wallet / Bank', type: 'asset',     normal: 'debit'  },
  { code: '1100', name: 'Loans Receivable',      type: 'asset',     normal: 'debit'  },
  { code: '2000', name: 'Member Savings',        type: 'liability', normal: 'credit' },
  { code: '2100', name: 'Dividends Payable',     type: 'liability', normal: 'credit' },
  { code: '2200', name: 'Social Fund',           type: 'liability', normal: 'credit' },
  { code: '3000', name: 'Retained Earnings',     type: 'equity',    normal: 'credit' },
  { code: '4000', name: 'Interest Income',       type: 'income',    normal: 'credit' },
  { code: '4100', name: 'Membership Fees',       type: 'income',    normal: 'credit' },
  { code: '4200', name: 'Penalty Income',        type: 'income',    normal: 'credit' },
  { code: '5000', name: 'Operating Expenses',    type: 'expense',   normal: 'debit'  },
];
export const ACCOUNT_BY_CODE = Object.fromEntries(COA.map(a => [a.code, a]));

export const fmtMoney = cents =>
  (cents < 0 ? '-' : '') + '₱' + (Math.abs(cents) / 100).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const pesosToCents = pesos => Math.round(Number(pesos) * 100);

/** Business dates are Philippine calendar dates regardless of the device's timezone. */
export function today() { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date()); }

let tbCache = null;
export function resetLedgerCache() { tbCache = null; }
async function trialRows() {
  if (!tbCache) tbCache = rpc('rpc_trial_balance').then(r => r, e => { tbCache = null; throw e; });
  return tbCache;
}

/** @returns {Map<string,{dr:number,cr:number}>} */
export async function rawBalances() {
  const map = new Map();
  for (const r of await trialRows()) map.set(r.code, { dr: Number(r.debit), cr: Number(r.credit) });
  return map;
}
export async function balances() {
  const raw = await rawBalances(); const out = new Map();
  for (const a of COA) { const r = raw.get(a.code) || { dr: 0, cr: 0 }; out.set(a.code, a.normal === 'debit' ? r.dr - r.cr : r.cr - r.dr); }
  return out;
}
export async function balanceOf(code) { return (await balances()).get(code) || 0; }

export async function trialBalance() {
  const raw = await rawBalances(); let dr = 0, cr = 0;
  const rows = COA.map(a => {
    const r = raw.get(a.code) || { dr: 0, cr: 0 }; const net = r.dr - r.cr;
    dr += Math.max(net, 0); cr += Math.max(-net, 0);
    return { ...a, dr: net > 0 ? net : 0, cr: net < 0 ? -net : 0, net };
  }).filter(r => r.dr || r.cr);
  return { rows, dr, cr, balanced: dr === cr };
}

/** Income statement for one cycle (closing entries excluded so a closed cycle still shows what it earned). */
export async function incomeStatement(cycleId = null) {
  const entries = (await all('journal')).filter(e => e.refType !== 'cycle_close' && e.refType !== 'dividend_declare' && (!cycleId || e.cycleId === cycleId));
  const totals = new Map();
  for (const e of entries) for (const l of e.lines) { const t = totals.get(l.code) || { dr: 0, cr: 0 }; t.dr += l.dr; t.cr += l.cr; totals.set(l.code, t); }
  const income = [], expense = [];
  for (const a of COA) {
    const t = totals.get(a.code) || { dr: 0, cr: 0 };
    if (a.type === 'income') { const v = t.cr - t.dr; if (v) income.push({ ...a, amount: v }); }
    if (a.type === 'expense') { const v = t.dr - t.cr; if (v) expense.push({ ...a, amount: v }); }
  }
  const totalIncome = income.reduce((s, r) => s + r.amount, 0), totalExpense = expense.reduce((s, r) => s + r.amount, 0);
  return { income, expense, totalIncome, totalExpense, net: totalIncome - totalExpense };
}

/** Server-side verification (hash chains, running totals, sub-ledgers), shaped for the existing screens. */
export async function verifyAll() {
  const r = await rpc('rpc_verify_integrity');
  const pick = w => (r.errors || []).filter(e => e.where === w).map(e => ({ seq: e.seq ?? null, issue: e.problem + (e.account ? ` (account ${e.account})` : '') }));
  const other = [...pick('balances'), ...pick('subledger')];
  const journal = { ok: pick('journal').length === 0, total: r.journal_entries, problems: pick('journal') };
  const auditLog = { ok: pick('audit').length === 0, total: r.audit_events, problems: pick('audit') };
  return { journal, audit: auditLog, trialBalance: { balanced: other.length === 0 }, other, ok: r.ok, checkedAt: r.checked_at };
}
