/* Staff dashboard: "what needs me today?" first, numbers second. Role-aware. */

import { esc, money, icon, kpi, pageHeader, fmtDate, fmtDateTime, barChart, emptyState, alertBox, daysBetween } from '../ui.js';
import { can, ROLES } from '../auth.js';
import { dashboardStats } from '../domain.js';
import { today } from '../ledger.js';
import { attentionFacts, recentJournal, monthlyContributions, cycleNet } from '../queries.js';

const REF_LABEL = {
  savings: 'Savings', loan: 'Loan release', repayment: 'Repayment',
  dividend: 'Dividend', dividend_payout: 'Dividend payout', cycle_close: 'Cycle close',
};

function greeting(name) {
  const hr = Number(new Date().toLocaleString('en-PH', { hour: 'numeric', hour12: false, timeZone: 'Asia/Manila' }));
  const part = hr < 12 ? 'Good morning' : hr < 18 ? 'Good afternoon' : 'Good evening';
  return `${part}, ${name.split(' ')[0]}`;
}

export async function renderDashboard(mount, ctx) {
  const user = ctx.user;
  const [stats, facts, recent] = await Promise.all([dashboardStats(), attentionFacts(), recentJournal(8)]);
  const [trend, pl] = await Promise.all([monthlyContributions(stats.cycle, 6), cycleNet(stats.cycle?.id)]);
  const cycle = stats.cycle;
  const c = facts.counts;

  /* ----- Attention queue: only items this role can act on ----- */
  const q = [];
  if (!cycle && can('cycle.manage')) q.push({ tone: 'danger', ic: 'calendar', t: 'No active savings cycle', s: 'Open a cycle before recording contributions or loans.', href: '#/settings?tab=cycles' });
  if (!cycle && !can('cycle.manage')) q.push({ tone: 'danger', ic: 'calendar', t: 'No active savings cycle', s: 'Ask an administrator to open one.' });
  if (!facts.integrity.ok && can('audit.view')) q.push({ tone: 'danger', ic: 'shield', t: 'Integrity check failed', s: 'The ledger or audit chain does not verify. Investigate before posting more.', href: '#/audit' });
  if (c.pending && can('loan.approve')) q.push({ tone: 'warn', ic: 'landmark', t: `${c.pending} loan${c.pending > 1 ? 's' : ''} waiting for your approval`, s: 'Review and approve or reject.', href: '#/loans?stage=pending' });
  else if (c.pending && can('loan.prepare')) q.push({ tone: 'info', ic: 'clock', t: `${c.pending} loan${c.pending > 1 ? 's' : ''} awaiting administrator approval`, s: 'Nothing for you to do yet.', href: '#/loans?stage=pending' });
  if (c.approved && can('tx.post')) q.push({ tone: 'warn', ic: 'banknote', t: `${c.approved} approved loan${c.approved > 1 ? 's' : ''} ready to release`, s: 'Hand over the funds and record the release.', href: '#/loans?stage=approved' });
  if (c.overdue && can('loan.prepare')) q.push({ tone: 'danger', ic: 'warn', t: `${c.overdue} overdue loan${c.overdue > 1 ? 's' : ''}`, s: 'Past the grace period. Follow up with the borrower.', href: '#/loans?stage=active&filter=overdue' });
  if (cycle) {
    const left = daysBetween(today(), cycle.endDate);
    if (left < 0 && can('cycle.manage')) q.push({ tone: 'danger', ic: 'calendar', t: `${cycle.name} ended ${-left} day${left === -1 ? '' : 's'} ago`, s: 'Close the cycle to compute the share-out.', href: '#/settings?tab=cycles' });
    else if (left <= 30 && can('cycle.manage')) q.push({ tone: 'warn', ic: 'calendar', t: `${cycle.name} ends in ${left} day${left === 1 ? '' : 's'}`, s: 'Collect remaining contributions and settle loans before closing.', href: '#/settings?tab=cycles' });
  }
  /* ----- Quick actions by role ----- */
  const actions = [];
  if (can('tx.post') && cycle) actions.push(`<a class="btn primary" href="#/collections">${icon('banknote', 17)}Record collections</a>`);
  if (can('loan.prepare') && cycle) actions.push(`<a class="btn" href="#/loans?new=1">${icon('plus', 17)}New loan</a>`);
  if (can('member.manage')) actions.push(`<a class="btn" href="#/members?new=1">${icon('users', 17)}Add member</a>`);
  if (can('report.view') && !can('tx.post')) actions.push(`<a class="btn primary" href="#/reports">${icon('file', 17)}Open reports</a>`);

  const left = cycle ? daysBetween(today(), cycle.endDate) : null;
  const auditorFirst = user.role === 'auditor';

  const integrityCard = `
    <div class="card">
      <div class="card-head"><h3>Books &amp; integrity</h3><div class="spacer"></div>
        <span class="badge ${facts.integrity.ok ? 'ok' : 'danger'}">${facts.integrity.ok ? 'All checks passed' : 'Failed'}</span></div>
      <dl class="kv">
        <dt>Ledger hash chain</dt><dd>${facts.integrity.journal.ok ? 'Valid' : 'Broken'} · ${facts.integrity.journal.total} entries</dd>
        <dt>Audit hash chain</dt><dd>${facts.integrity.audit.ok ? 'Valid' : 'Broken'} · ${facts.integrity.audit.total} events</dd>
        <dt>Trial balance</dt><dd>${facts.integrity.trialBalance.balanced ? 'Balanced' : 'Out of balance'}</dd>
      </dl>
      ${can('audit.view') ? `<div class="form-actions"><a class="btn sm" href="#/audit">Open audit trail ${icon('right', 14)}</a></div>` : ''}
    </div>`;

  mount.innerHTML = `
    ${pageHeader({
      title: greeting(user.name),
      subtitle: `${esc(ROLES[user.role])} · ${new Date().toLocaleDateString('en-PH', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'Asia/Manila' })}`,
      actions: actions.join(''),
    })}

    ${auditorFirst ? integrityCard : ''}

    <div class="card flush">
      <div class="card-head"><h2>Needs attention</h2><div class="spacer"></div><span class="badge ${q.length ? 'warn' : 'ok'}">${q.length ? q.length + ' open' : 'All clear'}</span></div>
      ${q.length ? `<ul class="queue">${q.map(i => `<li><${i.href ? `a href="${i.href}"` : 'div class="" style="display:flex;gap:.85rem;align-items:center;padding:.85rem 1.25rem"'}>
          <span class="qi ${i.tone}">${icon(i.ic, 18)}</span>
          <span class="qt"><b>${esc(i.t)}</b><span>${esc(i.s)}</span></span>${i.href ? `<span class="go">${icon('right', 18)}</span>` : ''}
        </${i.href ? 'a' : 'div'}></li>`).join('')}</ul>`
      : emptyState('No pending approvals, overdue loans or reminders. Nice work.', { title: 'You’re all caught up', ic: 'circlecheck' })}
    </div>

    <section aria-label="Key figures" class="grid g4">
      ${kpi({ label: 'Funds held', value: money(stats.totalCash), sub: `Cash ${money(stats.cash)} · Digital ${money(stats.digital)}${stats.socialFund ? `<br>Social Fund set aside ${money(stats.socialFund)} · Available to lend ${money(Math.max(0, stats.totalCash - stats.socialFund))}` : ''}`, ic: 'wallet' })}
      ${kpi({ label: 'Member savings', value: money(stats.savingsLiability), sub: `${stats.activeMemberCount} active member${stats.activeMemberCount === 1 ? '' : 's'}`, ic: 'users' })}
      ${kpi({ label: 'Loans receivable', value: money(stats.loansOutstanding), sub: `${stats.activeLoanCount} active${stats.overdueLoans ? ` · <b style="color:var(--danger)">${stats.overdueLoans} overdue</b>` : ''}`, tone: stats.overdueLoans ? 'danger' : 'gold', ic: 'landmark' })}
      ${kpi({ label: 'Net income this cycle', value: money(pl.net), sub: `Interest ${money(stats.interestIncome)} · Penalties ${money(stats.penaltyIncome)}`, ic: 'trend', tone: 'info' })}
    </section>

    <div class="split">
      <div class="card">
        <div class="card-head"><h3>Contributions by month</h3><div class="spacer"></div><span class="hint">${cycle ? esc(cycle.name) : ''}</span></div>
        ${trend.some(t => t.value) ? barChart(trend, { title: 'Contributions by month' }) : emptyState('Contributions will appear here once recorded.', { ic: 'trend' })}
        ${trend.some(t => t.value) ? `<p class="hint" style="margin-top:.6rem">Latest month: <b>${money(trend[trend.length - 1].value)}</b></p>` : ''}
      </div>
      <div class="stack">
        ${cycle ? `<div class="card">
          <div class="card-head"><h3>${esc(cycle.name)}</h3><div class="spacer"></div><span class="badge ${left < 0 ? 'danger' : left <= 30 ? 'warn' : 'ok'}">${left < 0 ? 'ended' : left + ' days left'}</span></div>
          <div class="progress" role="progressbar" aria-valuenow="${stats.progress}" aria-valuemin="0" aria-valuemax="100" aria-label="Cycle progress"><i style="width:${stats.progress}%"></i></div>
          <p class="hint" style="margin-top:.55rem">${fmtDate(cycle.startDate)} → ${fmtDate(cycle.endDate)} · ${stats.progress}% elapsed</p>
        </div>` : ''}
        ${auditorFirst ? '' : integrityCard}
      </div>
    </div>

    <div class="card flush">
      <div class="card-head"><h3>Recent transactions</h3><div class="spacer"></div>${can('report.view') ? `<a class="btn sm ghost" href="#/reports">All reports ${icon('right', 14)}</a>` : ''}</div>
      ${recent.length ? `<div class="tbl-wrap"><table class="rtable">
        <thead><tr><th>Date</th><th>Type</th><th>Description</th><th class="num">Amount</th></tr></thead>
        <tbody>${recent.map(r => `<tr>
          <td data-label="Date">${fmtDate(r.date)}</td>
          <td data-label="Type"><span class="badge neutral">${esc(REF_LABEL[r.refType] || 'Entry')}</span></td>
          <td data-label="Description" class="lead">${esc(r.memo)}</td>
          <td data-label="Amount" class="num">${money(r.amount)}</td></tr>`).join('')}</tbody></table></div>`
      : emptyState('No transactions yet.', { ic: 'inbox' })}
    </div>`;
}
