/* Read-models for the UI. Read-only: nothing here posts or mutates financial data.
   Exists so views make ONE pass over each store instead of one query per row (N+1),
   which matters at the 500+ member target. */

import { all, byIndex } from './db.js';
import { loanOutstanding } from './domain.js';
import { today, balances, incomeStatement, verifyAll } from './ledger.js';
import { daysBetween } from './ui.js';
import { backupAgeAny } from './backup.js';

/** Map<memberId, {balance, contributed, withdrawn, outstanding, activeLoans, lastDate}> */
export async function memberSummaries() {
  const [savings, loans] = await Promise.all([all('savings'), all('loans')]);
  const out = new Map();
  const get = id => {
    if (!out.has(id)) out.set(id, { balance: 0, contributed: 0, withdrawn: 0, outstanding: 0, activeLoans: 0, overdue: false, lastDate: '' });
    return out.get(id);
  };
  for (const s of savings) {
    if (s.reversedAt) continue;   // a reversed entry has been cancelled by a compensating journal entry
    const m = get(s.memberId);
    if (s.type === 'withdrawal') { m.balance -= s.amount; m.withdrawn += s.amount; }
    else { m.balance += s.amount; m.contributed += s.amount; }
    if (s.date > m.lastDate) m.lastDate = s.date;
  }
  for (const l of loans) {
    if (l.status !== 'active') continue;
    const m = get(l.memberId);
    m.outstanding += loanOutstanding(l);
    m.activeLoans += 1;
    if (loanOverdue(l).count) m.overdue = true;
  }
  return out;
}
export const blankSummary = () => ({ balance: 0, contributed: 0, withdrawn: 0, outstanding: 0, activeLoans: 0, overdue: false, lastDate: '' });

/** First instalment that is not fully paid. */
export function nextInstalment(loan) {
  if (loan.status !== 'active') return null;
  for (const r of loan.schedule) {
    const owed = Math.max(0, r.principal - r.paidPrincipal) + Math.max(0, r.interest - r.paidInterest);
    if (owed > 0) return { ...r, owed };
  }
  return null;
}

export function loanOverdue(loan) {
  if (loan.status !== 'active') return { count: 0, amount: 0, days: 0 };
  const t = today();
  let count = 0, amount = 0, days = 0;
  for (const r of loan.schedule) {
    const owed = Math.max(0, r.principal - r.paidPrincipal) + Math.max(0, r.interest - r.paidInterest);
    if (owed > 0 && t > r.graceUntil) { count++; amount += owed; days = Math.max(days, daysBetween(r.graceUntil, t)); }
  }
  return { count, amount, days };
}

export function loanTotals(loan) {
  const sched = loan.schedule || [];
  const totalDue = sched.reduce((s, r) => s + r.total, 0);
  const totalPaid = sched.reduce((s, r) => s + r.paidPrincipal + r.paidInterest, 0);
  return { totalDue, totalPaid, interestTotal: sched.reduce((s, r) => s + r.interest, 0) };
}

/** Lifecycle position for the stepper. */
export function loanStage(loan) {
  return { pending: 0, approved: 1, active: 2, closed: 4, rejected: 1 }[loan.status] ?? 0;
}

export async function pipelineCounts() {
  const loans = await all('loans');
  const c = { pending: 0, approved: 0, active: 0, closed: 0, overdue: 0 };
  for (const l of loans) {
    if (l.status === 'pending') c.pending++;
    else if (l.status === 'approved') c.approved++;
    else if (l.status === 'active') { c.active++; if (loanOverdue(l).count) c.overdue++; }
    else c.closed++;
  }
  return c;
}

export async function recentJournal(n = 8) {
  const rows = await all('journal');
  return rows.sort((a, b) => b.seq - a.seq).slice(0, n).map(e => ({
    id: e.id, date: e.date, memo: e.memo, refType: e.refType, reversal: Boolean(e.reversesId),
    amount: e.lines.reduce((s, l) => s + l.dr, 0),
  }));
}

/** Contributions per calendar month inside the cycle (net of withdrawals not shown). */
export async function monthlyContributions(cycle, maxMonths = 6) {
  if (!cycle) return [];
  const rows = (await all('savings')).filter(r => r.cycleId === cycle.id && r.type === 'contribution' && !r.reversedAt);
  const byMonth = new Map();
  for (const r of rows) byMonth.set(r.date.slice(0, 7), (byMonth.get(r.date.slice(0, 7)) || 0) + r.amount);
  const now = today().slice(0, 7);
  const keys = [];
  const [y0, m0] = now.split('-').map(Number);
  for (let i = maxMonths - 1; i >= 0; i--) {
    const d = new Date(y0, m0 - 1 - i, 1);
    keys.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
  }
  const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return keys.map(k => ({ label: names[Number(k.slice(5)) - 1], value: byMonth.get(k) || 0, cur: k === now }));
}

