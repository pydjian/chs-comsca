/* Collections: meeting sheet (bulk cash), single entry (cash/digital), history.
   All posting goes through domain.recordContribution / recordWithdrawal — this file
   never touches the ledger directly. */

import {
  esc, money, icon, pageHeader, tabsHtml, bindTabs, segmented, moneyField, parsePesos, centsToInput, toast, modal,
  confirmDialog, memberPicker, badgeForStatus, emptyState, paginate, pageSize, pagerHtml, bindPager, debounce, fmtDate,
  alertBox, toCSV, download, pesosPlain, kpi, printPage,
} from '../ui.js';
import { receiptBtn, openCheckReceipt } from '../receipt.js';
import { getPolicy, activeCycle, listMembers, listSavings, recordContribution, recordWithdrawal, listSocialContributions, recordSocialContribution } from '../domain.js';
import { today } from '../ledger.js';
import { uid, all } from '../db.js';
import { validateImport, importTemplate, payrollRows } from '../importer.js';
import { can } from '../auth.js';
import { listExpenses, recordExpense, decideExpense, reverseExpense, reverseSavings } from '../domain.js';
import { memberSummaries, blankSummary } from '../queries.js';
import { openShareUpdate } from '../shareupdate.js';

const DRAFT_KEY = 'comsca.sheet.draft.v1';
const MODE_KEY = 'comsca.sheet.mode.v1';
const loadMode = () => { try { return localStorage.getItem(MODE_KEY) === 'amount' ? 'amount' : 'shares'; } catch { return 'shares'; } };
const state = {
  tab: 'sheet',
  sheet: { date: today(), amounts: new Map(), social: new Map(), q: '', loaded: false, mode: loadMode() },
  hist: { q: '', type: 'all', method: 'all', from: '', to: '', page: 1 },
};

function loadDraft() {
  if (state.sheet.loaded) return;
  state.sheet.loaded = true;
  try {
    const d = JSON.parse(sessionStorage.getItem(DRAFT_KEY) || 'null');
    if (d?.amounts) { state.sheet.date = d.date || today(); state.sheet.amounts = new Map(Object.entries(d.amounts)); state.sheet.social = new Map(Object.entries(d.social || {})); }
  } catch { /* storage unavailable — sheet simply starts empty */ }
}
function saveDraft() {
  try {
    const obj = Object.fromEntries([...state.sheet.amounts].filter(([, v]) => v));
    const soc = Object.fromEntries(state.sheet.social);
    if (Object.keys(obj).length || Object.keys(soc).length) sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ date: state.sheet.date, amounts: obj, social: soc }));
    else sessionStorage.removeItem(DRAFT_KEY);
  } catch { /* ignore */ }
}

export async function renderCollections(mount, ctx) {
  loadDraft();
  const user = ctx.user;
  const [policy, cycle, members, allMembers, sums] = await Promise.all([
    getPolicy(), activeCycle(), listMembers({ status: 'active' }), listMembers(), memberSummaries(),
  ]);
  const savings = await listSavings({ cycleId: cycle?.id });
  const social = await listSocialContributions({ cycleId: cycle?.id });
  const expenses = await listExpenses();
  const sum = id => sums.get(id) || blankSummary();
  const memberOf = new Map(allMembers.map(m => [m.id, m]));

  if (ctx.params.get('member')) { state.tab = 'entry'; state.entryMember = ctx.params.get('member'); ctx.params.delete('member'); history.replaceState(null, '', '#/collections'); }
  { const want = ctx.params.get('tab'); if (want && ['sheet', 'entry', 'import', 'expenses', 'history'].includes(want)) { state.tab = want; ctx.params.delete('tab'); } }
  if (!cycle && state.tab !== 'history' && state.tab !== 'expenses') state.tab = 'history';

  const tabs = [
    { id: 'sheet', label: 'Meeting collection', icon: 'users' },
    { id: 'entry', label: 'Single entry', icon: 'plus' },
    ...(can('tx.post') ? [{ id: 'import', label: 'Import & export', icon: 'upload' }] : []),
    { id: 'expenses', label: 'Expenses', icon: 'banknote', count: expenses.filter(x => x.status === 'pending').length || null },
    { id: 'history', label: 'History', icon: 'history', count: savings.length || null },
  ];

  mount.innerHTML = `
    ${pageHeader({ title: 'Collections', subtitle: cycle ? `${esc(cycle.name)} · record what members hand in, one meeting at a time` : 'No active cycle', actions: can('tx.post') ? `<button class="btn" id="shareUpd">${icon('send', 16)}Share update</button><button class="btn" id="chkRcpt">${icon('shield', 16)}Check a receipt</button>` : '' })}
    ${cycle ? '' : alertBox('warn', '<b>No active savings cycle.</b> Contributions can’t be recorded until an administrator opens one. You can still browse history.')}
    ${tabsHtml(cycle ? tabs : tabs.filter(t => t.id === 'history' || t.id === 'expenses'), state.tab)}
    <div id="pane" class="stack"></div>`;
  mount.querySelector('#chkRcpt')?.addEventListener('click', openCheckReceipt);
  mount.querySelector('#shareUpd')?.addEventListener('click', async () => { try { await openShareUpdate('collections'); } catch (e) { toast(e.message, 'error'); } });
  bindTabs(mount, id => { state.tab = id; renderCollections(mount, ctx); });
  const pane = mount.querySelector('#pane');

  const ctxx = { user, policy, cycle, members, memberOf, sum, savings, social, expenses, ctx, mount };
  if (state.tab === 'sheet' && cycle) paintSheet(pane, ctxx);
  else if (state.tab === 'entry' && cycle) paintEntry(pane, ctxx);
  else if (state.tab === 'import' && cycle && can('tx.post')) paintImport(pane, ctxx);
  else if (state.tab === 'expenses') paintExpenses(pane, ctxx);
  else paintHistory(pane, ctxx);
}

/* ====================================================================
   Meeting sheet
   ==================================================================== */

