/* Assembly: announcements, meeting minutes and secret-ballot votes. Everyone signed in reads; admins and treasurers write. */

import { esc, icon, pageHeader, tabsHtml, bindTabs, emptyState, modal, drawer, printPage, toast, confirmDialog, alertBox, fmtDate, badgeForStatus } from '../ui.js';
import { can, session } from '../auth.js';
import { rpc } from '../supa.js';
import { all, invalidate } from '../db.js';
import { listMembers } from '../domain.js';
import { today } from '../ledger.js';

const A = { tab: 'news' };
const KINDS = { regular: 'Regular meeting', general_assembly: 'General assembly', special: 'Special meeting', officers: 'Officers’ meeting' };
const nl = s => esc(s).replace(/\n/g, '<br>');

export async function renderAssembly(mount, ctx) {
  const user = session(), manage = can('assembly.manage'), isMember = user.role === 'member';
  const want = ctx.params?.get('tab'); if (['news', 'meetings', 'votes', 'shared'].includes(want)) { A.tab = want; ctx.params.delete('tab'); }
  const [news, meetings, polls, myVotes] = await Promise.all([all('announcements'), all('meetings'), all('polls'), isMember ? all('myVotes') : Promise.resolve([])]);
  const openPolls = polls.filter(p => p.status === 'open' && !(p.closesOn && p.closesOn < today()));
  const tabs = [
    { id: 'news', label: 'Announcements', icon: 'megaphone' },
    { id: 'meetings', label: 'Meetings', icon: 'file' },
    { id: 'votes', label: openPolls.length ? `Votes · ${openPolls.length} open` : 'Votes', icon: 'circlecheck' },
    { id: 'shared', label: 'Group updates', icon: 'bell' },
  ];
  const act = { news: ['Post notice', 'plus', () => postNotice(mount, ctx)], meetings: ['Record meeting', 'plus', () => editMeeting(null, mount, ctx)], votes: ['New vote', 'plus', () => newPoll(mount, ctx, meetings)] }[A.tab] || [];
  mount.innerHTML = `
    ${pageHeader({ title: 'Assembly', subtitle: 'Notices, minutes and votes for the whole association', actions: manage && act[0] ? `<button class="btn primary" id="newBtn">${icon(act[1], 16)}${act[0]}</button>` : '' })}
    ${tabsHtml(tabs, A.tab)}<div id="pane" class="stack"></div>`;
  bindTabs(mount, id => { A.tab = id; renderAssembly(mount, ctx); });
  mount.querySelector('#newBtn')?.addEventListener('click', act[2]);
  const pane = mount.querySelector('#pane');
  if (A.tab === 'news') paintNews(pane, news, manage, mount, ctx);
  else if (A.tab === 'shared') await paintShared(pane);
  else if (A.tab === 'meetings') paintMeetings(pane, meetings, manage, mount, ctx);
  else await paintVotes(pane, polls, myVotes, { manage, isMember, mount, ctx });
}

