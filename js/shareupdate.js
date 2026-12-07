/* Group-chat updates. The app can't post into a Messenger group chat by itself, so an officer builds a plain-text summary here,
   reads it, edits it if needed, and sends it from their own phone (share sheet, or Copy and paste). Each copy or send is recorded in
   the audit trail with the final text. Totals only by default; names and per-person amounts are opt-in. */

import { esc, money, icon, modal, toast, fmtDate, alertBox } from './ui.js';
import { rpc } from './supa.js';
import { today } from './ledger.js';
import { all } from './db.js';
import { getPolicy, activeCycle, dashboardStats, listMembers, listSavings, listLoans, listSocialContributions } from './domain.js';
import { loanOverdue, nextInstalment } from './queries.js';

const manilaDay = iso => iso ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date(iso)) : '';
const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const plural = (n, one, many) => `${n} ${n === 1 ? one : (many || one + 's')}`;
const short = iso => fmtDate(iso).replace(/,\s*\d{4}$/, '');   // "Dec 6"
const range = (a, b) => a === b ? fmtDate(a) : `${short(a)} to ${fmtDate(b)}`;
const peso = c => money(c).replace('.00', '');
const NAMES_MAX = 40;

export const KINDS = {
  collections: { label: 'Collection update', hint: 'How many members paid on a meeting date, and the total.', date: 'one' },
  payments: { label: 'Loan payments received', hint: 'Loan payments received in a period.', date: 'range' },
  loans: { label: 'Loans granted', hint: 'Loans approved and released in a period.', date: 'range' },
  unpaid: { label: 'Who hasn’t paid yet', hint: 'Members with no contribution on a date, and overdue loan payments. Always lists names.', date: 'one' },
};

/** Pure: builds the message text from plain rows. Exported so it can be tested without the UI. */
export function buildMessage(kind, { from, to, names = false, amounts = false, cycleName = '', data }) {
  const L = [];
  const head = (emoji, t) => L.push(`${emoji} ${t}`);
  if (kind === 'collections') {
    const { activeCount, paid, savingsTotal, socialTotal, withdrawn } = data;
    head('📣', `CoMSCA collection update · ${fmtDate(to)}`);
    L.push('');
    L.push(`✅ ${paid.length} of ${plural(activeCount, 'member')} paid`);
    L.push(`💰 Savings collected: ${peso(savingsTotal)}`);
    if (socialTotal) L.push(`🤝 Social Fund: ${peso(socialTotal)}`);
    if (withdrawn) L.push(`↩️ Withdrawals: ${peso(withdrawn)}`);
    if (!paid.length) L.push('No contributions have been recorded for this date yet.');
    if (names && paid.length) { L.push('', 'Paid:'); listNames(L, paid.map(p => amounts ? `${p.name} – ${peso(p.amount)}` : p.name)); }
    if (cycleName) L.push('', `Cycle: ${cycleName}`);
  } else if (kind === 'payments') {
    const { rows, total, closed } = data;
    head('💳', `CoMSCA loan payments · ${range(from, to)}`);
    L.push('');
    if (!rows.length) L.push('No loan payments were received in this period.');
    else {
      L.push(`✅ ${plural(rows.length, 'payment')} received from ${plural(new Set(rows.map(r => r.memberId)).size, 'borrower')}`);
      L.push(`💰 Total received: ${peso(total)}`);
    }
    if (closed.length) L.push(`🎉 ${plural(closed.length, 'loan')} fully paid`);
    if (names && rows.length) { L.push('', 'Payments:'); listNames(L, rows.map(r => amounts ? `${r.name} – ${peso(r.amount)}` : r.name)); }
    if (names && closed.length) { L.push('', 'Fully paid:'); listNames(L, closed.map(c => c.name)); }
  } else if (kind === 'loans') {
    const { released, approved } = data;
    head('🏦', `CoMSCA loans · ${range(from, to)}`);
    L.push('');
    if (!released.length && !approved.length) L.push('No loans were released in this period.');
    if (released.length) L.push(`✅ ${plural(released.length, 'loan')} released, ${peso(released.reduce((s, r) => s + r.principal, 0))} in total`);
    if (approved.length) L.push(`🕒 ${plural(approved.length, 'loan')} approved, waiting to be released`);
    if (names && released.length) { L.push('', 'Released:'); listNames(L, released.map(r => amounts ? `${r.name} – ${peso(r.principal)}, ${r.termMonths} mo` : r.name)); }
    if (names && approved.length) { L.push('', 'Approved:'); listNames(L, approved.map(r => amounts ? `${r.name} – ${peso(r.principal)}` : r.name)); }
  } else if (kind === 'unpaid') {
    const { missing, overdue, activeCount } = data;
    head('⏰', `CoMSCA reminder · ${fmtDate(to)}`);
    L.push('');
    if (!missing.length && !overdue.length) L.push('Everyone is up to date. Thank you! 🙏');
    if (missing.length) { L.push(`No contribution recorded yet for ${fmtDate(to)} (${missing.length} of ${activeCount}):`); listNames(L, missing); }
    if (overdue.length) { if (missing.length) L.push(''); L.push('Loan payments past due:'); listNames(L, overdue.map(o => amounts ? `${o.name} – ${peso(o.amount)}${o.days ? `, ${o.days} day${o.days === 1 ? '' : 's'} late` : ''}` : o.name)); }
    if (missing.length || overdue.length) L.push('', 'Please settle with the treasurer. Thank you! 🙏');
  }
  if (data?.footer) {   // today's balances, so the group sees where the money stands whatever the update was about
    const f = data.footer;
    L.push('', '━━━━━━━━━━', `As of ${fmtDate(f.asOf)}`, `Funds Held: ${peso(f.funds)}`, `Lendable Amount: ${peso(f.lendable)}`, `Social Fund: ${peso(f.social)}`);
  }
  return L.join('\n');
}
function listNames(L, items) {
  const shown = items.slice(0, NAMES_MAX);
  for (const t of shown) L.push(`• ${t}`);
  if (items.length > shown.length) L.push(`… and ${items.length - shown.length} more`);
}