function paintSheet(pane, { user, policy, cycle, members, sum, savings, social, ctx, mount }) {
  const S = state.sheet;
  const recordedOn = () => {
    const set = new Set();
    for (const r of savings) if (r.date === S.date && r.type === 'contribution') set.add(r.memberId);
    return set;
  };
  let already = recordedOn();
  const socialOn = () => new Set(social.filter(r => r.date === S.date).map(r => r.memberId));
  let socAlready = socialOn();
  const socDefault = policy.socialFundAmount > 0 ? centsToInput(policy.socialFundAmount) : '';   // pre-filled for everyone; clear it for absentees
  const sv = policy.shareValue > 0 ? policy.shareValue : 0;
  const byShares = () => sv > 0 && S.mode === 'shares';          // savings typed as a number of shares; the amount is shares × share value
  const maxShares = sv ? +(policy.maxContribution / sv).toFixed(2) : 0;
  const nShares = c => +(c / sv).toFixed(2);
  const sharesText = raw => { const c = raw ? parsePesos(raw) : null; return c == null ? (raw || '') : String(nShares(c)); };
  const shareLabel = n => `${n} share${n === 1 ? '' : 's'}`;
  const unit = [...new Set([policy.minContribution, policy.shareValue])].filter(v => v >= policy.minContribution && v <= policy.maxContribution);

  pane.innerHTML = `
    <div class="card">
      <div class="toolbar sheet-tools">
        <label style="min-width:170px">Meeting date<input type="date" id="sDate" value="${esc(S.date)}" max="${today()}"></label>
        ${sv ? `<div class="field"><span>Enter savings as</span>${segmented('sMode', [{ value: 'shares', label: 'Shares' }, { value: 'amount', label: 'Amount (₱)' }], S.mode)}</div>` : ''}
        <div class="field"><span>Fill all blank rows with</span><div class="chips" id="fillChips">
          ${unit.map(v => `<button type="button" class="chip" data-fill="${v}">${byShares() && v % sv === 0 ? `${shareLabel(v / sv)} · ${money(v)}` : money(v)}</button>`).join('')}
          <button type="button" class="chip" data-clear>Clear all</button>
          ${socDefault ? `<button type="button" class="chip" data-soc-none>No Social Fund today</button><button type="button" class="chip" data-soc-all>Social Fund ${money(policy.socialFundAmount)} for all</button>` : ''}</div></div>
        <div class="search" style="margin-left:auto">${icon('search', 16)}<input type="search" id="sQ" placeholder="Find a member…" value="${esc(S.q)}" aria-label="Find a member"></div>
      </div>
      <p class="hint" style="margin-top:.7rem">${icon('banknote', 14)} Cash only. For GCash, Maya or bank payments use <b>Single entry</b>, which captures the reference number. Leave a row blank if the member did not pay.${byShares() ? ` Type the <b>number of shares</b>; the savings amount (1 share = ${money(sv)}) appears under it. Most a member can buy per meeting: ${shareLabel(maxShares)} (${money(policy.maxContribution)}).` : ''}${socDefault ? ` The Social Fund column starts at ${money(policy.socialFundAmount)} for everyone; clear it for members who were absent.` : ''}</p>
    </div>
    <div class="card flush"><div id="sheetRows"></div></div>
    <div class="sheet-bar" id="bar" role="region" aria-label="Collection total">
      <div class="sb-meta">
        <div><small>Members paying</small><b id="barCount">0</b></div>
        <div><small>Savings</small><b id="barSav">₱0.00</b></div>
        <div><small>Social Fund</small><b id="barSoc">₱0.00</b></div>
      </div>
      <div class="sb-total"><small>Total cash</small><b id="barTotal">₱0.00</b></div>
      <span class="spacer"></span>
      <button class="btn" id="barClear" style="background:#ffffff1f;border-color:#ffffff40;color:#fff">Clear</button>
      <button class="btn gold lg" id="barPost" disabled>Review &amp; post</button>
    </div>`;

  const rowsEl = pane.querySelector('#sheetRows');

  function rowState(m) {
    const raw = S.amounts.get(m.id) || '';
    const dup = already.has(m.id);
    const cents = raw ? parsePesos(raw) : null;
    let error = '';
    if (raw && !dup) {
      if (cents == null || cents <= 0) error = 'Not a valid amount';
      else if (cents < policy.minContribution) error = `Minimum is ${money(policy.minContribution)}`;
      else if (cents > policy.maxContribution) error = byShares() ? `Maximum is ${shareLabel(maxShares)} (${money(policy.maxContribution)})` : `Maximum is ${money(policy.maxContribution)}`;
    }
    const socRaw = S.social.has(m.id) ? S.social.get(m.id) : socDefault;
    const socDup = socAlready.has(m.id);
    const socCents = socRaw ? parsePesos(socRaw) : null;
    const socError = socRaw && !socDup && (socCents == null || socCents <= 0) ? 'Not a valid amount' : '';
    return { raw, dup, cents, error, socRaw, socDup, socCents, socError };
  }

  function paintRows() {
    const q = S.q.trim().toLowerCase();
    const list = members.filter(m => !q || m.name.toLowerCase().includes(q) || m.memberNo.toLowerCase().includes(q));
    rowsEl.innerHTML = list.length ? `<div class="tbl-wrap" style="max-height:none"><table class="rtable">
      <thead><tr><th>Member</th><th class="num hide-m">Savings now</th><th class="hide-m">Last paid</th><th class="num">${byShares() ? 'Shares bought' : 'Savings (₱)'}</th><th class="num">Social Fund (₱)</th></tr></thead>
      <tbody>${list.map(m => {
        const r = rowState(m); const s = sum(m.id);
        return `<tr data-id="${m.id}" class="${r.dup && r.socDup ? 'skipped' : ''}">
          <td class="lead" data-label="Member"><div class="cell-main">${esc(m.name)}</div><div class="cell-sub">${esc(m.memberNo)}</div></td>
          <td class="num hide-m">${money(s.balance)}</td>
          <td class="hide-m">${s.lastDate ? fmtDate(s.lastDate) : '—'}</td>
          <td class="num" data-label="Savings (₱)">${r.dup ? `<span class="badge ok">${icon('check', 12)}Already recorded for this date</span>`
            : byShares() ? `<span class="affix end" style="display:inline-block;width:130px"><input class="amt-in sh-in" inputmode="decimal" autocomplete="off" aria-label="Shares for ${esc(m.name)}" value="${esc(sharesText(r.raw))}" placeholder="0" ${r.error ? 'aria-invalid="true"' : ''}><span>sh</span></span>
            <div class="sh-amt" aria-live="polite">${r.cents > 0 && !r.error ? '= ' + money(r.cents) : ''}</div>
            <div class="err" style="min-height:0;font-size:.74rem" data-err>${esc(r.error)}</div>`
            : `<span class="affix" style="display:inline-block;width:150px"><span>₱</span><input class="amt-in" data-money inputmode="decimal" aria-label="Amount for ${esc(m.name)}" value="${esc(r.raw)}" placeholder="0.00" ${r.error ? 'aria-invalid="true"' : ''}></span>
            <div class="err" style="min-height:0;font-size:.74rem" data-err>${esc(r.error)}</div>`}</td>
          <td class="num" data-label="Social Fund (₱)">${r.socDup ? `<span class="badge ok">${icon('check', 12)}Recorded</span>`
            : `<span class="affix" style="display:inline-block;width:130px"><span>₱</span><input class="soc-in" data-money inputmode="decimal" aria-label="Social Fund for ${esc(m.name)}" value="${esc(r.socRaw)}" placeholder="0.00" ${r.socError ? 'aria-invalid="true"' : ''}></span>
            <div class="err" style="min-height:0;font-size:.74rem">${esc(r.socError)}</div>`}</td></tr>`;
      }).join('')}</tbody></table></div>` : emptyState('No member matches your search.', { ic: 'search' });
    rowsEl.querySelectorAll('input.amt-in').forEach(inp => {
      const id = inp.closest('tr').dataset.id;
      const sh = inp.classList.contains('sh-in');
      // Shares mode keeps the same stored value (pesos) as amount mode: shares × share value, so posting, drafts and checks are unchanged.
      const toRaw = v => { const t = v.trim(); if (!t) return ''; return /^\d+(\.\d{1,2})?$/.test(t) ? centsToInput(Math.round(Number(t) * sv)) : '0'; };
      inp.addEventListener('input', () => {
        S.amounts.set(id, sh ? toRaw(inp.value) : inp.value.trim());
        if (sh) { const c = parsePesos(S.amounts.get(id) || ''); const out = inp.closest('td').querySelector('.sh-amt'); if (out) out.textContent = c > 0 ? '= ' + money(c) : ''; }
        saveDraft(); paintTotals();
      });
      inp.addEventListener('change', () => {
        if (!sh) { const c = parsePesos(inp.value); if (c != null) { S.amounts.set(id, centsToInput(c)); inp.value = centsToInput(c); } }
        paintRows(); paintTotals();
      });
      // Enter moves to the next row — fast data entry at the meeting.
      inp.addEventListener('keydown', e => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        const all = [...rowsEl.querySelectorAll('input.amt-in')]; const i = all.indexOf(inp);
        inp.blur(); setTimeout(() => rowsEl.querySelectorAll('input.amt-in')[i + 1]?.focus(), 0);
      });
    });
    rowsEl.querySelectorAll('input.soc-in').forEach(inp => {
      const id = inp.closest('tr').dataset.id;
      inp.addEventListener('input', () => { S.social.set(id, inp.value.trim()); saveDraft(); paintTotals(); });
      inp.addEventListener('change', () => {
        const c = parsePesos(inp.value);
        if (c != null) { S.social.set(id, centsToInput(c)); inp.value = centsToInput(c); } else if (!inp.value.trim()) S.social.set(id, '');
        paintRows(); paintTotals();
      });
    });
  }

  function totals() {
    let n = 0, bad = 0, sav = 0, soc = 0;
    for (const m of members) {
      const r = rowState(m); let any = false, badRow = false;
      if (r.raw && !r.dup) { if (r.error) badRow = true; else { sav += r.cents; any = true; } }
      if (r.socRaw && !r.socDup) { if (r.socError) badRow = true; else { soc += r.socCents; any = true; } }
      if (badRow) bad++; else if (any) n++;
    }
    return { n, total: sav + soc, bad, sav, soc };
  }
  function paintTotals() {
    const t = totals();
    pane.querySelector('#barCount').textContent = t.n;
    pane.querySelector('#barTotal').textContent = money(t.total);
    pane.querySelector('#barSav').textContent = money(t.sav);
    pane.querySelector('#barSoc').textContent = money(t.soc);
    const btn = pane.querySelector('#barPost');
    btn.disabled = t.n === 0 || t.bad > 0;
    btn.innerHTML = t.bad ? `Fix ${t.bad} row${t.bad > 1 ? 's' : ''} first` : 'Review &amp; post';
  }
  paintRows(); paintTotals();

  pane.querySelector('#sDate').addEventListener('change', e => {
    if (!e.target.value) return;
    S.date = e.target.value; already = recordedOn(); socAlready = socialOn(); saveDraft(); paintRows(); paintTotals();
  });
  pane.querySelectorAll('input[name=sMode]').forEach(r => r.addEventListener('change', () => {
    S.mode = r.value; try { localStorage.setItem(MODE_KEY, S.mode); } catch { /* optional */ }
    paintSheet(pane, { user, policy, cycle, members, sum, savings, social, ctx, mount });
  }));
  pane.querySelector('#sQ').addEventListener('input', debounce(e => { S.q = e.target.value; paintRows(); }));
  pane.querySelectorAll('[data-fill]').forEach(b => b.addEventListener('click', () => {
    for (const m of members) if (!already.has(m.id) && !S.amounts.get(m.id)) S.amounts.set(m.id, centsToInput(Number(b.dataset.fill)));
    saveDraft(); paintRows(); paintTotals();
  }));
  const clearAll = async () => {
    if (!S.amounts.size && !S.social.size) return;
    if (!await confirmDialog('Clear every amount you have typed on this sheet? Nothing has been posted yet.', { confirmLabel: 'Clear sheet', danger: true })) return;
    S.amounts.clear(); S.social.clear(); saveDraft(); paintRows(); paintTotals();
  };
  pane.querySelector('[data-soc-none]')?.addEventListener('click', () => { for (const m of members) S.social.set(m.id, ''); saveDraft(); paintRows(); paintTotals(); });
  pane.querySelector('[data-soc-all]')?.addEventListener('click', () => { S.social.clear(); saveDraft(); paintRows(); paintTotals(); });
  pane.querySelector('[data-clear]').addEventListener('click', clearAll);
  pane.querySelector('#barClear').addEventListener('click', clearAll);

  pane.querySelector('#barPost').addEventListener('click', async () => {
    const hasSav = x => x.r.raw && !x.r.dup && !x.r.error, hasSoc = x => x.r.socRaw && !x.r.socDup && !x.r.socError;
    const queue = members.map(m => ({ m, r: rowState(m) })).filter(x => hasSav(x) || hasSoc(x));
    const savTotal = queue.reduce((s, x) => s + (hasSav(x) ? x.r.cents : 0), 0), socTotal = queue.reduce((s, x) => s + (hasSoc(x) ? x.r.socCents : 0), 0);
    const total = savTotal + socTotal;
    const ok = await modal({
      title: 'Post this collection?', size: 'sm',
      subtitle: `${queue.length} member${queue.length > 1 ? 's' : ''} · dated ${fmtDate(S.date)}`,
      body: `<div class="receipt"><div class="hint">Cash to be in the box</div><div class="big">${money(total)}</div>
          <div class="hint">Savings ${money(savTotal)} · Social Fund ${money(socTotal)} (kept separate, not lendable)</div></div>
        ${alertBox('warn', 'Posted transactions can’t be deleted. Count the cash first; if a mistake is found later it has to be corrected with a reversing entry.')}`,
      actions: [{ label: 'Go back', value: false }, { label: `Post for ${queue.length} member${queue.length > 1 ? 's' : ''}`, kind: 'primary', value: true }],
    });
    if (!ok) return;
    await postBatch(queue);
  });

  async function postBatch(queue) {
    const btn = pane.querySelector('#barPost'); btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>Posting…';
    const results = { ok: [], fail: [] };
    const runId = uid();            // each member's row gets a stable key, so a retry after a dropped connection can never double-post
    for (const [i, { m, r }] of queue.entries()) {
      btn.innerHTML = `<span class="spinner"></span>Posting ${i + 1} of ${queue.length}…`;
      let sav = 0, soc = 0;
      if (r.raw && !r.dup && !r.error) {
        try { await recordContribution({ memberId: m.id, amount: r.cents, method: 'cash', date: S.date, note: 'Meeting collection', key: `${runId}:${m.id}` }); sav = r.cents; S.amounts.delete(m.id); }
        catch (e) { results.fail.push({ m, cents: r.cents, msg: 'Savings: ' + e.message }); }
      }
      if (r.socRaw && !r.socDup && !r.socError) {
        try { await recordSocialContribution({ memberId: m.id, amount: r.socCents, method: 'cash', date: S.date, note: 'Meeting collection', key: `${runId}:s:${m.id}` }); soc = r.socCents; S.social.delete(m.id); }
        catch (e) { results.fail.push({ m, cents: r.socCents, msg: 'Social Fund: ' + e.message }); }
      }
      if (sav || soc) results.ok.push({ m, cents: sav + soc });
    }
    saveDraft();
    const posted = results.ok.reduce((s, x) => s + x.cents, 0);
    await ctx.refreshShell();
    const after = await modal({
      title: results.fail.length ? 'Collection partly posted' : 'Collection posted', size: 'lg',
      subtitle: `${results.ok.length} of ${queue.length} contribution${queue.length > 1 ? 's' : ''} recorded for ${fmtDate(S.date)}`,
      body: `
        ${results.fail.length ? alertBox('danger', `<b>${results.fail.length} did not post</b> and are still on the sheet so you can fix and retry:<ul style="margin:.4rem 0 0 1rem;padding:0">${results.fail.map(f => `<li>${esc(f.m.name)} — ${esc(f.msg)}</li>`).join('')}</ul>`) : alertBox('ok', 'Every contribution was recorded and balanced in the ledger.')}
        <div class="grid g3">${kpi({ label: 'Posted', value: money(posted), size: 'sm', ic: 'circlecheck' })}${kpi({ label: 'Members', value: String(results.ok.length), size: 'sm', ic: 'users' })}
          <div class="kpi sm"><div class="label">Cash count check</div><label style="margin-top:.35rem"><span class="sr-only">Cash counted</span><span class="affix"><span>₱</span><input id="counted" data-money inputmode="decimal" placeholder="Counted cash"></span></label></div></div>
        <div id="variance" class="hint" data-expected="${posted}">Enter the cash you counted to check it against ${money(posted)}. (Display aid only — nothing is posted.)</div>`,
      onOpen: api => api.root.querySelector('#counted').addEventListener('input', e => {
        const c = parsePesos(e.target.value); const out = api.root.querySelector('#variance');
        if (c == null) { out.textContent = `Enter the cash you counted to check it against ${money(posted)}.`; return; }
        const v = c - posted;
        out.innerHTML = v === 0 ? '<span class="badge ok">Matches exactly</span>' : `<span class="badge danger">${v > 0 ? 'Over' : 'Short'} by ${money(Math.abs(v))}</span> Recount before leaving the meeting.`;
      }),
      actions: [...(results.ok.length ? [{ label: 'Share to group chat…', value: 'share' }] : []), { label: 'Done', kind: 'primary' }],
    });
    renderCollections(mount, ctx);
    if (after === 'share') { try { await openShareUpdate('collections', { date: S.date }); } catch (e) { toast(e.message, 'error'); } }
  }
}

