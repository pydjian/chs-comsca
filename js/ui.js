/* UI toolkit: escaping, formatting, toasts, accessible modal + drawer, tabs,
   segmented controls, pagination, searchable member picker, money inputs, CSV. */

import { icon } from './icons.js';
export { icon };

/* ---------------- Basics ---------------- */

export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

export function h(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

export const money = cents =>
  (Number(cents || 0) / 100).toLocaleString('en-PH', { style: 'currency', currency: 'PHP' });

/** Whole pesos without decimals for compact chart labels. */
export const moneyShort = cents => {
  const v = Number(cents || 0) / 100;
  if (Math.abs(v) >= 1_000_000) return '₱' + (v / 1_000_000).toFixed(1) + 'M';
  if (Math.abs(v) >= 10_000) return '₱' + Math.round(v / 1000) + 'k';
  return '₱' + Math.round(v).toLocaleString('en-PH');
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function fmtDate(iso) {
  if (!iso) return '—';
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
  if (!y) return String(iso);
  return `${MONTHS[m - 1]} ${d}, ${y}`;
}
export function fmtDateTime(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('en-PH', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Manila' });
}
export function daysBetween(aIso, bIso) {
  return Math.round((new Date(bIso + 'T00:00:00') - new Date(aIso + 'T00:00:00')) / 86_400_000);
}
export function initials(name) {
  return String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map(s => s[0].toUpperCase()).join('');
}
export function debounce(fn, ms = 180) {
  let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

/** "1,500.50" / "₱1500" → integer centavos, or null when invalid. No float maths. */
export function parsePesos(input) {
  const s = String(input ?? '').replace(/[₱,\s]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const [w, f = ''] = s.split('.');
  return Number(w) * 100 + Number(f.padEnd(2, '0'));
}
export const centsToInput = c => (Number(c || 0) / 100).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Money text field. Pair with parsePesos(). Reformats on blur (see listener below). */
export function moneyField({ name, label, value = null, required = true, hint = '', placeholder = '0.00', id = '', cls = '' }) {
  const v = value == null || value === '' ? '' : centsToInput(value);
  return `<label class="${cls}">${esc(label)}
    <span class="affix"><span>₱</span><input name="${esc(name)}" ${id ? `id="${id}"` : ''} data-money inputmode="decimal" autocomplete="off"
      placeholder="${esc(placeholder)}" value="${esc(v)}" ${required ? 'required' : ''}></span>
    ${hint ? `<span class="hint">${hint}</span>` : ''}</label>`;
}
document.addEventListener('focusout', e => {
  const el = e.target;
  if (el?.matches?.('input[data-money]')) {
    const c = parsePesos(el.value);
    if (c != null) el.value = centsToInput(c);
    el.setAttribute('aria-invalid', el.value && c == null ? 'true' : 'false');
  }
});

/* ---------------- Feedback ---------------- */

export function toast(message, kind = 'info', { action } = {}) {
  const root = document.getElementById('toasts');
  if (!root) return;
  const node = h(`<div class="toast ${kind}" role="${kind === 'error' ? 'alert' : 'status'}"><span></span></div>`);
  node.firstElementChild.textContent = message;
  if (action) {
    const b = h(`<button class="btn sm">${esc(action.label)}</button>`);
    b.addEventListener('click', () => { action.onClick(); node.remove(); });
    node.appendChild(b);
  }
  root.appendChild(node);
  setTimeout(() => node.remove(), action ? 12000 : (kind === 'error' ? 7000 : 4200));
  return node;
}

export function alertBox(kind, html, ic) {
  const i = ic || { info: 'info', ok: 'circlecheck', warn: 'warn', danger: 'warn' }[kind];
  return `<div class="alert ${kind}" role="${kind === 'danger' ? 'alert' : 'note'}">${icon(i, 18)}<div>${html}</div></div>`;
}

export function emptyState(message, { title = '', ic = 'inbox', action = '' } = {}) {
  return `<div class="empty"><div class="ei">${icon(ic, 24)}</div>${title ? `<b>${esc(title)}</b>` : ''}<p>${esc(message)}</p>${action}</div>`;
}

export function skeleton(kind = 'page') {
  if (kind === 'table') return `<div class="stack-sm" aria-busy="true"><div class="skel skel-line"></div><div class="skel skel-line"></div><div class="skel skel-line"></div></div>`;
  return `<div class="grid g4" aria-busy="true" aria-label="Loading"><div class="skel skel-card"></div><div class="skel skel-card"></div><div class="skel skel-card"></div><div class="skel skel-card"></div></div><div class="skel skel-block"></div>`;
}

const STATUS_MAP = {
  active: ['ok', 'Active'], closed: ['neutral', 'Closed'], pending: ['warn', 'Pending approval'],
  approved: ['info', 'Approved'], rejected: ['danger', 'Rejected'], paid: ['ok', 'Paid'],
  overdue: ['danger', 'Overdue'], inactive: ['neutral', 'Inactive'], open: ['neutral', 'Open'],
  contribution: ['ok', 'Contribution'], withdrawal: ['warn', 'Withdrawal'],
};
export function badgeForStatus(status, label) {
  const [tone, text] = STATUS_MAP[status] || ['neutral', status];
  return `<span class="badge ${tone}">${esc(label || text)}</span>`;
}

/* ---------------- Page chrome ---------------- */

export function pageHeader({ title, subtitle = '', actions = '' }) {
  return `<header class="page-head"><div class="ttl"><h1>${esc(title)}</h1>${subtitle ? `<p>${subtitle}</p>` : ''}</div>${actions ? `<div class="acts no-print">${actions}</div>` : ''}</header>`;
}

export function kpi({ label, value, sub = '', tone = '', ic = '', size = '' }) {
  return `<div class="kpi ${tone} ${size}"><div class="label">${esc(label)}</div><div class="value">${value}</div>${sub ? `<div class="sub">${sub}</div>` : ''}${ic ? `<span class="ic">${icon(ic, 17)}</span>` : ''}</div>`;
}

/* ---------------- Tabs & segmented ---------------- */

export function tabsHtml(tabs, active, id = 'tabs') {
  return `<div class="tabs" role="tablist" id="${id}">${tabs.map(t => `
    <button class="tab" role="tab" data-tab="${t.id}" aria-selected="${t.id === active}" tabindex="${t.id === active ? 0 : -1}">
      ${t.icon ? icon(t.icon, 16) : ''}${esc(t.label)}${t.count != null ? `<span class="count ${t.hot ? 'hot' : ''}">${t.count}</span>` : ''}
    </button>`).join('')}</div>`;
}
export function bindTabs(root, onChange, id = 'tabs') {
  const bar = root.querySelector('#' + id);
  if (!bar) return;
  const btns = [...bar.querySelectorAll('.tab')];
  btns.forEach((b, i) => {
    b.addEventListener('click', () => onChange(b.dataset.tab));
    b.addEventListener('keydown', e => {
      const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if (!d) return;
      e.preventDefault();
      const n = btns[(i + d + btns.length) % btns.length];
      n.focus(); onChange(n.dataset.tab);
    });
  });
}

export function segmented(name, options, value, extraClass = '') {
  return `<div class="seg ${extraClass}" role="radiogroup">${options.map(o => `
    <label><input type="radio" name="${name}" value="${o.value}" ${o.value === value ? 'checked' : ''}><span>${o.icon ? icon(o.icon, 15) : ''}${esc(o.label)}</span></label>`).join('')}</div>`;
}

/* ---------------- Pagination ---------------- */

/** Rows per page: shorter lists on phones, where each row is a tall card. */
export const pageSize = desktop => (window.matchMedia?.('(max-width:640px)').matches ? Math.min(10, desktop) : desktop);

export function paginate(rows, page = 1, size = 25) {
  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / size));
  const p = Math.min(Math.max(1, page), pages);
  const start = (p - 1) * size;
  return { rows: rows.slice(start, start + size), page: p, pages, total, from: total ? start + 1 : 0, to: Math.min(total, start + size) };
}
export function pagerHtml(p) {
  if (p.total === 0) return '';
  return `<div class="pager no-print"><span>Showing ${p.from}–${p.to} of ${p.total}</span><span class="spacer"></span>
    <button class="btn sm" data-page="${p.page - 1}" ${p.page <= 1 ? 'disabled' : ''} aria-label="Previous page">${icon('left', 15)}</button>
    <span>Page ${p.page} of ${p.pages}</span>
    <button class="btn sm" data-page="${p.page + 1}" ${p.page >= p.pages ? 'disabled' : ''} aria-label="Next page">${icon('right', 15)}</button></div>`;
}
export function bindPager(root, onPage) {
  root.querySelectorAll('[data-page]').forEach(b => b.addEventListener('click', () => onPage(Number(b.dataset.page))));
}

/* ---------------- Overlays (modal + drawer) ---------------- */

const overlayStack = [];
const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type=hidden]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

document.addEventListener('keydown', e => {
  const top = overlayStack[overlayStack.length - 1];
  if (!top) return;
  if (e.key === 'Escape') { e.preventDefault(); top.close(null); return; }
  if (e.key === 'Tab') {
    const f = [...top.el.querySelectorAll(FOCUSABLE)].filter(n => n.offsetParent !== null);
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
});

function openOverlay(el, { onClose }) {
  const prev = document.activeElement;
  const entry = {
    el,
    close(value) {
      if (!el.isConnected) return;
      const i = overlayStack.indexOf(entry);
      if (i >= 0) overlayStack.splice(i, 1);
      el.remove();
      if (!overlayStack.length) document.body.style.overflow = '';
      prev?.focus?.();
      onClose(value);
    },
  };
  overlayStack.push(entry);
  document.body.style.overflow = 'hidden';
  document.getElementById('modal-root').appendChild(el);
  return entry;
}

/** Six-digit code box for authenticator apps: six underlined slots, a live "n of 6" counter, digits only. */
export function codeField(label, name = 'code') {
  return `<label class="code-field"><span>${label}</span>
    <input class="code-input" name="${name}" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" placeholder="000000" spellcheck="false" autocapitalize="off" required aria-label="6-digit code" aria-describedby="${name}Hint">
    <small class="code-hint" id="${name}Hint" aria-live="polite">Enter all 6 digits</small></label>`;
}
/** Keeps only digits (so "123 456" pastes fine), caps at 6, updates the counter and enables `button` only when complete. */
export function wireCodeField(root, getButton, name = 'code') {
  const input = root.querySelector(`[name="${name}"]`), hint = root.querySelector(`#${name}Hint`);
  const sync = () => {
    const d = input.value.replace(/\D/g, '').slice(0, 6); if (input.value !== d) input.value = d;
    const ok = d.length === 6, left = 6 - d.length;
    hint.textContent = ok ? '✓ 6 digits entered' : d.length ? `${left} more digit${left === 1 ? '' : 's'} to go` : 'Enter all 6 digits';
    root.querySelector('.code-field')?.classList.toggle('ready', ok);
    const b = getButton(); if (b) b.disabled = !ok;
  };
  input.addEventListener('input', sync); sync(); return sync;
}

/**
 * printPage() prints what the user is looking at and nothing else.
 *  - A drawer or dialog is open: only that overlay prints, not the page underneath it (otherwise a statement, loan form or
 *    receipt comes out with the whole Members/Loans list in front of it).
 *  - printPage(node): prints only a copy of that element (e.g. a receipt inside a page).
 *  - Otherwise the page prints, minus the sidebar, top bar and anything marked .no-print.
 */
export function printPage(node = null) {
  const b = document.body; let sheet = null;
  if (node) { sheet = document.createElement('div'); sheet.id = 'print-sheet'; sheet.appendChild(node.cloneNode(true)); b.appendChild(sheet); b.classList.add('print-sheet'); }
  else if (overlayStack.length) b.classList.add('print-overlay');
  const done = () => { b.classList.remove('print-sheet', 'print-overlay'); sheet?.remove(); window.removeEventListener('afterprint', done); };
  window.addEventListener('afterprint', done);
  window.print();
  if (!('onafterprint' in window)) done();
}

/**
 * modal({ title, subtitle, body, actions, size })
 * onOpen(api) runs once the dialog is in the DOM (wire pickers, live previews).
 * action: { label, kind, value, onClick(api) } — onClick may throw (message shown inline)
 * or return false to keep the dialog open. Buttons lock while work is pending.
 */
export function modal({ title, subtitle = '', body, actions = [], size = '', onOpen = null }) {
  return new Promise(resolve => {
    const titleId = 'm' + Math.random().toString(36).slice(2, 8);
    const el = h(`
      <div class="backdrop">
        <div class="modal ${size}" role="dialog" aria-modal="true" aria-labelledby="${titleId}">
          <div class="modal-head"><div style="flex:1"><h3 id="${titleId}">${esc(title)}</h3>${subtitle ? `<p>${subtitle}</p>` : ''}</div>
            <button class="icon-btn" data-close aria-label="Close" style="color:var(--muted)">${icon('x', 18)}</button></div>
          <form class="modal-body" novalidate>${body}</form>
          <div class="modal-foot"><span class="err" data-error role="alert"></span></div>
        </div>
      </div>`);
    const foot = el.querySelector('.modal-foot');
    const form = el.querySelector('form');
    const errEl = el.querySelector('[data-error]');
    const entry = openOverlay(el, { onClose: resolve });

    const api = {
      root: el, form,
      data: () => new FormData(form),
      setError: m => { errEl.textContent = m || ''; },
      close: v => entry.close(v),
    };

    const btns = actions.map(a => {
      const b = h(`<button class="btn ${a.kind || ''}" type="button">${esc(a.label)}</button>`);
      b.addEventListener('click', async () => {
        api.setError('');
        if (a.onClick) {
          btns.forEach(x => x.disabled = true);
          const label = b.innerHTML;
          if (a.kind === 'primary' || a.kind === 'danger' || a.kind === 'gold') b.innerHTML = `<span class="spinner"></span>Working…`;
          try {
            const r = await a.onClick(api);
            if (r === false) { b.innerHTML = label; btns.forEach(x => x.disabled = false); return; }
          } catch (e) {
            api.setError(e.message || String(e));
            b.innerHTML = label; btns.forEach(x => x.disabled = false);
            return;
          }
        }
        entry.close(a.value ?? true);
      });
      foot.appendChild(b);
      return b;
    });

    el.querySelector('[data-close]').addEventListener('click', () => entry.close(null));
    el.addEventListener('mousedown', e => { if (e.target === el) entry.close(null); });
    form.addEventListener('submit', e => e.preventDefault());
    el.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !['TEXTAREA', 'BUTTON', 'SELECT'].includes(e.target.tagName) && !e.target.closest('.combo .list')) {
        e.preventDefault();
        (btns.find(b => /primary|danger|gold/.test(b.className)) || btns[btns.length - 1])?.click();
      }
    });
    if (onOpen) onOpen(api);
    setTimeout(() => (el.querySelector('[autofocus]') || el.querySelector('input:not([type=hidden]):not([type=radio]),select,textarea') || el.querySelector('button'))?.focus(), 30);
  });
}

