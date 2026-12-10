/* Social Fund: money members set aside each meeting for emergencies and shared needs.
   Kept apart from savings and never lent out. Spending needs a majority of ALL active members (an officer records the vote result).
   At the end of a cycle the administrator may share the fund out in proportion to what each member paid in. All posting goes through domain.js. */

import { receiptBtn } from '../receipt.js';
import {
  esc, money, icon, pageHeader, kpi, tabsHtml, bindTabs, segmented, moneyField, parsePesos, centsToInput, toast, modal,
  memberPicker, badgeForStatus, emptyState, alertBox, fmtDate,
} from '../ui.js';
import { can } from '../auth.js';
import { all, uid } from '../db.js';
import { balances, today } from '../ledger.js';
import {
  getPolicy, activeCycle, listMembers, listSocialContributions, listSocialRequests, listSocialShares,
  recordSocialContribution, reverseSocialContribution, createSocialRequest, recordSocialVote, paySocialRequest, socialShareOut,
} from '../domain.js';

const state = { tab: 'requests' };

export async function renderSocial(mount, ctx) {
  const reload = () => renderSocial(mount, ctx);
  const manage = can('social.manage');
  const [policy, cycle, activeMembers, everyone, contribs, requests, shares, cycles, bal] = await Promise.all([
    getPolicy(), activeCycle(), listMembers({ status: 'active' }), listMembers(), listSocialContributions(), listSocialRequests(), listSocialShares(), all('cycles'), balances(),
  ]);
  const fund = bal.get('2200') || 0;
  const memberOf = new Map(everyone.map(m => [m.id, m]));
  const thisCycle = cycle ? contribs.filter(c => c.cycleId === cycle.id) : [];
  const collected = thisCycle.reduce((s, c) => s + c.amount, 0);
  const spent = requests.filter(r => r.status === 'paid' && (!cycle || r.cycleId === cycle.id)).reduce((s, r) => s + r.amount, 0);
  const open = requests.filter(r => r.status === 'pending' || r.status === 'approved');

  // A cycle can be shared out only when it is the latest one, it is closed, and it hasn't been shared yet.
  const latest = [...cycles].sort((a, b) => b.startDate.localeCompare(a.startDate))[0];
  const canShare = can('social.shareout') && latest && latest.status === 'closed' && fund > 0 && !shares.some(s => s.cycleId === latest.id);

  const tabs = [
    { id: 'requests', label: 'Spending requests', icon: 'gift', count: open.length || null },
    { id: 'contributions', label: 'Contributions', icon: 'banknote', count: thisCycle.length || null },
    { id: 'members', label: 'By member', icon: 'users' },
    { id: 'shareouts', label: 'Share-outs', icon: 'history', count: shares.length ? new Set(shares.map(s => s.cycleId)).size : null },
  ];
  { const want = ctx.params.get('tab'); if (want && tabs.some(t => t.id === want)) { state.tab = want; ctx.params.delete('tab'); } }
  if (!tabs.some(t => t.id === state.tab)) state.tab = 'requests';

  mount.innerHTML = `
    ${pageHeader({
      title: 'Social Fund',
      subtitle: `Set aside at every meeting for emergencies and shared needs · ${policy.socialFundAmount ? `${money(policy.socialFundAmount)} per member per meeting` : 'no amount set in Settings'}`,
      actions: manage && cycle ? `<button class="btn" id="newReq">${icon('plus', 16)}Spending request</button><button class="btn primary" id="newContrib">${icon('plus', 16)}Record contribution</button>` : '',
    })}
    <div class="grid g4">
      ${kpi({ label: 'Fund balance', value: money(fund), sub: 'Not part of the loanable money', ic: 'gift', tone: 'gold' })}
      ${kpi({ label: cycle ? 'Collected this cycle' : 'Collected', value: money(collected), sub: `${thisCycle.length} contribution${thisCycle.length === 1 ? '' : 's'}`, ic: 'arrowin' })}
      ${kpi({ label: 'Paid out this cycle', value: money(spent), sub: 'Donations and expenses', ic: 'arrowout' })}
      ${kpi({ label: 'Waiting for a decision', value: String(open.length), sub: open.length ? 'Needs a vote or a payout' : 'Nothing open', ic: 'clock' })}
    </div>
    ${canShare ? alertBox('info', `<b>${esc(latest.name)} is closed.</b> The Social Fund holds <b>${money(fund)}</b>. You can share it out among members now, in proportion to what each paid in during that cycle, or leave it to carry over into the next cycle.
      <div style="margin-top:.6rem"><button class="btn primary" id="shareOut">Share out ${money(fund)}</button></div>`) : ''}
    ${tabsHtml(tabs, state.tab)}
    <div id="pane" class="stack"></div>`;
  bindTabs(mount, id => { state.tab = id; reload(); });
  const pane = mount.querySelector('#pane');

  if (state.tab === 'requests') paintRequests(); else if (state.tab === 'contributions') paintContribs();
  else if (state.tab === 'members') paintMembers(); else paintShareouts();

  mount.querySelector('#newContrib')?.addEventListener('click', recordContribution);
  mount.querySelector('#newReq')?.addEventListener('click', newRequest);
  mount.querySelector('#shareOut')?.addEventListener('click', shareOutFlow);

  /* ------------------------------------------------------------ requests */
  function paintRequests() {
    if (!requests.length) { pane.innerHTML = emptyState('No spending requests yet. When members agree to use the fund — a donation, a flower, an emergency — add it here, then record the vote.', { ic: 'gift' }); return; }
    pane.innerHTML = `<div class="card flush"><div class="tbl-wrap" style="max-height:none"><table class="rtable">
      <thead><tr><th>Request</th><th class="num">Amount</th><th>Status</th><th>Vote</th><th><span class="sr-only">Actions</span></th></tr></thead><tbody>
      ${requests.map(r => `<tr>
        <td class="lead" data-label="Request"><div class="cell-main">${esc(r.purpose)}</div>
          <div class="cell-sub">${r.kind === 'donation' ? 'Donation' : 'Expense'}${r.beneficiary ? ' · ' + esc(r.beneficiary) : ''} · ${fmtDate(r.requestedAt.slice(0, 10))}</div></td>
        <td class="num" data-label="Amount">${money(r.amount)}</td>
        <td data-label="Status">${badgeForStatus(r.status, r.status === 'pending' ? 'Awaiting vote' : r.status === 'approved' ? 'Approved · unpaid' : undefined)}</td>
        <td data-label="Vote">${r.votesYes == null ? '<span class="hint">Not yet recorded</span>'
          : `<b>${r.votesYes}</b> yes · ${r.votesNo} no · of ${r.membersTotal} members<div class="cell-sub">${esc(r.voteNote)}</div>`}</td>
        <td class="acts nolabel">${manage ? (r.status === 'pending' ? `<button class="btn sm primary" data-vote="${r.id}">Record vote</button>`
          : r.status === 'approved' ? `<button class="btn sm primary" data-pay="${r.id}">Pay out</button>`
          : r.status === 'paid' ? `<span class="hint">${esc(r.method === 'cash' ? 'Cash' : 'Digital')} · ${fmtDate(r.paidAt.slice(0, 10))}</span>` : '') : ''}</td></tr>`).join('')}
      </tbody></table></div></div>`;
    pane.querySelectorAll('[data-vote]').forEach(b => b.addEventListener('click', () => voteFlow(requests.find(r => r.id === b.dataset.vote))));
    pane.querySelectorAll('[data-pay]').forEach(b => b.addEventListener('click', () => payFlow(requests.find(r => r.id === b.dataset.pay))));
  }

  /* -------------------------------------------------------- contributions */
  function paintContribs() {
    const rows = (cycle ? thisCycle : contribs).slice(0, 200);
    if (!rows.length) { pane.innerHTML = emptyState('No Social Fund contributions yet. They are usually recorded on the Collections → Meeting collection sheet.', { ic: 'banknote' }); return; }
    pane.innerHTML = `<div class="card flush"><div class="tbl-wrap" style="max-height:none"><table class="rtable">
      <thead><tr><th>Date</th><th>Member</th><th class="num">Amount</th><th>Paid by</th><th>Note</th><th><span class="sr-only">Actions</span></th></tr></thead><tbody>
      ${rows.map(c => `<tr><td data-label="Date">${fmtDate(c.date)}</td>
        <td class="lead" data-label="Member"><div class="cell-main">${esc(memberOf.get(c.memberId)?.name || '—')}</div><div class="cell-sub">${esc(memberOf.get(c.memberId)?.memberNo || '')}</div></td>
        <td class="num" data-label="Amount">${money(c.amount)}</td>
        <td data-label="Paid by">${c.method === 'cash' ? 'Cash' : esc(c.channel || 'Digital')}${c.ref ? `<div class="cell-sub">Ref ${esc(c.ref)}</div>` : ''}</td>
        <td data-label="Note">${esc(c.note) || '—'}</td>
        <td class="acts nolabel">${manage ? receiptBtn('social', c.id) : ''}${manage && cycle && c.cycleId === cycle.id ? ` <button class="btn sm outline-danger" data-rev="${c.id}">Reverse</button>` : ''}</td></tr>`).join('')}
      </tbody></table></div></div>${rows.length >= 200 ? '<p class="hint">Showing the latest 200.</p>' : ''}`;
    pane.querySelectorAll('[data-rev]').forEach(b => b.addEventListener('click', () => reverseFlow(contribs.find(c => c.id === b.dataset.rev))));
  }

  /* ------------------------------------------------------------ by member */
  function paintMembers() {
    const per = new Map();
    for (const c of contribs) { const p = per.get(c.memberId) || { all: 0, cycle: 0 }; p.all += c.amount; if (cycle && c.cycleId === cycle.id) p.cycle += c.amount; per.set(c.memberId, p); }
    const cycleTotal = [...per.values()].reduce((s, p) => s + p.cycle, 0);
    const rows = everyone.filter(m => per.has(m.id) || m.status === 'active').sort((a, b) => (per.get(b.id)?.cycle || 0) - (per.get(a.id)?.cycle || 0) || a.name.localeCompare(b.name));
    pane.innerHTML = `<div class="card flush"><div class="tbl-wrap" style="max-height:none"><table class="rtable">
      <thead><tr><th>Member</th><th class="num">This cycle</th><th class="num">All time</th><th class="num">Share if shared out today</th></tr></thead><tbody>
      ${rows.map(m => { const p = per.get(m.id) || { all: 0, cycle: 0 }; return `<tr>
        <td class="lead" data-label="Member"><div class="cell-main">${esc(m.name)}</div><div class="cell-sub">${esc(m.memberNo)}${m.status !== 'active' ? ' · inactive' : ''}</div></td>
        <td class="num" data-label="This cycle">${money(p.cycle)}</td><td class="num" data-label="All time">${money(p.all)}</td>
        <td class="num" data-label="Share">${cycleTotal ? '≈ ' + money(Math.floor(fund * p.cycle / cycleTotal)) : '—'}</td></tr>`; }).join('')}
      </tbody></table></div></div>
      <p class="hint">An estimate only. If the fund is shared out, each member gets a part of the whole balance equal to their part of what was paid in during the cycle being closed. The database works out the exact amounts so they add up to the centavo.</p>`;
  }

  /* ------------------------------------------------------------ share-outs */
  function paintShareouts() {
    if (!shares.length) { pane.innerHTML = emptyState('The Social Fund has not been shared out yet. By default the balance carries over from one cycle to the next.', { ic: 'history' }); return; }
    const byCycle = new Map();
    for (const s of shares) { const g = byCycle.get(s.cycleId) || []; g.push(s); byCycle.set(s.cycleId, g); }
    pane.innerHTML = [...byCycle].map(([cid, list]) => {
      const cy = cycles.find(c => c.id === cid); const total = list.reduce((s, x) => s + x.share, 0);
      return `<div class="card flush"><div class="card-head"><h3>${esc(cy?.name || 'Cycle')}</h3><span class="hint">${money(total)} shared among ${list.length} member${list.length === 1 ? '' : 's'} · ${fmtDate(list[0].paidAt.slice(0, 10))} · ${list[0].method === 'cash' ? 'Cash' : 'Digital'}</span></div>
        <div class="tbl-wrap" style="max-height:none"><table class="rtable"><thead><tr><th>Member</th><th class="num">Paid in</th><th class="num">Share</th></tr></thead><tbody>
        ${list.sort((a, b) => b.share - a.share).map(s => `<tr><td class="lead" data-label="Member">${esc(memberOf.get(s.memberId)?.name || '—')}</td><td class="num" data-label="Paid in">${money(s.contributed)}</td><td class="num" data-label="Share"><b>${money(s.share)}</b></td></tr>`).join('')}
        </tbody></table></div></div>`;
    }).join('');
  }

  /* ================================================================ actions */
  async function recordContribution() {
    const key = uid(); let picker;
    const ok = await modal({
      title: 'Record a Social Fund contribution', size: 'sm', subtitle: 'Kept apart from the member’s savings.',
      body: `<div id="mp"></div>
        <div class="field"><span>Paid by</span>${segmented('method', [{ value: 'cash', label: 'Cash', icon: 'banknote' }, { value: 'digital', label: 'Digital', icon: 'wifi' }], 'cash', 'block')}</div>
        ${moneyField({ name: 'amount', label: 'Amount', value: policy.socialFundAmount || null })}
        <div class="form-grid" id="dg" hidden>
          <label>Channel<select name="channel">${policy.digitalMethods.map(m => `<option>${esc(m)}</option>`).join('')}</select></label>
          <label>Reference no.<input name="ref" autocomplete="off"><span class="hint">${policy.requireDigitalReference ? 'Required for digital payments.' : 'Optional.'}</span></label></div>
        <div class="form-grid"><label>Date<input name="date" type="date" value="${today()}" max="${today()}" required></label>
          <label>Note <span class="hint" style="display:inline">(optional)</span><input name="note" autocomplete="off"></label></div>`,
      onOpen: api => {
        picker = memberPicker(api.root.querySelector('#mp'), { members: activeMembers });
        api.form.addEventListener('change', () => { api.root.querySelector('#dg').hidden = api.form.elements.method.value !== 'digital'; });
      },
      actions: [{ label: 'Cancel', value: false }, { label: 'Record contribution', kind: 'primary', onClick: async api => {
        const f = api.form.elements; const cents = parsePesos(f.amount.value);
        if (!picker.member) throw new Error('Choose a member first.');
        if (!cents || cents <= 0) throw new Error('Enter a valid amount, e.g. 50.00.');
        if (!f.date.value) throw new Error('Choose the date.');
        const digital = f.method.value === 'digital';
        if (digital && policy.requireDigitalReference && !f.ref.value.trim()) throw new Error('Digital payments need a reference number.');
        await recordSocialContribution({ memberId: picker.member.id, amount: cents, method: f.method.value, channel: digital ? f.channel.value : null, ref: f.ref.value, date: f.date.value, note: f.note.value, key });
      } }],
    });
    if (ok) { toast('Social Fund contribution recorded.', 'success'); await ctx.refreshShell(); state.tab = 'contributions'; reload(); }
  }

  async function newRequest() {
    const key = uid();
    const ok = await modal({
      title: 'New spending request', size: 'sm', subtitle: `The fund holds ${money(fund)}. After adding it, record the members’ vote.`,
      body: `<div class="field"><span>Type</span>${segmented('kind', [{ value: 'donation', label: 'Donation', icon: 'gift' }, { value: 'expense', label: 'Other expense', icon: 'banknote' }], 'donation', 'block')}</div>
        <label>What is it for?<input name="purpose" autocomplete="off" required placeholder="e.g. Hospital assistance, flowers for a wake"></label>
        <label>Who receives it <span class="hint" style="display:inline">(optional)</span><input name="beneficiary" autocomplete="off" placeholder="Member or recipient"></label>
        ${moneyField({ name: 'amount', label: 'Amount' })}`,
      actions: [{ label: 'Cancel', value: false }, { label: 'Add request', kind: 'primary', onClick: async api => {
        const f = api.form.elements; const cents = parsePesos(f.amount.value);
        if (f.purpose.value.trim().length < 3) throw new Error('Say what the money is for.');
        if (!cents || cents <= 0) throw new Error('Enter a valid amount.');
        if (cents > fund) throw new Error(`The fund only holds ${money(fund)}.`);
        await createSocialRequest({ kind: f.kind.value, purpose: f.purpose.value, beneficiary: f.beneficiary.value, amount: cents, key });
      } }],
    });
    if (ok) { toast('Request added. Record the vote once the members have decided.', 'success'); state.tab = 'requests'; reload(); }
  }

  async function voteFlow(r) {
    const total = activeMembers.length; const need = Math.floor(total / 2) + 1;
    const ok = await modal({
      title: 'Record the members’ vote', size: 'sm', subtitle: `${esc(r.purpose)} · ${money(r.amount)}`,
      body: `${alertBox('info', `There are <b>${total}</b> active members. It is approved only if <b>${need} or more</b> vote Yes — a majority of all members, not just those present.`)}
        <div class="form-grid"><label>Yes<input name="yes" type="number" min="0" max="${total}" step="1" inputmode="numeric" value="0" required></label>
          <label>No<input name="no" type="number" min="0" max="${total}" step="1" inputmode="numeric" value="0" required></label></div>
        <label>When and how was the vote held?<input name="note" autocomplete="off" required placeholder="e.g. Regular meeting, 5 Dec 2026 (see minutes)"></label>
        <p class="hint" id="vr" aria-live="polite"></p>`,
      onOpen: api => {
        const f = api.form.elements, out = api.root.querySelector('#vr');
        const paint = () => { const y = +f.yes.value || 0; out.innerHTML = y * 2 > total ? '<span class="badge ok">Will be approved</span>' : '<span class="badge danger">Will be rejected</span> — not a majority of all members'; };
        f.yes.addEventListener('input', paint); paint();
      },
      actions: [{ label: 'Cancel', value: false }, { label: 'Save result', kind: 'primary', onClick: async api => {
        const f = api.form.elements; const yes = Number(f.yes.value), no = Number(f.no.value);
        if (!Number.isInteger(yes) || !Number.isInteger(no) || yes < 0 || no < 0) throw new Error('Enter whole numbers for Yes and No.');
        if (yes + no > total) throw new Error(`Yes + No cannot be more than ${total} members.`);
        if (f.note.value.trim().length < 3) throw new Error('Note when and how the vote was held.');
        const res = await recordSocialVote(r.id, { yes, no, note: f.note.value });
        api.result = res;
      } }],
    });
    if (ok) { toast('Vote recorded.', 'success'); reload(); }
  }

  async function payFlow(r) {
    const ok = await modal({
      title: 'Pay out from the Social Fund', size: 'sm', subtitle: esc(r.purpose),
      body: `<div class="receipt"><div class="hint">Amount to hand over</div><div class="big">${money(r.amount)}</div></div>
        <div class="field"><span>Paid as</span>${segmented('method', [{ value: 'cash', label: 'Cash', icon: 'banknote' }, { value: 'digital', label: 'Digital', icon: 'wifi' }], 'cash', 'block')}</div>
        <label>Reference <span class="hint" style="display:inline">(optional)</span><input name="ref" autocomplete="off" placeholder="Receipt or transfer number"></label>
        <p class="hint">Fund balance ${money(fund)} · Cash on hand ${money(bal.get('1000') || 0)} · Digital ${money(bal.get('1010') || 0)}</p>`,
      actions: [{ label: 'Cancel', value: false }, { label: 'Pay out', kind: 'primary', onClick: async api => {
        await paySocialRequest(r.id, { method: api.form.elements.method.value, reference: api.form.elements.ref.value });
      } }],
    });
    if (ok) { toast('Paid out from the Social Fund.', 'success'); await ctx.refreshShell(); reload(); }
  }

  async function reverseFlow(c) {
    const ok = await modal({
      title: 'Reverse this contribution?', size: 'sm', subtitle: `${esc(memberOf.get(c.memberId)?.name || '')} · ${money(c.amount)} on ${fmtDate(c.date)}`,
      body: `${alertBox('warn', 'The entry stays in the books and a reversing entry is added. Use this only to correct a mistake.')}
        <label>Reason<input name="reason" autocomplete="off" required placeholder="At least 5 characters"></label>`,
      actions: [{ label: 'Cancel', value: false }, { label: 'Reverse', kind: 'danger', onClick: async api => {
        const reason = api.form.elements.reason.value.trim();
        if (reason.length < 5) throw new Error('Give a clear reason (at least 5 characters).');
        await reverseSocialContribution(c.id, reason);
      } }],
    });
    if (ok) { toast('Contribution reversed.', 'success'); await ctx.refreshShell(); reload(); }
  }

  async function shareOutFlow() {
    const ok = await modal({
      title: `Share out the Social Fund`, size: 'sm', subtitle: esc(latest.name),
      body: `<div class="receipt"><div class="hint">Total to hand out</div><div class="big">${money(fund)}</div></div>
        <p class="hint">Each member receives a part of this equal to their part of what was paid into the fund during <b>${esc(latest.name)}</b>. Members who paid nothing receive nothing. This can only be done once, before the next cycle is opened.</p>
        <div class="field"><span>Paid as</span>${segmented('method', [{ value: 'cash', label: 'Cash', icon: 'banknote' }, { value: 'digital', label: 'Digital', icon: 'wifi' }], 'cash', 'block')}</div>
        <label class="check"><input type="checkbox" name="ack"> I understand this is permanent.</label>`,
      actions: [{ label: 'Cancel', value: false }, { label: 'Share out', kind: 'primary', onClick: async api => {
        if (!api.form.elements.ack.checked) throw new Error('Tick the box to confirm.');
        await socialShareOut(latest.id, api.form.elements.method.value);
      } }],
    });
    if (ok) { toast('Social Fund shared out. See the Share-outs tab.', 'success'); state.tab = 'shareouts'; await ctx.refreshShell(); reload(); }
  }
}