/* ====================================================================
   Import & export: spreadsheet import, payroll deduction list
   ==================================================================== */

const IMP_BADGE = { ok: ['ok', 'Ready'], dup: ['warn', 'Skipped'], error: ['danger', 'Fix'] };

function paintImport(pane, { policy, cycle, members, savings, ctx, mount }) {
  const month = today().slice(0, 7);
  let result = null;
  pane.innerHTML = `
    <div class="card stack">
      <div class="card-head"><h3>Import contributions from a spreadsheet</h3></div>
      <p class="hint">Paste rows or choose a CSV file with these columns: <code>member_no, amount, date, method, reference, social_fund</code>. Only <b>member_no</b> and <b>amount</b> are required. Leave <b>method</b> empty for cash; use ${esc((policy.digitalMethods || []).join(', '))} for digital. Nothing is saved until you review the preview and post it.</p>
      <div class="grid g2">
        <label>Default date<input type="date" id="impDate" value="${today()}" max="${today()}"><span class="hint">Used for rows without a date.</span></label>
        <label>CSV file<input type="file" id="impFile" accept=".csv,.tsv,.txt,text/csv"></label>
      </div>
      <label>Or paste rows<textarea id="impText" rows="5" spellcheck="false" placeholder="M-001,500.00,2026-12-03,cash&#10;M-002,1000.00,2026-12-03,GCash,GC123456"></textarea></label>
      <div class="row"><button class="btn primary" id="impPreview">${icon('eye', 16)}Preview</button><button class="btn" id="impTpl">${icon('download', 16)}Download template</button></div>
      <div id="impOut"></div>
    </div>
    <div class="card stack">
      <div class="card-head"><h3>Payroll deduction list</h3></div>
      <p class="hint">A per-member list for the disbursing officer: each active member’s usual contribution (their last one, or the minimum), the Social Fund amount, and any loan instalments due up to the end of the month, including overdue ones.</p>
      <div class="row"><label style="max-width:200px">Month<input type="month" id="pyMonth" value="${month}"></label><div class="spacer"></div>
        <button class="btn primary" id="pyDl">${icon('download', 16)}Download CSV</button></div>
      <div id="pyOut"></div>
    </div>`;
  const $ = sel => pane.querySelector(sel);

  /* ----- import ----- */
  const readFile = f => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = () => rej(new Error('Could not read that file.')); r.readAsText(f); });
  $('#impFile').addEventListener('change', async e => { const f = e.target.files[0]; if (f) { try { $('#impText').value = await readFile(f); preview(); } catch (err) { toast(err.message, 'error'); } } });
  $('#impTpl').addEventListener('click', () => download('contributions-template.csv', importTemplate(), 'text/csv'));
  $('#impPreview').addEventListener('click', preview);

  function preview() {
    const text = $('#impText').value;
    if (!text.trim()) { $('#impOut').innerHTML = alertBox('warn', 'Paste some rows or choose a file first.'); return; }
    result = validateImport(text, { members, savings, policy, today: today(), defaultDate: $('#impDate').value || today() });
    const rows = result.rows, ok = rows.filter(r => r.status === 'ok'), dup = rows.filter(r => r.status === 'dup'), bad = rows.filter(r => r.status === 'error');
    const total = ok.reduce((s, r) => s + r.cents + r.socCents, 0);
    if (!rows.length) { $('#impOut').innerHTML = alertBox('warn', 'No data rows found.'); return; }
    $('#impOut').innerHTML = `
      <div class="row" style="gap:.5rem;flex-wrap:wrap"><span class="badge ok">${ok.length} ready · ${money(total)}</span>${dup.length ? `<span class="badge warn">${dup.length} skipped</span>` : ''}${bad.length ? `<span class="badge danger">${bad.length} to fix</span>` : ''}</div>
      ${bad.length ? alertBox('warn', 'Rows marked <b>Fix</b> are left out. You can correct them in the box above and preview again, or post the ready rows now.') : ''}
      <div class="tbl-wrap"><table><thead><tr><th>#</th><th>Member</th><th class="num">Savings</th><th class="num">Social</th><th>Date</th><th>Method</th><th>Result</th></tr></thead><tbody>
        ${rows.map(r => `<tr><td>${r.line}</td><td>${r.member ? `${esc(r.member.name)} <span class="hint">${esc(r.member.memberNo)}</span>` : esc(r.memberNo || '—')}</td>
          <td class="num">${r.cents ? money(r.cents) : '—'}</td><td class="num">${r.socCents ? money(r.socCents) : '—'}</td><td>${r.date ? fmtDate(r.date) : '—'}</td>
          <td>${esc(r.method === 'digital' ? (r.channel || 'Digital') : r.method === 'cash' ? 'Cash' : '—')}</td>
          <td><span class="badge ${IMP_BADGE[r.status][0]}">${IMP_BADGE[r.status][1]}</span>${r.msg ? ` <span class="hint">${esc(r.msg)}</span>` : ''}</td></tr>`).join('')}</tbody></table></div>
      <div class="row" style="justify-content:flex-end"><button class="btn primary" id="impPost" ${ok.length ? '' : 'disabled'}>${icon('check', 16)}Post ${ok.length} ready row${ok.length === 1 ? '' : 's'}</button></div>`;
    $('#impPost')?.addEventListener('click', () => post(ok));
  }

  async function post(ok) {
    const total = ok.reduce((s, r) => s + r.cents + r.socCents, 0);
    if (!await confirmDialog(`Post ${ok.length} row${ok.length === 1 ? '' : 's'} totalling ${money(total)}?`, { title: 'Post imported collections', confirmLabel: 'Post', detail: 'Each row becomes a normal ledger entry in the audit trail. You can reverse a mistaken one from History.' })) return;
    const btn = $('#impPost'); btn.disabled = true;
    const runId = uid(), done = [], failed = [];
    for (const [i, r] of ok.entries()) {
      btn.innerHTML = `<span class="spinner"></span>Posting ${i + 1} of ${ok.length}…`;
      const base = { memberId: r.member.id, method: r.method, channel: r.channel, ref: r.ref, date: r.date, note: r.note };
      let sav = 0, soc = 0;
      try { if (r.cents) { await recordContribution({ ...base, amount: r.cents, key: `${runId}:${r.line}` }); sav = r.cents; } }
      catch (e) { failed.push(`Line ${r.line} (${r.member.name}) savings: ${e.message}`); }
      try { if (r.socCents) { await recordSocialContribution({ ...base, amount: r.socCents, key: `${runId}:s:${r.line}` }); soc = r.socCents; } }
      catch (e) { failed.push(`Line ${r.line} (${r.member.name}) Social Fund: ${e.message}`); }
      if (sav || soc) done.push(r);
    }
    await ctx.refreshShell();
    await modal({ title: failed.length ? 'Import partly posted' : 'Import posted', size: 'sm',
      subtitle: `${done.length} of ${ok.length} row${ok.length === 1 ? '' : 's'} recorded`,
      body: failed.length ? alertBox('danger', `<b>${failed.length} problem${failed.length === 1 ? '' : 's'}:</b><ul style="margin:.4rem 0 0 1rem;padding:0">${failed.map(f => `<li>${esc(f)}</li>`).join('')}</ul>`) : alertBox('ok', 'Everything was recorded and balanced in the ledger.'),
      actions: [{ label: 'Done', kind: 'primary' }] });
    renderCollections(mount, ctx);
  }

  /* ----- payroll deduction list ----- */
  let loansCache = null;
  async function payroll() {
    loansCache ||= await all('loans');
    return payrollRows({ members, savings: await listSavings({}), loans: loansCache, policy, month: $('#pyMonth').value || month });
  }
  async function paintPay() {
    const rows = await payroll(); const t = k => rows.reduce((s, r) => s + r[k], 0);
    $('#pyOut').innerHTML = rows.length ? `<dl class="kv"><dt>Members</dt><dd>${rows.length}</dd><dt>Savings</dt><dd>${money(t('savings'))}</dd><dt>Social Fund</dt><dd>${money(t('social'))}</dd><dt>Loan instalments</dt><dd>${money(t('loan'))}</dd><dt class="total">Total to deduct</dt><dd class="total">${money(t('total'))}</dd></dl>` : '<p class="hint">No active members.</p>';
  }
  $('#pyMonth').addEventListener('change', paintPay);
  $('#pyDl').addEventListener('click', async () => {
    const rows = await payroll(); const t = k => rows.reduce((s, r) => s + r[k], 0);
    const body = [...rows, { memberNo: '', name: 'TOTAL', savings: t('savings'), social: t('social'), loan: t('loan'), total: t('total') }];
    download(`deductions-${$('#pyMonth').value || month}.csv`, toCSV(body, [
      { label: 'Member No', value: r => r.memberNo }, { label: 'Name', value: r => r.name }, { label: 'Savings', value: r => pesosPlain(r.savings) },
      { label: 'Social Fund', value: r => pesosPlain(r.social) }, { label: 'Loan instalments', value: r => pesosPlain(r.loan) }, { label: 'Total', value: r => pesosPlain(r.total) },
    ]), 'text/csv');
  });
  paintPay();
}

