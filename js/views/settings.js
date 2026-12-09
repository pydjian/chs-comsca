/* Settings: Policy · Cycles & share-out · Users · Data & backup. Tabs are shown per capability. */

import { receiptBtn } from '../receipt.js';
import { buildXlsx } from '../xlsx.js';
import { workbookSheets, WORKBOOK_STORES } from '../workbook.js';
import { buildBackup, verifyBackup, recordBackup, lastBackup, backupAgeDays, STALE_DAYS } from '../backup.js';
import {
  esc, money, icon, kpi, pageHeader, tabsHtml, bindTabs, moneyField, parsePesos, toast, modal, confirmDialog, actionMenu,
  badgeForStatus, emptyState, alertBox, fmtDate, fmtDateTime, daysBetween, download, toCSV, pesosPlain,
} from '../ui.js';
import { setRememberLimitDays, session, can, createUser, listUsers, resetPassword, resetUserMfa, setUserStatus, ROLES, CAPS } from '../auth.js';
import { all, invalidate } from '../db.js';
import { rpc, selectAll } from '../supa.js';
import {
  getPolicy, proposePolicy, decidePolicy, listPolicyVersions, listCycles, activeCycle, createCycle, updateCycle, addMonths, closeCycle, listMembers, payDividend, socialShareOut, setOffice, OFFICES,
} from '../domain.js';
import { incomeStatement, balances, verifyAll, today } from '../ledger.js';

const STORES = ['members', 'cycles', 'journal', 'savings', 'loans', 'repayments', 'dividends', 'socialContributions', 'socialRequests', 'socialShares', 'audit', 'policies'];
const ST = { tab: null, shareCycle: null };

export async function renderSettings(mount, ctx) {
  const user = ctx.user;
  const avail = [
    can('policy.manage') && { id: 'policy', label: 'Policy', icon: 'sliders' },
    can('policy.manage') && { id: 'alerts', label: 'Alerts', icon: 'bell' },
    can('cycle.manage') && { id: 'cycles', label: 'Cycles & share-out', icon: 'calendar' },
    can('user.manage') && { id: 'users', label: 'Users & access', icon: 'users' },
    can('user.manage') && { id: 'data', label: 'Records & export', icon: 'database' },
  ].filter(Boolean);
  const want = ctx.params.get('tab');
  if (want && avail.some(t => t.id === want)) { ST.tab = want; ctx.params.delete('tab'); }
  if (!avail.some(t => t.id === ST.tab)) ST.tab = avail[0].id;

  mount.innerHTML = `${pageHeader({ title: 'Settings', subtitle: 'Rules, cycles, people and records' })}
    ${tabsHtml(avail, ST.tab)}<div id="pane" class="stack"></div>`;
  bindTabs(mount, id => { ST.tab = id; renderSettings(mount, ctx); });
  const pane = mount.querySelector('#pane');
  const env = { pane, user, ctx, mount };
  if (ST.tab === 'policy') await policyTab(env);
  else if (ST.tab === 'alerts') await alertsTab(env);
  else if (ST.tab === 'cycles') await cyclesTab(env);
  else if (ST.tab === 'users') await usersTab(env);
  else await dataTab(env);
}

