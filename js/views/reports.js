/* Reports: period selector + tabs. Read-only; every figure comes from the ledger or domain read-models. */

import {
  esc, money, icon, kpi, pageHeader, tabsHtml, bindTabs, emptyState, fmtDate, toCSV, download, pesosPlain,
  paginate, pageSize, pagerHtml, bindPager, debounce, alertBox, badgeForStatus,
} from '../ui.js';
import { getPolicy, listCycles, activeCycle, listMembers, listSavings, listLoans, loanOutstanding } from '../domain.js';
import { trialBalance, incomeStatement, balances, today, COA } from '../ledger.js';
import { all } from '../db.js';
import { loanOverdue, loanTotals } from '../queries.js';

const R = { tab: 'summary', cycleId: undefined, page: 1, q: '' };

export async function renderReports(mount, ctx) {
  const [policy, cycles, active, members] = await Promise.all([getPolicy(), listCycles(), activeCycle(), listMembers()]);
  if (R.cycleId === undefined) R.cycleId = active?.id || '';
  const cycle = cycles.find(c => c.id === R.cycleId) || null;
  const periodLabel = cycle ? `${cycle.name} (${fmtDate(cycle.startDate)} – ${fmtDate(cycle.endDate)})` : 'All cycles';

  mount.innerHTML = `
    ${pageHeader({
      title: 'Reports', subtitle: esc(periodLabel),
      actions: `<label class="check" style="display:none"></label><select id="period" aria-label="Report period" style="width:auto;min-width:200px">
        <option value="">All cycles</option>${cycles.map(c => `<option value="${c.id}" ${c.id === R.cycleId ? 'selected' : ''}>${esc(c.name)}${c.status === 'active' ? ' (active)' : ''}</option>`).join('')}</select>
        <button class="btn" id="print">${icon('printer', 16)}Print</button>`,
    })}
    <div class="print-only"><h2>${esc(policy.orgName)}</h2><p>${esc(periodLabel)} · generated ${fmtDate(today())}</p></div>
    ${tabsHtml([
      { id: 'summary', label: 'Summary', icon: 'trend' }, { id: 'members', label: 'Savings by member', icon: 'users' },
      { id: 'loans', label: 'Loan portfolio', icon: 'landmark' }, { id: 'cash', label: 'Cash & funds', icon: 'banknote' },
      { id: 'tb', label: 'Trial balance', icon: 'file' },
    ], R.tab)}
    <div id="pane" class="stack"></div>`;
  bindTabs(mount, id => { R.tab = id; R.page = 1; R.q = ''; renderReports(mount, ctx); });
  mount.querySelector('#period').addEventListener('change', e => { R.cycleId = e.target.value; R.page = 1; renderReports(mount, ctx); });
  mount.querySelector('#print').addEventListener('click', () => window.print());

  const pane = mount.querySelector('#pane');
  const env = { policy, cycle, members, pane };
  if (R.tab === 'summary') await summary(env);
  else if (R.tab === 'members') await byMember(env);
  else if (R.tab === 'loans') await loanBook(env);
  else if (R.tab === 'cash') await cashFunds(env);
  else await trial(env);
}

const csvBtn = (id, label = 'CSV') => `<button class="btn sm no-print" id="${id}">${icon('download', 15)}${label}</button>`;