/* ====================================================================
   Single entry
   ==================================================================== */

function paintEntry(pane, { user, policy, cycle, members, sum, savings, ctx, mount }) {
  const presetMember = state.entryMember; state.entryMember = null;
  const chips = [...new Set([policy.minContribution, policy.shareValue, policy.shareValue * 2, policy.shareValue * 5])]
    .filter(v => v >= policy.minContribution && v <= policy.maxContribution);

  pane.innerHTML = `
    <div class="split">
      <form class="card stack" id="entryForm" novalidate>
        <div id="mp"></div>
        <div class="form-grid">
          <div class="field"><span>Transaction</span>${segmented('type', [{ value: 'contribution', label: 'Contribution', icon: 'arrowin' }, { value: 'withdrawal', label: 'Withdrawal', icon: 'arrowout' }], 'contribution', 'block')}</div>
          <div class="field"><span>Paid by</span>${segmented('method', [{ value: 'cash', label: 'Cash', icon: 'banknote' }, { value: 'digital', label: 'Digital', icon: 'wifi' }], 'cash', 'block')}</div>
        </div>
        <div>${moneyField({ name: 'amount', label: 'Amount' })}
          <div class="chips" style="margin-top:.5rem" id="amtChips">${chips.map(v => `<button type="button" class="chip" data-amt="${v}">${money(v)}</button>`).join('')}</div></div>
        <div class="form-grid" id="digitalFields" hidden>
          <label>Channel<select name="channel">${policy.digitalMethods.map(m => `<option>${esc(m)}</option>`).join('')}</select></label>
          <label>Reference no.<input name="ref" autocomplete="off" placeholder="From the payment receipt"><span class="hint">${policy.requireDigitalReference ? 'Required for digital payments.' : 'Optional.'}</span></label>
        </div>
        <div class="form-grid">
          <label>Date<input name="date" type="date" value="${today()}" max="${today()}" required></label>
          <label>Note <span class="hint" style="display:inline">(optional)</span><input name="note" autocomplete="off"></label>
        </div>
        <p class="err" id="entryErr" role="alert"></p>
        <div class="form-actions" style="margin-top:0"><button class="btn primary lg" type="submit" id="entrySubmit">Record contribution</button></div>
      </form>
      <aside class="card tint stack-sm" id="summary" aria-live="polite"></aside>
    </div>`;

  const form = pane.querySelector('#entryForm');
  const err = pane.querySelector('#entryErr');
  const picker = memberPicker(pane.querySelector('#mp'), { members, value: presetMember && members.some(m => m.id === presetMember) ? presetMember : '', meta: m => money(sum(m.id).balance), onChange: paintSummary });

  const val = n => form.elements[n]?.value;
  const type = () => form.elements.type.value;
  const method = () => form.elements.method.value;

  function paintSummary() {
    const m = picker.member; const cents = parsePesos(val('amount')) || 0;
    const s = m ? sum(m.id) : null; const w = type() === 'withdrawal';
    const after = s ? s.balance + (w ? -cents : cents) : 0;
    pane.querySelector('#summary').innerHTML = `<h3>Summary</h3>` + (m ? `
      <dl class="kv"><dt>Member</dt><dd>${esc(m.name)}</dd><dt>Savings now</dt><dd>${money(s.balance)}</dd>
      <dt>${w ? 'Withdrawal' : 'Contribution'}</dt><dd class="${w ? 'neg' : 'pos'}">${w ? '−' : '+'}${money(cents)}</dd>
      <dt class="total">Savings after</dt><dd class="total ${after < 0 ? 'neg' : ''}">${money(after)}</dd></dl>
      ${w && after < 0 ? alertBox('danger', 'Not enough savings for this withdrawal.') : ''}
      ${s.outstanding && w ? alertBox('warn', `${esc(m.name)} owes ${money(s.outstanding)} in loans. Consider that before paying out savings.`) : ''}`
      : '<p class="hint">Choose a member to see their balance and the effect of this entry.</p>') +
      `<hr class="divider"><p class="hint">Contribution limits: ${money(policy.minContribution)} – ${money(policy.maxContribution)}${policy.shareValue ? ` · 1 share = ${money(policy.shareValue)}` : ''}</p>`;
  }
  function paintMode() {
    const w = type() === 'withdrawal';
    pane.querySelector('#digitalFields').hidden = method() !== 'digital';
    pane.querySelector('#amtChips').hidden = w;
    pane.querySelector('#entrySubmit').textContent = w ? 'Record withdrawal' : 'Record contribution';
    pane.querySelector('#entrySubmit').className = 'btn lg ' + (w ? 'gold' : 'primary');
    paintSummary();
  }
  form.addEventListener('input', paintMode);
  form.addEventListener('change', paintMode);
  pane.querySelectorAll('[data-amt]').forEach(b => b.addEventListener('click', () => { form.elements.amount.value = centsToInput(Number(b.dataset.amt)); paintMode(); form.elements.amount.focus(); }));
  paintMode();

  const entryKey = uid();
  form.addEventListener('submit', async e => {
    e.preventDefault(); err.textContent = '';
    const m = picker.member; const cents = parsePesos(val('amount'));
    if (!m) { err.textContent = 'Choose a member first.'; return; }
    if (!cents) { err.textContent = 'Enter a valid amount, e.g. 100.00.'; form.elements.amount.focus(); return; }
    if (!val('date')) { err.textContent = 'Choose the date.'; return; }
    if (method() === 'digital' && policy.requireDigitalReference && !String(val('ref')).trim()) { err.textContent = 'Digital payments need a reference number.'; form.elements.ref.focus(); return; }

    const payload = { memberId: m.id, amount: cents, method: method(), channel: method() === 'digital' ? val('channel') : null, ref: val('ref'), date: val('date'), note: val('note') };
    const dup = savings.find(r => r.memberId === m.id && r.date === payload.date && r.type === type() && r.amount === cents);
    if (dup && !await confirmDialog(`A ${money(cents)} ${type()} for ${m.name} on ${fmtDate(payload.date)} is already recorded. Record it again?`, { title: 'Possible duplicate', confirmLabel: 'Record again', danger: true })) return;

    const btn = pane.querySelector('#entrySubmit'); btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>Posting…';
    try {
      payload.key = entryKey;       // same key on every retry of this form → the database posts it at most once
      const id = type() === 'withdrawal' ? await recordWithdrawal(payload) : await recordContribution(payload);
      const doc = { id, type: type(), amount: cents, date: payload.date, method: payload.method, channel: payload.channel, ref: payload.ref };
      await ctx.refreshShell();
      showReceipt(pane, { doc, member: m, before: sum(m.id).balance, onAgain: () => renderCollections(mount, ctx) });
    } catch (ex) { err.textContent = ex.message; btn.disabled = false; paintMode(); }
  });
}

