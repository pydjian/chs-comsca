/* Year-end report to the general assembly: one printable document for a cycle, signed by the officers.
   Everything is read from the ledger and the association's records. Nothing is typed in except the optional signatory names,
   which are shared with the loan application form and remembered on this device only. */

import { esc, money, icon, drawer, fmtDate, printPage } from './ui.js';
import { getPolicy, listCycles, listMembers, listSavings, listLoans, listSocialContributions, listSocialRequests, listSocialShares, loanOutstanding } from './domain.js';
import { incomeStatement, balances, today } from './ledger.js';
import { all } from './db.js';
import { loanOverdue, integrityStatus } from './queries.js';
import { sigStore } from './loanform.js';

const sum = (rows, f) => rows.reduce((s, r) => s + f(r), 0);
const inCycle = (d, c) => !!d && d >= c.startDate && d <= c.endDate;

/** Pure: turns the raw records into every figure the report shows, so the screen and the tests agree. */
export function yearEndModel({ cycle, policy, members, pl, savings, loans, repayments, expenses, dividends, socialContribs, socialRequests, socialShares, bal, integrity = null, asOf = today() }) {
  const cSav = savings.filter(s => s.cycleId === cycle.id);
  const contributions = cSav.filter(s => s.type === 'contribution'), withdrawals = cSav.filter(s => s.type === 'withdrawal');
  const released = loans.filter(l => l.disbursedAt && (l.cycleId === cycle.id || inCycle(String(l.disbursedAt).slice(0, 10), cycle)));
  const cRep = repayments.filter(r => inCycle(r.date, cycle));
  const active = loans.filter(l => l.status === 'active');
  const overdue = active.map(l => loanOverdue(l)).filter(o => o.count > 0);
  const exp = expenses.filter(e => e.cycleId === cycle.id && e.status === 'approved' && !e.reversedAt).sort((a, b) => a.date.localeCompare(b.date));
  const divs = dividends.filter(d => d.cycleId === cycle.id);
  const byMember = members.map(m => {
    const mine = cSav.filter(s => s.memberId === m.id), d = divs.find(x => x.memberId === m.id);
    const contributed = sum(mine.filter(s => s.type === 'contribution'), s => s.amount), withdrawn = sum(mine.filter(s => s.type === 'withdrawal'), s => s.amount);
    return { id: m.id, memberNo: m.memberNo, name: m.name, contributed, withdrawn, average: d?.averageBalance ?? null, dividend: d?.share ?? null, paid: d ? !!d.paidAt : null };
  }).filter(r => r.contributed || r.withdrawn || r.dividend != null).sort((a, b) => String(a.memberNo).localeCompare(String(b.memberNo), undefined, { numeric: true }));
  const sContrib = socialContribs.filter(s => s.cycleId === cycle.id), sPaid = socialRequests.filter(r => r.cycleId === cycle.id && r.status === 'paid');
  const closed = cycle.status === 'closed';
  return {
    org: policy.orgName, cycle, closed, asOf, members: members.filter(m => m.status === 'active').length,
    contributions: { count: contributions.length, total: sum(contributions, s => s.amount) }, withdrawals: { count: withdrawals.length, total: sum(withdrawals, s => s.amount) },
    savingsNow: bal.get('2000') || 0,
    pl, expenses: { items: exp, total: sum(exp, e => e.amount) },
    loans: { releasedCount: released.length, releasedTotal: sum(released, l => l.principal), collected: sum(cRep, r => r.amount),
      collectedPrincipal: sum(cRep, r => r.principalPaid), collectedInterest: sum(cRep, r => r.interestPaid), collectedPenalty: sum(cRep, r => r.penaltyPaid),
      activeCount: active.length, outstanding: sum(active, l => loanOutstanding(l)), overdueCount: overdue.length, overdueAmount: sum(overdue, o => o.amount) },
    share: { pool: cycle.dividendPool, pct: policy.dividendPayoutPct, total: sum(divs, d => d.share), paid: sum(divs.filter(d => d.paidAt), d => d.share), unpaid: sum(divs.filter(d => !d.paidAt), d => d.share), count: divs.length },
    social: { contributed: sum(sContrib, s => s.amount), benefits: sum(sPaid, r => r.amount), benefitCount: sPaid.length, balance: bal.get('2200') || 0,
      sharedOut: sum(socialShares.filter(s => s.cycleId === cycle.id), s => s.share) },
    byMember, integrity,
  };
}

