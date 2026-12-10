/* Staff dashboard: "what needs me today?" first, numbers second. Role-aware.
   - The attention queue covers every pipeline (loans, expenses, policy, dividends, Social Fund, cycle) and only lists what THIS role can act on.
   - Ledger verification is slow, so it loads after the page has painted instead of blocking it. */

import { STALE_DAYS } from '../backup.js';
import { esc, money, icon, kpi, pageHeader, fmtDate, barChart, emptyState, alertBox, daysBetween } from '../ui.js';
import { can, ROLES } from '../auth.js';
import { dashboardStats } from '../domain.js';
import { today } from '../ledger.js';
import { attentionFacts, integrityStatus, recentJournal, monthlyContributions, cycleNet } from '../queries.js';

const REF_LABEL = {
  savings: 'Savings', loan: 'Loan release', repayment: 'Repayment', expense: 'Expense',
  dividend: 'Dividend', dividend_declare: 'Dividend declared', dividend_pay: 'Dividend paid', dividend_payout: 'Dividend paid',
  cycle_close: 'Cycle close', social: 'Social Fund', social_request: 'Social Fund spend', social_shareout: 'Social Fund share-out',
};
const TONE_ORDER = { danger: 0, warn: 1, info: 2 };
const splitPct = (part, whole) => whole > 0 ? Math.max(0, Math.min(100, Math.round(part / whole * 1000) / 10)) : 0;
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