/* ---------------- Summary: income statement + financial position ---------------- */
async function summary({ cycle, pane }) {
  const [pl, b] = await Promise.all([incomeStatement(cycle?.id || null), balances()]);
  const g = c => b.get(c) || 0;
  const assets = g('1000') + g('1010') + g('1100');
  const liab = g('2000') + g('2100') + g('2200');
  // Open (not-yet-closed) income and expense sit outside Retained Earnings until the cycle is closed.
  const openPL = g('4000') + g('4100') + g('4200') - g('5000');
  const equity = g('3000') + openPL;
  const balanced = assets === liab + equity;

  pane.innerHTML = `
    <section class="grid g3">
      ${kpi({ label: 'Total income', value: money(pl.totalIncome), ic: 'arrowin' })}
      ${kpi({ label: 'Total expenses', value: money(pl.totalExpense), ic: 'arrowout' })}
      ${kpi({ label: 'Net income', value: money(pl.net), ic: 'trend', tone: pl.net < 0 ? 'danger' : 'gold' })}
    </section>
    <div class="grid g2">
      <div class="card"><div class="card-head"><h3>Income statement</h3><div class="spacer"></div><span class="hint">${cycle ? esc(cycle.name) : 'All cycles'}</span></div>
        <table><tbody>
          <tr><th colspan="2">Income</th></tr>
          ${pl.income.map(r => `<tr><td>${esc(r.name)}</td><td class="num">${money(r.amount)}</td></tr>`).join('') || '<tr><td colspan="2" class="hint">No income recorded.</td></tr>'}
          <tr><td><b>Total income</b></td><td class="num"><b>${money(pl.totalIncome)}</b></td></tr>
          <tr><th colspan="2">Expenses</th></tr>
          ${pl.expense.map(r => `<tr><td>${esc(r.name)}</td><td class="num">${money(r.amount)}</td></tr>`).join('') || '<tr><td colspan="2" class="hint">No expenses recorded.</td></tr>'}
          <tr><td><b>Total expenses</b></td><td class="num"><b>${money(pl.totalExpense)}</b></td></tr>
        </tbody><tfoot><tr><td>Net income</td><td class="num">${money(pl.net)}</td></tr></tfoot></table></div>
      <div class="card"><div class="card-head"><h3>Financial position</h3><div class="spacer"></div><span class="badge ${balanced ? 'ok' : 'danger'}">${balanced ? 'Balanced' : 'Out of balance'}</span></div>
        <table><tbody>
          <tr><th colspan="2">What the association holds</th></tr>
          <tr><td>Cash on hand</td><td class="num">${money(g('1000'))}</td></tr><tr><td>Digital wallet / bank</td><td class="num">${money(g('1010'))}</td></tr><tr><td>Loans receivable</td><td class="num">${money(g('1100'))}</td></tr>
          <tr><td><b>Total assets</b></td><td class="num"><b>${money(assets)}</b></td></tr>
          <tr><th colspan="2">What it owes and owns</th></tr>
          <tr><td>Member savings</td><td class="num">${money(g('2000'))}</td></tr><tr><td>Dividends payable</td><td class="num">${money(g('2100'))}</td></tr><tr><td>Social Fund (set aside, not for lending)</td><td class="num">${money(g('2200'))}</td></tr>
          <tr><td>Retained earnings</td><td class="num">${money(g('3000'))}</td></tr><tr><td>Income this cycle (not yet closed)</td><td class="num">${money(openPL)}</td></tr>
          <tr><td><b>Total liabilities &amp; equity</b></td><td class="num"><b>${money(liab + equity)}</b></td></tr></tbody></table>
        <p class="hint" style="margin-top:.6rem">As of today, across all cycles.</p></div>
    </div>`;
}