export function confirmDialog(message, { title = 'Please confirm', danger = false, confirmLabel = 'Confirm', detail = '' } = {}) {
  return modal({
    title, size: 'sm',
    body: `<p>${esc(message)}</p>${detail ? `<div class="hint">${detail}</div>` : ''}`,
    actions: [{ label: 'Cancel', value: false }, { label: confirmLabel, kind: danger ? 'danger' : 'primary', value: true }],
  }).then(v => v === true);
}

/** Right-hand detail panel (full-screen on phones). Returns { el, body, foot, close, setBody }. */
export function drawer({ title, subtitle = '', body = '', footer = '' }) {
  const titleId = 'd' + Math.random().toString(36).slice(2, 8);
  const el = h(`
    <div class="drawer-wrap">
      <aside class="drawer" role="dialog" aria-modal="true" aria-labelledby="${titleId}">
        <div class="drawer-head"><div class="ttl"><h2 id="${titleId}">${esc(title)}</h2>${subtitle ? `<p>${subtitle}</p>` : ''}</div>
          <button class="icon-btn no-print" data-close aria-label="Close" style="color:var(--muted)">${icon('x', 18)}</button></div>
        <div class="drawer-body">${body}</div>
        ${footer ? `<div class="drawer-foot no-print">${footer}</div>` : '<div class="drawer-foot no-print" hidden></div>'}
      </aside>
    </div>`);
  let done;
  const closed = new Promise(r => { done = r; });
  const entry = openOverlay(el, { onClose: done });
  el.querySelector('[data-close]').addEventListener('click', () => entry.close(null));
  el.addEventListener('mousedown', e => { if (e.target === el) entry.close(null); });
  setTimeout(() => el.querySelector('[data-close]')?.focus(), 30);
  const bodyEl = el.querySelector('.drawer-body');
  const footEl = el.querySelector('.drawer-foot');
  return {
    el, body: bodyEl, foot: footEl, closed, close: v => entry.close(v),
    setBody: html => { bodyEl.innerHTML = html; },
    setFoot: html => { footEl.innerHTML = html; footEl.hidden = !html; },
  };
}