export async function nextMemberNo() {
  const rows = await all('members');
  let max = 0, width = 3, prefix = 'M-';
  for (const m of rows) {
    const hit = /^(.*?)(\d+)$/.exec(m.memberNo);
    if (hit) { const n = Number(hit[2]); if (n >= max) { max = n; width = hit[2].length; prefix = hit[1]; } }
  }
  return `${prefix}${String(max + 1).padStart(width, '0')}`;
}

/** One reader that never takes the dashboard down: a missing table (migration not run yet) just means "nothing here". */
const safe = (p, fallback = []) => p.catch(() => fallback);

/** Everything the dashboard queue and "coming up" list need, in one parallel pass (no ledger verification here: it is slow). */
export async function attentionFacts(userId) {
  const [counts, b, expenses, policies, divs, social, loans, members, savings] = await Promise.all([
    pipelineCounts(), balances(),
    safe(all('expenses')), safe(all('policies')), safe(all('dividends')), safe(all('socialRequests')),
    all('loans'), all('members'), all('savings')]);
  const t = today();
  const week = new Date(t + 'T00:00:00'); week.setDate(week.getDate() + 7);
  const weekEnd = week.toLocaleDateString('en-CA');

  const pendingExpenses = expenses.filter(x => x.status === 'pending');
  const unpaidDivs = divs.filter(d => !d.paidAt && d.share > 0);
  const openSocial = social.filter(r => r.status === 'pending' || r.status === 'approved');

  // Instalments falling due in the next 7 days, and everything already overdue.
  const dueSoon = [], overdueRows = [];
  for (const l of loans) {
    if (l.status !== 'active') continue;
    for (const r of l.schedule) {
      const owed = Math.max(0, r.principal - r.paidPrincipal) + Math.max(0, r.interest - r.paidInterest);
      if (owed <= 0) continue;
      if (t > r.graceUntil) overdueRows.push({ loanId: l.id, memberId: l.memberId, n: r.n, owed, dueDate: r.dueDate });
      else if (r.dueDate >= t && r.dueDate <= weekEnd) dueSoon.push({ loanId: l.id, memberId: l.memberId, n: r.n, owed, dueDate: r.dueDate });
    }
  }
  const month = t.slice(0, 7);
  const paidThisMonth = new Set(savings.filter(r => r.type === 'contribution' && !r.reversedAt && r.date.slice(0, 7) === month).map(r => r.memberId));
  const activeMembers = members.filter(m => m.status === 'active');

  return {
    counts, cash: b.get('1000') || 0, digital: b.get('1010') || 0,
    expenses: { pending: pendingExpenses.length, mine: pendingExpenses.filter(x => x.requestedBy === userId).length,
                total: pendingExpenses.reduce((s, x) => s + x.amount, 0) },
    policy: { pending: policies.filter(p => p.status === 'pending').length, mine: policies.filter(p => p.status === 'pending' && p.proposedBy === userId).length },
    dividends: { count: unpaidDivs.length, total: unpaidDivs.reduce((s, d) => s + d.share, 0) },
    social: { toVote: openSocial.filter(r => r.status === 'pending').length, toPay: openSocial.filter(r => r.status === 'approved').length,
              payTotal: openSocial.filter(r => r.status === 'approved').reduce((s, r) => s + r.amount, 0) },
    dueSoon: { count: dueSoon.length, total: dueSoon.reduce((s, r) => s + r.owed, 0), borrowers: new Set(dueSoon.map(r => r.memberId)).size },
    overdue: { count: overdueRows.length, total: overdueRows.reduce((s, r) => s + r.owed, 0), borrowers: new Set(overdueRows.map(r => r.memberId)).size },
    backupDays: await backupAgeAny(),
    contribDue: { missing: activeMembers.filter(m => !paidThisMonth.has(m.id)).length, of: activeMembers.length },
  };
}

/** Ledger verification is a full scan, so it is cached for a few minutes and loaded after the page has painted. */
let verifyCache = null;
export async function integrityStatus({ force = false } = {}) {
  if (!force && verifyCache && Date.now() - verifyCache.at < 5 * 60_000) return verifyCache.value;
  const value = await verifyAll();
  verifyCache = { at: Date.now(), value };
  return value;
}

export async function cycleNet(cycleId) {
  return cycleId ? incomeStatement(cycleId) : { net: 0, totalIncome: 0, totalExpense: 0, income: [], expense: [] };
}