/* ---------------- Savings by member ---------------- */
async function byMember({ cycle, members, pane }) {
  const savings = await listSavings({ cycleId: cycle?.id });
  const map = new Map();
  for (const s of savings) {
    const r = map.get(s.memberId) || { c: 0, w: 0 };
    if (s.type === 'withdrawal') r.w += s.amount; else r.c += s.amount;
    map.set(s.memberId, r);
  }
  const base = members.map(m => ({ m, c: map.get(m.id)?.c || 0, w: map.get(m.id)?.w || 0 })).map(r => ({ ...r, net: r.c - r.w }))
    .filter(r => r.m.status === 'active' || r.c || r.w);
  const tot = base.reduce((s, r) => ({ c: s.c + r.c, w: s.w + r.w, net: s.net + r.net }), { c: 0, w: 0, net: 0 });

  pane.innerHTML = `
    <section class="grid g3">${kpi({ label: 'Contributed', value: money(tot.c), ic: 'arrowin' })}${kpi({ label: 'Withdrawn', value: money(tot.w), ic: 'arrowout' })}${kpi({ label: 'Net savings', value: money(tot.net), ic: 'wallet', tone: 'gold' })}</section>
    <div class="card flush"><div class="card-head"><div class="toolbar" style="flex:1"><div class="search">${icon('search', 16)}<input id="rq" type="search" placeholder="Find a member" value="${esc(R.q)}" aria-label="Find a member"></div></div>${csvBtn('csv')}</div><div id="list"></div></div>`;
  const rows = () => base.filter(r => !R.q || `${r.m.name} ${r.m.memberNo}`.toLowerCase().includes(R.q.toLowerCase()));
  const paint = () => {
    const list = rows(); const p = paginate(list, R.page, pageSize(25)); R.page = p.page;
    pane.querySelector('#list').innerHTML = list.length ? `<div class="tbl-wrap" style="max-height:none"><table class="rtable"><thead><tr><th>Member</th><th class="num">Contributed</th><th class="num">Withdrawn</th><th class="num">Net</th></tr></thead>
      <tbody>${p.rows.map(r => `<tr><td class="lead" data-label="Member"><span class="cell-main">${esc(r.m.name)}</span> <span class="cell-sub">${esc(r.m.memberNo)}</span></td><td class="num" data-label="Contributed">${money(r.c)}</td><td class="num" data-label="Withdrawn">${r.w ? money(r.w) : '—'}</td><td class="num" data-label="Net"><b>${money(r.net)}</b></td></tr>`).join('')}</tbody>
      <tfoot><tr><td>Total (${list.length} members)</td><td class="num">${money(list.reduce((s, r) => s + r.c, 0))}</td><td class="num">${money(list.reduce((s, r) => s + r.w, 0))}</td><td class="num">${money(list.reduce((s, r) => s + r.net, 0))}</td></tr></tfoot></table></div>${pagerHtml(p)}`
      : emptyState('No members match.', { ic: 'search' });
    bindPager(pane, n => { R.page = n; paint(); });
  };
  paint();
  pane.querySelector('#rq').addEventListener('input', debounce(e => { R.q = e.target.value; R.page = 1; paint(); }));
  pane.querySelector('#csv').addEventListener('click', () => download(`savings-by-member-${today()}.csv`, toCSV(base, [
    { label: 'Member No', value: r => r.m.memberNo }, { label: 'Name', value: r => r.m.name }, { label: 'Contributed', value: r => pesosPlain(r.c) },
    { label: 'Withdrawn', value: r => pesosPlain(r.w) }, { label: 'Net', value: r => pesosPlain(r.net) }]), 'text/csv'));
}