function showReceipt(pane, { doc, member, before, onAgain }) {
  const w = doc.type === 'withdrawal';
  pane.innerHTML = `
    <div class="card stack" style="max-width:560px;margin:0 auto;width:100%">
      ${alertBox('ok', `<b>${w ? 'Withdrawal' : 'Contribution'} recorded.</b> The ledger entry is balanced and in the audit trail.`)}
      <div class="receipt"><div class="hint">${w ? 'Paid out to' : 'Received from'} ${esc(member.name)} (${esc(member.memberNo)})</div>
        <div class="big">${money(doc.amount)}</div>
        <dl class="kv" style="margin-top:.8rem"><dt>Date</dt><dd>${fmtDate(doc.date)}</dd>
          <dt>Method</dt><dd>${doc.method === 'cash' ? 'Cash' : esc(doc.channel || 'Digital')}${doc.ref ? ' · ' + esc(doc.ref) : ''}</dd>
          <dt>Savings before</dt><dd>${money(before)}</dd><dt class="total">Savings after</dt><dd class="total">${money(before + (w ? -doc.amount : doc.amount))}</dd>
</dl></div>
      <div class="row" style="justify-content:flex-end">${receiptBtn(doc.type, doc.id, 'Acknowledgement receipt')}<button class="btn primary" id="rcAgain">Record another</button></div>
    </div>`;
  pane.querySelector('#rcAgain').addEventListener('click', onAgain);
}