/* ---------------- Announcements ---------------- */
function paintNews(pane, news, manage, mount, ctx) {
  const live = news.filter(n => !n.archivedAt && !(n.expiresOn && n.expiresOn < today())).sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.createdAt.localeCompare(a.createdAt));
  const past = news.filter(n => !live.includes(n)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const card = (n, dim) => `<article class="card notice ${n.pinned && !dim ? 'pinned' : ''}" ${dim ? 'style="opacity:.7"' : ''}>
      <div class="card-head"><h3>${n.pinned && !dim ? `<span class="pin" title="Pinned">${icon('pin', 15)}</span>` : ''}${esc(n.title)}</h3><div class="spacer"></div>
        <span class="hint">${fmtDate(n.createdAt.slice(0, 10))}${n.expiresOn ? ` · until ${fmtDate(n.expiresOn)}` : ''}</span>
        ${manage && !n.archivedAt ? `<button class="btn sm" data-arch="${n.id}">Archive</button>` : ''}</div>
      <p class="prewrap">${nl(n.body)}</p></article>`;
  pane.innerHTML = live.length ? live.map(n => card(n)).join('') : emptyState('No announcements', manage ? 'Post a notice and every member will see it here and in their notifications.' : 'Notices from the officers will appear here.');
  if (manage && past.length) pane.insertAdjacentHTML('beforeend', `<details class="card"><summary>Earlier and archived (${past.length})</summary><div class="stack" style="margin-top:.8rem">${past.map(n => card(n, true)).join('')}</div></details>`);
  pane.querySelectorAll('[data-arch]').forEach(b => b.addEventListener('click', async () => {
    if (!await confirmDialog('Members will no longer see this notice.', { title: 'Archive this announcement?', confirmLabel: 'Archive' })) return;
    try { await rpc('rpc_archive_announcement', { p_id: b.dataset.arch }); invalidate(); toast('Archived.', 'success'); renderAssembly(mount, ctx); } catch (e) { toast(e.message, 'error'); }
  }));
}

async function postNotice(mount, ctx) {
  const ok = await modal({
    title: 'Post an announcement', size: 'md', subtitle: 'Every member and officer will see it.',
    body: `<div class="stack-sm"><label>Title<input name="title" required maxlength="140"></label>
      <label>Message<textarea name="body" rows="6" required maxlength="4000"></textarea></label>
      <div class="form-grid"><label>Hide after (optional)<input type="date" name="expires" min="${today()}"></label>
      <label class="check" style="align-self:end"><input type="checkbox" name="pinned"> Pin to the top</label></div></div>`,
    actions: [{ label: 'Cancel', value: false }, { label: 'Post', kind: 'primary', onClick: async api => {
      const f = api.form.elements;
      await rpc('rpc_post_announcement', { p_title: f.title.value, p_body: f.body.value, p_pinned: f.pinned.checked, p_expires: f.expires.value || null });
    } }],
  });
  if (ok) { invalidate(); toast('Announcement posted.', 'success'); renderAssembly(mount, ctx); }
}

/* ---------------- Meetings ---------------- */
function paintMeetings(pane, meetings, manage, mount, ctx) {
  const rows = [...meetings].sort((a, b) => b.heldOn.localeCompare(a.heldOn));
  pane.innerHTML = rows.length ? `<div class="card flush"><div class="tbl-wrap" style="max-height:none"><table class="rtable"><thead><tr><th>Date</th><th>Meeting</th><th>Type</th><th class="num">Present</th><th>Status</th></tr></thead><tbody>
      ${rows.map(m => `<tr class="click" tabindex="0" data-id="${m.id}"><td class="lead" data-label="Date">${fmtDate(m.heldOn)}</td><td data-label="Meeting"><span class="cell-main">${esc(m.title)}</span></td>
        <td data-label="Type">${esc(KINDS[m.kind])}</td><td class="num" data-label="Present">${m.attendeeIds.length}</td><td data-label="Status">${badgeForStatus(m.status, m.status === 'final' ? 'Final' : 'Draft')}</td></tr>`).join('')}</tbody></table></div></div>`
    : emptyState('No meetings recorded', manage ? 'Record a meeting to keep its attendance and minutes with the books.' : 'Approved minutes will appear here.');
  pane.querySelectorAll('tr.click').forEach(tr => { const open = () => openMeeting(rows.find(m => m.id === tr.dataset.id), manage, mount, ctx); tr.addEventListener('click', open); tr.addEventListener('keydown', e => { if (e.key === 'Enter') open(); }); });
}

