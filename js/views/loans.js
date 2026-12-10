/* Loan pipeline: Request → Approve → Release → Repay → Close.
   Tabs follow the stages so each officer lands on the work that is waiting for them.
   All state changes go through the domain functions (which enforce roles + dual control). */

import { receiptBtn } from '../receipt.js';
import { openShareUpdate } from '../shareupdate.js';
import {
  esc, money, icon, kpi, pageHeader, tabsHtml, bindTabs, segmented, moneyField, parsePesos, centsToInput, toast, modal,
  confirmDialog, memberPicker, badgeForStatus, emptyState, paginate, pageSize, pagerHtml, bindPager, debounce, fmtDate, alertBox,
  drawer, actionMenu, printPage, toCSV, download, pesosPlain,
} from '../ui.js';
import { can } from '../auth.js';
import { openLoanForm } from '../loanform.js';
import { openExtendRequest, openChangeReview } from '../loanchange.js';
import { get, byIndex, all, uid } from '../db.js';
import { reverseRepayment, OFFICES } from '../domain.js';
import {
  getPolicy, activeCycle, listMembers, listLoans, createLoan, emergencyInfo, approveLoan, rejectLoan, disburseLoan,
  recordRepayment, sendReminder, loanOutstanding, buildSchedule, loanDue, payoffQuote, payoffLoan,
} from '../domain.js';
import { today, balances } from '../ledger.js';
import { memberSummaries, blankSummary, nextInstalment, loanOverdue, loanTotals } from '../queries.js';

const L = { stage: null, q: '', filter: '', page: 1 };
const STAGES = ['pending', 'approved', 'active', 'followup', 'closed', 'all'];