/* ---------------- Loan portfolio with ageing ---------------- */
async function loanBook({ cycle, members, pane }) {
  const memberOf = new Map(members.map(m => [m.id, m]));
  const loans = (await listLoans()).filter(l => !cycle || l.cycleId === cycle.id);
  const active = loans.filter(l => l.status === 'active');
  const buckets = [
    { label: 'Current', test: d => d === 0 }, { label: '1–30 days late', test: d => d >= 1 && d <= 30 },
    { label: '31–60 days late', test: d => d >= 31 && d <= 60 }, { label: 'Over 60 days late', test: d => d > 60 },
  ].map(b => ({ ...b, n: 0, amt: 0 }));
  for (const l of active) { const od = loanOverdue(l); const bk = buckets.find(b => b.test(od.days)); bk.n++; bk.amt += loanOutstanding(l); }
  const totalOut = active.reduce((s, l) => s + loanOutstanding(l), 0);
  const issued = loans.filter(l => ['active', 'closed'].includes(l.status)).reduce((s, l) => s + l.principal, 0);

  pane.innerHTML = `
    <section class="grid g4">
      ${kpi({ label: 'Released', value: money(issued), sub: `${loans.filter(l => ['active', 'closed'].includes(l.status)).length} loans`, ic: 'landmark' })}
      ${kpi({ label: 'Outstanding', value: money(totalOut), sub: `${active.length} active`, ic: 'wallet', tone: 'gold' })}
      ${kpi({ label: 'Collected interest', value: money(loans.reduce((s, l) => s + (l.paidInterest || 0), 0)), ic: 'trend' })}
      ${kpi({ label: 'Collected penalties', value: money(loans.reduce((s, l) => s + (l.paidPenalty || 0), 0)), ic: 'warn' })}
    </section>
    <div class="card flush"><div class="card-head"><h3>Ageing of active loans</h3></div><div class="tbl-wrap" style="max-height:none"><table class="rtable"><thead><tr><th>Bucket</th><th class="num">Loans</th><th class="num">Balance</th><th class="num">Share</th></tr></thead><tbody>
      ${buckets.map(b => `<tr><td class="lead" data-label="Bucket">${esc(b.label)}</td><td class="num" data-label="Loans">${b.n}</td><td class="num" data-label="Balance">${money(b.amt)}</td><td class="num" data-label="Share">${totalOut ? Math.round(b.amt / totalOut * 100) : 0}%</td></tr>`).join('')}</tbody></table></div></div>
    <div class="card flush"><div class="card-head"><h3>All loans</h3><div class="spacer"></div>${csvBtn('csv')}</div>
      ${loans.length ? `<div class="tbl-wrap" style="max-height:none"><table class="rtable"><thead><tr><th>Member</th><th>Status</th><th class="num">Principal</th><th class="num">Balance</th><th class="num">Paid</th><th>Released</th></tr></thead><tbody>
      ${loans.map(l => { const m = memberOf.get(l.memberId); const t = loanTotals(l); const od = loanOverdue(l); return `<tr><td class="lead" data-label="Member"><span class="cell-main">${esc(m?.name || '—')}</span> <span class="cell-sub">${esc(m?.memberNo || '')}</span></td>
        <td data-label="Status">${badgeForStatus(od.count ? 'overdue' : l.status)}</td><td class="num" data-label="Principal">${money(l.principal)}</td><td class="num" data-label="Balance">${l.status === 'active' ? money(loanOutstanding(l)) : '—'}</td>
        <td class="num" data-label="Paid">${money(t.totalPaid)}</td><td data-label="Released">${l.disbursedAt ? fmtDate(l.disbursedAt) : '—'}</td></tr>`; }).join('')}</tbody></table></div>` : emptyState('No loans in this period.', { ic: 'landmark' })}</div>`;
  pane.querySelector('#csv')?.addEventListener('click', () => download(`loan-portfolio-${today()}.csv`, toCSV(loans, [
    { label: 'Member No', value: l => memberOf.get(l.memberId)?.memberNo || '' }, { label: 'Member', value: l => memberOf.get(l.memberId)?.name || '' },
    { label: 'Status', value: l => l.status }, { label: 'Principal', value: l => pesosPlain(l.principal) }, { label: 'Balance', value: l => pesosPlain(loanOutstanding(l)) },
    { label: 'Days late', value: l => loanOverdue(l).days }, { label: 'Released', value: l => l.disbursedAt || '' }]), 'text/csv'));
}