/* ====================================================================
   Expenses
   ==================================================================== */

const EXP_BADGE = { pending: ['warn', 'Awaiting approval'], posted: ['ok', 'Posted'], rejected: ['danger', 'Rejected'], reversed: ['neutral', 'Reversed'] };

function paintExpenses(pane, { user, policy, cycle, expenses, ctx, mount }) {
  const canPost = can('tx.post');
  const entryKey = uid();
  pane.innerHTML = `
    ${cycle && canPost ? `<div class="card"><div class="card-head"><h3>Record an expense</h3></div>
      <form id="xf" class="form-grid">
        ${moneyField({ name: 'amount', label: 'Amount', value: null })}
        <label>Paid from<select name="method"><option value="cash">Cash on hand</option><option value="digital">Digital wallet / bank</option></select></label>
        <label>Date<input name="date" type="date" value="${today()}" max="${today()}" required></label>
        <label class="full">What was it for?<input name="memo" required minlength="3" autocomplete="off" placeholder="e.g. Printing of receipts"></label>
        <p class="hint full">Expenses of ${money(policy.dualControlThreshold)} or more need <b>a different officer</b> to approve before they are posted.</p>
        <div class="full"><button class="btn primary" type="submit">Record expense</button> <span class="err" id="xe" role="alert"></span></div>
      </form></div>` : ''}
    <div class="card flush"><div class="card-head"><h3>Expenses</h3></div>
      ${expenses.length ? `<div class="tbl-wrap" style="max-height:none"><table class="rtable"><thead><tr><th>Date</th><th>For</th><th>Status</th><th class="num">Amount</th><th><span class="sr-only">Actions</span></th></tr></thead><tbody>
        ${expenses.map(x => { const [tone, label] = EXP_BADGE[x.status] || ['neutral', x.status]; return `<tr>
          <td class="lead" data-label="Date">${fmtDate(x.date)}</td>
          <td data-label="For"><span class="cell-main">${esc(x.memo)}</span><span class="cell-sub" style="display:block">${esc(x.method === 'cash' ? 'Cash' : 'Digital')}${x.decisionNote ? ' · ' + esc(x.decisionNote) : ''}${x.reversalReason ? ' · ' + esc(x.reversalReason) : ''}</span></td>
          <td data-label="Status"><span class="badge ${tone}">${label}</span></td>
          <td class="num" data-label="Amount">${money(x.amount)}</td>
          <td>${x.status === 'pending' && canPost ? (x.requestedBy === user.id ? '<span class="hint">Needs another officer</span>' : `<button class="btn sm" data-xrej="${x.id}">Reject</button> <button class="btn sm primary" data-xapp="${x.id}">Approve</button>`) : ''}
              ${x.status === 'posted' && canPost && cycle && x.cycleId === cycle.id ? `<button class="btn sm" data-xrev="${x.id}">Reverse</button>` : ''}</td></tr>`; }).join('')}
      </tbody></table></div>` : emptyState('No expenses recorded yet.', { title: 'Nothing to show', ic: 'history' })}</div>
    <p class="hint">Posted expenses can’t be edited or deleted. A mistake is corrected with a reversal.</p>`;
  const again = () => renderCollections(mount, ctx);
  pane.querySelector('#xf')?.addEventListener('submit', async e => {
    e.preventDefault(); const f = e.target.elements; const err = pane.querySelector('#xe'); err.textContent = '';
    const cents = parsePesos(f.amount.value); if (!cents) { err.textContent = 'Enter the amount, e.g. 250.00.'; return; }
    const btn = e.target.querySelector('button[type=submit]'); btn.disabled = true;
    try {
      const id = await recordExpense({ amount: cents, method: f.method.value, memo: f.memo.value.trim(), date: f.date.value, key: entryKey });
      const x = (await listExpenses()).find(r => r.id === id);
      toast(x?.status === 'pending' ? 'Sent for approval by another officer.' : 'Expense recorded.', 'success'); again();
    } catch (ex) { err.textContent = ex.message; btn.disabled = false; }
  });
  pane.querySelectorAll('[data-xapp]').forEach(b => b.addEventListener('click', async () => {
    b.disabled = true; try { await decideExpense(b.dataset.xapp, true); toast('Expense approved and posted.', 'success'); again(); } catch (ex) { toast(ex.message, 'error'); b.disabled = false; }
  }));
  const askReason = async (title, label, run) => { let done = false;
    await modal({ title, size: 'sm', body: `<label>${label}<input name="why" required autocomplete="off"></label>`,
      actions: [{ label: 'Cancel', value: false }, { label: title, kind: 'danger', onClick: async api => { await run(api.form.elements.why.value.trim()); done = true; } }] });
    return done; };
  pane.querySelectorAll('[data-xrej]').forEach(b => b.addEventListener('click', async () => { if (await askReason('Reject expense', 'Reason', r => decideExpense(b.dataset.xrej, false, r))) { toast('Expense rejected.'); again(); } }));
  pane.querySelectorAll('[data-xrev]').forEach(b => b.addEventListener('click', async () => { if (await askReason('Reverse expense', 'Reason (at least 5 characters)', r => reverseExpense(b.dataset.xrev, r))) { toast('Expense reversed.', 'success'); again(); } }));
}