function greeting(name) {
  const hr = Number(new Date().toLocaleString('en-PH', { hour: 'numeric', hour12: false, timeZone: 'Asia/Manila' }));
  const part = hr < 12 ? 'Good morning' : hr < 18 ? 'Good afternoon' : 'Good evening';
  // Show the whole given name ("Wilfred John"). A "Surname, Given names" entry is turned around; capitals are tidied.
  let n = String(name || '').trim(); if (n.includes(',')) n = n.split(',').slice(1).join(' ').trim() || n;
  if (n === n.toUpperCase() && n !== n.toLowerCase()) n = n.toLowerCase().replace(/(^|[\s.\-'])([a-zñ])/g, (_, a, b) => a + b.toUpperCase());
  return `${part}, ${n}`;
}

/** The work queue for this role. Pure: facts in, rows out. */
export function buildQueue({ user, cycle, f, integrity }) {
  const c = f.counts, q = [];
  const add = (tone, ic, t, s, href) => q.push({ tone, ic, t, s, href });

  if (!cycle) add('danger', 'calendar', 'No active savings cycle', can('cycle.manage') ? 'Open a cycle before recording contributions or loans.' : 'Ask an administrator to open one.', can('cycle.manage') ? '#/settings?tab=cycles' : '');
  if (integrity && !integrity.ok && can('audit.view')) add('danger', 'shield', 'Integrity check failed', 'The ledger or audit chain does not verify. Investigate before posting more.', '#/audit');

  if (f.overdue.count && can('loan.prepare')) add('danger', 'warn', `${plural(f.overdue.borrowers, 'borrower')} overdue · ${money(f.overdue.total)}`, `${plural(f.overdue.count, 'instalment')} past the grace period. Follow up with the borrower.`, '#/loans?stage=active&filter=overdue');
  if (cycle) {
    const left = daysBetween(today(), cycle.endDate);
    if (can('cycle.manage')) {
      if (left < 0) add('danger', 'calendar', `${cycle.name} ended ${plural(-left, 'day')} ago`, 'Close the cycle to compute the share-out.', '#/settings?tab=cycles');
      else if (left <= 30) add('warn', 'calendar', `${cycle.name} ends in ${plural(left, 'day')}`, 'Collect remaining contributions and settle loans before closing.', '#/settings?tab=cycles');
    }
  }

  if (c.pending && can('loan.approve')) add('warn', 'landmark', `${plural(c.pending, 'loan')} waiting for your approval`, 'Review and approve or reject.', '#/loans?stage=pending');
  else if (c.pending && can('loan.prepare')) add('info', 'clock', `${plural(c.pending, 'loan')} awaiting administrator approval`, 'Nothing for you to do yet.', '#/loans?stage=pending');
  if (c.approved && can('tx.post')) add('warn', 'banknote', `${plural(c.approved, 'approved loan')} ready to release`, 'Hand over the funds and record the release.', '#/loans?stage=approved');

  const otherExp = f.expenses.pending - f.expenses.mine;
  if (otherExp > 0 && can('tx.post')) add('warn', 'file', `${plural(otherExp, 'expense')} waiting for your approval`, 'A second officer must approve spending at or above the limit.', '#/collections?tab=expenses');
  else if (f.expenses.mine > 0 && can('tx.post')) add('info', 'clock', `${plural(f.expenses.mine, 'expense')} you recorded awaiting a second officer`, 'You cannot approve your own entry.', '#/collections?tab=expenses');

  const otherPol = f.policy.pending - f.policy.mine;
  if (otherPol > 0 && can('policy.manage')) add('warn', 'sliders', `${plural(otherPol, 'policy change')} waiting for your approval`, 'A different administrator must approve it before it takes effect.', '#/settings?tab=policy');
  else if (f.policy.mine > 0 && can('policy.manage')) add('info', 'clock', `${plural(f.policy.mine, 'policy change')} you proposed awaiting another administrator`, 'You cannot approve your own proposal.', '#/settings?tab=policy');

  if (can('social.manage')) {
    if (f.social.toVote) add('warn', 'gift', `${plural(f.social.toVote, 'Social Fund request')} waiting for the vote result`, 'Record the members’ vote.', '#/social?tab=requests');
    if (f.social.toPay) add('warn', 'gift', `${plural(f.social.toPay, 'approved Social Fund request')} to pay out · ${money(f.social.payTotal)}`, 'The members approved it. Record the payment.', '#/social?tab=requests');
  }
  if (f.dividends.count && can('cycle.manage')) add('warn', 'wallet', `${plural(f.dividends.count, 'dividend')} not yet paid · ${money(f.dividends.total)}`, 'Pay out the share-out from the closed cycle.', '#/settings?tab=cycles');

  if (can('user.manage') && (f.backupDays == null || f.backupDays > STALE_DAYS)) add('warn', 'database', 'Back up your records', f.backupDays == null ? 'No backup has been made yet. Download one in case something goes wrong.' : `The last backup was ${plural(f.backupDays, 'day')} ago.`, '#/settings?tab=data');
  if (f.dueSoon.count && can('loan.prepare')) add('info', 'calendar', `${plural(f.dueSoon.count, 'instalment')} due in the next 7 days · ${money(f.dueSoon.total)}`, `From ${plural(f.dueSoon.borrowers, 'borrower')}. Remind them before the due date.`, '#/loans?stage=active');
  return q.sort((a, b) => TONE_ORDER[a.tone] - TONE_ORDER[b.tone]);
}

function queueCard(q) {
  const rows = q.map(i => {
    const inner = `<span class="qi ${i.tone}">${icon(i.ic, 18)}</span><span class="qt"><b>${esc(i.t)}</b><span>${esc(i.s)}</span></span>${i.href ? `<span class="go">${icon('right', 18)}</span>` : ''}`;
    return `<li>${i.href ? `<a href="${i.href}">${inner}</a>` : `<div class="qrow">${inner}</div>`}</li>`;
  }).join('');
  const urgent = q.filter(i => i.tone === 'danger').length;
  return `
    <div class="card-head"><h2>Needs attention</h2><div class="spacer"></div>
      <span class="badge ${urgent ? 'danger' : q.length ? 'warn' : 'ok'}">${q.length ? `${q.length} open${urgent ? ` · ${urgent} urgent` : ''}` : 'All clear'}</span></div>
    ${q.length ? `<ul class="queue">${rows}</ul>`
      : emptyState('No pending approvals, overdue loans or reminders. Nice work.', { title: 'You’re all caught up', ic: 'circlecheck' })}`;
}

function integrityBody(v, canOpen) {
  if (!v) return `<div class="skel skel-line"></div><div class="skel skel-line"></div><div class="skel skel-line"></div>`;
  if (v.error) return alertBox('warn', 'Could not verify the books just now. Check your connection and try again.');
  return `<dl class="kv">
      <dt>Ledger hash chain</dt><dd>${v.journal.ok ? 'Valid' : 'Broken'} · ${v.journal.total} entries</dd>
      <dt>Audit hash chain</dt><dd>${v.audit.ok ? 'Valid' : 'Broken'} · ${v.audit.total} events</dd>
      <dt>Balances &amp; sub-ledgers</dt><dd>${v.trialBalance.balanced ? 'Agree' : 'Out of balance'}</dd>
    </dl>
    <div class="form-actions"><button class="btn sm ghost" id="reverify">${icon('refresh', 14)}Verify again</button>
      ${canOpen ? `<a class="btn sm" href="#/audit">Open audit trail ${icon('right', 14)}</a>` : ''}</div>`;
}
const integrityBadge = v => !v ? '<span class="badge neutral">Checking…</span>'
  : v.error ? '<span class="badge warn">Unavailable</span>'
  : `<span class="badge ${v.ok ? 'ok' : 'danger'}">${v.ok ? 'All checks passed' : 'Failed'}</span>`;

export async function renderDashboard(mount, ctx) {
  const user = ctx.user;
  const [stats, f, recent] = await Promise.all([dashboardStats(), attentionFacts(user.id), recentJournal(8)]);
  const [trend, pl] = await Promise.all([monthlyContributions(stats.cycle, 6), cycleNet(stats.cycle?.id)]);
  const cycle = stats.cycle;
  const canVerify = can('integrity.verify');
  const auditorFirst = user.role === 'auditor';
  const left = cycle ? daysBetween(today(), cycle.endDate) : null;
  const cycleIncome = code => pl.income.find(r => r.code === code)?.amount || 0;

  /* ----- Quick actions by role ----- */
  const actions = [];
  if (can('tx.post') && cycle) actions.push(`<a class="btn primary" href="#/collections">${icon('banknote', 17)}Record collections</a>`);
  if (can('loan.prepare') && cycle) actions.push(`<a class="btn" href="#/loans?new=1">${icon('plus', 17)}New loan</a>`);
  if (can('tx.post') && cycle) actions.push(`<a class="btn" href="#/collections?tab=expenses">${icon('file', 17)}Record expense</a>`);
  if (can('member.manage')) actions.push(`<a class="btn" href="#/members?new=1">${icon('users', 17)}Add member</a>`);
  if (can('report.view') && !can('tx.post')) actions.push(`<a class="btn primary" href="#/reports">${icon('file', 17)}Open reports</a>`);

  let integrity = null;
  const integrityCard = canVerify ? `
    <div class="card" id="integCard">
      <div class="card-head"><h3>Books &amp; integrity</h3><div class="spacer"></div><span id="integBadge">${integrityBadge(null)}</span></div>
      <div id="integBody">${integrityBody(null)}</div>
    </div>` : '';

  const thisMonth = f.contribDue;
  const paid = thisMonth.of - thisMonth.missing;
  const pct = thisMonth.of ? Math.round(paid / thisMonth.of * 100) : 0;
  const lastTwo = trend.slice(-2);
  const delta = lastTwo.length === 2 && lastTwo[0].value ? Math.round((lastTwo[1].value - lastTwo[0].value) / lastTwo[0].value * 100) : null;

  const weekCard = `
    <div class="card">
      <div class="card-head"><h3>This week</h3></div>
      <dl class="kv">
        <dt>Instalments due (7 days)</dt><dd>${f.dueSoon.count ? `${f.dueSoon.count} · ${money(f.dueSoon.total)}` : 'None'}</dd>
        <dt>Overdue</dt><dd ${f.overdue.count ? 'style="color:var(--danger)"' : ''}>${f.overdue.count ? `${f.overdue.count} · ${money(f.overdue.total)}` : 'None'}</dd>
        <dt>Pending approvals</dt><dd>${f.counts.pending + f.expenses.pending + f.policy.pending || 'None'}</dd>
      </dl>
      ${cycle && thisMonth.of ? `<div style="margin-top:.9rem"><div class="hint" style="display:flex;justify-content:space-between"><span>Contributed this month</span><b>${paid} of ${thisMonth.of} members</b></div>
        <div class="progress gold" style="margin-top:.35rem" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100" aria-label="Members who contributed this month"><i style="width:${pct}%"></i></div>
        ${thisMonth.missing && can('tx.post') ? `<p class="hint" style="margin-top:.5rem"><a class="link-tap" href="#/collections">${plural(thisMonth.missing, 'member')} still to collect from ${icon('right', 12)}</a></p>` : ''}</div>` : ''}
    </div>`;

  const cycleCard = cycle ? `<div class="card">
      <div class="card-head"><h3>${esc(cycle.name)}</h3><div class="spacer"></div><span class="badge ${left < 0 ? 'danger' : left <= 30 ? 'warn' : 'ok'}">${left < 0 ? 'ended' : plural(left, 'day') + ' left'}</span></div>
      <div class="progress" role="progressbar" aria-valuenow="${stats.progress}" aria-valuemin="0" aria-valuemax="100" aria-label="Cycle progress"><i style="width:${stats.progress}%"></i></div>
      <p class="hint" style="margin-top:.55rem">${fmtDate(cycle.startDate)} → ${fmtDate(cycle.endDate)} · ${stats.progress}% elapsed</p>
    </div>` : '';

  mount.innerHTML = `
    ${pageHeader({
      title: greeting(user.name),
      subtitle: `${esc(ROLES[user.role])} · ${new Date().toLocaleDateString('en-PH', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'Asia/Manila' })}`,
      actions: actions.join(''),
    })}

    ${auditorFirst ? integrityCard : ''}

    <div class="card flush" id="queueCard">${queueCard(buildQueue({ user, cycle, f, integrity }))}</div>

    <section aria-label="Key figures" class="kpi-band">
      <div class="hero">
        <div class="hero-label">Funds held</div>
        <div class="hero-num">${money(stats.totalCash)}</div>
        <div class="hero-split" role="img" aria-label="Lendable ${money(stats.lendable)}, set aside in the Social Fund ${money(stats.socialFund)}">
          <i class="lend" style="width:${splitPct(stats.lendable, stats.totalCash)}%"></i><i class="set" style="width:${splitPct(Math.min(stats.socialFund, stats.totalCash), stats.totalCash)}%"></i></div>
        <div class="hero-legend">
          <span><i class="d lend"></i>Lendable <b>${money(stats.lendable)}</b></span>
          <span><i class="d set"></i>Social Fund <b>${money(stats.socialFund)}</b></span>
        </div>
        <div class="hero-foot">Cash <b>${money(stats.cash)}</b> · Digital <b>${money(stats.digital)}</b>${stats.dividendsPayable ? ` · Unpaid dividends <b>${money(stats.dividendsPayable)}</b>` : ''}</div>
      </div>
      <div class="tiles">
        ${kpi({ label: 'Member savings', value: money(stats.savingsLiability), sub: `${plural(stats.activeMemberCount, 'active member')}`, ic: 'users' })}
        ${kpi({ label: 'Loans receivable', value: money(stats.loansOutstanding), sub: `${stats.activeLoanCount} active${f.overdue.count ? ` · <b style="color:var(--danger)">${money(f.overdue.total)} overdue</b>` : ''}`, tone: f.overdue.count ? 'danger' : 'gold', ic: 'landmark' })}
        ${kpi({ label: 'Cycle net income', value: money(pl.net), sub: `Interest ${money(cycleIncome('4000'))} · Penalties ${money(cycleIncome('4200'))}`, ic: 'trend', tone: 'info' })}
        ${kpi({ label: 'Social Fund', value: money(stats.socialFund), sub: can('social.view') ? `<a href="#/social">${f.social.toVote + f.social.toPay ? plural(f.social.toVote + f.social.toPay, 'open request') : 'Kept apart, not lendable'}</a>` : 'Kept apart, not lendable', ic: 'gift' })}
      </div>
    </section>

    <div class="split">
      <div class="stack">
        <div class="card">
          <div class="card-head"><h3>Contributions by month</h3><div class="spacer"></div><span class="hint">${cycle ? esc(cycle.name) : ''}</span></div>
          ${trend.some(t => t.value) ? barChart(trend, { title: 'Contributions by month' }) : emptyState('Contributions will appear here once recorded.', { ic: 'trend' })}
          ${trend.some(t => t.value) ? `<p class="hint" style="margin-top:.6rem">Latest month: <b>${money(trend[trend.length - 1].value)}</b>${delta == null ? '' : ` · ${delta >= 0 ? '▲' : '▼'} ${Math.abs(delta)}% vs previous month`}</p>` : ''}
        </div>
        <div class="card flush">
          <div class="card-head"><h3>Recent transactions</h3><div class="spacer"></div>${can('report.view') ? `<a class="btn sm ghost" href="#/reports">All reports ${icon('right', 14)}</a>` : ''}</div>
          ${recent.length ? `<div class="tbl-wrap"><table class="rtable compact">
            <thead><tr><th>Date</th><th>Type</th><th>Description</th><th class="num">Amount</th></tr></thead>
            <tbody>${recent.map(r => `<tr>
              <td data-label="Date">${fmtDate(r.date)}</td>
              <td data-label="Type"><span class="badge ${r.reversal ? 'warn' : 'neutral'}">${r.reversal ? 'Reversal' : esc(REF_LABEL[r.refType] || 'Entry')}</span></td>
              <td data-label="Description" class="lead">${esc(r.memo)}</td>
              <td data-label="Amount" class="num">${money(r.amount)}</td></tr>`).join('')}</tbody></table></div>`
          : emptyState('No transactions yet.', { ic: 'inbox' })}
        </div>
      </div>
      <div class="stack side">
        ${cycleCard}
        ${weekCard}
        ${auditorFirst ? '' : integrityCard}
      </div>
    </div>`;

  /* ----- Verification runs after first paint; the queue and card update when it returns ----- */
  if (!canVerify) return;
  const token = mount.dataset.dtoken = String(Date.now() + Math.random());
  const paintIntegrity = v => {
    if (mount.dataset.dtoken !== token || !mount.isConnected) return;        // user navigated away
    integrity = v;
    mount.querySelector('#integBadge').innerHTML = integrityBadge(v);
    mount.querySelector('#integBody').innerHTML = integrityBody(v, can('audit.view'));
    mount.querySelector('#queueCard').innerHTML = queueCard(buildQueue({ user, cycle, f, integrity: v.error ? null : v }));
    mount.querySelector('#reverify')?.addEventListener('click', () => run(true));
  };
  const run = force => {
    mount.querySelector('#integBadge').innerHTML = integrityBadge(null);
    mount.querySelector('#integBody').innerHTML = integrityBody(null);
    integrityStatus({ force }).then(paintIntegrity, () => paintIntegrity({ error: true }));
  };
  run(false);
}
