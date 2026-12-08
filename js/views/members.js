/* Member directory (search, filter, paginate) with a profile drawer. */

import { openStatement } from '../statement.js';
import { openCycleSoa } from '../cyclesoa.js';
import { openLoanForm } from '../loanform.js';
import { openMemberCleanup } from '../membercleanup.js';
import {
  esc, money, icon, kpi, pageHeader, modal, confirmDialog, toast, drawer, actionMenu, badgeForStatus, emptyState,
  paginate, pageSize, pagerHtml, bindPager, debounce, fmtDate, initials, alertBox, toCSV, download, pesosPlain,
} from '../ui.js';
import { can, createUser, resetPassword } from '../auth.js';
import { all, byIndex } from '../db.js';
import { listMembers, createMember, updateMember, memberStatement, loanOutstanding } from '../domain.js';
import { today } from '../ledger.js';
import { memberSummaries, blankSummary, nextMemberNo, nextInstalment, loanOverdue } from '../queries.js';

const st = { q: '', status: 'active', filter: 'all', sort: 'no', page: 1 };

const randomPin = () => { const A = 'abcdefghjkmnpqrstuvwxyz23456789'; const b = crypto.getRandomValues(new Uint8Array(12)); return Array.from(b, x => A[x % A.length]).join(''); };
const slugUser = no => no.toLowerCase().replace(/[^a-z0-9]/g, '');