/* ====================================================================== Policy */
async function policyTab({ pane, user, ctx }) {
  const p = await getPolicy();
  const versions = await listPolicyVersions();
  const names = new Map((await listUsers().catch(() => [])).map(u => [u.id, u.name]));
  const pending = versions.filter(v => v.status === 'pending');
  const lastApproved = versions.find(v => v.status === 'approved');
  const adminCount = (await listUsers().catch(() => [])).filter(u => u.role === 'admin' && u.status === 'active').length;
  const pct = (n, v, extra = '') => `<label>${n}<span class="affix end"><input name="${extra.name}" type="number" step="0.01" min="0" value="${v}" required><span>%</span></span>${extra.hint ? `<span class="hint">${extra.hint}</span>` : ''}</label>`;

  pane.innerHTML = `
    ${lastApproved ? `<p class="hint">In force: version ${lastApproved.version}, effective ${esc(fmtDate(lastApproved.effectiveFrom))}.</p>` : ''}
    ${adminCount < 2 ? alertBox('warn', 'Policy changes need <b>two administrators</b>: one proposes, a different one approves. Add a second administrator in <b>Users &amp; access</b> before changing the rules.') : ''}
    ${pending.length ? `<div class="card stack-sm"><h3>Waiting for approval</h3>${pending.map(v => `
      <div class="card tint"><div class="row" style="justify-content:space-between;align-items:flex-start"><div><b>Version ${v.version}</b> · effective ${esc(fmtDate(v.effectiveFrom))}<br>
        <span class="hint">Proposed by ${esc(names.get(v.proposedBy) || 'an administrator')}${v.note ? ' — ' + esc(v.note) : ''}</span>
        <ul class="hint" style="margin:.4rem 0 0 1rem">${Object.entries(v.values).filter(([k, val]) => JSON.stringify(val) !== JSON.stringify(lastApproved?.values?.[k])).map(([k, val]) => `<li>${esc(STORED_LABELS[k] || k)}: <b>${esc(MONEY_KEYS.has(k) ? money(val) : Array.isArray(val) ? val.join(', ') : String(val))}</b></li>`).join('')}</ul></div>
        <div class="row">${v.proposedBy === user.id ? '<span class="hint">Your proposal — another administrator must decide</span>' : `<button class="btn" data-rej="${v.id}">Reject</button><button class="btn primary" data-app="${v.id}">Approve</button>`}</div></div></div>`).join('')}</div>` : ''}
    <form id="pf" class="stack" novalidate>
      <div class="card form-section"><h3>Shares &amp; savings <small>what members put in</small></h3><div class="form-grid">
        ${moneyField({ name: 'shareValue', label: 'Share value', value: p.shareValue })}
        ${moneyField({ name: 'minContribution', label: 'Minimum contribution', value: p.minContribution })}
        ${moneyField({ name: 'maxContribution', label: 'Maximum contribution', value: p.maxContribution })}
         <label>Default cycle length (months)<input name="cycleMonths" type="number" min="1" max="60" value="${p.cycleMonths}" required></label></div></div>
      <div class="card form-section"><h3>Loans <small>what members can borrow</small></h3><div class="form-grid">
        ${pct('Interest (per month)', p.loanInterestRatePct, { name: 'loanInterestRatePct' })}
        <label>Interest method<select name="loanInterestMethod">
          <option value="flat" ${p.loanInterestMethod !== 'declining' ? 'selected' : ''}>Flat — rate × original amount × months</option>
          <option value="declining" ${p.loanInterestMethod === 'declining' ? 'selected' : ''}>Declining balance — rate × amount still owed</option></select>
          <span class="hint">Example: ₱15,000 for 3 months at 2.5% → flat ₱1,125 interest; declining ₱750. Applies to loans requested after this takes effect.</span></label>
        ${moneyField({ name: 'emergencyLoanMax', label: 'Emergency loan limit', value: p.emergencyLoanMax, hint: 'Each member may take one emergency loan per cycle, up to this amount, even when it is more than their borrowing limit. Enter 0 to switch emergency loans off.' })}
        <label>Borrowing limit (× savings)<input name="loanMaxMultiplier" type="number" step="0.5" min="0.5" max="100" value="${p.loanMaxMultiplier}" required></label>
        <label>Default term (months)<input name="loanTermMonths" type="number" min="1" max="60" value="${p.loanTermMonths}" required></label>
        <label>Grace period (days)<input name="loanGraceDays" type="number" min="0" max="60" value="${p.loanGraceDays}" required></label></div></div>
      <div class="card form-section"><h3>Penalties &amp; share-out</h3><div class="form-grid">
        ${pct('Late penalty (once per late instalment)', p.penaltyRatePct, { name: 'penaltyRatePct', hint: 'Charged on the instalment amount, after the grace period.' })}
        ${pct('Share of net income paid to members', p.dividendPayoutPct, { name: 'dividendPayoutPct', hint: 'The rest stays in retained earnings.' })}</div></div>
      <div class="card form-section"><h3>Controls &amp; payments</h3><div class="form-grid">
        ${moneyField({ name: 'dualControlThreshold', label: 'Two-person approval from', value: p.dualControlThreshold, hint: 'Loans at or above this amount need a second officer.' })}
        ${moneyField({ name: 'socialFundAmount', label: 'Social Fund per meeting', value: p.socialFundAmount, hint: 'Asked of every member at each meeting. Kept apart from savings and never lent out. Enter 0 to switch it off.' })}
        <label>Digital channels<input name="digitalMethods" value="${esc(p.digitalMethods.join(', '))}"><span class="hint">Comma-separated, e.g. GCash, Maya, Bank Transfer</span></label>
        <label class="check full"><input type="checkbox" name="requireDigitalReference" ${p.requireDigitalReference ? 'checked' : ''}> Require a reference number for digital payments</label></div></div>
      <div class="row savebar"><button class="btn" type="reset">Discard changes</button><button class="btn primary lg" type="submit">Review &amp; propose</button></div>
      <p class="err" id="pe" role="alert"></p>
    </form>`;

  const LAB = { shareValue: ['Share value', 'c'], minContribution: ['Minimum contribution', 'c'], maxContribution: ['Maximum contribution', 'c'], cycleMonths: ['Cycle length (months)'],
    loanInterestRatePct: ['Loan interest %/mo'], loanInterestMethod: ['Interest method'], loanMaxMultiplier: ['Borrowing limit ×'], loanTermMonths: ['Default term (months)'], loanGraceDays: ['Grace days'],
    penaltyRatePct: ['Late penalty %/mo'], dividendPayoutPct: ['Share-out %'], dualControlThreshold: ['Two-person approval from', 'c'], socialFundAmount: ['Social Fund per meeting', 'c'], emergencyLoanMax: ['Emergency loan limit', 'c'],
    digitalMethods: ['Digital channels'], requireDigitalReference: ['Reference required'] };
  const fmt = (k, v) => k === 'loanInterestMethod' ? (v === 'declining' ? 'Declining balance' : 'Flat') : LAB[k][1] === 'c' ? money(v) : Array.isArray(v) ? v.join(', ') : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v);

  wirePolicyDecisions(pane, ctx);
  const form = pane.querySelector('#pf'); const err = pane.querySelector('#pe');
  form.addEventListener('submit', async e => {
    e.preventDefault(); err.textContent = '';
    const f = form.elements; const cents = n => parsePesos(f[n].value);
    const next = {
      shareValue: cents('shareValue'), minContribution: cents('minContribution'), maxContribution: cents('maxContribution'), dualControlThreshold: cents('dualControlThreshold'), socialFundAmount: cents('socialFundAmount'), emergencyLoanMax: cents('emergencyLoanMax'),
      cycleMonths: +f.cycleMonths.value, loanInterestRatePct: +f.loanInterestRatePct.value, loanInterestMethod: f.loanInterestMethod.value, loanMaxMultiplier: +f.loanMaxMultiplier.value,
      loanTermMonths: +f.loanTermMonths.value, loanGraceDays: +f.loanGraceDays.value, penaltyRatePct: +f.penaltyRatePct.value, dividendPayoutPct: +f.dividendPayoutPct.value,
      digitalMethods: f.digitalMethods.value.split(',').map(s => s.trim()).filter(Boolean), requireDigitalReference: f.requireDigitalReference.checked,
    };
    if (['shareValue', 'minContribution', 'maxContribution', 'dualControlThreshold', 'socialFundAmount', 'emergencyLoanMax'].some(k => next[k] == null)) { err.textContent = 'Enter valid peso amounts.'; return; }
    if (next.dividendPayoutPct > 100) { err.textContent = 'Share-out cannot exceed 100% of net income.'; return; }
    if (!next.digitalMethods.length) { err.textContent = 'Add at least one digital channel.'; return; }
    const changes = Object.keys(next).filter(k => JSON.stringify(next[k]) !== JSON.stringify(p[k]));
    if (!changes.length) { toast('Nothing changed.'); return; }
    let eff = today();
    const ok = await modal({
      title: 'Propose these policy changes?', size: 'lg',
      body: `<div class="tbl-wrap"><table><thead><tr><th>Setting</th><th>Now</th><th>New</th></tr></thead><tbody>
        ${changes.map(k => `<tr><td>${LAB[k][0]}</td><td>${esc(fmt(k, p[k]))}</td><td><b>${esc(fmt(k, next[k]))}</b></td></tr>`).join('')}</tbody></table></div>
        <div class="form-grid"><label>Takes effect on<input name="eff" type="date" min="${today()}" value="${today()}" required></label><label>Reason (optional)<input name="note" autocomplete="off"></label></div>
        ${alertBox('info', 'A <b>different administrator</b> must approve this before it applies. Loans already requested keep the interest rate, grace period and penalty they were requested with.')}`,
      actions: [{ label: 'Keep editing', value: false }, { label: 'Submit for approval', kind: 'primary', onClick: async api => {
        await proposePolicy(Object.fromEntries(changes.map(k => [k, next[k]])), api.form.elements.eff.value || today(), api.form.elements.note.value.trim()); } }],
    });
    if (ok) { toast('Proposal submitted. Another administrator must approve it.', 'success'); ctx.reload(); }
  });
}

const MONEY_KEYS = new Set(['share_value', 'min_contribution', 'max_contribution', 'dual_control_threshold', 'social_fund_amount', 'emergency_loan_max']);
const STORED_LABELS = { org_name: 'Association name', share_value: 'Share value', min_contribution: 'Minimum contribution', max_contribution: 'Maximum contribution',
  cycle_months: 'Cycle length (months)', loan_rate_pct: 'Loan interest %/month', loan_interest_method: 'Interest method', loan_multiplier: 'Borrowing limit (× savings)', loan_term_months: 'Default loan term (months)', grace_days: 'Grace period (days)',
  penalty_rate_pct: 'Late penalty %', payout_pct: 'Share-out % of net income', dual_control_threshold: 'Two-person approval from', social_fund_amount: 'Social Fund per meeting', emergency_loan_max: 'Emergency loan limit', digital_methods: 'Digital channels', require_digital_ref: 'Reference required' };

/* policy decision buttons are wired at the end of policyTab via this helper */
function wirePolicyDecisions(pane, ctx) {
  pane.querySelectorAll('[data-app]').forEach(b => b.addEventListener('click', async () => {
    b.disabled = true;
    try { await decidePolicy(b.dataset.app, true); toast('Policy approved.', 'success'); ctx.reload(); } catch (e) { toast(e.message, 'error'); b.disabled = false; }
  }));
  pane.querySelectorAll('[data-rej]').forEach(b => b.addEventListener('click', async () => {
    const ok = await modal({ title: 'Reject this proposal', size: 'sm', body: '<label>Reason<input name="why" required autocomplete="off"></label>',
      actions: [{ label: 'Cancel', value: false }, { label: 'Reject', kind: 'danger', onClick: async api => { await decidePolicy(b.dataset.rej, false, api.form.elements.why.value.trim()); } }] });
    if (ok) { toast('Proposal rejected.'); ctx.reload(); }
  }));
}