const row = (label, value, strong = false) => `<tr class="${strong ? 'yr-total' : ''}"><td>${label}</td><td class="num">${value}</td></tr>`;
const name = (v, title) => `<div class="lf-sig"><div class="lf-sigline"></div><b><span class="lf-line name">${v ? esc(v) : '&nbsp;'}</span></b><span>${title}</span><span class="lf-date">Date: ____________</span></div>`;

export function yearEndHtml(m, names = {}) {
  const c = m.cycle, pl = m.pl, lo = m.loans, sh = m.share, so = m.social;
  const status = m.closed ? `Closed ${c.closedAt ? fmtDate(String(c.closedAt).slice(0, 10)) : ''}` : `Cycle still open. Figures are as of ${fmtDate(m.asOf)}`;
  const intg = m.integrity == null ? '' : m.integrity.ok ? `<p class="yr-note ok">The association's books were checked on ${fmtDate(m.asOf)}: no altered or missing entries were found.</p>` : '<p class="yr-note bad">The books-integrity check reported problems. Do not sign this report until the Treasurer has looked into it.</p>';
  return `<div class="loan-form year-end">
    <header><div class="lf-org">${esc(m.org)}</div><h2>ANNUAL REPORT TO THE GENERAL ASSEMBLY</h2>
      <div class="lf-meta"><span>Cycle: <b>${esc(c.name)}</b> (${fmtDate(c.startDate)} to ${fmtDate(c.endDate)})</span><span>${esc(status)}</span></div></header>

    <section><h3>1. At a glance</h3>
      <div class="yr-kpis"><div><b>${m.members}</b><span>active members</span></div><div><b>${money(m.contributions.total)}</b><span>saved this cycle</span></div>
        <div><b>${money(m.savingsNow)}</b><span>total member savings now</span></div><div><b>${money(pl.net)}</b><span>net income</span></div></div></section>

    <section><h3>2. Income and expenses</h3>
      <table class="yr"><tbody>${pl.income.map(r => row(esc(r.name), money(r.amount))).join('') || row('No income recorded', money(0))}${row('Total income', money(pl.totalIncome), true)}
        ${pl.expense.map(r => row(esc(r.name), money(r.amount))).join('')}${row('Total expenses', money(pl.totalExpense), true)}${row('Net income', money(pl.net), true)}</tbody></table>
      ${m.expenses.items.length ? `<p class="yr-sub">Approved expenses</p><table class="yr small"><tbody>${m.expenses.items.slice(0, 12).map(e => `<tr><td>${fmtDate(e.date)}</td><td>${esc(e.memo)}</td><td class="num">${money(e.amount)}</td></tr>`).join('')}
        ${m.expenses.items.length > 12 ? `<tr><td colspan="3" class="hint">and ${m.expenses.items.length - 12} more, ${money(m.expenses.items.slice(12).reduce((s, e) => s + e.amount, 0))}</td></tr>` : ''}</tbody></table>` : ''}</section>

    <section><h3>3. Savings and loans</h3>
      <table class="yr"><tbody>${row(`Contributions received (${m.contributions.count})`, money(m.contributions.total))}${row(`Withdrawals (${m.withdrawals.count})`, money(m.withdrawals.total))}
        ${row(`Loans released (${lo.releasedCount})`, money(lo.releasedTotal))}${row('Loan payments collected', money(lo.collected))}
        ${row('&nbsp;&nbsp;of which principal / interest / penalties', `${money(lo.collectedPrincipal)} / ${money(lo.collectedInterest)} / ${money(lo.collectedPenalty)}`)}
        ${row(`Loans still being repaid (${lo.activeCount}), balance`, money(lo.outstanding))}${row(`Loans with late payments (${lo.overdueCount}), amount late`, money(lo.overdueAmount))}</tbody></table></section>

    <section><h3>4. Share-out of earnings</h3>
      ${m.closed ? `<table class="yr"><tbody>${row(`Net income shared out (${sh.pct}% of net income)`, money(sh.pool ?? 0))}${row(`Dividends declared (${sh.count} members)`, money(sh.total))}${row('Paid so far', money(sh.paid))}${row('Not yet paid', money(sh.unpaid))}</tbody></table>`
        : `<p class="lf-text">The share-out is worked out when the cycle is closed. At the current policy, ${sh.pct}% of net income is shared among members in proportion to their average daily savings.</p>`}
      ${m.byMember.length ? `<table class="yr small members"><thead><tr><th>No.</th><th>Member</th><th class="num">Saved this cycle</th>${m.closed ? '<th class="num">Average balance</th><th class="num">Dividend</th><th>Status</th>' : ''}</tr></thead><tbody>
        ${m.byMember.map(r => `<tr><td>${esc(r.memberNo)}</td><td>${esc(r.name)}</td><td class="num">${money(r.contributed)}</td>${m.closed ? `<td class="num">${r.average == null ? '' : money(r.average)}</td><td class="num">${r.dividend == null ? '' : money(r.dividend)}</td><td>${r.paid == null ? '' : r.paid ? 'Paid' : 'Unpaid'}</td>` : ''}</tr>`).join('')}
        <tr class="yr-total"><td colspan="2">Total</td><td class="num">${money(m.byMember.reduce((s, r) => s + r.contributed, 0))}</td>${m.closed ? `<td></td><td class="num">${money(sh.total)}</td><td></td>` : ''}</tr></tbody></table>` : ''}</section>

    <section><h3>5. Social Fund</h3>
      <table class="yr"><tbody>${row('Contributions received', money(so.contributed))}${row(`Benefits paid (${so.benefitCount})`, money(so.benefits))}${so.sharedOut ? row('Shared back to members', money(so.sharedOut)) : ''}${row('Fund balance now', money(so.balance), true)}</tbody></table></section>

    <section><h3>6. Certification</h3>${intg}
      <p class="lf-text">We certify that this report was prepared from the association's records and that the figures above are true and correct to the best of our knowledge.</p>
      <div class="lf-sigs">${name(names.treasurer, 'Treasurer · Prepared by')}${name(names.recorder, 'Record-keeper · Noted by')}${name(names.chairman, 'Chairman · Approved by')}</div></section>
    <footer>Generated ${fmtDate(m.asOf)} from the ${esc(m.org)} app.</footer></div>`;
}