async function openMeeting(m, manage, mount, ctx) {
  const members = await listMembers(); const by = new Map(members.map(x => [x.id, x]));
  const present = m.attendeeIds.map(id => by.get(id)?.name).filter(Boolean).sort();
  const dr = drawer({
    title: m.title, subtitle: `${esc(KINDS[m.kind])} · ${fmtDate(m.heldOn)}${m.location ? ` · ${esc(m.location)}` : ''}`,
    body: `<div class="stack">
      ${m.status === 'draft' ? alertBox('warn', 'Draft: only officers can see this. Finalise it to publish the minutes to members. Final minutes cannot be edited.') : alertBox('ok', `Final${m.finalizedAt ? ` · ${fmtDate(m.finalizedAt.slice(0, 10))}` : ''}. These minutes can no longer be changed.`)}
      ${m.agenda ? `<section><h4>Agenda</h4><p class="prewrap">${nl(m.agenda)}</p></section>` : ''}
      <section><h4>Minutes</h4><p class="prewrap">${m.minutes ? nl(m.minutes) : '<span class="hint">No minutes yet.</span>'}</p></section>
      <section><h4>Present (${present.length})</h4><p>${present.length ? present.map(esc).join(', ') : '<span class="hint">Attendance not recorded.</span>'}</p></section></div>`,
    footer: `${manage && m.status === 'draft' ? `<button class="btn" data-edit>${icon('edit', 16)}Edit</button><button class="btn primary" data-fin>${icon('check', 16)}Finalise minutes</button>` : ''}<button class="btn" data-print>${icon('printer', 16)}Print</button>`,
  });
  dr.foot.querySelector('[data-print]').addEventListener('click', () => printPage());
  dr.foot.querySelector('[data-edit]')?.addEventListener('click', () => { dr.close(); editMeeting(m, mount, ctx); });
  dr.foot.querySelector('[data-fin]')?.addEventListener('click', async () => {
    if (!await confirmDialog('Final minutes are locked: nobody can change them afterwards, and every member will be able to read them.', { title: 'Finalise these minutes?', confirmLabel: 'Finalise' })) return;
    try { await rpc('rpc_finalize_meeting', { p_id: m.id }); invalidate(); dr.close(); toast('Minutes finalised.', 'success'); renderAssembly(mount, ctx); } catch (e) { toast(e.message, 'error'); }
  });
}

