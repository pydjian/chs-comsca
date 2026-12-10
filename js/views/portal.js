/* Member self-service: a member sees ONLY their own record. Scoped by the signed-in
   user's memberId; nothing here reads another member's data. */

import { openStatementGuide } from '../about.js';
import { receiptBtn } from '../receipt.js';
import { openStatement } from '../statement.js';
import { openCycleSoa } from '../cyclesoa.js';
import { openLoanForm } from '../loanform.js';
import {
  esc, money, icon, kpi, pageHeader, tabsHtml, bindTabs, badgeForStatus, emptyState, fmtDate, alertBox,
  drawer, printPage, toCSV, download, pesosPlain, parsePesos, centsToInput, moneyField, initials, modal, toast,
} from '../ui.js';
import { memberStatement, getPolicy, buildSchedule, activeCycle, loanOutstanding, createLoan, mySocialFund, emergencyInfo } from '../domain.js';
import { byIndex, get, uid } from '../db.js';
import { today } from '../ledger.js';
import { bioSupported, bioEnabled, bioNoticeSeen, markBioNoticeSeen, enableBio } from '../biometric.js';
import { openExtendRequest, cancelChange } from '../loanchange.js';
import { all } from '../db.js';
import { nextInstalment, loanOverdue, loanTotals } from '../queries.js';

let tab = 'overview';