/* ====================================================================
   History
   ==================================================================== */

function paintHistory(pane, { savings, memberOf, cycle, ctx, mount }) {
  const H = state.hist;
  pane.innerHTML = `
    <div class="card flush">
      <div class="card-head"><div class="toolbar" style="flex:1">
        <div class="search">${icon('search', 16)}<input id="hq" type="search" placeholder="Search member, reference or note" value="${esc(H.q)}" aria-label="Search history"></div>
        <select id="ht" aria-label="Type"><option value="all">All types</option><option value="contribution">Contributions</option><option value="withdrawal">Withdrawals</option></select>
        <select id="hm" aria-label="Method"><option value="all">All methods</option><option value="cash">Cash</option><option value="digital">Digital</option></select>
        <label style="display:flex;flex-direction:row;align-items:center;gap:.4rem">From<input type="date" id="hf" value="${esc(H.from)}" style="width:auto"></label>
        <label style="display:flex;flex-direction:row;align-items:center;gap:.4rem">To<input type="date" id="hto" value="${esc(H.to)}" style="width:auto"></label>
        <button class="btn" id="hcsv">${icon('download', 16)}CSV</button></div></div>
      <div id="hlist"></div>
    </div>
    <p class="hint">Posted transactions can’t be edited or deleted. This keeps every peso traceable.</p>`;
  pane.querySelector('#ht').value = H.type; pane.querySelector('#hm').value = H.method;

  const rows = () => {
    const q = H.q.trim().toLowerCase();
    return savings.filter(r => {
      if (H.type !== 'all' && r.type !== H.type) return false;
      if (H.method !== 'all' && r.method !== H.method) return false;
      if (H.from && r.date < H.from) return false;
      if (H.to && r.date > H.to) return false;
      if (q) { const m = memberOf.get(r.memberId); const hay = `${m?.name} ${m?.memberNo} ${r.ref || ''} ${r.note || ''}`.toLowerCase(); if (!hay.includes(q)) return false; }
      return true;
    });
  };
  function paint() {
    const list = rows(); const p = paginate(list, H.page, pageSize(25)); H.page = p.page;
    const net = list.reduce((s, r) => s + (r.type === 'withdrawal' ? -r.amount : r.amount), 0);
    pane.querySelector('#hlist').innerHTML = list.length ? `<div class="tbl-wrap" style="max-height:none"><table class="rtable">
      <thead><tr><th>Date</th><th>Member</th><th>Type</th><th>Method</th><th class="hide-m">Reference</th><th class="num">Amount</th><th><span class="sr-only">Actions</span></th></tr></thead>
      <tbody>${p.rows.map(r => { const m = memberOf.get(r.memberId); return `<tr>
        <td class="lead" data-label="Date">${fmtDate(r.date)}</td>
        <td data-label="Member"><span class="cell-main">${esc(m?.name || '—')}</span> <span class="cell-sub">${esc(m?.memberNo || '')}</span></td>
        <td data-label="Type">${badgeForStatus(r.type)}</td>
        <td data-label="Method">${esc(r.method === 'cash' ? 'Cash' : (r.channel || 'Digital'))}</td>
        <td class="hide-m">${esc(r.ref || r.note || '—')}</td>
        <td class="num ${r.type === 'withdrawal' ? 'neg' : ''}" data-label="Amount">${r.type === 'withdrawal' ? '−' : ''}${money(r.amount)}</td>
        <td class="nowrap">${receiptBtn(r.type, r.id)}${cycle && can('tx.post') ? ` <button class="btn sm" data-rev="${r.id}">Reverse</button>` : ''}</td></tr>`; }).join('')}</tbody>
      <tfoot><tr><td colspan="5" class="hide-m">Net of ${list.length} record${list.length > 1 ? 's' : ''}</td><td class="num">${money(net)}</td><td></td></tr></tfoot></table></div>${pagerHtml(p)}`
      : emptyState(savings.length ? 'No transactions match these filters.' : 'No transactions recorded in this cycle yet.', { title: 'Nothing to show', ic: 'history' });
    bindPager(pane, n => { H.page = n; paint(); });
    pane.querySelectorAll('[data-rev]').forEach(b => b.addEventListener('click', async () => {
      const tx = savings.find(x => x.id === b.dataset.rev); const m = memberOf.get(tx.memberId); let done = false;
      await modal({ title: 'Reverse this entry?', size: 'sm',
        subtitle: `${tx.type === 'withdrawal' ? 'Withdrawal' : 'Contribution'} of ${money(tx.amount)} · ${esc(m?.name || '')} · ${fmtDate(tx.date)}`,
        body: `<p class="hint">The original stays on record. A matching opposite entry is posted so the books stay balanced and the correction is traceable.</p>
          <label>Reason<input name="why" required minlength="5" autocomplete="off" placeholder="e.g. Entered under the wrong member"></label>`,
        actions: [{ label: 'Cancel', value: false }, { label: 'Reverse entry', kind: 'danger', onClick: async api => { await reverseSavings(tx.id, api.form.elements.why.value.trim()); done = true; } }] });
      if (done) { toast('Entry reversed.', 'success'); renderCollections(mount, ctx); }
    }));
  }
  paint();
  pane.querySelector('#hq').addEventListener('input', debounce(e => { H.q = e.target.value; H.page = 1; paint(); }));
  pane.querySelector('#ht').addEventListener('change', e => { H.type = e.target.value; H.page = 1; paint(); });
  pane.querySelector('#hm').addEventListener('change', e => { H.method = e.target.value; H.page = 1; paint(); });
  pane.querySelector('#hf').addEventListener('change', e => { H.from = e.target.value; H.page = 1; paint(); });
  pane.querySelector('#hto').addEventListener('change', e => { H.to = e.target.value; H.page = 1; paint(); });
  pane.querySelector('#hcsv').addEventListener('click', () => download(`savings-${cycle?.name || 'all'}-${today()}.csv`, toCSV(rows(), [
    { label: 'Date', value: r => r.date }, { label: 'Member No', value: r => memberOf.get(r.memberId)?.memberNo || '' },
    { label: 'Member', value: r => memberOf.get(r.memberId)?.name || '' }, { label: 'Type', value: r => r.type },
    { label: 'Amount', value: r => pesosPlain(r.amount) }, { label: 'Method', value: r => r.method },
    { label: 'Channel', value: r => r.channel || '' }, { label: 'Reference', value: r => r.ref || '' }, { label: 'Note', value: r => r.note || '' },
  ]), 'text/csv'));
}