async function editMeeting(m, mount, ctx) {
  const members = (await listMembers()).filter(x => x.status === 'active');
  const ok = await modal({
    title: m ? 'Edit meeting (draft)' : 'Record a meeting', size: 'lg',
    body: `<div class="stack-sm"><div class="form-grid">
        <label>Title<input name="title" required maxlength="140" value="${esc(m?.title || '')}" placeholder="e.g. December regular meeting"></label>
        <label>Type<select name="kind">${Object.entries(KINDS).map(([k, v]) => `<option value="${k}" ${m?.kind === k ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select></label>
        <label>Date held<input type="date" name="held" required max="${today()}" value="${m?.heldOn || today()}"></label>
        <label>Place<input name="loc" value="${esc(m?.location || '')}" placeholder="e.g. Faculty room"></label></div>
      <fieldset class="attend"><legend>Who was present <button type="button" class="btn sm" id="allAtt">Select all</button></legend>
        <div class="attend-grid">${members.map(x => `<label class="check"><input type="checkbox" name="att" value="${x.id}" ${m?.attendeeIds.includes(x.id) ? 'checked' : ''}> ${esc(x.name)}</label>`).join('')}</div></fieldset>
      <label>Agenda<textarea name="agenda" rows="3">${esc(m?.agenda || '')}</textarea></label>
      <label>Minutes<textarea name="minutes" rows="8" placeholder="What was discussed and decided…">${esc(m?.minutes || '')}</textarea><span class="hint">Saved as a draft. You can finalise it afterwards.</span></label></div>`,
    onOpen: api => api.root.querySelector('#allAtt').addEventListener('click', () => { const boxes = [...api.root.querySelectorAll('input[name=att]')]; const on = boxes.some(b => !b.checked); boxes.forEach(b => (b.checked = on)); }),
    actions: [{ label: 'Cancel', value: false }, { label: 'Save draft', kind: 'primary', onClick: async api => {
      const f = api.form.elements, att = [...api.root.querySelectorAll('input[name=att]:checked')].map(b => b.value);
      await rpc('rpc_save_meeting', { p_id: m?.id || null, p_title: f.title.value, p_kind: f.kind.value, p_held_on: f.held.value, p_location: f.loc.value, p_attendees: att, p_agenda: f.agenda.value, p_minutes: f.minutes.value });
    } }],
  });
  if (ok) { invalidate(); toast('Meeting saved as a draft.', 'success'); renderAssembly(mount, ctx); }
}

/* ---------------- Votes ---------------- */
const pct = (n, t) => (t ? `${Math.round((n / t) * 100)}%` : '0%');

async function paintVotes(pane, polls, myVotes, { manage, isMember, mount, ctx }) {
  const rows = [...polls].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  if (!rows.length) { pane.innerHTML = emptyState('No votes yet', manage ? 'Create a vote for the general assembly: one secret ballot per member.' : 'When officers open a vote it will appear here.'); return; }
  const results = new Map(await Promise.all(rows.map(async p => [p.id, await rpc('rpc_poll_results', { p_poll: p.id }).catch(() => null)])));
  const mine = new Map(myVotes.map(v => [v.pollId, v.optionIdx]));
  pane.innerHTML = rows.map(p => {
    const r = results.get(p.id), open = r?.status === 'open', voted = mine.get(p.id);
    const head = `<div class="card-head"><h3>${esc(p.question)}</h3><div class="spacer"></div>${badgeForStatus(open ? 'open' : 'closed', open ? 'Open' : 'Closed')}</div>${p.description ? `<p class="hint prewrap">${nl(p.description)}</p>` : ''}`;
    const turnout = r ? `<p class="hint">${r.total_votes} of ${r.eligible} members voted (${pct(r.total_votes, r.eligible)})${p.closesOn && open ? ` · closes ${fmtDate(p.closesOn)}` : ''}</p>` : '';
    let body;
    if (!open && r?.counts) {
      const top = Math.max(...r.counts);
      body = `<div class="stack-sm">${p.options.map((o, i) => `<div class="res"><div class="res-l"><span>${esc(o)}${r.counts[i] === top && top > 0 ? ' <span class="badge ok">Most votes</span>' : ''}</span><b>${r.counts[i]} · ${pct(r.counts[i], r.total_votes)}</b></div>
          <div class="meter ${r.counts[i] === top && top > 0 ? 'ok' : 'warn'}" role="img" aria-label="${pct(r.counts[i], r.total_votes)}"><span style="width:${r.total_votes ? (r.counts[i] / r.total_votes) * 100 : 0}%"></span></div></div>`).join('')}</div>${turnout}
        ${isMember ? `<p class="hint">${voted === undefined ? 'You did not vote.' : `You voted: ${esc(p.options[voted])}.`}</p>` : ''}`;
    } else if (open && isMember) {
      body = `<fieldset class="ballot" data-poll="${p.id}"><legend class="sr-only">Your vote</legend>${p.options.map((o, i) => `<label class="opt"><input type="radio" name="b-${p.id}" value="${i}" ${voted === i ? 'checked' : ''}> <span>${esc(o)}</span></label>`).join('')}
        <div class="row" style="margin-top:.6rem"><button class="btn primary" data-cast="${p.id}">${voted === undefined ? 'Cast my vote' : 'Change my vote'}</button>${voted !== undefined ? '<span class="hint">Your vote is recorded. You can change it until the vote closes.</span>' : ''}</div></fieldset>${turnout}
        <p class="hint">${icon('shield', 14)} Secret ballot: nobody, including the officers, can see how you voted.</p>`;
    } else {
      body = `${turnout}<p class="hint">Results stay hidden until the vote is closed, so early totals cannot influence the rest.</p>${manage ? `<div class="row"><button class="btn" data-close="${p.id}">Close vote and show results</button></div>` : ''}`;
    }
    return `<article class="card poll">${head}${body}</article>`;
  }).join('');
  pane.querySelectorAll('[data-cast]').forEach(b => b.addEventListener('click', async () => {
    const sel = pane.querySelector(`input[name="b-${b.dataset.cast}"]:checked`);
    if (!sel) { toast('Choose an option first.', 'error'); return; }
    b.disabled = true;
    try { await rpc('rpc_cast_vote', { p_poll: b.dataset.cast, p_option: Number(sel.value) }); invalidate(); toast('Your vote is recorded.', 'success'); renderAssembly(mount, ctx); }
    catch (e) { toast(e.message, 'error'); b.disabled = false; }
  }));
  pane.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', async () => {
    if (!await confirmDialog('Voting stops and the results become visible to everyone. This cannot be undone.', { title: 'Close this vote?', confirmLabel: 'Close vote', danger: true })) return;
    try { await rpc('rpc_close_poll', { p_poll: b.dataset.close }); invalidate(); toast('Vote closed.', 'success'); renderAssembly(mount, ctx); } catch (e) { toast(e.message, 'error'); }
  }));
}

async function newPoll(mount, ctx, meetings) {
  const ok = await modal({
    title: 'New vote', size: 'md', subtitle: 'A secret ballot: each active member gets one vote.',
    body: `<div class="stack-sm"><label>Question<input name="q" required maxlength="300" placeholder="e.g. Raise the minimum contribution to ₱100?"></label>
      <label>Details (optional)<textarea name="desc" rows="3"></textarea></label>
      <label>Options, one per line (2 to 8)<textarea name="opts" rows="4" required>Yes\nNo\nAbstain</textarea></label>
      <div class="form-grid"><label>Closes on (optional)<input type="date" name="closes" min="${today()}"></label>
      <label>Linked meeting<select name="mt"><option value="">None</option>${[...meetings].sort((a, b) => b.heldOn.localeCompare(a.heldOn)).map(x => `<option value="${x.id}">${esc(x.title)} · ${fmtDate(x.heldOn)}</option>`).join('')}</select></label></div></div>`,
    actions: [{ label: 'Cancel', value: false }, { label: 'Open vote', kind: 'primary', onClick: async api => {
      const f = api.form.elements, opts = f.opts.value.split('\n').map(x => x.trim()).filter(Boolean);
      await rpc('rpc_create_poll', { p_question: f.q.value, p_description: f.desc.value, p_options: opts, p_closes_on: f.closes.value || null, p_meeting: f.mt.value || null });
    } }],
  });
  if (ok) { invalidate(); toast('Vote opened.', 'success'); renderAssembly(mount, ctx); }
}


/* ---------------- Group updates: what the officers shared with the group chat (read-only, from the audit trail) ---------------- */
const SHARE_KIND = { collections: 'Collections', payments: 'Payments', loans: 'Loans', unpaid: 'Unpaid' };
async function paintShared(pane) {
  pane.innerHTML = '<p class="hint">Loading…</p>';
  try {
    const rows = await rpc('rpc_group_updates', { p_limit: 40 });
    if (!rows?.length) { pane.innerHTML = emptyState('Nothing shared yet', 'When the officers post an update to the group chat, a copy appears here.'); return; }
    pane.innerHTML = `<p class="hint" style="margin:0">These are the updates the officers posted to the group chat, newest first. Only names, amounts and dates that were shared with the group are shown.</p>`
      + rows.map(r => `<article class="card notice"><div class="card-head"><h3>${esc(SHARE_KIND[r.kind] || 'Update')}</h3><div class="spacer"></div><span class="hint">${fmtDate(String(r.at).slice(0, 10))}</span></div><p class="prewrap">${nl(r.text || '')}</p></article>`).join('');
  } catch (e) {
    pane.innerHTML = /function|schema|0026/i.test(e.message) ? alertBox('warn', 'This page needs database migration <b>0026_ops_improvements.sql</b>.') : alertBox('danger', esc(e.message));
  }
}