export async function renderMembers(mount, ctx) {
  const user = ctx.user;
  const canManage = can('member.manage');
  const [members, sums, users] = await Promise.all([listMembers(), memberSummaries(), all('users')]);
  const sum = id => sums.get(id) || blankSummary();
  const loginOf = new Map(users.filter(u => u.memberId).map(u => [u.memberId, u]));

  if (ctx.params.get('new') === '1' && canManage) { ctx.params.delete('new'); history.replaceState(null, '', '#/members'); setTimeout(() => addMember(), 0); }

  const counts = { active: members.filter(m => m.status === 'active').length, inactive: members.filter(m => m.status !== 'active').length };

  function filtered() {
    const q = st.q.trim().toLowerCase();
    let rows = members.filter(m => {
      if (st.status !== 'all' && m.status !== st.status) return false;
      if (q && !(m.name.toLowerCase().includes(q) || m.memberNo.toLowerCase().includes(q) || (m.contact || '').toLowerCase().includes(q))) return false;
      const s = sum(m.id);
      if (st.filter === 'loans' && !s.activeLoans) return false;
      if (st.filter === 'overdue' && !s.overdue) return false;
      if (st.filter === 'nosavings' && s.balance > 0) return false;
      return true;
    });
    const by = {
      no: (a, b) => a.memberNo.localeCompare(b.memberNo, undefined, { numeric: true }),
      name: (a, b) => a.name.localeCompare(b.name),
      savings: (a, b) => sum(b.id).balance - sum(a.id).balance,
      loan: (a, b) => sum(b.id).outstanding - sum(a.id).outstanding,
    }[st.sort];
    return rows.sort(by);
  }

  mount.innerHTML = `
    ${pageHeader({
      title: 'Members',
      subtitle: `${counts.active} active${counts.inactive ? ` · ${counts.inactive} inactive` : ''}`,
      actions: `<button class="btn" id="exportMembers">${icon('download', 16)}Export</button>${canManage ? `<button class="btn primary" id="addMember">${icon('plus', 17)}Add member</button>` : ''}`,
    })}
    <div class="card flush">
      <div class="card-head" style="gap:.6rem">
        <div class="toolbar" style="flex:1">
          <div class="search">${icon('search', 16)}<input id="q" type="search" placeholder="Search name, no. or contact" value="${esc(st.q)}" aria-label="Search members"></div>
          <select id="fStatus" aria-label="Status"><option value="active">Active</option><option value="inactive">Inactive</option><option value="all">All statuses</option></select>
          <select id="fFilter" aria-label="Filter"><option value="all">Everyone</option><option value="loans">Has active loan</option><option value="overdue">Overdue loan</option><option value="nosavings">No savings yet</option></select>
          <select id="fSort" aria-label="Sort"><option value="no">Sort: Member no.</option><option value="name">Sort: Name</option><option value="savings">Sort: Savings (high)</option><option value="loan">Sort: Loan balance (high)</option></select>
        </div>
      </div>
      <div id="list"></div>
    </div>`;

  mount.querySelector('#fStatus').value = st.status;
  mount.querySelector('#fFilter').value = st.filter;
  mount.querySelector('#fSort').value = st.sort;

  function paintList() {
    const rows = filtered();
    const p = paginate(rows, st.page, pageSize(25));
    st.page = p.page;
    const list = mount.querySelector('#list');
    list.innerHTML = rows.length ? `
      <div class="tbl-wrap" style="max-height:none"><table class="rtable">
        <thead><tr><th>Member</th><th class="hide-m">Contact</th><th class="num">Savings</th><th class="num">Loan balance</th><th class="hide-m">Last contribution</th><th>Status</th></tr></thead>
        <tbody>${p.rows.map(m => {
          const s = sum(m.id);
          return `<tr class="click" tabindex="0" data-id="${m.id}" aria-label="Open ${esc(m.name)}">
            <td class="lead" data-label="Member"><div class="cell-main">${esc(m.name)}</div><div class="cell-sub">${esc(m.memberNo)}</div></td>
            <td class="hide-m" data-label="Contact">${esc(m.contact || '—')}</td>
            <td class="num" data-label="Savings">${money(s.balance)}</td>
            <td class="num" data-label="Loan balance">${s.outstanding ? `${money(s.outstanding)}${s.overdue ? ' <span class="badge danger">Overdue</span>' : ''}` : '—'}</td>
            <td class="hide-m" data-label="Last contribution">${s.lastDate ? fmtDate(s.lastDate) : '—'}</td>
            <td data-label="Status">${badgeForStatus(m.status)}</td></tr>`;
        }).join('')}</tbody></table></div>${pagerHtml(p)}`
      : emptyState(st.q || st.filter !== 'all' ? 'Try a different search or clear the filters.' : 'Add your first member to get started.', {
          title: st.q || st.filter !== 'all' ? 'No members match' : 'No members yet', ic: 'users',
          action: canManage && !st.q && st.filter === 'all' ? `<button class="btn primary" data-add>${icon('plus', 16)}Add member</button>` : '' });
    list.querySelectorAll('tr.click').forEach(tr => {
      const open = () => openProfile(tr.dataset.id);
      tr.addEventListener('click', open);
      tr.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
    });
    list.querySelector('[data-add]')?.addEventListener('click', () => addMember());
    bindPager(list, n => { st.page = n; paintList(); });
  }
  paintList();

  mount.querySelector('#q').addEventListener('input', debounce(e => { st.q = e.target.value; st.page = 1; paintList(); }));
  mount.querySelector('#fStatus').addEventListener('change', e => { st.status = e.target.value; st.page = 1; paintList(); });
  mount.querySelector('#fFilter').addEventListener('change', e => { st.filter = e.target.value; st.page = 1; paintList(); });
  mount.querySelector('#fSort').addEventListener('change', e => { st.sort = e.target.value; st.page = 1; paintList(); });
  mount.querySelector('#addMember')?.addEventListener('click', () => addMember());
  mount.querySelector('#exportMembers').addEventListener('click', () => {
    download(`members-${today()}.csv`, toCSV(filtered(), [
      { label: 'Member No', value: m => m.memberNo }, { label: 'Name', value: m => m.name }, { label: 'Contact', value: m => m.contact },
      { label: 'Status', value: m => m.status }, { label: 'Savings', value: m => pesosPlain(sum(m.id).balance) },
      { label: 'Loan balance', value: m => pesosPlain(sum(m.id).outstanding) },
    ]), 'text/csv');
  });

  /* ---------- Profile drawer ---------- */
  async function openProfile(id) {
    const stmt = await memberStatement(id);
    const m = stmt.member;
    const login = loginOf.get(id);
    const loans = [...stmt.loans].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const recent = [...stmt.ledger].reverse().slice(0, 8);

    const d = drawer({
      title: m.name,
      subtitle: `${esc(m.memberNo)} · joined ${fmtDate(m.joinedAt)} · ${badgeForStatus(m.status)}`,
      body: `
        <div class="grid g3">
          ${kpi({ label: 'Savings', value: money(stmt.balance), size: 'sm', ic: 'wallet' })}
          ${kpi({ label: 'Contributed', value: money(stmt.totalContributed), size: 'sm' })}
          ${kpi({ label: 'Loan balance', value: money(stmt.outstanding), size: 'sm', tone: stmt.outstanding ? 'gold' : '', ic: 'landmark' })}
        </div>
        <div class="card">
          <div class="card-head"><h3>Loans</h3></div>
          ${loans.length ? `<div class="stack-sm">${loans.map(l => { const od = loanOverdue(l); const nx = nextInstalment(l);
            return `<div class="row" style="justify-content:space-between;border-bottom:1px solid var(--line);padding-bottom:.5rem">
              <div><b>${money(l.principal)}</b> <span class="hint">· ${l.termMonths} mo · ${fmtDate(l.createdAt.slice(0, 10))}</span>
              ${nx ? `<div class="hint">Next ${money(nx.owed)} due ${fmtDate(nx.dueDate)}</div>` : ''}</div>
              ${badgeForStatus(od.count ? 'overdue' : l.status)}</div>`; }).join('')}</div>` : '<p class="hint">No loans.</p>'}
        </div>
        <div class="card">
          <div class="card-head"><h3>Recent savings activity</h3></div>
          ${recent.length ? `<div class="tbl-wrap recent-tx"><table><tbody>${recent.map(t => `<tr><td>${fmtDate(t.date)}</td><td>${badgeForStatus(t.type)}</td>
            <td class="num ${t.type === 'withdrawal' ? 'neg' : ''}">${t.type === 'withdrawal' ? '−' : ''}${money(t.amount)}</td><td class="num hint">${money(t.balance)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="hint">No savings activity yet.</p>'}
        </div>
        <div class="card">
          <div class="card-head"><h3>Details</h3></div>
          <dl class="kv"><dt>Contact</dt><dd>${m.contact ? `<a href="tel:${esc(String(m.contact).replace(/[^0-9+]/g, ''))}">${esc(m.contact)}</a>` : '—'}</dd><dt>Address</dt><dd>${esc(m.address || '—')}</dd>
            <dt>Portal login</dt><dd>${login ? `${esc(login.username)} · ${login.status === 'active' ? 'active' : 'deactivated'}` : 'None'}</dd></dl>
        </div>`,
      footer: `<div class="foot-stack">
        ${(can('tx.post') || can('loan.prepare')) && m.status === 'active' ? `<div class="foot-main">
          ${can('tx.post') ? `<a class="btn primary" href="#/collections?member=${m.id}" data-x>${icon('banknote', 16)}Record contribution</a>` : ''}
          ${can('loan.prepare') ? `<a class="btn" href="#/loans?new=1&member=${m.id}" data-x>${icon('landmark', 16)}New loan</a>` : ''}</div>` : ''}
        <div class="foot-sub">
          <button class="btn" data-docs>${icon('file', 16)}Documents${icon('chevup', 14)}</button>
          ${canManage ? `<button class="btn" data-edit>${icon('edit', 16)}Edit</button>` : ''}
          ${canManage || can('user.manage') || can('policy.manage') ? `<button class="btn" data-more aria-label="More actions">${icon('more', 16)}More</button>` : ''}
        </div></div>`,
    });
    d.foot.querySelectorAll('[data-x]').forEach(a => a.addEventListener('click', () => d.close()));
    const openStmt = () => { d.close(); openStatement(m.id); };
    const openSoa = async () => { try { d.close(); await openCycleSoa(m.id); } catch (e) { toast(e.message, 'error'); } };
    const openLform = () => { d.close(); openLoanForm({ memberId: m.id }); };
    actionMenu(d.foot.querySelector('[data-docs]'), [
      { label: 'Statement of savings and loans', icon: 'file', onClick: openStmt },
      { label: 'Cycle statement of account', icon: 'file', onClick: openSoa },
      { label: 'Loan application form', icon: 'printer', onClick: openLform },
    ]);
    d.foot.querySelector('[data-edit]')?.addEventListener('click', async () => { if (await editMember(m)) { d.close(); ctx.reload(); } });
    const toggleStatus = async () => {
      const next = m.status === 'active' ? 'inactive' : 'active';
      const warn = next === 'inactive' && (stmt.outstanding || stmt.balance)
        ? `${m.name} still has ${money(stmt.balance)} in savings${stmt.outstanding ? ` and ${money(stmt.outstanding)} in loans` : ''}. Deactivating does not remove or pay out anything; it only stops new transactions.` : '';
      if (!await confirmDialog(`${next === 'inactive' ? 'Deactivate' : 'Reactivate'} ${m.name}?`, { danger: next === 'inactive', confirmLabel: next === 'inactive' ? 'Deactivate' : 'Reactivate', detail: warn })) return;
      await updateMember(m.id, { status: next }, user);
      toast(`${m.name} is now ${next}.`, 'success'); d.close(); ctx.reload();
    };
    const more = [];
    if (canManage && !login) more.push({ label: 'Create portal login', icon: 'key', onClick: async () => { if (await createLogin(m)) { d.close(); ctx.reload(); } } });
    if (can('user.manage') && login) more.push({ label: 'Reset password', icon: 'key', onClick: () => resetPin(login) });
    if (can('policy.manage')) more.push({ label: 'Fix an entry or merge a duplicate…', icon: 'history', onClick: async () => { if (await openMemberCleanup(m)) { d.close(); ctx.reload(); } } });
    if (canManage) { if (more.length) more.push({ divider: true }); more.push({ label: m.status === 'active' ? 'Deactivate member' : 'Reactivate member', icon: m.status === 'active' ? 'circlex' : 'circlecheck', danger: m.status === 'active', onClick: toggleStatus }); }
    const moreBtn = d.foot.querySelector('[data-more]');
    if (moreBtn) { if (more.length) actionMenu(moreBtn, more); else moreBtn.remove(); }
  }

  /* ---------- Add / edit ---------- */
  async function addMember() {
    const suggested = await nextMemberNo();
    let created = null;
    const done = await modal({
      title: 'Add member', subtitle: 'Basic details. You can add a portal login now or later.', size: 'lg',
      body: `
        <div class="form-grid">
          <label>Member no.<input name="memberNo" required value="${esc(suggested)}"><span class="hint">Suggested from the last number used.</span></label>
          <label>Full name<input name="name" required autocomplete="off" autofocus></label>
          <label>Mobile number<input name="contact" inputmode="tel" placeholder="09xx xxx xxxx"></label>
          <label>Date joined<input name="joinedAt" type="date" value="${today()}"></label>
          <label class="full">Address<input name="address"></label>
        </div>
        <label class="check"><input type="checkbox" name="createAccount" id="mkLogin"> Give this member a login so they can view their own savings and loans</label>
        <div class="form-grid" id="loginFields" hidden>
          <label>Username<input name="username" autocomplete="off" autocapitalize="none"></label>
          <label>Temporary password<span class="row" style="flex-wrap:nowrap"><input name="pin" value="${randomPin()}" autocomplete="off"><button type="button" class="btn" data-gen aria-label="Generate new password">${icon('refresh', 16)}</button></span><span class="hint">At least 10 characters. Tell the member to keep it private and change it after first sign-in.</span></label>
        </div>`,
      actions: [
        { label: 'Cancel', value: false },
        { label: 'Add member', kind: 'primary', onClick: async api => {
          const d = Object.fromEntries(api.data());
          if (!String(d.name || '').trim()) throw new Error('Enter the member’s full name.');
          const wantsLogin = d.createAccount === 'on';
          const username = (d.username || slugUser(d.memberNo)).trim();
          if (wantsLogin && String(d.pin || '').length < 10) throw new Error('The temporary password must be at least 10 characters.');
          const memberId = await createMember(d);
          const member = { id: memberId, name: String(d.name).trim() };
          created = { member };
          if (wantsLogin) {
            try { await createUser({ name: member.name, username, password: d.pin, role: 'member', memberId: member.id }); created.login = { username, pin: d.pin }; }
            catch (e) { created.loginError = e.message; }
          }
        } },
      ],
    });
    if (!done || !created) return;
    ctx.reload();
    toast(`${created.member.name} added.`, 'success');
    if (created.loginError) toast(`Member saved, but the login failed: ${created.loginError}`, 'error');
    if (created.login) await credentialsReceipt(created.member, created.login);
  }

  /** Shown once: the PIN is only ever visible here. */
  function credentialsReceipt(member, login) {
    return modal({
      title: 'Login created', subtitle: `Share these with ${esc(member.name)} privately. The password can’t be viewed again.`, size: 'sm',
      body: `<div class="receipt"><dl class="kv"><dt>Username</dt><dd><code>${esc(login.username)}</code></dd><dt>Temporary password</dt><dd><code style="font-size:1.1rem">${esc(login.pin)}</code></dd></dl></div>`,
      actions: [
        { label: 'Copy', onClick: async () => { try { await navigator.clipboard.writeText(`Username: ${login.username}\nPassword: ${login.pin}`); toast('Copied.', 'success'); } catch { toast('Couldn’t copy. Write it down instead.', 'warn'); } return false; } },
        { label: 'Done', kind: 'primary' },
      ],
    });
  }

  async function editMember(m) {
    return modal({
      title: `Edit ${m.name}`, size: 'lg',
      body: `<div class="form-grid">
        <label>Member no.<input value="${esc(m.memberNo)}" readonly><span class="hint">Member numbers can’t be changed.</span></label>
        <label>Full name<input name="name" required value="${esc(m.name)}"></label>
        <label>Mobile number<input name="contact" value="${esc(m.contact || '')}"></label>
        <label>Address<input name="address" value="${esc(m.address || '')}"></label></div>`,
      actions: [{ label: 'Cancel', value: false }, { label: 'Save changes', kind: 'primary', onClick: async api => {
        const d = Object.fromEntries(api.data());
        if (!String(d.name).trim()) throw new Error('Name can’t be empty.');
        await updateMember(m.id, { name: d.name.trim(), contact: d.contact.trim(), address: d.address.trim() }, user);
        toast('Member updated.', 'success');
      } }],
    });
  }

  async function createLogin(m) {
    let made = null;
    const ok = await modal({
      title: `Create login for ${m.name}`, size: 'sm',
      body: `<label>Username<input name="username" value="${esc(slugUser(m.memberNo))}" autocapitalize="none"></label>
        <label>Temporary password<span class="row" style="flex-wrap:nowrap"><input name="pin" value="${randomPin()}"><button type="button" class="btn" data-gen aria-label="Generate new password">${icon('refresh', 16)}</button></span></label>`,
      actions: [{ label: 'Cancel', value: false }, { label: 'Create login', kind: 'primary', onClick: async api => {
        const d = Object.fromEntries(api.data());
        await createUser({ name: m.name, username: d.username, password: d.pin, role: 'member', memberId: m.id });
        made = { username: d.username, pin: d.pin };
      } }],
    });
    if (ok && made) { await credentialsReceipt(m, made); return true; }
    return false;
  }

  async function resetPin(login) {
    let made = null;
    const ok = await modal({
      title: `Reset password for ${login.name}`, size: 'sm',
      body: `<label>New temporary password<span class="row" style="flex-wrap:nowrap"><input name="pin" value="${randomPin()}" required><button type="button" class="btn" data-gen aria-label="Generate new password">${icon('refresh', 16)}</button></span></label>`,
      actions: [{ label: 'Cancel', value: false }, { label: 'Reset password', kind: 'primary', onClick: async api => {
        const pin = api.data().get('pin');
        await resetPassword(login.id, pin);
        made = { username: login.username, pin };
      } }],
    });
    if (ok && made) await credentialsReceipt({ name: login.name }, made);
  }
}

/* PIN generator buttons inside any modal. */
document.addEventListener('click', e => {
  const b = e.target.closest('[data-gen]');
  if (b) { const inp = b.parentElement.querySelector('input'); if (inp) inp.value = randomPin(); }
  const t = e.target.closest('#mkLogin');
  if (t) {
    const f = document.getElementById('loginFields'); if (!f) return;
    f.hidden = !t.checked;
    const u = f.querySelector('[name=username]');
    if (t.checked && u && !u.value) { const no = t.closest('form').querySelector('[name=memberNo]').value; u.value = slugUser(no); }
  }
});