/** Gathers the rows each message is built from. */
export async function gatherData(kind, range) {
  const [rows, st] = await Promise.all([gatherRows(kind, range), dashboardStats().catch(() => null)]);
  return st ? { ...rows, footer: { asOf: today(), funds: st.totalCash, lendable: st.lendable, social: st.socialFund } } : rows;
}
async function gatherRows(kind, { from, to }) {
  const [members, cycle, policy] = await Promise.all([listMembers(), activeCycle(), getPolicy()]);
  const nameOf = new Map(members.map(m => [m.id, m.name]));
  const active = members.filter(m => m.status === 'active');
  const n = id => nameOf.get(id) || 'Member';
  if (kind === 'collections' || kind === 'unpaid') {
    const sav = (await listSavings({ cycleId: cycle?.id })).filter(r => r.date === to);
    const contrib = sav.filter(r => r.type === 'contribution');
    const soc = (await listSocialContributions({ cycleId: cycle?.id })).filter(r => r.date === to && !r.reversedAt);
    const byMember = new Map();
    for (const r of contrib) byMember.set(r.memberId, (byMember.get(r.memberId) || 0) + r.amount);
    const paid = [...byMember].map(([id, amount]) => ({ name: n(id), amount })).sort((a, b) => a.name.localeCompare(b.name));
    if (kind === 'collections') return { activeCount: active.length, paid, savingsTotal: contrib.reduce((s, r) => s + r.amount, 0), socialTotal: soc.reduce((s, r) => s + r.amount, 0), withdrawn: sav.filter(r => r.type === 'withdrawal').reduce((s, r) => s + r.amount, 0) };
    const missing = active.filter(m => !byMember.has(m.id)).map(m => m.name).sort((a, b) => a.localeCompare(b));
    const loans = (await listLoans({ status: 'active' }));
    const overdue = loans.map(l => ({ l, o: loanOverdue(l) })).filter(x => x.o.count).map(x => ({ name: n(x.l.memberId), amount: x.o.amount, days: x.o.days })).sort((a, b) => b.days - a.days);
    return { activeCount: active.length, missing, overdue };
  }
  const inRange = d => d && d >= from && d <= to;
  if (kind === 'payments') {
    const rows = (await all('repayments')).filter(r => inRange(r.date)).map(r => ({ memberId: r.memberId, name: n(r.memberId), amount: r.amount }));
    const closed = (await listLoans({ status: 'closed' })).filter(l => inRange(manilaDay(l.closedAt))).map(l => ({ name: n(l.memberId) }));
    return { rows, total: rows.reduce((s, r) => s + r.amount, 0), closed };
  }
  const loans = await listLoans();
  const released = loans.filter(l => l.disbursedAt && inRange(manilaDay(l.disbursedAt))).map(l => ({ name: n(l.memberId), principal: l.principal, termMonths: l.termMonths }));
  const approved = loans.filter(l => l.status === 'approved').map(l => ({ name: n(l.memberId), principal: l.principal }));
  return { released, approved };
}

/** Most recent day that has contributions (the last meeting), else today. */
async function lastMeetingDate() {
  const cycle = await activeCycle();
  const sav = (await listSavings({ cycleId: cycle?.id })).filter(r => r.type === 'contribution');
  return sav[0]?.date || today();
}