/**
 * actionMenu(button, items): a small pop-up list of actions that opens above (or below) `button`.
 * items: [{ label, icon?, onClick, danger? } | { divider: true }]. Closes on a pick, Esc (without closing the drawer under it),
 * or a tap outside. Arrow keys move between items.
 */
export function actionMenu(btn, items) {
  btn.setAttribute('aria-haspopup', 'menu'); btn.setAttribute('aria-expanded', 'false');
  let menu = null;
  const close = (refocus = true) => {
    if (!menu) return;
    menu.remove(); menu = null; btn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', outside, true);
    if (refocus) btn.focus();
  };
  const outside = e => { if (menu && !menu.contains(e.target) && !btn.contains(e.target)) close(false); };
  const open = () => {
    menu = h(`<div class="amenu" role="menu">${items.map((it, i) => it.divider ? '<hr>' :
      `<button type="button" role="menuitem" class="${it.danger ? 'danger' : ''}" data-i="${i}">${it.icon ? icon(it.icon, 16) : ''}<span>${esc(it.label)}</span></button>`).join('')}</div>`);
    (btn.closest('.drawer-wrap, .modal-wrap, .modal') || document.body).appendChild(menu);
    btn.setAttribute('aria-expanded', 'true');
    const r = btn.getBoundingClientRect(), mw = menu.offsetWidth, mh = menu.offsetHeight;
    const left = Math.max(8, Math.min(r.right - mw, innerWidth - mw - 8));
    const above = r.top > mh + 16 || r.top > innerHeight - r.bottom;
    menu.style.left = left + 'px'; menu.style.top = Math.max(8, above ? r.top - mh - 6 : r.bottom + 6) + 'px';
    const btns = [...menu.querySelectorAll('button')];
    menu.addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; const it = items[Number(b.dataset.i)]; close(false); it.onClick?.(); });
    menu.addEventListener('keydown', e => {
      const i = btns.indexOf(document.activeElement);
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); btns[(i + 1) % btns.length].focus(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); btns[(i - 1 + btns.length) % btns.length].focus(); }
      else if (e.key === 'Tab') { close(false); }
    });
    document.addEventListener('pointerdown', outside, true);
    btns[0]?.focus();
  };
  btn.addEventListener('click', () => (menu ? close() : open()));
  return { close };
}