export async function buildYearEnd(cycleId) {
  const [policy, cycles, members, savings, loans, repayments, expenses, dividends, socialContribs, socialRequests, socialShares, bal] = await Promise.all([
    getPolicy(), listCycles(), listMembers(), listSavings(), listLoans(), all('repayments'), all('expenses'), all('dividends'), listSocialContributions(), listSocialRequests(), listSocialShares(), balances()]);
  const cycle = cycles.find(c => c.id === cycleId) || cycles.find(c => c.status === 'closed') || cycles[0];
  if (!cycle) throw new Error('There is no cycle yet.');
  const [pl, integrity] = await Promise.all([incomeStatement(cycle.id), integrityStatus().catch(() => null)]);
  return yearEndModel({ cycle, policy, members, pl, savings, loans, repayments, expenses, dividends, socialContribs, socialRequests, socialShares, bal, integrity });
}

export async function openYearEnd(cycleId) {
  const model = await buildYearEnd(cycleId), names = { chairman: '', recorder: '', treasurer: '', ...sigStore.get() };
  const dr = drawer({
    title: 'Annual report', subtitle: esc(model.cycle.name),
    body: `<div class="stack"><details class="lf-names no-print"><summary>Signatory names (optional, printed under the signature line)</summary>
      <div class="form-grid"><label>Chairman<input name="chairman" value="${esc(names.chairman)}"></label><label>Record-keeper<input name="recorder" value="${esc(names.recorder)}"></label>
      <label>Treasurer<input name="treasurer" value="${esc(names.treasurer)}"></label></div><p class="hint">Remembered on this device only. Shared with the loan application form.</p></details>
      <div id="yrPreview"></div></div>`,
    footer: `<button class="btn primary" data-print>${icon('printer', 16)}Print / save as PDF</button>`,
  });
  const pv = dr.body.querySelector('#yrPreview'), paint = () => { pv.innerHTML = yearEndHtml(model, names); };
  dr.body.addEventListener('input', () => { for (const k of ['chairman', 'recorder', 'treasurer']) names[k] = dr.body.querySelector(`[name=${k}]`).value.trim(); sigStore.set(names); paint(); });
  paint(); dr.foot.querySelector('[data-print]').addEventListener('click', () => printPage());
  return dr;
}