export async function renderLoans(mount, ctx) {
  const user = ctx.user;
  const [policy, cycle, members, loans, sums] = await Promise.all([
    getPolicy(), activeCycle(), listMembers(), listLoans(), memberSummaries(),
  ]);
  const activeMembers = members.filter(m => m.status === 'active');
  const memberOf = new Map(members.map(m => [m.id, m]));
  const sum = id => sums.get(id) || blankSummary();
  const canPrepare = can('loan.prepare'), canApprove = can('loan.approve'), canRelease = can('tx.post');

  const by = {
    pending: loans.filter(l => l.status === 'pending'),
    approved: loans.filter(l => l.status === 'approved'),
    active: loans.filter(l => l.status === 'active'),
    closed: loans.filter(l => l.status === 'closed' || l.status === 'rejected'),
  };
  by.all = loans;
  // Follow-up: loans whose next payment is late or falls due within a week, most overdue first.
  const dueIn = l => { const nx = nextInstalment(l); return nx ? Math.round((new Date(nx.dueDate) - new Date(today())) / 864e5) : null; };
  by.followup = by.active.filter(l => { const d = dueIn(l); return d != null && (d <= 7 || loanOverdue(l).count); })
    .sort((a, b) => (loanOverdue(b).days - loanOverdue(a).days) || (dueIn(a) - dueIn(b)));

  const pStage = ctx.params.get('stage');
  if (pStage && STAGES.includes(pStage)) { L.stage = pStage; L.filter = ctx.params.get('filter') || ''; L.page = 1; }
  const wantNew = ctx.params.get('new') === '1', wantMember = ctx.params.get('member');
  ['stage', 'filter', 'new', 'member'].forEach(k => ctx.params.delete(k)); // one-shot: don't re-apply on internal refresh
  if (!L.stage) L.stage = (canApprove && by.pending.length) ? 'pending' : (canRelease && by.approved.length) ? 'approved' : 'active';

  const overdueCount = by.active.filter(l => loanOverdue(l).count).length;
  const outstanding = by.active.reduce((s, l) => s + loanOutstanding(l), 0);

  mount.innerHTML = `
    ${pageHeader({
      title: 'Loans', subtitle: cycle ? `${esc(cycle.name)} · ${by.active.length} active, ${money(outstanding)} outstanding` : 'No active cycle — new loans are paused',
      actions: `${can('tx.post') ? `<button class="btn" id="shareUpd">${icon('send', 16)}Share update</button>` : ''}<button class="btn" id="exportLoans">${icon('download', 16)}Export</button>${canPrepare && cycle ? `<button class="btn primary" id="newLoan">${icon('plus', 17)}New loan request</button>` : ''}`,
    })}
    <section class="grid g4" aria-label="Loan figures">
      ${kpi({ label: 'Outstanding', value: money(outstanding), sub: `${by.active.length} active loan${by.active.length === 1 ? '' : 's'}`, ic: 'landmark', tone: 'gold' })}
      ${kpi({ label: 'Waiting approval', value: String(by.pending.length), sub: canApprove ? 'Needs an administrator' : 'With the administrators', ic: 'clock', tone: by.pending.length && canApprove ? 'warn' : '' })}
      ${kpi({ label: 'Ready to release', value: String(by.approved.length), sub: 'Approved, funds not yet handed over', ic: 'banknote', tone: by.approved.length && canRelease ? 'warn' : '' })}
      ${kpi({ label: 'Overdue', value: String(overdueCount), sub: overdueCount ? 'Past the grace period' : 'None — good', ic: 'warn', tone: overdueCount ? 'danger' : '' })}
    </section>
    ${tabsHtml([
      { id: 'pending', label: 'Needs approval', count: by.pending.length, hot: canApprove && by.pending.length > 0 },
      { id: 'approved', label: 'Ready to release', count: by.approved.length, hot: canRelease && by.approved.length > 0 },
      { id: 'active', label: 'Active', count: by.active.length },
      { id: 'followup', label: 'Follow-up', count: by.followup.length, hot: by.followup.some(l => loanOverdue(l).count) },
      { id: 'closed', label: 'Closed & rejected', count: by.closed.length },
      { id: 'all', label: 'All', count: loans.length },
    ], L.stage)}
    <div class="card flush">
      <div class="card-head"><div class="toolbar" style="flex:1">
        <div class="search">${icon('search', 16)}<input id="lq" type="search" placeholder="Search member or purpose" value="${esc(L.q)}" aria-label="Search loans"></div>
        ${L.stage === 'active' || L.stage === 'all' ? `<label class="check" style="min-height:0"><input type="checkbox" id="lOver" ${L.filter === 'overdue' ? 'checked' : ''}> Overdue only</label>` : ''}</div></div>
      <div id="llist"></div>
    </div>`;

  bindTabs(mount, id => { L.stage = id; L.page = 1; L.filter = ''; renderLoans(mount, ctx); });

  function rows() {
    const q = L.q.trim().toLowerCase();
    return (by[L.stage] || []).filter(l => {
      const m = memberOf.get(l.memberId);
      if (L.filter === 'overdue' && !loanOverdue(l).count) return false;
      if (q && !`${m?.name} ${m?.memberNo} ${l.purpose || ''}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }

  function nextStep(l) {
    if (l.status === 'pending' && canApprove) return `<button class="btn sm primary" data-act="open" data-id="${l.id}">Review</button>`;
    if (l.status === 'approved' && canRelease) return `<button class="btn sm gold" data-act="release" data-id="${l.id}">Release funds</button>`;
    if (l.status === 'active' && L.stage === 'followup') {
      const m = memberOf.get(l.memberId), nx = nextInstalment(l), first = (m?.name || '').split(' ')[0], when = nx ? fmtDate(nx.dueDate) : '';
      const msg = nx ? `Hello ${first}, a friendly reminder from ${policy.orgName}: your loan payment of ${pesosPlain(nx.owed)} ${dueIn(l) < 0 ? 'was due on' : 'is due on'} ${when}. Thank you!` : '';
      const tel = (m?.contact || '').replace(/[^0-9+]/g, '');
      return `${canRelease ? `<button class="btn sm" data-act="remind" data-id="${l.id}" title="Send a notification to the member's phone">${icon('bell', 15)}Remind</button>` : ''}${tel && msg ? ` <a class="btn sm" href="sms:${tel}?body=${encodeURIComponent(msg)}" title="Text ${esc(m.contact)}">${icon('arrowout', 15)}Text</a>` : ''}${canRelease ? ` <button class="btn sm primary" data-act="repay" data-id="${l.id}">Payment</button>` : ''}`;
    }
    if (l.status === 'active' && canRelease) return `<button class="btn sm" data-act="repay" data-id="${l.id}">Record payment</button>`;
    return '';
  }

  function paintList() {
    const list = rows(); const p = paginate(list, L.page, pageSize(20)); L.page = p.page;
    const el = mount.querySelector('#llist');
    const emptyMsg = {
      followup: ['No payments are late or due in the next 7 days.', 'All caught up'], pending: ['Nothing is waiting for approval.', 'No pending requests'], approved: ['No approved loans are waiting for release.', 'Nothing to release'],
      active: ['No active loans yet.', 'No active loans'], closed: ['Closed and rejected loans will appear here.', 'No history yet'], all: ['Create the first loan request to get started.', 'No loans yet'],
    }[L.stage];
    el.innerHTML = list.length ? `<div class="tbl-wrap" style="max-height:none"><table class="rtable">
      <thead><tr><th>Member</th><th class="num">Principal</th><th class="hide-m">Terms</th><th class="num">${L.stage === 'active' || L.stage === 'followup' ? 'Balance' : 'Interest'}</th><th>${L.stage === 'active' || L.stage === 'followup' ? 'Next due' : 'Status'}</th><th><span class="sr-only">Actions</span></th></tr></thead>
      <tbody>${p.rows.map(l => {
        const m = memberOf.get(l.memberId); const od = loanOverdue(l); const nx = nextInstalment(l); const t = loanTotals(l);
        return `<tr class="click" tabindex="0" data-id="${l.id}" aria-label="Open loan for ${esc(m?.name || '')}">
          <td class="lead" data-label="Member"><div class="cell-main">${esc(m?.name || '—')}</div><div class="cell-sub">${esc(m?.memberNo || '')}${l.purpose ? ' · ' + esc(l.purpose) : ''}</div></td>
          <td class="num" data-label="Principal">${money(l.principal)}</td>
          <td class="hide-m">${l.termMonths} mo · ${l.ratePct}%/mo</td>
          <td class="num" data-label="${L.stage === 'active' || L.stage === 'followup' ? 'Balance' : 'Interest'}">${L.stage === 'active' || L.stage === 'followup' ? money(loanOutstanding(l)) : (l.schedule?.length ? money(t.interestTotal) : '—')}</td>
          <td data-label="${L.stage === 'active' || L.stage === 'followup' ? 'Next due' : 'Status'}">${(L.stage === 'active' || L.stage === 'followup') && nx
            ? `<div>${fmtDate(nx.dueDate)}</div>${od.count ? `<span class="badge danger">${od.days}d late</span>` : `<span class="cell-sub">${money(nx.owed)}</span>`}`
            : `${badgeForStatus(od.count ? 'overdue' : l.status)}${l.emergency ? ' <span class="badge warn">Emergency</span>' : ''}${l.status === 'pending' && l.principal >= policy.dualControlThreshold ? ' <span class="badge neutral" title="Needs a second officer">2-person</span>' : ''}`}</td>
          <td class="acts nolabel">${nextStep(l)}</td></tr>`;
      }).join('')}</tbody></table></div>${pagerHtml(p)}`
      : emptyState(emptyMsg[0], { title: emptyMsg[1], ic: 'landmark' });
    el.querySelectorAll('tr.click').forEach(tr => {
      const open = () => openLoan(tr.dataset.id);
      tr.addEventListener('click', e => { if (!e.target.closest('button')) open(); });
      tr.addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && !e.target.closest('button')) { e.preventDefault(); open(); } });
    });
    el.querySelectorAll('[data-act]').forEach(b => b.addEventListener('click', async e => {
      e.stopPropagation();
      const a = b.dataset.act;
      if (a === 'open') openLoan(b.dataset.id);
      else if (a === 'release') await releaseFlow(b.dataset.id);
      else if (a === 'repay') await repayFlow(b.dataset.id);
      else if (a === 'remind') {
        b.disabled = true;
        try {
          const r = await sendReminder(b.dataset.id);
          if (r.queued) toast(r.devices ? 'Reminder sent to the member\'s device.' : 'Reminder queued. The member has not turned on device alerts yet, so use Text.', r.devices ? 'success' : 'info');
          else toast({ no_account: 'This member has no app account, so use Text instead.', already_today: 'A reminder was already sent today.', no_key: 'Push is not set up yet (Settings → Transparency alerts). Use Text instead.' }[r.reason] || 'Nothing was sent.', 'info');
        } catch (err) { toast(err.message, 'error'); }
        b.disabled = false;
      }
    }));
    bindPager(el, n => { L.page = n; paintList(); });
  }
  paintList();

  mount.querySelector('#lq').addEventListener('input', debounce(e => { L.q = e.target.value; L.page = 1; paintList(); }));
  mount.querySelector('#lOver')?.addEventListener('change', e => { L.filter = e.target.checked ? 'overdue' : ''; L.page = 1; paintList(); });
  mount.querySelector('#newLoan')?.addEventListener('click', () => newLoan());
  mount.querySelector('#shareUpd')?.addEventListener('click', async () => { try { await openShareUpdate('loans'); } catch (e) { toast(e.message, 'error'); } });
  mount.querySelector('#exportLoans').addEventListener('click', () => download(`loans-${today()}.csv`, toCSV(loans, [
    { label: 'Member No', value: l => memberOf.get(l.memberId)?.memberNo || '' }, { label: 'Member', value: l => memberOf.get(l.memberId)?.name || '' },
    { label: 'Status', value: l => l.status }, { label: 'Principal', value: l => pesosPlain(l.principal) },
    { label: 'Term (months)', value: l => l.termMonths }, { label: 'Rate %/mo', value: l => l.ratePct },
    { label: 'Outstanding', value: l => pesosPlain(loanOutstanding(l)) }, { label: 'Prepared by', value: l => l.createdByName || '' },
    { label: 'Approved by', value: l => l.approvedByName || '' }, { label: 'Released', value: l => l.disbursedAt || '' },
  ]), 'text/csv'));

  if (wantNew && canPrepare && cycle) {
    const pre = wantMember; history.replaceState(null, '', '#/loans');
    setTimeout(() => newLoan(pre), 0);
  }

  const reload = async () => { await ctx.refreshShell(); await renderLoans(mount, ctx); };

  /* ================= New loan ================= */
  async function newLoan(presetMemberId = '') {
    let created = false, picker = null, emergencyOn = false; const loanKey = uid();
    await modal({
      title: 'New loan request', size: 'lg',
      subtitle: 'The request goes to an administrator for approval. Funds are released only after approval.',
      body: `
        <div id="mp"></div>
        <div id="elig"></div>
        <div class="form-grid">
          ${moneyField({ name: 'principal', label: 'Amount requested' })}
          <label>Term (months)<input name="termMonths" type="number" min="1" max="60" value="${policy.loanTermMonths}" required></label>
          <label>Interest (% per month)<input name="ratePct" type="number" value="${policy.loanInterestRatePct}" readonly tabindex="-1"><span class="hint">Set by the approved policy (${policy.loanInterestMethod === 'declining' ? 'declining balance' : 'flat rate'}). Changing it needs a policy change in Settings.</span></label>
          <label>Purpose<input name="purpose" placeholder="e.g. tuition, small business" autocomplete="off"></label>
        </div>
        <div id="emg"></div>
        <div id="preview"></div>`,
      onOpen: api => {
        const f = api.form.elements;
        const paint = () => {
          const m = picker?.member; const s = m ? sum(m.id) : null; const principal = parsePesos(f.principal.value) || 0;
          const term = Math.max(1, Math.min(60, Number(f.termMonths.value) || 1)); const rate = Number(f.ratePct.value) || 0;
          if (api.form.elements.emergency) emergencyOn = api.form.elements.emergency.checked;   // read before the box is redrawn
          const em = m ? emergencyInfo(loans.filter(x => x.memberId === m.id), cycle, policy) : null;
          api.root.querySelector('#emg').innerHTML = em && policy.emergencyLoanMax > 0 ? (em.used
            ? `<p class="hint">${esc(m.name)} has already used this cycle’s emergency loan.</p>`
            : `<label class="check emergency-opt"><input type="checkbox" name="emergency" ${emergencyOn ? 'checked' : ''}> <span><b>Emergency loan</b><small class="hint" style="display:block">Once per cycle, up to ${money(policy.emergencyLoanMax)}, even above the ${policy.loanMaxMultiplier}× savings limit.</small></span></label>`) : '';
          const emergency = !!em && !em.used && emergencyOn;
          const ceiling = emergency ? policy.emergencyLoanMax : s ? s.balance * policy.loanMaxMultiplier : 0;
          api.root.querySelector('#elig').innerHTML = m ? `<div class="card tint stack-sm"><dl class="kv">
            <dt>Savings</dt><dd>${money(s.balance)}</dd><dt>Borrowing limit (${policy.loanMaxMultiplier}× savings)</dt><dd>${money(ceiling)}</dd>
            ${s.outstanding ? `<dt>Already owes</dt><dd class="neg">${money(s.outstanding)}</dd>` : ''}</dl>
            ${s.overdue ? alertBox('danger', 'This member has an <b>overdue loan</b>. Consider settling it first.') : s.outstanding ? alertBox('warn', 'This member already has an active loan.') : ''}</div>` : '';
          let html = '';
          const over = m && principal > ceiling;
          if (over) html += alertBox('danger', `Over the limit. The most ${esc(m.name)} can borrow ${emergency ? 'as an emergency loan' : ''} is <b>${money(ceiling)}</b>.`);
          if (principal > 0 && !over) {
            const rows = buildSchedule(principal, term, rate, today(), 0, policy.loanInterestMethod); const interest = rows.reduce((a, r) => a + r.interest, 0);
            html += `<div class="receipt"><div class="hint">Estimated repayment</div><dl class="kv" style="margin-top:.4rem">
              <dt>First monthly payment</dt><dd>${money(rows[0].total)}</dd><dt>Last monthly payment</dt><dd>${money(rows[rows.length - 1].total)}</dd>
              <dt>Total interest</dt><dd>${money(interest)}</dd><dt class="total">Total to repay</dt><dd class="total">${money(principal + interest)}</dd></dl></div>`;
            if (principal >= policy.dualControlThreshold) html += alertBox('info', `Loans of ${money(policy.dualControlThreshold)} or more must be approved by a <b>different officer</b> than the one who prepared them.`);
          }
          api.root.querySelector('#preview').innerHTML = html;
        };
        picker = memberPicker(api.root.querySelector('#mp'), {
          members: activeMembers, value: presetMemberId && activeMembers.some(m => m.id === presetMemberId) ? presetMemberId : '',
          meta: m => money(sum(m.id).balance) + ' saved', onChange: paint,
        });
        api.form.addEventListener('input', paint); paint();
        api.picker = picker;
      },
      actions: [
        { label: 'Cancel', value: false },
        { label: 'Submit for approval', kind: 'primary', onClick: async api => {
          const m = api.picker.member; const f = api.form.elements;
          const principal = parsePesos(f.principal.value);
          if (!m) throw new Error('Choose the borrower.');
          if (!principal) throw new Error('Enter the amount, e.g. 5,000.00.');
          await createLoan({ memberId: m.id, principal, termMonths: Number(f.termMonths.value), purpose: f.purpose.value, key: loanKey, emergency: !!f.emergency?.checked });
          created = true;
        } },
      ],
    });
    if (created) { toast('Loan request submitted for approval.', 'success'); L.stage = 'pending'; await reload(); }
  }

  /* ================= Loan detail drawer ================= */
  async function openLoan(id) {
    const loan = await get('loans', id);
    const m = memberOf.get(loan.memberId);
    const reps = (await byIndex('repayments', 'loanId', id)).sort((a, b) => b.date.localeCompare(a.date));
    const latestRep = [...reps].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    const od = loanOverdue(loan); const nx = nextInstalment(loan); const t = loanTotals(loan);
    const projected = !loan.schedule.length;
    const sched = projected ? buildSchedule(loan.principal, loan.termMonths, loan.ratePct, today(), policy.loanGraceDays, loan.interestMethod) : loan.schedule;
    const dual = loan.principal >= policy.dualControlThreshold && loan.createdBy === user.id;
    const [signs, staff] = await Promise.all([all('loanSignoffs').catch(() => []), all('users').catch(() => [])]);
    const signed = signs.filter(x => x.loanId === id), who = new Map(staff.map(u => [u.id, u]));
    const need2 = loan.principal >= policy.dualControlThreshold && staff.filter(u => u.office && u.status === 'active' && ['admin', 'treasurer'].includes(u.role)).length >= 2;
    const myOffice = who.get(user.id)?.office || null, mySigned = signed.some(x => x.profileId === user.id);
    const chg = (await all('loanChanges').catch(() => [])).find(c => c.loanId === id && c.status === 'pending');
    const paidCount = loan.schedule.filter(r => r.paidPrincipal >= r.principal && r.paidInterest >= r.interest).length;

    const stages = [
      { k: 'Requested', sub: fmtDate(loan.createdAt.slice(0, 10)) },
      { k: loan.status === 'rejected' ? 'Rejected' : 'Approved', sub: loan.approvedAt ? fmtDate(loan.approvedAt.slice(0, 10)) : '' },
      { k: 'Released', sub: loan.disbursedAt ? fmtDate(loan.disbursedAt) : '' },
      { k: 'Repaying', sub: loan.schedule.length ? `${paidCount}/${loan.termMonths}` : '' },
      { k: 'Closed', sub: loan.closedAt ? fmtDate(loan.closedAt) : '' },
    ];
    const nowIdx = { pending: 1, approved: 2, active: 3, closed: 5 }[loan.status];
    const cls = i => {
      if (loan.status === 'rejected') return i === 0 ? 'done' : i === 1 ? 'bad' : '';
      return i < nowIdx ? 'done' : i === nowIdx ? 'now' : '';
    };

    const d = drawer({
      title: `${money(loan.principal)} · ${m?.name || ''}`,
      subtitle: `${esc(m?.memberNo || '')}${loan.emergency ? ' · <b>Emergency loan</b>' : ''} · ${loan.termMonths} months at ${loan.ratePct}% per month (${loan.interestMethod === 'declining' ? 'declining balance' : 'flat'}) · ${badgeForStatus(od.count ? 'overdue' : loan.status)}`,
      body: `
        <div class="card"><div class="life" role="list" aria-label="Loan progress">${stages.map((s, i) => `
          <div class="s ${cls(i)}" role="listitem"><span class="b">${cls(i) === 'done' ? icon('check', 14) : cls(i) === 'bad' ? icon('x', 14) : i + 1}</span><span>${s.k}</span><small>${esc(s.sub || '')}</small></div>`).join('')}</div></div>
        ${od.count ? alertBox('danger', `<b>${od.count} instalment${od.count > 1 ? 's' : ''} overdue</b> — ${money(od.amount)} past due, up to ${od.days} days late. Penalties accrue monthly.`) : ''}
        ${need2 && (loan.status === 'pending' || signed.length) ? alertBox(signed.length >= 2 ? 'success' : 'info', `<b>Two officer signatures${loan.status === 'pending' ? ' needed' : ''}.</b> ${Object.keys(OFFICES).map(k => { const x = signed.find(z => z.office === k); return `${OFFICES[k]}: ${x ? `✓ ${esc(who.get(x.profileId)?.name || '')}` : '—'}`; }).join(' · ')}${loan.status === 'pending' && !myOffice && canApprove ? '<br>You have no office assigned, so you cannot sign. An administrator can assign offices in Settings → People.' : ''}`) : ''}
        ${loan.status === 'pending' && dual ? alertBox('warn', '<b>Second officer required.</b> You prepared this loan, so another administrator must approve it (dual control).') : ''}
        ${chg ? alertBox('warn', `<b>Extension requested</b>${chg.byMember ? ' by the member' : ''}: ${chg.newTerm} months. “${esc(chg.reason)}” <button class="btn sm" data-review>Review</button>`) : ''}
        ${loan.status === 'rejected' ? alertBox('danger', `<b>Rejected</b>${loan.rejectionReason ? ': ' + esc(loan.rejectionReason) : ''}`) : ''}
        <div class="grid g3">
          ${loan.status === 'active' ? kpi({ label: 'Balance', value: money(loanOutstanding(loan)), size: 'sm', tone: 'gold' }) : kpi({ label: 'Principal', value: money(loan.principal), size: 'sm' })}
          ${kpi({ label: loan.status === 'active' || loan.status === 'closed' ? 'Paid so far' : 'Total interest', value: money(loan.status === 'active' || loan.status === 'closed' ? t.totalPaid : sched.reduce((s, r) => s + r.interest, 0)), size: 'sm' })}
          ${loan.status === 'active' && nx ? kpi({ label: 'Next payment', value: money(nx.owed), sub: fmtDate(nx.dueDate), size: 'sm', tone: od.count ? 'danger' : '' }) : kpi({ label: 'Total to repay', value: money(loan.principal + sched.reduce((s, r) => s + r.interest, 0)), size: 'sm' })}
        </div>
        <div class="card"><dl class="kv">
          <dt>Purpose</dt><dd>${esc(loan.purpose || '—')}</dd><dt>Prepared by</dt><dd>${esc(loan.createdByName || 'System')}</dd>
          <dt>${loan.status === 'rejected' ? 'Rejected by' : 'Approved by'}</dt><dd>${esc(loan.approvedByName || (loan.status === 'pending' ? 'Awaiting' : '—'))}</dd>
          ${loan.disbursedAt ? `<dt>Released</dt><dd>${fmtDate(loan.disbursedAt)} · ${loan.disbursementMethod === 'cash' ? 'Cash' : 'Digital'}</dd>` : ''}</dl></div>
        <div class="card flush"><div class="card-head"><h3>${projected ? 'Projected schedule' : 'Repayment schedule'}</h3>${projected ? '<span class="hint">Final dates are set on release</span>' : ''}</div>
          <div class="tbl-wrap" style="max-height:none"><table><thead><tr><th>#</th><th>Due</th><th class="num">Principal</th><th class="num">Interest</th><th class="num">Total</th><th>Status</th></tr></thead><tbody>
          ${sched.map(r => { const paid = !projected && r.paidPrincipal >= r.principal && r.paidInterest >= r.interest; const late = !projected && !paid && today() > r.graceUntil;
            return `<tr><td>${r.n}</td><td>${fmtDate(r.dueDate)}</td><td class="num">${money(r.principal)}</td><td class="num">${money(r.interest)}</td><td class="num">${money(r.total)}</td>
            <td>${projected ? '—' : paid ? '<span class="badge ok">Paid</span>' : late ? '<span class="badge danger">Overdue</span>' : (r.paidPrincipal + r.paidInterest > 0 ? '<span class="badge warn">Partial</span>' : '<span class="badge neutral">Upcoming</span>')}</td></tr>`; }).join('')}</tbody></table></div></div>
        ${reps.length ? `<div class="card flush"><div class="card-head"><h3>Payments received</h3></div><div class="tbl-wrap" style="max-height:none"><table><thead><tr><th>Date</th><th class="num">Paid</th><th class="num">Principal</th><th class="num">Interest</th><th class="num">Penalty</th><th><span class="sr-only">Actions</span></th></tr></thead><tbody>
          ${reps.map(r => `<tr><td>${fmtDate(r.date)}</td><td class="num">${money(r.amount)}</td><td class="num">${money(r.principalPaid)}</td><td class="num">${money(r.interestPaid)}</td><td class="num">${r.penaltyPaid ? money(r.penaltyPaid) : '—'}</td><td class="nowrap">${receiptBtn('repayment', r.id)}${canRelease && r.id === latestRep?.id ? ` <button class="btn sm" data-revpay="${r.id}">Reverse</button>` : ''}</td></tr>`).join('')}</tbody></table></div></div>` : ''}`,
      footer: `<div class="foot-stack">
        ${(loan.status === 'pending' && canApprove) || (loan.status === 'approved' && canRelease) || (loan.status === 'active' && canRelease) ? `<div class="foot-main">
        ${loan.status === 'pending' && canApprove ? `<button class="btn danger" data-reject>Reject</button><button class="btn primary" data-approve ${dual ? 'disabled title="A different officer must approve this loan"' : need2 && (!myOffice || mySigned) ? `disabled title="${mySigned ? 'You have already signed. Another officer must sign.' : 'You need an assigned office to sign.'}"` : ''}>${need2 ? (mySigned ? 'Signed' : `Sign as ${OFFICES[myOffice] || 'officer'}`) : 'Approve loan'}</button>` : ''}
        ${loan.status === 'approved' && canRelease ? `<button class="btn gold" data-release>${icon('banknote', 16)}Release funds</button>` : ''}
        ${loan.status === 'active' && canRelease ? `<button class="btn primary" data-repay>${icon('plus', 16)}Record payment</button>` : ''}</div>` : ''}
        <div class="foot-sub">
          <button class="btn" data-docs>${icon('file', 16)}Documents${icon('chevup', 14)}</button>
          ${loan.status === 'active' && canRelease && !chg ? `<button class="btn" data-more aria-label="More actions">${icon('more', 16)}More</button>` : ''}
        </div></div>`,
    });
    actionMenu(d.foot.querySelector('[data-docs]'), [
      ...(['pending', 'approved'].includes(loan.status) ? [{ label: 'Loan application form', icon: 'file', onClick: () => { d.close(); openLoanForm({ memberId: loan.memberId, loan }); } }] : []),
      { label: 'Print this loan', icon: 'printer', onClick: () => printPage() },
    ]);
    const moreBtn = d.foot.querySelector('[data-more]');
    if (moreBtn) actionMenu(moreBtn, [{ label: 'Extend loan', icon: 'calendar', onClick: async () => { if (await openExtendRequest(loan)) { d.close(); openLoan(id); } } }]);
    d.body.querySelector('[data-review]')?.addEventListener('click', async () => {
      if (await openChangeReview(chg, loan, { dualBlocked: loan.principal >= policy.dualControlThreshold && chg.requestedBy === user.id })) { d.close(); reload(); }
    });
    d.body.querySelector('[data-revpay]')?.addEventListener('click', async e => {
      const rp = reps.find(x => x.id === e.currentTarget.dataset.revpay); let done = false;
      await modal({ title: 'Reverse this payment?', size: 'sm', subtitle: `${money(rp.amount)} received ${fmtDate(rp.date)}`,
        body: `<p class="hint">Only the most recent payment can be reversed. The loan balance goes back up and an opposite entry is posted; the original stays on record.</p>
          <label>Reason<input name="why" required minlength="5" autocomplete="off" placeholder="e.g. Recorded against the wrong loan"></label>`,
        actions: [{ label: 'Cancel', value: false }, { label: 'Reverse payment', kind: 'danger', onClick: async api => { await reverseRepayment(rp.id, api.form.elements.why.value.trim()); done = true; } }] });
      if (done) { toast('Payment reversed.', 'success'); d.close(); await reload(); openLoan(id); }
    });
    d.foot.querySelector('[data-approve]')?.addEventListener('click', async () => {
      const ok = await confirmDialog(need2 ? `Sign ${money(loan.principal)} for ${m.name} as ${OFFICES[myOffice]}?` : `Approve ${money(loan.principal)} for ${m.name}?`, { confirmLabel: need2 ? 'Sign' : 'Approve', detail: need2 ? 'The loan is approved when a second officer signs. You can’t undo a signature.' : 'After approval, a treasurer or administrator can release the funds. You can’t undo an approval.' });
      if (!ok) return;
      try {
        await approveLoan(id);
        const now = (await all('loans')).find(x => x.id === id);
        if (now?.status === 'pending') { toast('Signed. One more officer must sign before this loan is approved.', 'success'); d.close(); await reload(); openLoan(id); }
        else { toast('Loan approved. It is now ready to release.', 'success'); d.close(); L.stage = 'approved'; await reload(); }
      }
      catch (e) { toast(e.message, 'error'); }
    });
    d.foot.querySelector('[data-reject]')?.addEventListener('click', async () => { if (await rejectFlow(loan, m)) { d.close(); await reload(); } });
    d.foot.querySelector('[data-release]')?.addEventListener('click', async () => { d.close(); await releaseFlow(id); });
    d.foot.querySelector('[data-repay]')?.addEventListener('click', async () => { d.close(); await repayFlow(id); });
  }

  /* ================= Reject ================= */
  async function rejectFlow(loan, m) {
    return modal({
      title: `Reject ${m?.name}’s loan?`, size: 'sm',
      body: `<label>Reason (the member can see this)<textarea name="reason" required placeholder="e.g. Savings too low for this amount"></textarea></label>
        <div class="chips">${['Savings too low', 'Existing loan not settled', 'Incomplete request'].map(r => `<button type="button" class="chip" data-reason="${esc(r)}">${esc(r)}</button>`).join('')}</div>`,
      onOpen: api => api.root.querySelectorAll('[data-reason]').forEach(c => c.addEventListener('click', () => { const t = api.form.elements.reason; t.value = c.dataset.reason; t.focus(); })),
      actions: [{ label: 'Cancel', value: false }, { label: 'Reject loan', kind: 'danger', onClick: async api => {
        const reason = api.form.elements.reason.value.trim();
        if (!reason) throw new Error('A reason is required so the decision can be explained.');
        await rejectLoan(loan.id, reason); toast('Loan rejected.');
      } }],
    }).then(v => v === true);
  }

  /* ================= Release ================= */
  async function releaseFlow(id) {
    const loan = await get('loans', id); const m = memberOf.get(loan.memberId);
    const bal = await balances(); const cash = bal.get('1000') || 0, digital = bal.get('1010') || 0;
    let result = null;
    const ok = await modal({
      title: 'Release loan funds', size: 'sm', subtitle: `${esc(m?.name)} · ${esc(m?.memberNo)}`,
      body: `
        <div class="receipt"><div class="hint">Hand over</div><div class="big">${money(loan.principal)}</div></div>
        <div class="field"><span>Paid out as</span>${segmented('method', [{ value: 'cash', label: 'Cash', icon: 'banknote' }, { value: 'digital', label: 'Digital', icon: 'wifi' }], 'cash', 'block')}</div>
        <p class="hint">Released today (${fmtDate(today())}). The repayment schedule starts from this date.</p>
        <div id="funds"></div>`,
      onOpen: api => {
        const paint = () => {
          const method = api.form.elements.method.value; const have = method === 'cash' ? cash : digital;
          api.root.querySelector('#funds').innerHTML = loan.principal > have
            ? alertBox('danger', `<b>Not enough ${method === 'cash' ? 'cash on hand' : 'digital funds'}.</b> Available: ${money(have)}. Record collections first or use the other method.`)
            : `<p class="hint">${method === 'cash' ? 'Cash on hand' : 'Digital balance'} after release: <b>${money(have - loan.principal)}</b></p>`;
        };
        api.form.addEventListener('change', paint); paint();
      },
      actions: [{ label: 'Cancel', value: false }, { label: 'Release funds', kind: 'gold', onClick: async api => {
        const method = api.form.elements.method.value;
        if (loan.principal > (method === 'cash' ? cash : digital)) throw new Error(`Not enough ${method === 'cash' ? 'cash on hand' : 'digital funds'} to release this loan.`);
        await disburseLoan(id, { method }); result = await get('loans', id);
      } }],
    });
    if (!ok || !result) return;
    const first = result.schedule[0];
    await modal({ title: 'Funds released', size: 'sm',
      body: `${alertBox('ok', `<b>${money(loan.principal)}</b> released to ${esc(m?.name)}.`)}
        <dl class="kv"><dt>First payment</dt><dd>${money(first.total)}</dd><dt>Due on</dt><dd>${fmtDate(first.dueDate)}</dd><dt>Instalments</dt><dd>${result.termMonths} monthly</dd></dl>`,
      actions: [{ label: 'Done', kind: 'primary' }] });
    L.stage = 'active'; await reload();
  }

  /* ================= Early payoff ================= */
  async function payoffFlow(id) {
    const loan = await get('loans', id); const m = memberOf.get(loan.memberId);
    let q = await payoffQuote(id, today()); let rec = null; const payKey = uid();
    const ok = await modal({
      title: 'Pay off loan early', size: 'sm', subtitle: `${esc(m?.name)} · ${esc(m?.memberNo)}`,
      body: `<div id="quote"></div>
        <div class="field"><span>Paid by</span>${segmented('method', [{ value: 'cash', label: 'Cash', icon: 'banknote' }, { value: 'digital', label: 'Digital', icon: 'wifi' }], 'cash', 'block')}</div>
        <div class="form-grid"><label>Date<input name="date" type="date" value="${today()}" min="${esc(loan.disbursedAt || '')}" max="${today()}" required></label>
          <label>Reference <span class="hint" style="display:inline">(digital)</span><input name="ref" autocomplete="off"></label></div>
        <p class="hint">Interest is charged for the whole months used, counting a month that has started as a full month (minimum 1, never more than the ${loan.termMonths}-month term). The interest of later months is waived.</p>`,
      onOpen: api => {
        const paint = () => api.root.querySelector('#quote').innerHTML = `<div class="receipt"><div class="hint">Amount to collect</div><div class="big">${money(q.total)}</div>
          <dl class="kv" style="margin-top:.7rem"><dt>Months used</dt><dd>${q.monthsUsed} of ${q.term}</dd><dt>Principal</dt><dd>${money(q.principal)}</dd>
          <dt>Interest (${q.monthsUsed} month${q.monthsUsed === 1 ? '' : 's'})</dt><dd>${money(q.interest)}</dd>${q.penalty ? `<dt>Late penalty</dt><dd>${money(q.penalty)}</dd>` : ''}
          <dt class="total">Interest waived</dt><dd class="total">${money(q.waived)}</dd></dl></div>`;
        paint();
        api.form.elements.date.addEventListener('change', async e => { try { q = await payoffQuote(id, e.target.value); paint(); } catch (err) { toast(err.message, 'error'); } });
      },
      actions: [{ label: 'Cancel', value: false }, { label: 'Collect and close loan', kind: 'gold', onClick: async api => {
        const f = api.form.elements;
        if (f.method.value === 'digital' && policy.requireDigitalReference && !f.ref.value.trim()) throw new Error('Digital payments need a reference number.');
        const recId = await payoffLoan({ loanId: id, method: f.method.value, date: f.date.value, ref: f.ref.value.trim() || null, key: payKey });
        rec = (await all('repayments')).find(r => r.id === recId);
      } }],
    });
    if (!ok || !rec) return;
    await modal({ title: 'Loan fully repaid 🎉', size: 'sm',
      body: `${alertBox('ok', 'The loan is now closed.')}<div class="receipt"><div class="hint">Collected</div><div class="big">${money(rec.amount)}</div>
        <dl class="kv" style="margin-top:.7rem"><dt>Principal</dt><dd>${money(rec.principalPaid)}</dd><dt>Interest</dt><dd>${money(rec.interestPaid)}</dd>${rec.penaltyPaid ? `<dt>Penalty</dt><dd>${money(rec.penaltyPaid)}</dd>` : ''}<dt>Interest waived</dt><dd>${money(rec.waivedInterest)}</dd></dl></div>
        <div style="margin-top:.7rem">${receiptBtn('repayment', rec.id, 'Acknowledgement receipt')}</div>`,
      actions: [{ label: 'Done', kind: 'primary' }] });
    await reload();
  }

  /* ================= Repay ================= */
  async function repayFlow(id) {
    const loan = await get('loans', id); const m = memberOf.get(loan.memberId);
    const outstandingNow = loanOutstanding(loan); const nx = nextInstalment(loan); const od = loanOverdue(loan);
    let rec = null; const payKey = uid();
    const due = await loanDue(id).catch(() => null); const payoff = due ? due.total : outstandingNow;
    const ok = await modal({
      title: 'Record a loan payment', size: 'sm', subtitle: `${esc(m?.name)} · balance ${money(outstandingNow)}`,
      body: `
        ${od.count ? alertBox('danger', `<b>${money(od.amount)} is overdue</b> (${od.days} days).${due?.penalty ? ` A late penalty of <b>${money(due.penalty)}</b> is due and is collected first.` : ''}`) : ''}
        <div>${moneyField({ name: 'amount', label: 'Amount received', value: nx?.owed ?? outstandingNow })}
          <div class="chips" style="margin-top:.5rem">
            ${nx ? `<button type="button" class="chip" data-amt="${nx.owed}">Next instalment ${money(nx.owed)}</button>` : ''}
            <button type="button" class="chip" data-amt="${payoff}">Pay all scheduled ${money(payoff)}</button></div>
          <p class="hint" style="margin-top:.5rem">Settling the whole loan early? Use <b>Pay off early</b> to charge interest only for the months used.</p></div>
        <div class="field"><span>Paid by</span>${segmented('method', [{ value: 'cash', label: 'Cash', icon: 'banknote' }, { value: 'digital', label: 'Digital', icon: 'wifi' }], 'cash', 'block')}</div>
        <div class="form-grid"><label>Date<input name="date" type="date" value="${today()}" max="${today()}" required></label>
          <label>Reference <span class="hint" style="display:inline">(digital)</span><input name="ref" autocomplete="off"></label></div>
        <p class="hint">Payments are applied in this order: penalty → interest → principal.</p>`,
      onOpen: api => api.root.querySelectorAll('[data-amt]').forEach(c => c.addEventListener('click', () => { const a = api.form.elements.amount; a.value = centsToInput(Number(c.dataset.amt)); a.focus(); })),
      actions: [{ label: 'Cancel', value: false }, { label: 'Pay off early', onClick: async api => { api.close(false); setTimeout(() => payoffFlow(id), 0); } }, { label: 'Post payment', kind: 'primary', onClick: async api => {
        const f = api.form.elements; const amount = parsePesos(f.amount.value);
        if (!amount) throw new Error('Enter the amount received, e.g. 1,250.00.');
        if (f.method.value === 'digital' && policy.requireDigitalReference && !f.ref.value.trim()) throw new Error('Digital payments need a reference number.');
        const recId = await recordRepayment({ loanId: id, amount, method: f.method.value, date: f.date.value, ref: f.ref.value.trim() || null, key: payKey });
        rec = (await all('repayments')).find(r => r.id === recId);
      } }],
    });
    if (!ok || !rec) return;
    const after = await get('loans', id);
    await modal({
      title: after.status === 'closed' ? 'Loan fully repaid 🎉' : 'Payment recorded', size: 'sm',
      body: `${alertBox('ok', after.status === 'closed' ? 'The loan is now closed.' : 'Posted to the ledger.')}
        <div class="receipt"><div class="hint">Applied</div><div class="big">${money(rec.amount)}</div>
        <dl class="kv" style="margin-top:.7rem"><dt>Penalty</dt><dd>${money(rec.penaltyPaid)}</dd><dt>Interest</dt><dd>${money(rec.interestPaid)}</dd><dt>Principal</dt><dd>${money(rec.principalPaid)}</dd>
        <dt class="total">Balance remaining</dt><dd class="total">${money(loanOutstanding(after))}</dd></dl></div>
        <div style="margin-top:.7rem">${receiptBtn('repayment', rec.id, 'Acknowledgement receipt')}</div>`,
      actions: [{ label: 'Done', kind: 'primary' }],
    });
    await reload();
  }

}
