/* Audit: integrity verification + searchable, human-readable event trail. */

import {
  esc, money, icon, kpi, pageHeader, emptyState, fmtDateTime, drawer, toCSV, download, paginate, pageSize, pagerHtml,
  bindPager, debounce, alertBox, toast,
} from '../ui.js';
import { all } from '../db.js';
import { verifyAll, today } from '../ledger.js';

const A = { q: '', type: 'all', from: '', to: '', page: 1 };

const LABELS = {
  'system.setup': 'System set up', 'user.create': 'User created', 'user.password_reset': 'Password reset', 'user.password_change': 'Password changed by user', 'user.status': 'User status changed',
  'member.create': 'Member added', 'member.update': 'Member updated', 'member.status': 'Member status changed',
  'savings.contribution': 'Contribution recorded', 'savings.withdrawal': 'Withdrawal recorded', 'savings.reverse': 'Entry reversed',
  'expense.record': 'Expense recorded', 'expense.request': 'Expense awaiting approval', 'expense.approve': 'Expense approved', 'expense.reject': 'Expense rejected', 'expense.reverse': 'Expense reversed',
  'loan.repayment_reverse': 'Loan payment reversed', 'loan.payoff': 'Loan paid off early',
  'loan.request': 'Loan requested', 'loan.approve': 'Loan approved', 'loan.reject': 'Loan rejected',
  'loan.release': 'Loan released', 'loan.repayment': 'Loan payment',
  'settings.remember_days': 'Remembered-device limit changed', 'settings.require_mfa': 'Required two-step verification for officers changed', 'backup.download': 'Backup downloaded', 'receipt.issue': 'Receipt issued', 'cycle.start': 'Cycle opened', 'cycle.update': 'Cycle edited', 'social.contribution': 'Social Fund contribution', 'social.reverse': 'Social Fund entry reversed', 'social.request': 'Social Fund request', 'social.vote': 'Social Fund vote recorded', 'social.pay': 'Social Fund paid out', 'social.shareout': 'Social Fund shared out', 'cycle.close': 'Cycle closed', 'dividend.pay': 'Dividend paid', 'share.update': 'Update shared to group chat',
  'policy.propose': 'Policy change proposed', 'policy.approve': 'Policy change approved', 'policy.reject': 'Policy change rejected',
};
const tone = t => /reject|reverse/.test(t) ? 'danger' : /close|policy|release|approve|status|password/.test(t) ? 'warn' : 'neutral';