/* ---------------- Cash & funds reconciliation ---------------- */
async function cashFunds({ cycle, pane }) {
  const [journal, b] = await Promise.all([all('journal'), balances()]);
  const rows = journal.filter(e => !cycle || e.cycleId === cycle.id);
  const byDay = new Map();
  const tot = { '1000': { in: 0, out: 0 }, '1010': { in: 0, out: 0 } };
  for (const e of rows) for (const l of e.lines) {
    if (l.code !== '1000' && l.code !== '1010') continue;
    tot[l.code].in += l.dr; tot[l.code].out += l.cr;
    const d = byDay.get(e.date) || { c: { in: 0, out: 0 }, g: { in: 0, out: 0 } };
    const slot = l.code === '1000' ? d.c : d.g; slot.in += l.dr; slot.out += l.cr; byDay.set(e.date, d);
  }
  const days = [...byDay.entries()].sort((a, b2) => b2[0].localeCompare(a[0]));
  const p = paginate(days, R.page, 20); R.page = p.page;

  pane.innerHTML = `
    ${alertBox('info', 'Use this page to <b>count the cash box against the books</b>: the “Cash on hand now” figure is what the ledger says should physically be in the box.')}
    <section class="grid g3">
      ${kpi({ label: 'Cash on hand now', value: money(b.get('1000') || 0), sub: 'Ledger balance, all time', ic: 'banknote', tone: 'gold' })}
      ${kpi({ label: 'Digital / bank now', value: money(b.get('1010') || 0), sub: 'Ledger balance, all time', ic: 'wifi' })}
      ${kpi({ label: 'Net movement', value: money(tot['1000'].in + tot['1010'].in - tot['1000'].out - tot['1010'].out), sub: cycle ? esc(cycle.name) : 'All cycles', ic: 'trend' })}
    </section>
    <div class="card flush"><div class="card-head"><h3>Daily movement</h3><div class="spacer"></div>${csvBtn('csv')}</div>
      ${days.length ? `<div class="tbl-wrap" style="max-height:none"><table class="rtable"><thead><tr><th>Date</th><th class="num">Cash in</th><th class="num">Cash out</th><th class="num">Cash net</th><th class="num">Digital net</th></tr></thead><tbody>
      ${p.rows.map(([d, v]) => `<tr><td class="lead" data-label="Date">${fmtDate(d)}</td><td class="num" data-label="Cash in">${money(v.c.in)}</td><td class="num" data-label="Cash out">${v.c.out ? money(v.c.out) : '—'}</td>
        <td class="num" data-label="Cash net"><b>${money(v.c.in - v.c.out)}</b></td><td class="num" data-label="Digital net">${money(v.g.in - v.g.out)}</td></tr>`).join('')}</tbody>
      <tfoot><tr><td>Period total</td><td class="num">${money(tot['1000'].in)}</td><td class="num">${money(tot['1000'].out)}</td><td class="num">${money(tot['1000'].in - tot['1000'].out)}</td><td class="num">${money(tot['1010'].in - tot['1010'].out)}</td></tr></tfoot></table></div>${pagerHtml(p)}`
      : emptyState('No cash or digital movement in this period.', { ic: 'banknote' })}</div>`;
  bindPager(pane, n => { R.page = n; cashFunds({ cycle, pane }); });
  pane.querySelector('#csv')?.addEventListener('click', () => download(`daily-cash-${today()}.csv`, toCSV(days, [
    { label: 'Date', value: ([d]) => d }, { label: 'Cash in', value: ([, v]) => pesosPlain(v.c.in) }, { label: 'Cash out', value: ([, v]) => pesosPlain(v.c.out) },
    { label: 'Digital in', value: ([, v]) => pesosPlain(v.g.in) }, { label: 'Digital out', value: ([, v]) => pesosPlain(v.g.out) }]), 'text/csv'));
}

/* ---------------- Trial balance ---------------- */
async function trial({ pane }) {
  const tb = await trialBalance();
  pane.innerHTML = `<div class="card flush"><div class="card-head"><h3>Trial balance</h3><span class="hint">all cycles</span><div class="spacer"></div>
    <span class="badge ${tb.balanced ? 'ok' : 'danger'}">${tb.balanced ? 'Debits = credits' : 'OUT OF BALANCE'}</span>${csvBtn('csv')}</div>
    <div class="tbl-wrap" style="max-height:none"><table class="rtable"><thead><tr><th>Code</th><th>Account</th><th class="hide-m">Type</th><th class="num">Debit</th><th class="num">Credit</th></tr></thead><tbody>
    ${tb.rows.map(r => `<tr><td data-label="Code">${esc(r.code)}</td><td class="lead" data-label="Account">${esc(r.name)}</td><td class="hide-m">${esc(r.type)}</td><td class="num" data-label="Debit">${r.dr ? money(r.dr) : ''}</td><td class="num" data-label="Credit">${r.cr ? money(r.cr) : ''}</td></tr>`).join('') || `<tr><td colspan="5">${emptyState('No postings yet.')}</td></tr>`}</tbody>
    <tfoot><tr><td colspan="3" class="hide-m">Totals</td><td class="num">${money(tb.dr)}</td><td class="num">${money(tb.cr)}</td></tr></tfoot></table></div></div>`;
  pane.querySelector('#csv').addEventListener('click', () => download(`trial-balance-${today()}.csv`, toCSV(tb.rows, [
    { label: 'Code', value: r => r.code }, { label: 'Account', value: r => r.name }, { label: 'Type', value: r => r.type },
    { label: 'Debit', value: r => pesosPlain(r.dr) }, { label: 'Credit', value: r => pesosPlain(r.cr) }]), 'text/csv'));
}