/* ---------------- Member picker (scales to 500+ members) ---------------- */

/**
 * Searchable combobox. `host` is an empty element. Hidden input `name` carries the id.
 * options: { members, name, value, onChange(member|null), meta(member)->string, required, label }
 */
export function memberPicker(host, { members, name = 'memberId', value = '', onChange = () => {}, meta = null, label = 'Member', required = true }) {
  const byId = new Map(members.map(m => [m.id, m]));
  const uidp = 'mp' + Math.random().toString(36).slice(2, 7);
  let selected = value ? byId.get(value) || null : null;
  let active = 0, shown = [];

  host.classList.add('field', 'combo');
  host.innerHTML = `
    <span id="${uidp}-l">${esc(label)}</span>
    <input type="hidden" name="${name}" value="${esc(selected?.id || '')}">
    <div data-picked></div>
    <div data-search class="search" style="max-width:none"><span style="position:absolute;left:.75rem;top:50%;transform:translateY(-50%);color:var(--muted)">${icon('search', 16)}</span>
      <input type="text" role="combobox" aria-expanded="false" aria-controls="${uidp}-lb" aria-labelledby="${uidp}-l" aria-autocomplete="list" autocomplete="off"
        placeholder="Search name or member no." ${required && !selected ? 'required' : ''}></div>
    <div class="list" id="${uidp}-lb" role="listbox" hidden></div>`;

  const hidden = host.querySelector('input[type=hidden]');
  const input = host.querySelector('input[role=combobox]');
  const list = host.querySelector('.list');
  const pickedEl = host.querySelector('[data-picked]');
  const searchEl = host.querySelector('[data-search]');

  function paintSelected() {
    hidden.value = selected?.id || '';
    searchEl.hidden = !!selected;
    input.required = required && !selected;
    pickedEl.innerHTML = selected ? `
      <div class="picked"><span class="avatar">${esc(initials(selected.name))}</span>
        <div><div class="cell-main">${esc(selected.name)}</div><div class="cell-sub">${esc(selected.memberNo)}${meta ? ' · ' + esc(meta(selected)) : ''}</div></div>
        <button type="button" class="btn sm ghost" data-clear>Change</button></div>` : '';
    pickedEl.querySelector('[data-clear]')?.addEventListener('click', () => { selected = null; paintSelected(); onChange(null); input.focus(); });
  }
  function paintList() {
    const q = input.value.trim().toLowerCase();
    shown = members.filter(m => !q || m.name.toLowerCase().includes(q) || m.memberNo.toLowerCase().includes(q)).slice(0, 40);
    active = Math.min(active, Math.max(0, shown.length - 1));
    list.innerHTML = shown.length ? shown.map((m, i) => `
      <div class="opt" role="option" id="${uidp}-o${i}" data-i="${i}" aria-selected="${i === active}">
        <span><b>${esc(m.name)}</b></span><small>${esc(m.memberNo)}${meta ? ' · ' + esc(meta(m)) : ''}</small></div>`).join('')
      : `<div class="none">No member matches “${esc(input.value)}”.</div>`;
    list.hidden = false; input.setAttribute('aria-expanded', 'true');
    input.setAttribute('aria-activedescendant', shown.length ? `${uidp}-o${active}` : '');
  }
  function close() { list.hidden = true; input.setAttribute('aria-expanded', 'false'); }
  function choose(m) { selected = m; input.value = ''; close(); paintSelected(); onChange(m); }

  input.addEventListener('input', () => { active = 0; paintList(); });
  input.addEventListener('focus', paintList);
  input.addEventListener('blur', () => setTimeout(close, 150));
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(shown.length - 1, active + 1); paintList(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(0, active - 1); paintList(); }
    else if (e.key === 'Enter' && !list.hidden && shown[active]) { e.preventDefault(); e.stopPropagation(); choose(shown[active]); }
    else if (e.key === 'Escape' && !list.hidden) { e.stopPropagation(); close(); }
  });
  list.addEventListener('mousedown', e => {
    const o = e.target.closest('.opt'); if (!o) return;
    e.preventDefault(); choose(shown[Number(o.dataset.i)]);
  });

  paintSelected();
  return { get value() { return selected?.id || ''; }, get member() { return selected; }, set(id) { selected = byId.get(id) || null; paintSelected(); onChange(selected); } };
}

/* ---------------- Files ---------------- */

export function download(filename, content, mime = 'application/octet-stream') {
  const blob = content instanceof Blob ? content : new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export function toCSV(rows, columns) {
  const quote = v => {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // neutralise spreadsheet formula injection
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = columns.map(c => quote(c.label)).join(',');
  const body = rows.map(r => columns.map(c => quote(c.value(r))).join(',')).join('\n');
  return '﻿' + header + '\n' + body;
}

export function pesosPlain(cents) { return (Number(cents || 0) / 100).toFixed(2); }

/* ---------------- Charts ---------------- */

/** Accessible CSS bar chart. data: [{label, value, cur?}] */
export function barChart(data, { title = 'Chart' } = {}) {
  const max = Math.max(1, ...data.map(d => d.value));
  return `<div class="bars" role="img" aria-label="${esc(title)}: ${esc(data.map(d => `${d.label} ${money(d.value)}`).join(', '))}">
    ${data.map(d => `<div class="bar ${d.cur ? 'cur' : ''}"><i style="height:${Math.max(2, Math.round(d.value / max * 100))}%"></i><span>${esc(d.label)}</span></div>`).join('')}</div>`;
}
