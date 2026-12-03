/* Portfolio risk and collection analytics. Pure functions over loan read-models (no DOM, no network).
   "Days late" counts from the end of the grace period, exactly like the overdue badge elsewhere in the app. */

const owedOf = r => Math.max(0, r.principal - r.paidPrincipal) + Math.max(0, r.interest - r.paidInterest);
const dayDiff = (a, b) => Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000);

export const BUCKETS = [
  { id: 'current', label: 'Current', min: 0, max: 0, tone: 'ok' },
  { id: 'd30', label: '1–30 days late', min: 1, max: 30, tone: 'warn' },
  { id: 'd60', label: '31–60 days late', min: 31, max: 60, tone: 'warn' },
  { id: 'd90', label: '61–90 days late', min: 61, max: 90, tone: 'danger' },
  { id: 'd90p', label: 'Over 90 days late', min: 91, max: Infinity, tone: 'danger' },
];

export function loanDaysLate(loan, t) {
  let days = 0, overdue = 0;
  for (const r of loan.schedule || []) { const o = owedOf(r); if (o > 0 && t > r.graceUntil) { days = Math.max(days, dayDiff(r.graceUntil, t)); overdue += o; } }
  return { days, overdue };
}

/** Ageing buckets, portfolio at risk, and the loans behind them. `outstanding(loan)` is injected so this file stays dependency-free. */
export function portfolioRisk(loans, t, outstanding) {
  const active = loans.filter(l => l.status === 'active');
  const rows = active.map(l => ({ loan: l, out: outstanding(l), ...loanDaysLate(l, t) }));
  const total = rows.reduce((s, r) => s + r.out, 0);
  const buckets = BUCKETS.map(b => {
    const m = rows.filter(r => r.days >= b.min && r.days <= b.max);
    const out = m.reduce((s, r) => s + r.out, 0);
    return { ...b, count: m.length, out, overdue: m.reduce((s, r) => s + r.overdue, 0), share: total ? out / total : 0 };
  });
  const par = min => (total ? rows.filter(r => r.days >= min).reduce((s, r) => s + r.out, 0) / total : 0);
  return { total, activeCount: active.length, buckets, par1: par(1), par30: par(31), par90: par(91),
    overdueAmount: rows.reduce((s, r) => s + r.overdue, 0), lateCount: rows.filter(r => r.days > 0).length,
    watch: rows.filter(r => r.days > 0).sort((a, b) => b.days - a.days || b.out - a.out) };
}

/**
 * For each calendar month, how much of what fell due (principal + interest) has been collected to date.
 * Months after `t` are excluded. Returns oldest to newest, at most `limit` months that have anything due.
 */
export function collectionByMonth(loans, t, limit = 12) {
  const by = new Map();
  for (const l of loans) {
    if (!['active', 'closed'].includes(l.status)) continue;
    for (const r of l.schedule || []) {
      if (r.dueDate > t) continue;
      const k = r.dueDate.slice(0, 7), due = r.principal + r.interest;
      const got = Math.min(due, r.paidPrincipal + r.paidInterest);
      const e = by.get(k) || { month: k, due: 0, collected: 0, instalments: 0, late: 0 };
      e.due += due; e.collected += got; e.instalments++;
      if (got < due && t > r.graceUntil) e.late++;
      by.set(k, e);
    }
  }
  return [...by.values()].sort((a, b) => a.month.localeCompare(b.month)).slice(-limit).map(e => ({ ...e, rate: e.due ? e.collected / e.due : 1 }));
}