/* ====================================================================== Cycles */
async function cyclesTab({ pane, user, ctx }) {
  const [cycles, active, policy, members] = await Promise.all([listCycles(), activeCycle(), getPolicy(), listMembers()]);
  const memberOf = new Map(members.map(m => [m.id, m]));
  const closed = cycles.filter(c => c.status === 'closed');
  if (!ST.shareCycle || !closed.some(c => c.id === ST.shareCycle)) ST.shareCycle = closed[0]?.id || null;
  const divs = ST.shareCycle ? (await all('dividends')).filter(d => d.cycleId === ST.shareCycle) : [];
  const left = active ? daysBetween(today(), active.endDate) : 0;
  const elapsed = active ? Math.max(0, Math.min(100, Math.round(daysBetween(active.startDate, today()) / Math.max(1, daysBetween(active.startDate, active.endDate)) * 100))) : 0;

  pane.innerHTML = `
    <div class="card">${active ? `
      <div class="card-head"><h2>${esc(active.name)}</h2><span class="badge ${left < 0 ? 'danger' : 'ok'}">${left < 0 ? 'ended' : 'active'}</span><div class="spacer"></div>
        <button class="btn" id="editCycle">Edit name &amp; period</button>
        <button class="btn danger" id="closeCycle">Close cycle &amp; compute share-out</button></div>
      <div class="progress" role="progressbar" aria-valuenow="${elapsed}" aria-valuemin="0" aria-valuemax="100"><i style="width:${elapsed}%"></i></div>
      <p class="hint" style="margin-top:.5rem">${fmtDate(active.startDate)} → ${fmtDate(active.endDate)} · ${left >= 0 ? left + ' days left' : -left + ' days past the end date'}</p>`
    : `${emptyState('Open a cycle to start recording contributions and loans.', { title: 'No active cycle', ic: 'calendar', action: '<button class="btn primary" id="newCycle">Open a cycle</button>' })}`}</div>

    <div class="card flush"><div class="card-head"><h3>All cycles</h3></div>${cycles.length ? `<div class="tbl-wrap" style="max-height:none"><table class="rtable"><thead><tr><th>Cycle</th><th>Period</th><th>Status</th><th class="num">Net income</th><th class="num">Share-out pool</th></tr></thead><tbody>
      ${cycles.map(c => `<tr><td class="lead" data-label="Cycle">${esc(c.name)}</td><td data-label="Period">${fmtDate(c.startDate)} – ${fmtDate(c.endDate)}</td><td data-label="Status">${badgeForStatus(c.status)}</td>
      <td class="num" data-label="Net income">${c.netIncome != null ? money(c.netIncome) : '—'}</td><td class="num" data-label="Pool">${c.dividendPool != null ? money(c.dividendPool) : '—'}</td></tr>`).join('')}</tbody></table></div>` : emptyState('No cycles yet.')}</div>

    ${closed.length ? `<div class="card flush"><div class="card-head"><h3>Share-out</h3>
      <select id="shareSel" aria-label="Cycle" style="width:auto">${closed.map(c => `<option value="${c.id}" ${c.id === ST.shareCycle ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select><div class="spacer"></div>
      ${divs.some(d => !d.paidAt) ? `<button class="btn primary" id="payAll">Pay all unpaid…</button>` : ''}</div>
      ${divs.length ? `<div class="tbl-wrap" style="max-height:none"><table class="rtable"><thead><tr><th>Member</th><th class="num">Average balance</th><th class="num">% of pool</th><th class="num">Dividend</th><th>Status</th><th></th></tr></thead><tbody>
      ${divs.map(d => { const m = memberOf.get(d.memberId); return `<tr><td class="lead" data-label="Member"><span class="cell-main">${esc(m?.name || '—')}</span> <span class="cell-sub">${esc(m?.memberNo || '')}</span></td>
        <td class="num" data-label="Average">${money(d.averageBalance)}</td><td class="num" data-label="Share">${(d.share / Math.max(1, divs.reduce((s, x) => s + x.share, 0)) * 100).toFixed(2)}%</td><td class="num" data-label="Dividend"><b>${money(d.share)}</b></td>
        <td data-label="Status">${d.paidAt ? `<span class="badge ok">Paid ${fmtDate(d.paidAt.slice(0, 10))}</span>` : '<span class="badge warn">Unpaid</span>'}</td>
        <td class="acts nolabel">${d.paidAt ? receiptBtn('dividend', d.id) : `<button class="btn sm" data-pay="${d.id}">Pay</button>`}</td></tr>`; }).join('')}</tbody>
      <tfoot><tr><td>Total</td><td></td><td></td><td class="num">${money(divs.reduce((s, d) => s + d.share, 0))}</td><td colspan="2">${money(divs.filter(d => !d.paidAt).reduce((s, d) => s + d.share, 0))} unpaid</td></tr></tfoot></table></div>`
      : emptyState('That cycle produced no dividends (no net income or no savings).', { ic: 'gift' })}</div>` : ''}`;

  pane.querySelector('#newCycle')?.addEventListener('click', async () => {
    const ok = await modal({
      title: 'Open savings cycle', size: 'sm',
      body: `<label>Name<input name="name" value="Cycle ${new Date().getFullYear()}" required></label>
        <label>Start date<input name="startDate" type="date" value="${today()}" required></label>
        <label>Length (months)<input name="months" type="number" min="1" max="60" value="${policy.cycleMonths}" required></label>`,
      actions: [{ label: 'Cancel', value: false }, { label: 'Open cycle', kind: 'primary', onClick: async api => {
        const d = Object.fromEntries(api.data()); await createCycle({ name: d.name, startDate: d.startDate, months: Number(d.months) }, user); } }],
    });
    if (ok) { toast('Cycle opened.', 'success'); await ctx.refreshShell(); ctx.reload(); }
  });
  pane.querySelector('#editCycle')?.addEventListener('click', async () => {
    const ok = await modal({
      title: 'Edit cycle', subtitle: 'The period must still cover every contribution and loan already recorded in this cycle.', size: 'sm',
      body: `<label>Name<input name="name" value="${esc(active.name)}" required></label>
        <label>Start date<input name="startDate" type="date" value="${esc(active.startDate)}" required></label>
        <label>Length (months)<input name="months" type="number" min="1" max="60" value="${active.months}" required><span class="hint" data-end></span></label>`,
      onOpen: api => {
        const f = api.form.elements, end = api.root.querySelector('[data-end]');
        const paint = () => { end.textContent = f.startDate.value && +f.months.value >= 1 ? `Ends on ${fmtDate(addMonths(f.startDate.value, +f.months.value))}` : ''; };
        f.startDate.addEventListener('input', paint); f.months.addEventListener('input', paint); paint();
      },
      actions: [{ label: 'Cancel', value: false }, { label: 'Save changes', kind: 'primary', onClick: async api => {
        const d = Object.fromEntries(api.data());
        if (!d.name.trim()) throw new Error('Name the cycle.');
        if (!d.startDate) throw new Error('Choose a start date.');
        await updateCycle(active.id, { name: d.name, startDate: d.startDate, months: Number(d.months) }); } }],
    });
    if (ok) { toast('Cycle updated.', 'success'); await ctx.refreshShell(); ctx.reload(); }
  });
  pane.querySelector('#closeCycle')?.addEventListener('click', () => closeWizard(active));
  pane.querySelector('#shareSel')?.addEventListener('change', e => { ST.shareCycle = e.target.value; ctx.reload(); });
  pane.querySelectorAll('[data-pay]').forEach(b => b.addEventListener('click', () => payFlow(divs.filter(d => d.id === b.dataset.pay))));
  pane.querySelector('#payAll')?.addEventListener('click', () => payFlow(divs.filter(d => !d.paidAt)));

  async function payFlow(list) {
    const total = list.reduce((s, d) => s + d.share, 0);
    const bal = await balances(); let paid = 0, failed = [];
    const ok = await modal({
      title: list.length === 1 ? `Pay ${memberOf.get(list[0].memberId)?.name}` : `Pay ${list.length} dividends`, size: 'sm',
      body: `<div class="receipt"><div class="hint">Total to hand out</div><div class="big">${money(total)}</div></div>
        <div class="field"><span>Paid as</span><div class="seg block" role="radiogroup"><label><input type="radio" name="method" value="cash" checked><span>Cash</span></label><label><input type="radio" name="method" value="digital"><span>Digital</span></label></div></div>
        <p class="hint">Paid today (${fmtDate(today())}). Cash on hand: <b>${money(bal.get('1000') || 0)}</b> · Digital: <b>${money(bal.get('1010') || 0)}</b></p>`,
      actions: [{ label: 'Cancel', value: false }, { label: 'Pay now', kind: 'primary', onClick: async api => {
        const method = api.form.elements.method.value;
        if (total > (method === 'cash' ? bal.get('1000') : bal.get('1010')) ) throw new Error(`Not enough ${method === 'cash' ? 'cash' : 'digital funds'} for this payout.`);
        for (const d of list) { try { await payDividend(d.id, { method }); paid++; } catch (e) { failed.push(`${memberOf.get(d.memberId)?.name}: ${e.message}`); } }
      } }],
    });
    if (!ok) return;
    toast(`${paid} dividend${paid === 1 ? '' : 's'} paid.${failed.length ? ' ' + failed.length + ' failed.' : ''}`, failed.length ? 'warn' : 'success');
    await ctx.refreshShell(); ctx.reload();
  }

  /* ---- Guided cycle close with a full preview before anything is posted ---- */
  async function closeWizard(c) {
    const [pl, loans, integrity] = await Promise.all([incomeStatement(c.id), all('loans'), verifyAll()]);
    const net = pl.totalIncome - pl.totalExpense;
    const socialFund = (await balances()).get('2200') || 0;
    const pool = Math.max(0, Math.floor(net * (policy.dividendPayoutPct / 100)));
    const open = loans.filter(l => ['pending', 'approved', 'active'].includes(l.status)).length;
    const early = daysBetween(today(), c.endDate);
    const checks = [
      { ok: integrity.ok, t: 'Books are intact', s: integrity.ok ? 'Hash chains verify and debits equal credits.' : 'Integrity check FAILED — resolve before closing.', block: !integrity.ok },
      { ok: early <= 0, t: early <= 0 ? 'Cycle end date reached' : `Cycle ends in ${early} days`, s: early <= 0 ? fmtDate(c.endDate) : 'A cycle cannot be closed before its end date.', block: early > 0 },
      { ok: open === 0, t: open ? `${open} loan${open > 1 ? 's' : ''} still open (pending, unreleased or being repaid)` : 'Every loan is settled or rejected', s: open ? 'Approve/reject, release and fully repay every loan first.' : '', block: open > 0 },
    ];
    const blocked = checks.some(x => x.block);
    const closed = { social: null };
    const ok = await modal({
      title: `Close ${c.name}`, size: 'xl', subtitle: 'Review everything below. Nothing is posted until you confirm.',
      body: `
        <div class="card flush"><ul class="queue">${checks.map(x => `<li><div style="display:flex;gap:.85rem;align-items:center;padding:.7rem 1.1rem"><span class="qi ${x.ok ? 'ok' : x.block ? 'danger' : 'warn'}">${icon(x.ok ? 'check' : 'warn', 17)}</span><span class="qt"><b>${esc(x.t)}</b>${x.s ? `<span>${esc(x.s)}</span>` : ''}</span></div></li>`).join('')}</ul></div>
        <div class="grid g4">${kpi({ label: 'Income', value: money(pl.totalIncome), size: 'sm' })}${kpi({ label: 'Expenses', value: money(pl.totalExpense), size: 'sm' })}
          ${kpi({ label: 'Net income', value: money(net), size: 'sm', tone: 'gold' })}${kpi({ label: `Share-out pool (${policy.dividendPayoutPct}%)`, value: money(pool), size: 'sm', tone: 'info' })}</div>
        ${net <= 0 ? alertBox('warn', 'The cycle made no profit, so no dividends will be paid.') : alertBox('info', `Each member's share of the ${money(pool)} pool follows their <b>average daily savings balance</b> over the cycle. The shares are worked out by the database and always add up to the exact centavo; you can review them right after closing.`)}
        ${socialFund > 0 ? `<div class="card form-section"><h3>Social Fund · ${money(socialFund)}</h3>
          <p class="hint">Left alone, the fund carries over into the next cycle. You can instead share it out now, in proportion to what each member paid into it this cycle. It can only be shared out before the next cycle is opened.</p>
          <label class="check"><input type="checkbox" name="shareSocial"> Also share out the Social Fund</label>
          <div class="field"><span>Paid as</span><div class="seg block" role="radiogroup"><label><input type="radio" name="socialMethod" value="cash" checked><span>Cash</span></label><label><input type="radio" name="socialMethod" value="digital"><span>Digital</span></label></div></div></div>` : ''}
        <label class="check"><input type="checkbox" name="ack"> I understand closing is permanent.</label>
        <label><span>Type <b>CLOSE</b> to confirm</span><input name="word" autocomplete="off" placeholder="CLOSE"></label>`,
      actions: [{ label: 'Cancel', value: false }, { label: 'Close cycle', kind: 'danger', onClick: async api => {
        if (blocked) throw new Error('Resolve the failed integrity check first.');
        if (!api.form.elements.ack.checked) throw new Error('Tick the box to confirm you understand.');
        if (api.form.elements.word.value.trim() !== 'CLOSE') throw new Error('Type CLOSE exactly to confirm.');
        await closeCycle(c.id);
        // The cycle is closed now. If sharing out the Social Fund fails, say so afterwards instead of undoing the close.
        if (api.form.elements.shareSocial?.checked) {
          try { await socialShareOut(c.id, api.form.elements.socialMethod.value); closed.social = 'done'; } catch (e) { closed.social = e.message; }
        }
      } }],
    });
    if (ok) {
      toast(`${c.name} closed. Dividends are ready to pay.`, 'success');
      if (closed.social === 'done') toast('Social Fund shared out.', 'success');
      else if (closed.social) toast(`The Social Fund was not shared out: ${closed.social} You can do it from the Social Fund page.`, 'warn');
      ST.shareCycle = c.id; await ctx.refreshShell(); ctx.reload();
    }
  }
}

/* ====================================================================== Users */
/* ====================================================================== Transparency alerts */
/** Which members can actually receive push alerts, and what happened to their last reminder. "Sent" means the push service accepted it; it is not proof the person read it. */
async function loadCoverage(pane) {
  const box = pane.querySelector('#covCard'); if (!box) return;
  const head = '<h3 style="margin:0">Who gets alerts</h3>';
  try {
    const r = await rpc('rpc_alert_coverage'); const list = r?.members || [];
    const on = list.filter(m => m.devices > 0), off = list.filter(m => !m.devices);
    const status = m => !m.last_queued ? '<span class="hint">No reminder yet</span>' : m.last_sent ? `<span class="badge ok">Sent</span> <span class="hint">${esc(fmtDateTime(m.last_sent))}</span>` : (m.last_attempts >= 5 ? '<span class="badge warn">Could not send</span>' : '<span class="badge neutral">Waiting</span>');
    box.innerHTML = `${head}
      <p class="hint" style="margin:0"><b>${on.length}</b> of ${list.length} members with a login have alerts turned on for at least one device.${r?.configured ? '' : ' Push is not set up yet (see below), so nobody can receive alerts until it is.'}</p>
      ${list.length ? `<details ${off.length ? 'open' : ''}><summary>${off.length} without alerts · ${on.length} with alerts</summary>
        <div class="tbl-wrap" style="max-height:22rem"><table class="rtable"><thead><tr><th>Member</th><th>Alerts</th><th>Last reminder</th></tr></thead><tbody>
        ${[...off, ...on].map(m => `<tr><td class="lead" data-label="Member"><span class="cell-main">${esc(m.name)}</span> <span class="cell-sub">${esc(m.member_no)}</span></td>
          <td data-label="Alerts">${m.devices ? `<span class="badge ok">On · ${m.devices} device${m.devices === 1 ? '' : 's'}</span>` : '<span class="badge warn">Not enabled</span>'}</td>
          <td data-label="Last reminder">${status(m)}</td></tr>`).join('')}</tbody></table></div></details>` : '<p class="hint">No member has a login yet.</p>'}
      <p class="hint" style="margin:0">“Sent” means the phone’s push service accepted the message. It does not prove the member read it. Members listed as not enabled can turn alerts on from the bell on their device.</p>`;
  } catch (e) { box.innerHTML = `${head}${/function|schema|0026/i.test(e.message) ? alertBox('warn', 'Run migration <b>0026_ops_improvements.sql</b> to see this list.') : `<p class="hint">${esc(e.message)}</p>`}`; }
}

async function alertsTab({ pane }) {
  const row = (await selectAll('org_settings').catch(() => [])).find(r => r.key === 'transparency_alerts');
  const on = row?.value === true;
  const rows = await selectAll('org_settings').catch(() => []);
  const remOn = rows.find(r => r.key === 'reminders_on')?.value !== false, remDays = Number(rows.find(r => r.key === 'reminders_lead_days')?.value ?? 3), remReady = rows.some(r => r.key === 'reminders_on');
  pane.innerHTML = `<div class="card stack" id="remCard"><h3 style="margin:0">Payment reminders</h3>
      <p class="hint" style="margin:0">Members who have the app get a reminder on their own device before a loan payment is due, on the day, and when it is overdue (first day late, then a week later). Each reminder is sent once. Officers can also remind one member at any time from <b>Loans → Follow-up</b>.</p>
      ${remReady ? '' : alertBox('warn', 'Run migration <b>0020_reminders.sql</b> to use this.')}
      <form id="remForm" class="form-grid" style="align-items:end"><label class="check" style="min-height:0"><input type="checkbox" name="on" ${remOn ? 'checked' : ''} ${remReady ? '' : 'disabled'}> Send automatic reminders</label>
        <label>Remind this many days before the due date<input name="days" type="number" min="0" max="14" value="${remDays}" ${remReady ? '' : 'disabled'}></label>
        <div><button class="btn primary" type="submit" ${remReady ? '' : 'disabled'}>Save</button></div></form>
      <p class="hint" style="margin:0">Reminders are delivered by the same push service as transparency alerts, so they need the push setup below to be finished, and each member must turn on Device alerts.</p></div>
    <div class="card stack">
    <div style="display:flex;justify-content:space-between;gap:1rem;align-items:flex-start">
      <div><h3 style="margin:0">Notify everyone of posted transactions</h3>
        <p class="hint" style="margin:.3rem 0 0">When this is on, every member who has the app is notified of each <b>posted contribution</b>, each <b>posted loan payment</b> and each <b>loan released</b>, no matter whose it is. This keeps the association's transactions open to all members.</p></div>
      <label class="switch" title="Transparency alerts"><input type="checkbox" id="txOn" ${on ? 'checked' : ''} ${row ? '' : 'disabled'}><span></span></label></div>
    ${row ? '' : alertBox('warn', 'This setting needs database migration <b>0016_transparency.sql</b>. Run it in the Supabase SQL editor, then reload.')}
    <ul class="hint" style="margin:0;padding-left:1.1rem;display:grid;gap:.25rem">
      <li>Members see the <b>member’s name, the amount and the time</b>. They do not see balances, references, notes or contact details.</li>
      <li>Voided (reversed) transactions are not announced. Withdrawals and social-fund entries are not included.</li>
      <li>Alerts show in the bell for everyone. To also get a notice on a phone or computer, each person turns on <b>Device alerts</b> from the bell on that device. They arrive while the app is open or installed and running; a closed app is not woken up.</li>
      <li>Turning this on or off is recorded in the audit trail.</li></ul></div>
    <div class="card stack" id="covCard"><h3 style="margin:0">Who gets alerts</h3><div class="hint">Checking…</div></div>
    <div class="card stack" id="pushCard"><h3 style="margin:0">Alerts when the app is closed (push)</h3>
      <p class="hint" style="margin:0">With this set up, a phone or computer is alerted for each posted transaction even when CoMSCA is closed. Each person still opts in on their own device from the bell.</p>
      <div id="pushStatus" class="hint">Checking…</div>
      <form id="pushForm" class="stack-sm" autocomplete="off"><label>VAPID public key<input name="key" spellcheck="false" placeholder="Paste the public key"></label>
        <div><button class="btn primary" type="submit">Save key</button></div></form>
      <details><summary>How to set it up (once, about 10 minutes)</summary><ol class="hint" style="padding-left:1.1rem;display:grid;gap:.35rem">
        <li>On your computer, in a terminal: <code>npx web-push generate-vapid-keys</code>. Keep the <b>private</b> key secret.</li>
        <li>In the project folder: <code>supabase secrets set VAPID_PUBLIC_KEY=… VAPID_PRIVATE_KEY=… VAPID_SUBJECT=mailto:you@example.com PUSH_SECRET=any-long-random-text</code></li>
        <li><code>supabase functions deploy push-notify --no-verify-jwt</code></li>
        <li>Supabase Dashboard → Integrations → Cron → new job, every minute, type <b>Supabase Edge Function</b> → <code>push-notify</code>, with the header <code>x-push-secret</code> set to the same PUSH_SECRET.</li>
        <li>Paste the <b>public</b> key above and save. Then ask members to open the bell and turn on Device alerts once.</li></ol></details></div>`;
  loadPushStatus(pane);
  loadCoverage(pane);
  pane.querySelector('#remForm')?.addEventListener('submit', async e => {
    e.preventDefault(); const f = e.target, btn = f.querySelector('button'); btn.disabled = true;
    try { await rpc('rpc_set_reminders', { p_on: f.on.checked, p_days: Number(f.days.value) }); invalidate(); toast('Reminder settings saved.', 'success'); }
    catch (err) { toast(err.message, 'error'); }
    btn.disabled = false;
  });
  pane.querySelector('#pushForm')?.addEventListener('submit', async e => {
    e.preventDefault(); const btn = e.target.querySelector('button'); btn.disabled = true;
    try { await rpc('rpc_set_push_key', { p_key: e.target.key.value }); invalidate(); toast(e.target.key.value.trim() ? 'Push key saved.' : 'Push key removed.', 'success'); await loadPushStatus(pane); }
    catch (err) { toast(err.message, 'error'); }
    btn.disabled = false;
  });
  pane.querySelector('#txOn')?.addEventListener('change', async e => {
    const box = e.target, want = box.checked; box.disabled = true;
    try { await rpc('rpc_set_transparency', { p_on: want }); invalidate(); toast(want ? 'Transparency alerts are on. Members will see posted transactions.' : 'Transparency alerts are off.', 'success'); }
    catch (err) { box.checked = !want; toast(err.message, 'error'); }
    box.disabled = false;
  });
}

async function loadPushStatus(pane) {
  const el = pane.querySelector('#pushStatus'); if (!el) return;
  try {
    const [st, key] = await Promise.all([rpc('rpc_push_status'), selectAll('org_settings').then(r => r.find(x => x.key === 'push_public_key')?.value || '')]);
    const f = pane.querySelector('#pushForm [name=key]'); if (f && !f.value) f.value = key;
    const when = st.last_sent ? `last sent ${fmtDate(String(st.last_sent).slice(0, 10))}` : 'nothing sent yet';
    el.innerHTML = key
      ? `<b style="color:var(--green-600,#1f7a4d)">Key saved.</b> ${st.devices} device${st.devices === 1 ? '' : 's'} registered (${st.people} ${st.people === 1 ? 'person' : 'people'}), ${st.pending} waiting to send, ${when}.${st.pending > 3 ? ' <b>Notices are piling up: check that the Cron job for push-notify is running.</b>' : ''}`
      : '<b>Not set up yet.</b> Transactions still show in the bell and alert open apps.';
  } catch (err) { el.textContent = err.message; }
}

async function loadMfaCard(pane, user) {
  const box = pane.querySelector('#mfaCard'); if (!box) return;
  try {
    const [rows, org] = await Promise.all([rpc('rpc_staff_mfa_list'), selectAll('org_settings').catch(() => [])]);
    const required = org.find(r => r.key === 'require_staff_mfa')?.value === true;
    const me = rows.find(r => r.user_id === user.id), without = rows.filter(r => !r.enrolled && r.role !== 'auditor');
    box.innerHTML = `<div style="display:flex;justify-content:space-between;gap:1rem;align-items:flex-start">
        <div><h3 style="margin:0">Two-step verification</h3>
        <p class="hint" style="margin:.3rem 0 0">Require administrators and treasurers to use an authenticator app. They can post money and approve loans, so a password alone is not enough protection.</p></div>
        <label class="switch" title="Require two-step verification for administrators and treasurers"><input type="checkbox" id="reqMfa" ${required ? 'checked' : ''}><span></span></label></div>
      ${required ? '' : !me?.enrolled ? alertBox('warn', 'Turn on two-step verification for your own account first (Account menu → Two-step verification), then switch this on.') : without.length ? alertBox('info', `${without.length} administrator${without.length === 1 ? '' : 's'}/treasurer${without.length === 1 ? '' : 's'} still ${without.length === 1 ? 'has' : 'have'} no two-step verification. When you switch this on, ${without.length === 1 ? 'they are' : 'they are each'} asked to set it up the next time they sign in, and cannot use the app until they do.`) : ''}
      <div class="tbl-wrap" style="max-height:none"><table class="rtable"><thead><tr><th>Name</th><th>Role</th><th>Two-step</th></tr></thead><tbody>
        ${rows.map(r => `<tr><td class="lead" data-label="Name"><span class="cell-main">${esc(r.full_name)}</span>${r.user_id === user.id ? ' <span class="badge neutral">You</span>' : ''}</td>
          <td data-label="Role"><span class="badge info">${esc(ROLES[r.role] || r.role)}</span></td>
          <td data-label="Two-step">${r.enrolled ? '<span class="badge ok">On</span>' : r.role === 'auditor' ? '<span class="badge neutral">Not required</span>' : '<span class="badge warn">Not set up</span>'}</td></tr>`).join('')}</tbody></table></div>
      <p class="hint" style="margin:0">Locked out (phone lost)? Another administrator can use “Reset 2-step” in the table above, and the person sets it up again at their next sign-in. If every administrator is locked out, the project owner can switch this rule off in the Supabase SQL editor: <code>update org_settings set value = 'false' where key = 'require_staff_mfa';</code></p>`;
    box.querySelector('#reqMfa')?.addEventListener('change', async e => {
      const sw = e.target, want = sw.checked; sw.disabled = true;
      try { await rpc('rpc_set_require_staff_mfa', { p_on: want }); invalidate(); toast(want ? 'Two-step verification is now required for administrators and treasurers.' : 'Two-step verification is optional again.', 'success'); await loadMfaCard(pane, user); }
      catch (err) { sw.checked = !want; sw.disabled = false; toast(err.message, 'error'); }
    });
  } catch (e) { box.innerHTML = `<h3 style="margin:0">Two-step verification</h3>${/function|schema|0031/i.test(e.message) ? alertBox('warn', 'Run migration <b>0031_require_staff_mfa.sql</b> to use this.') : `<p class="hint">${esc(e.message)}</p>`}`; }
}

async function usersTab({ pane, user, ctx }) {
  const [users, members, pol] = await Promise.all([listUsers(), listMembers({ status: 'active' }), getPolicy()]); const policyThreshold = pol.dualControlThreshold;
  const memberName = new Map((await listMembers()).map(m => [m.id, m.name]));
  const admins = users.filter(u => u.role === 'admin' && u.status === 'active').length;
  const ROLE_INFO = {
    admin: 'Everything: policy (changes need a second administrator to approve), cycles, approvals, users.', treasurer: 'Records collections, prepares and releases loans, manages members, reads reports.',
    auditor: 'Read-only: reports, audit trail and integrity checks.', member: 'Sees only their own savings, loans and statement.',
  };

  pane.innerHTML = `
    <div class="card flush"><div class="card-head"><h3>People with access</h3><div class="spacer"></div><button class="btn primary" id="addUser">${icon('plus', 16)}Add user</button></div>
      <div class="tbl-wrap" style="max-height:none"><table class="rtable"><thead><tr><th>Name</th><th>Username</th><th>Role</th><th>Council office</th><th>Status</th><th></th></tr></thead><tbody>
      ${users.map(u => `<tr><td class="lead" data-label="Name"><span class="cell-main">${esc(u.name)}</span>${u.id === user.id ? ' <span class="badge neutral">You</span>' : ''}${u.memberId && memberName.get(u.memberId) && memberName.get(u.memberId) !== u.name ? `<span class="cell-sub" style="display:block">Member record: ${esc(memberName.get(u.memberId))}</span>` : ''}</td>
        <td data-label="Username"><code>${esc(u.username)}</code></td><td data-label="Role"><span class="badge info">${esc(ROLES[u.role])}</span></td>
        <td data-label="Council office">${['admin', 'treasurer'].includes(u.role) && u.status === 'active' ? `<select class="office-sel" data-office="${u.id}" aria-label="Council office for ${esc(u.name)}"><option value="">None</option>${Object.entries(OFFICES).map(([k, v]) => `<option value="${k}" ${u.office === k ? 'selected' : ''}>${v}</option>`).join('')}</select>` : '<span class="hint">—</span>'}</td>
        <td data-label="Status">${badgeForStatus(u.status)}</td>
        <td class="acts nolabel"><div class="row user-acts">${u.role === 'admin' && u.id !== user.id ? '<span class="hint" title="Administrators cannot reset each other. They can use Account → Change password.">Own password only</span>' : ''}<button class="btn sm icon-only" data-umenu="${u.id}" aria-label="Actions for ${esc(u.name)}">${icon('more', 18)}</button></div></td></tr>`).join('')}</tbody></table></div></div>
    <div class="card"><div class="card-head"><h3>Council offices</h3></div><p class="hint">Assign the Chairman, Record-keeper and Treasurer to their accounts. A loan of ${money(policyThreshold)} or more then needs the signatures of two different officers. One person holds each office. Until at least two offices are filled, the usual rule applies: someone other than the preparer approves.</p></div>
    <div class="card stack" id="mfaCard"><h3 style="margin:0">Two-step verification</h3><div class="hint">Checking…</div></div>
    <div class="card"><div class="card-head"><h3>Remembered devices</h3></div>
      <p class="hint" style="margin-bottom:.7rem">Devices set to “Keep me signed in” stay signed in. Choose how long, counted from the last password sign-in, before they must sign in again. This protects accounts on lost or shared phones.</p>
      <label style="max-width:20rem">Sign out remembered devices after<select id="remDays" ${user.role === 'admin' ? '' : 'disabled'}>${[[0, 'Never (no limit)'], [7, '7 days'], [14, '14 days'], [30, '30 days'], [60, '60 days'], [90, '90 days'], [180, '180 days']].map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></label>
      ${user.role === 'admin' ? '' : '<p class="hint">Only an administrator can change this.</p>'}</div>
    <div class="card"><div class="card-head"><h3>What each role can do</h3></div><div class="grid g4">${Object.keys(ROLES).map(r => `<div class="card tint"><b>${esc(ROLES[r])}</b><p class="hint" style="margin-top:.3rem">${ROLE_INFO[r]}</p></div>`).join('')}</div></div>`;

  const remSel = pane.querySelector('#remDays');
  selectAll('org_settings').then(rows => { const v = Number(rows.find(r => r.key === 'remember_days')?.value) || 0; remSel.value = String([0, 7, 14, 30, 60, 90, 180].includes(v) ? v : 0); if (![0, 7, 14, 30, 60, 90, 180].includes(v)) remSel.insertAdjacentHTML('beforeend', `<option value="${v}" selected>${v} days</option>`); }).catch(() => {});
  remSel.addEventListener('change', async () => {
    try { const d = Number(remSel.value); await rpc('rpc_set_remember_days', { p_days: d }); setRememberLimitDays(d); toast(d ? `Remembered devices will sign out after ${d} days.` : 'Remembered devices will stay signed in.', 'success'); }
    catch (e) { toast(e.message, 'error'); }
  });
  pane.querySelector('#addUser').addEventListener('click', async () => {
    const ok = await modal({
      title: 'Add user', size: 'lg',
      body: `<div class="form-grid"><label>Full name<input name="name" required></label><label>Username<input name="username" required minlength="3" autocapitalize="none"></label>
        <label>Temporary password<input name="pin" type="text" required minlength="10" autocomplete="off"><span class="hint">At least 10 characters. They can change it after signing in.</span></label>
        <label>Role<select name="role" id="roleSel">${Object.entries(ROLES).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('')}</select><span class="hint" id="roleHint">${ROLE_INFO.admin}</span></label>
        <label class="full" id="linkWrap" hidden>Linked member<select name="memberId"><option value="">Choose a member…</option>${members.map(m => `<option value="${m.id}">${esc(m.memberNo)} — ${esc(m.name)}</option>`).join('')}</select></label></div>`,
      onOpen: api => { const sel = api.form.elements.role; const sync = () => { api.root.querySelector('#roleHint').textContent = ROLE_INFO[sel.value]; api.root.querySelector('#linkWrap').hidden = sel.value !== 'member'; }; sel.addEventListener('change', sync); sync(); },
      actions: [{ label: 'Cancel', value: false }, { label: 'Create user', kind: 'primary', onClick: async api => {
        const d = Object.fromEntries(api.data());
        if (d.role === 'member' && !d.memberId) throw new Error('A member login must be linked to a member record.');
        await createUser({ name: d.name, username: d.username, password: d.pin, role: d.role, memberId: d.role === 'member' ? d.memberId : null });
      } }],
    });
    if (ok) { toast('User created.', 'success'); ctx.reload(); }
  });
  pane.querySelectorAll('[data-office]').forEach(sel => sel.addEventListener('change', async () => {
    try { await setOffice(sel.dataset.office, sel.value || null); toast('Council office saved.', 'success'); ctx.reload(); } catch (e) { toast(e.message, 'error'); ctx.reload(); }
  }));
  const resetPin = async u => {
    const ok = await modal({ title: `Reset password for ${u.name}`, size: 'sm', body: `<label>New temporary password<input name="pin" required minlength="10" autocomplete="off"><span class="hint">At least 10 characters.</span></label>`,
      actions: [{ label: 'Cancel', value: false }, { label: 'Reset', kind: 'primary', onClick: async api => { await resetPassword(u.id, api.form.elements.pin.value); } }] });
    if (ok) toast('Password reset. Share it privately.', 'success');
  };
  loadMfaCard(pane, user);
  const resetMfa = async u => {
    if (!await confirmDialog(`${u.name} will be able to sign in with just their password until they set up two-step verification again.`, { title: `Reset two-step verification for ${u.name}?`, confirmLabel: 'Reset', danger: true })) return;
    try { await resetUserMfa(u.id); toast('Two-step verification reset. Ask them to set it up again.', 'success'); } catch (e) { toast(e.message, 'error'); }
  };
  const toggleUser = async u => {
    const next = u.status === 'active' ? 'inactive' : 'active';
    if (next === 'inactive' && u.role === 'admin' && admins <= 1) { toast('You cannot deactivate the only active administrator.', 'error'); return; }
    if (!await confirmDialog(`${next === 'inactive' ? 'Deactivate' : 'Activate'} ${u.name}?`, { danger: next === 'inactive', confirmLabel: next === 'inactive' ? 'Deactivate' : 'Activate' })) return;
    try { await setUserStatus(u.id, next); toast('User updated.', 'success'); ctx.reload(); } catch (e) { toast(e.message, 'error'); }
  };
  pane.querySelectorAll('[data-umenu]').forEach(btn => {
    const u = users.find(x => x.id === btn.dataset.umenu), items = [];
    if (!(u.role === 'admin' && u.id !== user.id)) items.push({ label: 'Reset password', icon: 'key', onClick: () => resetPin(u) });
    if (u.id !== user.id && u.role !== 'admin') items.push({ label: 'Reset two-step verification', icon: 'shield', onClick: () => resetMfa(u) });
    if (u.id !== user.id) { if (items.length) items.push({ divider: true }); items.push({ label: u.status === 'active' ? 'Deactivate user' : 'Activate user', icon: u.status === 'active' ? 'circlex' : 'circlecheck', danger: u.status === 'active', onClick: () => toggleUser(u) }); }
    if (items.length) actionMenu(btn, items); else btn.remove();
  });
}

/* ====================================================================== Records & export */
async function dataTab({ pane, user, ctx }) {
  pane.innerHTML = `
    <div class="card"><div class="card-head"><h3>Where your records live</h3></div>
      <p>Records are stored in your association's Supabase database, with every change written to a permanent, tamper-evident audit trail. Nothing is kept on this device.</p>
      <p class="hint" style="margin-top:.5rem">Turn on Supabase's daily backups (Project → Database → Backups) or schedule a regular export, and keep a copy off-site.</p></div>
    <div class="card"><div class="card-head"><h3>Integrity check</h3></div>
      <p class="hint" style="margin-bottom:.8rem">Re-computes every hash link and balance in the ledger and audit trail and compares the sub-ledgers with the general ledger.</p>
      <div id="vr"></div><button class="btn primary" id="verify">${icon('shield', 16)}Run integrity check</button></div>
    <div class="card stack"><div class="card-head"><h3>Backup</h3><span class="badge ${backupAgeDays() === null || backupAgeDays() > STALE_DAYS ? 'warn' : 'ok'}" id="bkAge">${backupAgeDays() === null ? 'No backup yet on this device' : `Last: ${fmtDate(lastBackup().slice(0, 10))}`}</span></div>
      <p class="hint">A complete, sealed copy of all records. It carries a checksum so you can prove later that it is intact. It contains personal data of members: store it securely and share it only with people who should see it. Back up before closing a cycle and at least monthly.</p>
      <div class="row"><button class="btn primary" id="plain">${icon('download', 16)}Download backup</button></div></div>
    <div class="card stack"><div class="card-head"><h3>Excel workbook (all records)</h3></div>
      <p class="hint">One spreadsheet file with a sheet each for members, savings, loans, loan payments, the Social Fund, expenses, dividends, cycles, the ledger and the audit trail. Easy to read and to keep as a second copy. It cannot be restored into the app, so use the backup above for that. It contains personal data: store it securely.</p>
      <div class="row"><button class="btn primary" id="xlsxBtn">${icon('download', 16)}Download Excel workbook</button></div></div>
    <div class="card stack"><div class="card-head"><h3>Check a backup file</h3></div>
      <p class="hint">Choose a backup you saved earlier. This runs on your device only: nothing is uploaded and nothing in the live records changes.</p>
      <input type="file" id="bkFile" accept=".json,application/json"><div id="bkOut"></div></div>
    <div class="card stack"><div class="card-head"><h3>Spreadsheet exports</h3></div>
      <p class="hint">Plain tables you can open in Excel or Google Sheets.</p>
      <div class="row" style="flex-wrap:wrap;gap:.5rem"><button class="btn" data-csv="members">${icon('download', 16)}Members</button><button class="btn" data-csv="savings">${icon('download', 16)}Savings</button><button class="btn" data-csv="loans">${icon('download', 16)}Loans</button><button class="btn" data-csv="ledger">${icon('download', 16)}Ledger</button></div></div>`;
  pane.querySelector('#verify').addEventListener('click', async e => {
    const btn = e.currentTarget; btn.disabled = true; const old = btn.innerHTML; btn.innerHTML = '<span class="spinner"></span>Checking…';
    try {
      const v = await verifyAll();
      pane.querySelector('#vr').innerHTML = v.ok ? alertBox('ok', `<b>All good.</b> ${v.journal.total} ledger entries and ${v.audit.total} audit events verified.`)
        : alertBox('danger', `<b>Problems found.</b><ul>${[...v.journal.problems, ...v.audit.problems, ...v.other].map(p => `<li>${esc(String(p.seq ?? ''))} ${esc(p.issue)}</li>`).join('')}</ul>`);
    } catch (ex) { toast(ex.message, 'error'); }
    btn.disabled = false; btn.innerHTML = old;
  });
  pane.querySelector('#plain').addEventListener('click', async e => {
    const btn = e.currentTarget;          // read before the first await: currentTarget is null afterwards
    if (!await confirmDialog('Anyone with this file can read all member and financial records.', { title: 'Download backup?', danger: true, confirmLabel: 'Download' })) return;
    btn.disabled = true;
    try {
      const data = {}; for (const st of STORES) data[st] = await all(st);
      const b = await buildBackup(data);
      download(`comsca-backup-${today()}.json`, JSON.stringify(b), 'application/json');
      rpc('rpc_log_backup', { p_kind: 'json', p_detail: b.manifest.counts }).catch(() => {});
      recordBackup(); pane.querySelector('#bkAge').className = 'badge ok'; pane.querySelector('#bkAge').textContent = `Last: ${fmtDate(today())}`;
      toast(`Backup saved: ${Object.values(b.manifest.counts).reduce((a, c) => a + c, 0)} records, checksum ${b.manifest.checksum.slice(0, 8)}…`, 'success');
    } catch (ex) { toast(ex.message, 'error'); }
    btn.disabled = false;
  });
  pane.querySelector('#xlsxBtn').addEventListener('click', async e => {
    const btn = e.currentTarget;
    if (!await confirmDialog('Anyone with this file can read all member and financial records.', { title: 'Download Excel workbook?', danger: true, confirmLabel: 'Download' })) return;
    btn.disabled = true; const old = btn.innerHTML; btn.innerHTML = '<span class="spinner"></span>Preparing…';
    try {
      invalidate();
      const data = {}; for (const st of WORKBOOK_STORES) data[st] = await all(st);
      const sheets = workbookSheets(data, { by: user.name });
      const bytes = buildXlsx(sheets);
      download(`comsca-records-${today()}.xlsx`, new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
      const counts = Object.fromEntries(WORKBOOK_STORES.map(k => [k, data[k].length]));
      await rpc('rpc_log_backup', { p_kind: 'excel', p_detail: counts }).catch(() => {});
      toast(`Workbook saved: ${sheets.length - 1} sheets, ${Object.values(counts).reduce((a, c) => a + c, 0)} records.`, 'success');
    } catch (ex) { toast(ex.message, 'error'); }
    btn.disabled = false; btn.innerHTML = old;
  });
  pane.querySelector('#bkFile').addEventListener('change', async e => {
    const f = e.target.files[0]; if (!f) return; const out = pane.querySelector('#bkOut');
    try {
      const r = await verifyBackup(await f.text());
      out.innerHTML = r.ok ? alertBox('ok', `<b>This backup is intact.</b> Made ${fmtDateTime(r.info.exportedAt)} · ${Object.entries(r.info.counts).map(([k, n]) => `${n} ${k}`).join(', ')}.`)
        : alertBox('danger', `<b>Problem with this file.</b><ul>${r.problems.map(x => `<li>${esc(x)}</li>`).join('')}</ul>`);
    } catch (ex) { out.innerHTML = alertBox('danger', esc(ex.message)); }
  });
  const CSVS = {
    members: async () => toCSV(await all('members'), [['Member No', 'memberNo'], ['Name', 'name'], ['Status', 'status'], ['Joined', 'joinedAt'], ['Contact', 'contact']].map(([label, k]) => ({ label, value: r => r[k] ?? '' }))),
    savings: async () => { const ms = new Map((await all('members')).map(m => [m.id, m])); return toCSV((await all('savings')).filter(r => !r.reversedAt), [
      { label: 'Date', value: r => r.date }, { label: 'Member No', value: r => ms.get(r.memberId)?.memberNo ?? '' }, { label: 'Name', value: r => ms.get(r.memberId)?.name ?? '' },
      { label: 'Type', value: r => r.type }, { label: 'Amount', value: r => pesosPlain(r.amount) }, { label: 'Method', value: r => r.method }, { label: 'Reference', value: r => r.ref || '' }]); },
    loans: async () => { const ms = new Map((await all('members')).map(m => [m.id, m])); return toCSV(await all('loans'), [
      { label: 'Member No', value: r => ms.get(r.memberId)?.memberNo ?? '' }, { label: 'Name', value: r => ms.get(r.memberId)?.name ?? '' }, { label: 'Status', value: r => r.status },
      { label: 'Principal', value: r => pesosPlain(r.principal) }, { label: 'Months', value: r => r.termMonths }, { label: 'Rate %/mo', value: r => r.ratePct },
      { label: 'Requested', value: r => (r.createdAt || '').slice(0, 10) }, { label: 'Released', value: r => (r.disbursedAt || '').slice(0, 10) }, { label: 'Closed', value: r => (r.closedAt || '').slice(0, 10) }]); },
    ledger: async () => toCSV((await all('journal')).flatMap(e => e.lines.map(l => ({ e, l }))), [
      { label: 'Entry #', value: r => r.e.seq }, { label: 'Date', value: r => r.e.date }, { label: 'Memo', value: r => r.e.memo }, { label: 'Account', value: r => r.l.code },
      { label: 'Debit', value: r => pesosPlain(r.l.dr) }, { label: 'Credit', value: r => pesosPlain(r.l.cr) }]),
  };
  pane.querySelectorAll('[data-csv]').forEach(b => b.addEventListener('click', async () => {
    try { download(`comsca-${b.dataset.csv}-${today()}.csv`, await CSVS[b.dataset.csv](), 'text/csv'); } catch (ex) { toast(ex.message, 'error'); }
  }));
}