/** Opens the composer. `kind` picks the starting tab; officers can switch inside. */
export async function openShareUpdate(kind = 'collections', opts = {}) {
  const cycle = await activeCycle();
  const meeting = opts.date || await lastMeetingDate();
  const st = { kind, to: kind === 'collections' || kind === 'unpaid' ? meeting : today(), from: addDays(today(), -7), names: kind === 'unpaid', amounts: false, edited: false, data: null };
  const canShare = typeof navigator.share === 'function';
  let api = null, ta = null;

  const render = async () => {
    const meta = KINDS[st.kind];
    const one = meta.date === 'one';
    if (one && st.to > today()) st.to = today();
    ta.value = 'Preparing…';
    try {
      st.data = await gatherData(st.kind, { from: st.from, to: st.to });
      ta.value = buildMessage(st.kind, { ...st, cycleName: cycle?.name || '' });
      st.edited = false; api.setError('');
    } catch (e) { api.setError(e.message || String(e)); ta.value = ''; }
    api.root.querySelector('[data-hint]').textContent = meta.hint;
    api.root.querySelector('[data-from]').hidden = one;
    api.root.querySelector('[data-toLbl]').firstChild.textContent = one ? 'Date' : 'To';
    api.root.querySelector('[name=names]').closest('label').hidden = st.kind === 'unpaid';
    api.root.querySelector('[data-note]').hidden = !(st.names || st.kind === 'unpaid');
  };
  const record = async how => {
    const text = ta.value.trim();
    if (!text) throw new Error('There is nothing to send yet.');
    try { await rpc('rpc_log_share', { p_kind: st.kind, p_text: text, p_detail: { how, from: one() ? null : st.from, to: st.to, names: st.names || st.kind === 'unpaid', amounts: st.amounts } }); }
    catch (e) { toast('Sent, but the audit log could not record it: ' + (e.message || e), 'warn'); }
  };
  const one = () => KINDS[st.kind].date === 'one';
  const copy = async text => {
    try { await navigator.clipboard.writeText(text); return true; }
    catch { ta.focus(); ta.select(); try { return document.execCommand('copy'); } catch { return false; } }
  };

  await modal({
    title: 'Share an update to the group chat', size: '',
    subtitle: 'Review the message, then send it from your own phone. Nothing is posted automatically.',
    body: `
      <label>What to share<select name="kind">${Object.entries(KINDS).map(([k, v]) => `<option value="${k}" ${k === st.kind ? 'selected' : ''}>${esc(v.label)}</option>`).join('')}</select></label>
      <p class="hint" data-hint style="margin-top:-.4rem"></p>
      <div class="row" style="gap:.75rem;flex-wrap:wrap">
        <label data-from style="flex:1;min-width:140px">From<input type="date" name="from" value="${st.from}" max="${today()}"></label>
        <label data-toLbl style="flex:1;min-width:140px"><span>Date</span><input type="date" name="to" value="${st.to}" max="${today()}"></label>
      </div>
      <label class="check"><input type="checkbox" name="names"> Include member names</label>
      <label class="check"><input type="checkbox" name="amounts"> Include each person’s amount</label>
      <div data-note hidden>${alertBox('warn', 'Names are visible to everyone in the group. Check that every member is comfortable with that before you send.')}</div>
      <label>Message (you can edit it)<textarea name="msg" rows="11" style="font-family:inherit;font-weight:400;line-height:1.45;min-height:11rem"></textarea></label>
      <p class="hint">${icon('info', 14)} Sending is recorded in the audit trail together with the message text.</p>`,
    onOpen: a => {
      api = a; ta = a.form.elements.msg;
      a.form.elements.names.checked = st.names;
      const on = (name, fn) => a.form.elements[name].addEventListener('change', fn);
      on('kind', e => { st.kind = e.target.value; st.names = st.kind === 'unpaid'; a.form.elements.names.checked = st.names; st.to = KINDS[st.kind].date === 'one' ? meeting : today(); a.form.elements.to.value = st.to; render(); });
      on('from', e => { st.from = e.target.value || st.from; if (st.from > st.to) { st.to = st.from; a.form.elements.to.value = st.to; } render(); });
      on('to', e => { st.to = e.target.value || st.to; if (st.from > st.to) { st.from = st.to; a.form.elements.from.value = st.from; } render(); });
      on('names', e => { st.names = e.target.checked; if (!st.names) { st.amounts = false; a.form.elements.amounts.checked = false; } ta.value = buildMessage(st.kind, { ...st, cycleName: cycle?.name || '' }); a.root.querySelector('[data-note]').hidden = !st.names; });
      on('amounts', e => { st.amounts = e.target.checked; if (st.amounts && !st.names && st.kind !== 'unpaid') { st.names = true; a.form.elements.names.checked = true; } ta.value = buildMessage(st.kind, { ...st, cycleName: cycle?.name || '' }); a.root.querySelector('[data-note]').hidden = !(st.names || st.kind === 'unpaid'); });
      ta.addEventListener('input', () => { st.edited = true; });
      render();
    },
    actions: [
      { label: 'Close', value: false },
      { label: 'Copy', onClick: async () => { const ok = await copy(ta.value); if (!ok) throw new Error('Could not copy. Select the text and copy it by hand.'); await record('copy'); toast('Copied. Paste it into the group chat.', 'success'); return false; } },
      ...(canShare ? [{ label: 'Send to group chat…', kind: 'primary', onClick: async () => {
        try { await navigator.share({ text: ta.value }); }
        catch (e) { if (e?.name === 'AbortError') return false; throw new Error('Could not open the share sheet. Use Copy instead.'); }
        await record('share'); toast('Recorded in the audit trail.', 'success'); return true;
      } }] : []),
    ],
  });
}