export async function renderAudit(mount, ctx) {
  const [rows, members, integrity] = await Promise.all([all('audit'), all('members'), verifyAll()]);
  rows.sort((a, b) => b.seq - a.seq);
  const nameOf = new Map(members.map(m => [m.id, m.name]));
  const types = [...new Set(rows.map(r => r.type))].sort();

  const summarize = r => {
    const d = r.detail || {};
    const parts = [];
    const mid = d.member_id || d.memberId; if (mid && nameOf.get(mid)) parts.push(nameOf.get(mid));
    for (const k of ['amount', 'principal', 'pool', 'net_income']) if (typeof d[k] === 'number') parts.push(`${k === 'principal' ? 'principal' : k === 'pool' ? 'pool' : k === 'net_income' ? 'net income' : ''} ${money(d[k])}`.trim());
    if (r.type === 'settings.require_mfa' && d.on != null) parts.push(d.on ? 'now required' : 'optional again');
    if (r.type === 'settings.remember_days' && d.days != null) parts.push(Number(d.days) ? `${d.days} days` : 'no limit');
    if (r.type === 'backup.download' && d.kind) parts.push(d.kind === 'excel' ? 'Excel workbook' : 'JSON backup');
    if (r.type === 'receipt.issue' && d.no) parts.push(d.no);
    if (r.type === 'share.update' && d.kind) parts.push(`${d.kind} update${d.names ? ' (with names)' : ''}`);
    if (d.username) parts.push(d.username);
    if (d.reason) parts.push(`“${d.reason}”`);
    if (d.status) parts.push(d.status);
    if (d.method) parts.push(d.method);
    return parts.join(' · ') || '—';
  };

  const filtered = () => {
    const q = A.q.trim().toLowerCase();
    return rows.filter(r => {
      if (A.type !== 'all' && r.type !== A.type) return false;
      const day = r.at.slice(0, 10);
      if (A.from && day < A.from) return false;
      if (A.to && day > A.to) return false;
      return !q || `${LABELS[r.type] || r.type} ${r.type} ${r.byName || ''} ${summarize(r)}`.toLowerCase().includes(q);
    });
  };

  mount.innerHTML = `
    ${pageHeader({ title: 'Audit & integrity', subtitle: 'Every posting and system action is chained with a SHA-256 hash. Any tampering breaks the chain.',
      actions: `<button class="btn" id="reverify">${icon('refresh', 16)}Verify again</button>` })}
    ${integrity.ok ? alertBox('ok', '<b>All integrity checks passed.</b> The ledger and audit chains are intact and debits equal credits.')
      : alertBox('danger', `<b>Integrity failure.</b> Do not post further transactions until this is investigated.<ul style="margin:.4rem 0 0 1rem;padding:0">${[...integrity.journal.problems, ...integrity.audit.problems].slice(0, 8).map(p => `<li>Seq ${p.seq}: ${esc(p.issue)}</li>`).join('')}</ul>`)}
    <section class="grid g3">
      ${kpi({ label: 'Ledger hash chain', value: integrity.journal.ok ? 'Valid' : 'Broken', sub: `${integrity.journal.total} entries`, ic: 'database', tone: integrity.journal.ok ? '' : 'danger' })}
      ${kpi({ label: 'Audit hash chain', value: integrity.audit.ok ? 'Valid' : 'Broken', sub: `${integrity.audit.total} events`, ic: 'shield', tone: integrity.audit.ok ? '' : 'danger' })}
      ${kpi({ label: 'Trial balance', value: integrity.trialBalance.balanced ? 'Balanced' : 'Out', sub: `Dr ${money(integrity.trialBalance.dr)} · Cr ${money(integrity.trialBalance.cr)}`, ic: 'file', tone: integrity.trialBalance.balanced ? '' : 'danger' })}
    </section>
    <div class="card flush">
      <div class="card-head"><div class="toolbar" style="flex:1">
        <div class="search">${icon('search', 16)}<input id="aq" type="search" placeholder="Search events, people, amounts" value="${esc(A.q)}" aria-label="Search audit trail"></div>
        <select id="at" aria-label="Event type"><option value="all">All events</option>${types.map(t => `<option value="${esc(t)}">${esc(LABELS[t] || t)}</option>`).join('')}</select>
        <label style="display:flex;flex-direction:row;align-items:center;gap:.4rem">From<input type="date" id="af" value="${esc(A.from)}" style="width:auto"></label>
        <label style="display:flex;flex-direction:row;align-items:center;gap:.4rem">To<input type="date" id="ato" value="${esc(A.to)}" style="width:auto"></label>
        <button class="btn" id="acsv">${icon('download', 16)}CSV</button></div></div>
      <div id="alist"></div>
    </div>`;
  mount.querySelector('#at').value = A.type;

  function paint() {
    const list = filtered(); const p = paginate(list, A.page, pageSize(25)); A.page = p.page;
    const el = mount.querySelector('#alist');
    el.innerHTML = list.length ? `<div class="tbl-wrap" style="max-height:none"><table class="rtable compact">
      <thead><tr><th>When</th><th>Event</th><th>By</th><th>Details</th><th class="hide-m">#</th></tr></thead>
      <tbody>${p.rows.map(r => `<tr class="click" tabindex="0" data-id="${r.id}">
        <td class="lead" data-label="When">${esc(fmtDateTime(r.at))}</td>
        <td data-label="Event"><span class="badge ${tone(r.type)}">${esc(LABELS[r.type] || r.type)}</span></td>
        <td data-label="By">${esc(r.byName || r.by)}</td>
        <td class="full"><span class="hint">${esc(summarize(r))}</span></td><td class="hide-m hint">${r.seq}</td></tr>`).join('')}</tbody></table></div>${pagerHtml(p)}`
      : emptyState('No events match these filters.', { ic: 'search' });
    el.querySelectorAll('tr.click').forEach(tr => {
      const open = () => detail(rows.find(r => r.id === tr.dataset.id));
      tr.addEventListener('click', open);
      tr.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
    });
    bindPager(el, n => { A.page = n; paint(); });
  }
  paint();

  function detail(r) {
    drawer({
      title: LABELS[r.type] || r.type, subtitle: `${esc(fmtDateTime(r.at))} · by ${esc(r.byName || r.by)} · event #${r.seq}`,
      body: `<div class="card"><dl class="kv"><dt>Summary</dt><dd>${esc(summarize(r))}</dd><dt>Event code</dt><dd><code>${esc(r.type)}</code></dd></dl></div>
        <div class="card"><h4 style="margin-bottom:.5rem">Recorded details</h4><pre style="margin:0;white-space:pre-wrap;word-break:break-word;font-family:var(--mono);font-size:.8rem">${esc(JSON.stringify(r.detail, null, 2))}</pre>
        <p class="hint" style="margin-top:.5rem">Amounts are stored in centavos (100 = ₱1.00).</p></div>
        <div class="card"><h4 style="margin-bottom:.5rem">Chain proof</h4><dl class="kv"><dt>Hash</dt><dd><code style="word-break:break-all">${esc(r.hash)}</code></dd><dt>Previous</dt><dd><code style="word-break:break-all">${esc(r.prevHash)}</code></dd></dl></div>`,
    });
  }

  mount.querySelector('#aq').addEventListener('input', debounce(e => { A.q = e.target.value; A.page = 1; paint(); }));
  mount.querySelector('#at').addEventListener('change', e => { A.type = e.target.value; A.page = 1; paint(); });
  mount.querySelector('#af').addEventListener('change', e => { A.from = e.target.value; A.page = 1; paint(); });
  mount.querySelector('#ato').addEventListener('change', e => { A.to = e.target.value; A.page = 1; paint(); });
  mount.querySelector('#reverify').addEventListener('click', async e => {
    e.currentTarget.disabled = true; e.currentTarget.innerHTML = '<span class="spinner"></span>Verifying…';
    await ctx.reload(); toast('Verification complete.', 'success');
  });
  mount.querySelector('#acsv').addEventListener('click', () => download(`audit-${today()}.csv`, toCSV(filtered(), [
    { label: '#', value: r => r.seq }, { label: 'When', value: r => r.at }, { label: 'Event', value: r => r.type },
    { label: 'By', value: r => r.byName || r.by }, { label: 'Summary', value: r => summarize(r) }, { label: 'Hash', value: r => r.hash }]), 'text/csv'));
}