export async function renderPortal(mount, ctx) {
  const user = ctx.user;
  if (!user.memberId) {
    mount.innerHTML = pageHeader({ title: 'My Account' }) +
      `<div class="card">${emptyState('Your sign-in is not linked to a member record yet. Please ask the treasurer to link it.', { title: 'Account not linked', ic: 'user' })}</div>`;
    return;
  }
  const [stmt, policy, cycle, divs, soc] = await Promise.all([
    memberStatement(user.memberId), getPolicy(), activeCycle(), byIndex('dividends', 'memberId', user.memberId),
    mySocialFund().catch(() => null),      // null until the Social Fund migration has been run; the tab then explains instead of failing
  ]);
  const bioOk = await bioSupported();
  const loans = [...stmt.loans].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const activeLoans = loans.filter(l => l.status === 'active');
  const waiting = new Map((await all('loanChanges').catch(() => [])).filter(c => c.status === 'pending').map(c => [c.loanId, c]));   // empty until migration 0021 is run
  const repayments = (await Promise.all(loans.map(l => byIndex('repayments', 'loanId', l.id)))).flat()
    .sort((a, b) => b.date.localeCompare(a.date));
  const m = stmt.member;
  const dueNext = activeLoans.map(l => ({ l, n: nextInstalment(l) })).filter(x => x.n).sort((a, b) => a.n.dueDate.localeCompare(b.n.dueDate))[0];
  const overdue = activeLoans.some(l => loanOverdue(l).count);
  const capacity = Math.max(0, stmt.balance * policy.loanMaxMultiplier - stmt.outstanding);
  const emg = emergencyInfo(loans, cycle, policy);
  const divTotal = divs.reduce((s, d) => s + d.share, 0);
  const divPending = divs.filter(d => !d.paidAt).reduce((s, d) => s + d.share, 0);

  const tabs = [
    { id: 'overview', label: 'Overview', icon: 'dashboard' },
    { id: 'savings', label: 'Savings', icon: 'wallet', count: stmt.ledger.length },
    { id: 'loans', label: 'Loans', icon: 'landmark', count: loans.length || null },
    { id: 'social', label: 'Social Fund', icon: 'gift', count: soc?.contributions.length || null },
    { id: 'statement', label: 'Statement', icon: 'file' },
  ];

  const ledgerRows = [...stmt.ledger].reverse();
  const savingsTable = ledgerRows.length ? `
    <div class="tbl-wrap"><table class="rtable compact-act">
      <thead><tr><th>Date</th><th>Type</th><th>Method</th><th class="num">Amount</th><th class="num">Balance</th><th><span class="sr-only">Actions</span></th></tr></thead>
      <tbody>${ledgerRows.map(t => `<tr>
        <td data-label="Date" class="lead">${fmtDate(t.date)}</td>
        <td data-label="Type">${badgeForStatus(t.type)}</td>
        <td data-label="Method">${esc(t.method === 'cash' ? 'Cash' : (t.channel || 'Digital'))}${t.ref ? ` <span class="hint">· ${esc(t.ref)}</span>` : ''}</td>
        <td data-label="Amount" class="num ${t.type === 'withdrawal' ? 'neg' : ''}">${t.type === 'withdrawal' ? '−' : ''}${money(t.amount)}</td>
        <td data-label="Balance" class="num">${money(t.balance)}</td><td class="nolabel">${receiptBtn(t.type, t.id)}</td></tr>`).join('')}</tbody></table></div>`
    : emptyState('Your contributions will show up here after your first meeting.', { title: 'No savings recorded yet', ic: 'wallet' });

  const loanCards = loans.length ? loans.map(l => {
    const od = loanOverdue(l); const nx = nextInstalment(l); const t = loanTotals(l);
    return `<div class="card" style="box-shadow:none">
      <div class="card-head" style="margin-bottom:.6rem"><h3>${money(l.principal)} · ${l.termMonths} months</h3>${badgeForStatus(od.count ? 'overdue' : l.status)}${l.emergency ? ' <span class="badge warn">Emergency</span>' : ''}<div class="spacer"></div>
        ${l.status === 'active' ? `<button class="btn sm" data-sched="${l.id}">${icon('calendar', 15)}Schedule</button>` : ''}
        ${['pending', 'approved'].includes(l.status) ? `<button class="btn sm" data-lform="${l.id}">${icon('printer', 15)}Application form</button>` : ''}</div>
      ${l.status === 'active' ? `
        <dl class="kv"><dt>Outstanding</dt><dd>${money(loanOutstanding(l))}</dd>
        <dt>Next payment</dt><dd>${nx ? `${money(nx.owed)} · ${fmtDate(nx.dueDate)}` : '—'}</dd>
        <dt>Interest rate</dt><dd>${l.ratePct}% per month (${l.interestMethod === 'declining' ? 'declining balance' : 'flat'})</dd></dl>
        <div class="progress" style="margin-top:.8rem" role="progressbar" aria-valuenow="${t.totalDue ? Math.round(t.totalPaid / t.totalDue * 100) : 0}" aria-valuemin="0" aria-valuemax="100"><i style="width:${t.totalDue ? Math.round(t.totalPaid / t.totalDue * 100) : 0}%"></i></div>
        <p class="hint" style="margin-top:.4rem">${money(t.totalPaid)} paid of ${money(t.totalDue)}</p>
        ${waiting.has(l.id) ? `<div class="alert info" style="margin-top:.6rem"><span><b>Extension requested</b> — ${waiting.get(l.id).newTerm} months, waiting for the council.</span> <button class="btn sm" data-lcancel="${waiting.get(l.id).id}">Withdraw</button></div>`
          : `<button class="btn sm" style="margin-top:.6rem" data-extend="${l.id}">Ask for more time</button>`}`
      : `<p class="hint">${l.status === 'pending' ? 'Waiting for approval by an administrator.' : l.status === 'approved' ? 'Approved. The treasurer will release the funds.' : l.status === 'rejected' ? `Not approved${l.rejectionReason ? ': ' + esc(l.rejectionReason) : '.'}` : `Fully repaid${l.closedAt ? ' on ' + fmtDate(l.closedAt) : ''}.`}</p>`}
    </div>`;
  }).join('') : emptyState('You have no loans. Use the estimator on the Overview tab to plan one.', { title: 'No loans', ic: 'landmark' });

  const body = {
    overview: `
      ${bioOk && !bioEnabled(user.id) && !bioNoticeSeen(user.id) ? `<div class="bio-offer" id="bioOffer">${icon('fingerprint', 30)}<div class="bo-t"><b>Unlock with your fingerprint</b><div class="hint">Optional. Keep this app locked on your phone so only you can open it. Your password still works.</div></div>
        <button type="button" class="btn primary sm" id="bioOn">Turn on</button><button type="button" class="btn sm ghost" id="bioLater">Not now</button></div>` : ''}
      <section class="card qb" id="qb" aria-label="Quick balance">
        <div class="qb-head">${icon('wallet', 20)}<h3>Quick balance</h3><div class="spacer"></div>
          <button type="button" class="btn sm" id="qbToggle" aria-pressed="false">${icon('eye', 16)}<span>Show</span></button></div>
        <div class="qb-grid"><div><small>Total savings</small><div class="qb-val masked" id="qbSav" aria-live="polite">••••••</div><div class="hint" id="qbSavSub"></div></div>
          <div><small>Total loan balance</small><div class="qb-val masked" id="qbLoan" aria-live="polite">••••••</div><div class="hint" id="qbLoanSub"></div></div></div>
        <div class="qb-foot hint">Hidden for your privacy. Tap Show to see them for 20 seconds.</div>
      </section>
      <section class="grid g4" aria-label="My balances">
        ${kpi({ label: 'Next payment', value: dueNext ? money(dueNext.n.owed) : '—', sub: dueNext ? `Due ${fmtDate(dueNext.n.dueDate)}` : 'Nothing due', tone: overdue ? 'danger' : '', ic: 'calendar' })}
        ${kpi({ label: 'Dividends', value: money(divTotal), sub: divPending ? `${money(divPending)} not yet paid out` : divs.length ? 'All paid out' : 'None yet', tone: 'info', ic: 'gift' })}
      </section>
      ${overdue ? alertBox('danger', '<b>You have an overdue payment.</b> Please see the treasurer to avoid additional penalties.') : ''}
      <div class="split">
        <div class="card"><div class="card-head"><h3>Recent activity</h3><div class="spacer"></div><button class="btn sm ghost" data-goto="savings">See all ${icon('right', 14)}</button></div>
          ${stmt.ledger.length ? `<div class="tbl-wrap"><table class="rtable compact-act"><tbody>${[...stmt.ledger].reverse().slice(0, 5).map(t => `<tr>
            <td data-label="Date" class="lead">${fmtDate(t.date)}</td><td data-label="Type">${badgeForStatus(t.type)}</td>
            <td data-label="Amount" class="num ${t.type === 'withdrawal' ? 'neg' : ''}">${t.type === 'withdrawal' ? '−' : ''}${money(t.amount)}</td></tr>`).join('')}</tbody></table></div>`
          : emptyState('Nothing recorded yet.', { ic: 'inbox' })}
        </div>
        <div class="card">
          <div class="card-head"><h3>Loan estimator</h3></div>
          <p class="hint" style="margin-bottom:.8rem">Based on ${policy.loanMaxMultiplier}× your savings, you can borrow up to <b>${money(capacity)}</b>${stmt.outstanding ? ' (after your current loans)' : ''}.</p>
          <form id="est" class="stack-sm" novalidate>
            ${moneyField({ name: 'amount', label: 'Amount you’re considering', required: false, value: Math.min(capacity, 500000) || null })}
            <label>Term (months)<input name="term" type="number" min="1" max="60" value="${policy.loanTermMonths}"></label>
          </form>
          <div id="estOut" class="receipt" style="margin-top:.8rem"></div>
          <div class="row full-m" style="margin-top:.8rem"><button class="btn primary" id="reqLoan" ${cycle && (capacity > 0 || emg.available) ? '' : 'disabled'}>${icon('landmark', 16)}Request a loan</button>
            <button class="btn" id="printForm">${icon('printer', 16)}Print application form</button></div>
          ${policy.emergencyLoanMax > 0 ? `<p class="hint" style="margin-top:.6rem"><b>Emergency loan:</b> ${emg.used ? 'you have already used this cycle’s emergency loan.' : `once per cycle you may borrow up to <b>${money(policy.emergencyLoanMax)}</b> for an urgent need, even if that is more than your usual limit.`}</p>` : ''}
          <p class="hint" style="margin-top:.6rem">${cycle ? (capacity > 0 ? 'Your request goes to the officers for approval. Nothing is paid out until it is approved and released.' : emg.available ? 'You have no regular borrowing room right now, but you can still ask for an emergency loan.' : 'You have no borrowing room right now.') : 'No cycle is open right now.'}</p>
        </div>
      </div>`,
    savings: `<div class="card flush"><div class="card-head"><h3>Savings history</h3><div class="spacer"></div>
        <button class="btn sm" data-csv>${icon('download', 15)}CSV</button></div>${savingsTable}</div>
      ${divs.length ? `<div class="card flush"><div class="card-head"><h3>Dividends</h3></div><div class="tbl-wrap"><table class="rtable"><thead><tr><th>For</th><th class="num">Average balance</th><th class="num">Dividend</th><th>Status</th></tr></thead><tbody>
        ${divs.map(d => `<tr><td data-label="Cycle share" class="lead">Cycle share-out</td><td data-label="Average balance" class="num">${money(d.averageBalance)}</td><td data-label="Dividend" class="num">${money(d.share)}</td>
        <td data-label="Status">${d.paidAt ? `<span class="badge ok">Paid ${fmtDate(d.paidAt.slice(0, 10))}</span> ${receiptBtn('dividend', d.id)}` : '<span class="badge warn">Awaiting payout</span>'}</td></tr>`).join('')}</tbody></table></div></div>` : ''}`,
    loans: `<div class="stack">${loanCards}</div>
      ${repayments.length ? `<div class="card flush"><div class="card-head"><h3>Repayments</h3></div><div class="tbl-wrap"><table class="rtable"><thead><tr><th>Date</th><th class="num">Paid</th><th class="num">Principal</th><th class="num">Interest</th><th class="num">Penalty</th><th><span class="sr-only">Actions</span></th></tr></thead><tbody>
        ${repayments.map(r => `<tr><td data-label="Date" class="lead">${fmtDate(r.date)}</td><td data-label="Paid" class="num">${money(r.amount)}</td><td data-label="Principal" class="num">${money(r.principalPaid)}</td><td data-label="Interest" class="num">${money(r.interestPaid)}</td><td data-label="Penalty" class="num">${r.penaltyPaid ? money(r.penaltyPaid) : '—'}</td><td class="nolabel">${receiptBtn('repayment', r.id)}</td></tr>`).join('')}</tbody></table></div></div>` : ''}`,
    social: !soc ? alertBox('info', 'The Social Fund is not available yet. Please check back soon.') : `
      <section class="grid g4" aria-label="Social Fund">
        ${kpi({ label: 'Fund balance', value: money(soc.fund), sub: 'Held for all members · never lent out', ic: 'gift' })}
        ${kpi({ label: 'I paid this cycle', value: money(soc.myCycle), sub: cycle ? esc(cycle.name) : 'No active cycle', ic: 'arrowin' })}
        ${kpi({ label: 'I paid in total', value: money(soc.myAll), sub: `${soc.contributions.length} contribution${soc.contributions.length === 1 ? '' : 's'}`, ic: 'wallet' })}
        ${kpi({ label: 'My share if shared out today', value: soc.estimate == null ? '—' : '≈ ' + money(soc.estimate), sub: soc.estimate == null ? 'Shown while a cycle is running' : 'An estimate that changes as the fund changes', tone: 'info', ic: 'users' })}
      </section>
      <div class="card"><div class="card-head"><h3>How the Social Fund works</h3></div>
        <ul class="plain" style="margin:0;padding-left:1.1rem;line-height:1.7">
          <li>${policy.socialFundAmount ? `Every member gives <b>${money(policy.socialFundAmount)}</b> at each meeting.` : 'Members give a small fixed amount at each meeting.'} It is separate from your savings and is never lent out.</li>
          <li>It is used for emergencies and shared needs, such as donations. Each use needs the approval of a <b>majority of all members</b>.</li>
          <li>At the end of a cycle the members may share it out, in proportion to what each person paid in. Otherwise it carries over to the next cycle.</li></ul></div>
      <div class="card flush"><div class="card-head"><h3>What I have paid</h3></div>${soc.contributions.length ? `<div class="tbl-wrap"><table class="rtable">
        <thead><tr><th>Date</th><th>Paid by</th><th class="num">Amount</th><th><span class="sr-only">Actions</span></th></tr></thead><tbody>${soc.contributions.map(c => `<tr>
          <td data-label="Date" class="lead">${fmtDate(c.date)}</td><td data-label="Paid by">${esc(c.method === 'cash' ? 'Cash' : (c.channel || 'Digital'))}${c.ref ? ` <span class="hint">· ${esc(c.ref)}</span>` : ''}</td>
          <td data-label="Amount" class="num">${money(c.amount)}</td><td class="nolabel">${receiptBtn('social', c.id)}</td></tr>`).join('')}</tbody></table></div>` : emptyState('Your Social Fund contributions will show up here.', { ic: 'gift' })}</div>
      <div class="card flush"><div class="card-head"><h3>Where the fund was used</h3></div>${soc.spent.length ? `<div class="tbl-wrap"><table class="rtable">
        <thead><tr><th>Date</th><th>What for</th><th class="num">Amount</th></tr></thead><tbody>${soc.spent.map(r => `<tr>
          <td data-label="Date" class="lead">${fmtDate(String(r.paidAt).slice(0, 10))}</td><td data-label="What for">${esc(r.purpose)} <span class="hint">· ${r.kind === 'donation' ? 'Donation' : 'Expense'}</span></td>
          <td data-label="Amount" class="num">${money(r.amount)}</td></tr>`).join('')}</tbody></table></div>` : emptyState('Nothing has been paid out of the fund yet.', { ic: 'inbox' })}</div>
      ${soc.shares.length ? `<div class="card flush"><div class="card-head"><h3>Shares I received</h3></div><div class="tbl-wrap"><table class="rtable">
        <thead><tr><th>Date</th><th class="num">I had paid in</th><th class="num">My share</th></tr></thead><tbody>${soc.shares.map(s => `<tr>
          <td data-label="Date" class="lead">${fmtDate(String(s.paidAt).slice(0, 10))}</td><td data-label="Paid in" class="num">${money(s.contributed)}</td><td data-label="Share" class="num"><b>${money(s.share)}</b></td></tr>`).join('')}</tbody></table></div></div>` : ''}`,
    statement: `
      <div class="card">
        <div class="print-only" style="margin-bottom:1rem"><h2>${esc(policy.orgName)}</h2><p>Member statement · generated ${fmtDate(today())}</p></div>
        <div class="card-head"><div class="avatar" style="background:var(--brand)">${esc(initials(m.name))}</div><div><h2>${esc(m.name)}</h2><span class="hint">${esc(m.memberNo)} · member since ${fmtDate(m.joinedAt)}</span></div>
          <div class="spacer"></div><div class="row no-print"><button class="btn primary" data-full>${icon('file', 16)}Full statement</button><button class="btn" data-soa>${icon('file', 16)}Cycle statement</button><button class="btn" data-print>${icon('printer', 16)}Print</button><button class="btn ghost" data-guide>${icon('info', 16)}How to read this</button><button class="btn" data-csv>${icon('download', 16)}CSV</button></div></div>
        <div class="grid g4" style="margin-bottom:1rem">
          ${kpi({ label: 'Savings balance', value: money(stmt.balance), size: 'sm' })}
          ${kpi({ label: 'Total contributed', value: money(stmt.totalContributed), size: 'sm' })}
          ${kpi({ label: 'Total withdrawn', value: money(stmt.totalWithdrawn), size: 'sm' })}
          ${kpi({ label: 'Loan balance', value: money(stmt.outstanding), size: 'sm' })}
        </div>
        ${savingsTable}
      </div>`,
  }[tab];

  mount.innerHTML = `
    ${pageHeader({ title: `Hello, ${m.name.split(' ')[0]}`, subtitle: `${esc(m.memberNo)} · only you and the officers can see this page` })}
    ${tabsHtml(tabs, tab)}
    <div class="stack" id="tabBody">${body}</div>`;

  bindTabs(mount, id => { tab = id; renderPortal(mount, ctx); });
  mount.querySelectorAll('[data-goto]').forEach(b => b.addEventListener('click', () => { tab = b.dataset.goto; renderPortal(mount, ctx); }));
  mount.querySelector('[data-soa]')?.addEventListener('click', async () => { try { await openCycleSoa(user.memberId); } catch (e) { toast(e.message, 'error'); } });
  mount.querySelector('[data-full]')?.addEventListener('click', () => openStatement(user.memberId));
  mount.querySelector('[data-guide]')?.addEventListener('click', () => openStatementGuide());
  mount.querySelectorAll('[data-print]').forEach(b => b.addEventListener('click', () => printPage()));
  mount.querySelectorAll('[data-csv]').forEach(b => b.addEventListener('click', () => {
    download(`statement-${m.memberNo}-${today()}.csv`, toCSV(stmt.ledger, [
      { label: 'Date', value: r => r.date }, { label: 'Type', value: r => r.type },
      { label: 'Amount', value: r => pesosPlain(r.amount) }, { label: 'Balance', value: r => pesosPlain(r.balance) },
      { label: 'Method', value: r => r.method }, { label: 'Reference', value: r => r.ref || '' },
    ]), 'text/csv');
  }));

  mount.querySelectorAll('[data-sched]').forEach(b => b.addEventListener('click', async () => {
    const loan = await get('loans', b.dataset.sched);
    if (loan.memberId !== user.memberId) return; // defence in depth: never show someone else's loan
    const d = drawer({ title: 'Repayment schedule', subtitle: `${money(loan.principal)} · ${loan.termMonths} months · ${loan.ratePct}% per month`,
      body: `<div class="card flush"><div class="tbl-wrap"><table class="rtable"><thead><tr><th>#</th><th>Due</th><th class="num">Principal</th><th class="num">Interest</th><th class="num">Total</th><th>Status</th></tr></thead><tbody>
      ${loan.schedule.map(r => { const paid = r.paidPrincipal >= r.principal && r.paidInterest >= r.interest; const late = !paid && today() > r.graceUntil;
        return `<tr><td data-label="#">${r.n}</td><td data-label="Due" class="lead">${fmtDate(r.dueDate)}</td><td data-label="Principal" class="num">${money(r.principal)}</td><td data-label="Interest" class="num">${money(r.interest)}</td><td data-label="Total" class="num">${money(r.total)}</td>
        <td data-label="Status">${paid ? '<span class="badge ok">Paid</span>' : late ? '<span class="badge danger">Overdue</span>' : '<span class="badge neutral">Upcoming</span>'}</td></tr>`; }).join('')}</tbody></table></div></div>` });
  }));

  mount.querySelectorAll('[data-extend]').forEach(b => b.addEventListener('click', async () => {
    const loan = loans.find(x => x.id === b.dataset.extend); if (loan && await openExtendRequest(loan)) renderPortal(mount, ctx);
  }));
  mount.querySelectorAll('[data-lcancel]').forEach(b => b.addEventListener('click', async () => {
    try { await cancelChange({ id: b.dataset.lcancel }); renderPortal(mount, ctx); } catch (e) { toast(e.message, 'error'); }
  }));
  mount.querySelectorAll('[data-lform]').forEach(b => b.addEventListener('click', () => {
    const loan = loans.find(x => x.id === b.dataset.lform); if (loan && loan.memberId === user.memberId) openLoanForm({ memberId: user.memberId, loan });
  }));
  mount.querySelector('#printForm')?.addEventListener('click', () => {
    const f = mount.querySelector('#est'); const c = f.amount.value.trim() ? parsePesos(f.amount.value) : null;
    openLoanForm({ memberId: user.memberId, amount: c, term: Number(f.term.value) || null });
  });
  mount.querySelector('#reqLoan')?.addEventListener('click', async () => {
    const key = uid(); let sent = false;
    await modal({
      title: 'Request a loan', size: 'sm', subtitle: `You can borrow up to ${money(capacity)}.`,
      body: `${emg.available ? `<label class="check emergency-opt"><input type="checkbox" name="emergency"> <span><b>This is an emergency</b><small class="hint" style="display:block">Up to ${money(policy.emergencyLoanMax)}, once per cycle, even above your usual limit.</small></span></label>` : ''}
        ${moneyField({ name: 'amount', label: 'Amount you need', value: null })}
        <label>Term (months)<input name="term" type="number" min="1" max="${policy.loanTermMonths}" value="${policy.loanTermMonths}" required></label>
        <label>Purpose<input name="purpose" autocomplete="off" placeholder="e.g. tuition, small business"></label>
        <p class="hint">Interest: ${policy.loanInterestRatePct}% per month ${policy.loanInterestMethod === 'declining' ? 'on the remaining balance' : 'on the original amount (flat)'}.</p>`,
      actions: [{ label: 'Cancel', value: false }, { label: 'Send request', kind: 'primary', onClick: async api => {
        const f = api.form.elements; const c = parsePesos(f.amount.value), emergency = !!f.emergency?.checked;
        if (!c) throw new Error('Enter the amount, e.g. 5,000.00.');
        if (emergency && c > policy.emergencyLoanMax) throw new Error(`An emergency loan can be at most ${money(policy.emergencyLoanMax)}.`);
        if (!emergency && c > capacity) throw new Error(`That is above your limit of ${money(capacity)}.${emg.available ? ' If this is an emergency, tick “This is an emergency”.' : ''}`);
        if (emergency && !(f.purpose.value || '').trim()) throw new Error('Please say what the emergency is, so the council can decide.');
        await createLoan({ principal: c, termMonths: Number(f.term.value), purpose: f.purpose.value, key, emergency }); sent = true;
      } }],
    });
    if (sent) { toast('Request sent. The officers will review it.', 'success'); tab = 'loans'; renderPortal(mount, ctx); }
  });

  /* Quick balance: hidden until tapped; the numbers are not in the page while hidden. Shows for 20 seconds, or until the app is left. */
  const qb = mount.querySelector('#qb');
  if (qb) {
    const btn = qb.querySelector('#qbToggle'), figs = { sav: qb.querySelector('#qbSav'), loan: qb.querySelector('#qbLoan') };
    const subs = { sav: qb.querySelector('#qbSavSub'), loan: qb.querySelector('#qbLoanSub') };
    let timer = null, shown = false;
    const paintQb = on => {
      shown = on; clearTimeout(timer);
      figs.sav.textContent = on ? money(stmt.balance) : '••••••'; figs.loan.textContent = on ? money(stmt.outstanding) : '••••••';
      figs.sav.classList.toggle('masked', !on); figs.loan.classList.toggle('masked', !on);
      subs.sav.textContent = on ? `Contributed ${money(stmt.totalContributed)}` : ''; subs.loan.textContent = on ? (activeLoans.length ? `${activeLoans.length} active loan${activeLoans.length > 1 ? 's' : ''}` : 'No active loans') : '';
      btn.setAttribute('aria-pressed', String(on)); btn.innerHTML = `${icon(on ? 'eyeoff' : 'eye', 16)}<span>${on ? 'Hide' : 'Show'}</span>`;
      if (on) timer = setTimeout(() => paintQb(false), 20_000);
    };
    const reveal = async () => {
      if (shown) return paintQb(false);
      paintQb(true);       // the fingerprint (if on) already unlocked the app; Show is just a privacy cover, so no second check
    };
    btn.addEventListener('click', reveal);
    const away = () => { if (!qb.isConnected) document.removeEventListener('visibilitychange', away); else if (document.hidden) paintQb(false); };
    document.addEventListener('visibilitychange', away);
    if (ctx.params?.get?.('quick') && bioEnabled(user.id)) reveal();      // the "Quick balance" shortcut on a fingerprint-protected phone: the app has just been unlocked, so show
  }
  mount.querySelector('#bioOn')?.addEventListener('click', async e => {
    e.currentTarget.disabled = true;
    try { await enableBio(user); mount.querySelector('#bioOffer')?.remove(); toast('Fingerprint unlock is on for this phone.', 'success'); window.dispatchEvent(new Event('comsca:bio-changed')); }
    catch (ex) { e.currentTarget.disabled = false; toast(ex?.name === 'NotAllowedError' ? 'Fingerprint was not set up.' : (ex.message || 'Could not turn on fingerprint.'), 'warn'); }
  });
  mount.querySelector('#bioLater')?.addEventListener('click', () => { markBioNoticeSeen(user.id); mount.querySelector('#bioOffer')?.remove(); window.dispatchEvent(new Event('comsca:bio-changed')); });

  /* Loan estimator (read-only; uses the same schedule builder as real loans). */
  const est = mount.querySelector('#est');
  if (est) {
    const out = mount.querySelector('#estOut');
    const paint = () => {
      const c = parsePesos(est.amount.value);
      const term = Math.max(1, Math.min(60, Number(est.term.value) || 1));
      if (!c) { out.innerHTML = '<p class="hint">Enter an amount to see the estimate.</p>'; return; }
      if (c > capacity) { out.innerHTML = alertBox('warn', `That is above your limit of <b>${money(capacity)}</b>.`); return; }
      const rows = buildSchedule(c, term, policy.loanInterestRatePct, today(), 0, policy.loanInterestMethod);
      const interest = rows.reduce((s, r) => s + r.interest, 0);
      out.innerHTML = `<dl class="kv"><dt>First monthly payment</dt><dd>${money(rows[0].total)}</dd><dt>Total interest</dt><dd>${money(interest)}</dd><dt class="total">Total to repay</dt><dd class="total">${money(c + interest)}</dd></dl>`;
    };
    est.addEventListener('input', paint); est.addEventListener('submit', e => e.preventDefault()); paint();
  }
}
