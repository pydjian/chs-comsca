/* Application shell: bootstrap, role-aware router, navigation, connectivity, auto-lock. */

import { BRAND } from './brand.js';
import { installState, manualSteps, promptInstall, onInstallChange, nudgeAllowed, snoozeNudge } from './pwa.js';
import * as notify from './notify.js';
import { enhance } from './fx.js';
import { esc, toast, h, icon, initials, modal, skeleton, confirmDialog } from './ui.js';
import { restoreSession, session, logout, can, touchSession, ROLES, rememberExpired, rememberLimitDays, refreshRememberLimit } from './auth.js';
import { isSetupComplete, activeCycle } from './domain.js';
import { invalidate } from './db.js';
import { resetLedgerCache } from './ledger.js';
import { isConfigured, rememberDevice } from './supa.js';
import { pipelineCounts } from './queries.js';
import { renderSetup, renderLogin } from './views/auth.js';
import { renderDashboard } from './views/dashboard.js';
import { renderPortal } from './views/portal.js';
import { openChangePassword } from './views/account.js';
import { applyTheme, themeControl, bindThemeControl } from './theme.js';
import { renderAssembly } from './views/assembly.js';
import { openTwoStep } from './views/twostep.js';
import { openHelp, openPrivacy } from './about.js';
import './receipt.js';
import { bioSupported, bioSupportedNow, bioEnabled, enableBio, disableBio, showLock, hideLock, watchBackground } from './biometric.js';
import { renderSocial } from './views/social.js';
import { renderMembers } from './views/members.js';
import { renderCollections } from './views/collections.js';
import { renderLoans } from './views/loans.js';
import { renderReports } from './views/reports.js';
import { renderAudit } from './views/audit.js';
import { renderSettings } from './views/settings.js';

/* Screen readers navigate by heading level. Cards use small headings for looks, so tell assistive tech the true outline
   (never skip a level) without changing how anything is drawn. One observer for the whole app, started once. */
let headingWatch = false;
function watchHeadings() {
  if (headingWatch) return; headingWatch = true;
  let queued = 0;
  new MutationObserver(() => {
    if (queued) return;
    queued = requestAnimationFrame(() => {
      queued = 0; const view = document.getElementById('view'); if (!view) return; let prev = 0;
      view.querySelectorAll('h1,h2,h3,h4,h5,h6').forEach(h => {
        if (!h.getClientRects().length) return;          // print-only and hidden headings are not part of the outline
        const real = Number(h.tagName[1]), want = Math.min(real, prev + 1 || 1);
        if (want !== real) { if (h.getAttribute('aria-level') !== String(want)) { h.setAttribute('role', 'heading'); h.setAttribute('aria-level', want); } }
        else if (h.hasAttribute('aria-level')) { h.removeAttribute('aria-level'); h.removeAttribute('role'); }
        prev = want;
      });
    });
  }).observe(document.body, { childList: true, subtree: true });
}

applyTheme();
const IDLE_LIMIT_MS = 10 * 60_000;
const IDLE_WARN_MS = 60_000;

const isStaff = u => ['admin', 'treasurer', 'auditor'].includes(u.role);
const ROUTES = [
  { path: '#/dashboard',   label: 'Dashboard',   icon: 'dashboard', group: 'Overview',       render: renderDashboard,   allow: isStaff },
  { path: '#/me',          label: 'My Account',  icon: 'user',      group: 'Overview',       render: renderPortal,      allow: u => u.role === 'member' },
  { path: '#/assembly',    label: 'Assembly',    icon: 'megaphone', group: 'Overview',       render: renderAssembly,    allow: u => Boolean(u) },
  { path: '#/members',     label: 'Members',     icon: 'users',     group: 'Operations',     render: renderMembers,     allow: () => can('member.manage') },
  { path: '#/collections', label: 'Collections', icon: 'banknote',  group: 'Operations',     render: renderCollections, allow: () => can('tx.post') },
  { path: '#/social',      label: 'Social Fund', icon: 'gift',      group: 'Operations',     render: renderSocial,      allow: () => can('social.view') },
  { path: '#/loans',       label: 'Loans',       icon: 'landmark',  group: 'Operations',     render: renderLoans,       allow: () => can('loan.prepare') },
  { path: '#/reports',     label: 'Reports',     icon: 'file',      group: 'Oversight',      render: renderReports,     allow: () => can('report.view') },
  { path: '#/audit',       label: 'Audit',       icon: 'shield',    group: 'Oversight',      render: renderAudit,       allow: () => can('audit.view') },
  { path: '#/settings',    label: 'Settings',    icon: 'sliders',   group: 'Administration', render: renderSettings,
    allow: () => can('policy.manage') || can('cycle.manage') || can('user.manage') },
];

const app = document.getElementById('app');
let idleTimer = null, warnTimer = null, warnToast = null, lastActive = Date.now(), idleArmed = false;
let renderToken = 0;

const allowedRoutes = () => { const u = session(); return u ? ROUTES.filter(r => r.allow(u)) : []; };
const homeFor = u => (u.role === 'member' ? '#/me' : '#/dashboard');

/* ---------------- Idle auto-lock ---------------- */

/* Timers stop while a phone sleeps or a tab is frozen, so also compare the wall clock whenever the app wakes or on a slow tick. */
/* The idle lock is only for devices where "Keep me signed in" is off (shared computers). On a remembered device the sign-in stays until Sign out.
   It also stays disarmed until the app has finished loading after a sign-in, so time spent on the sign-in screen can't count against the new session. */
/* One way out for every kind of "you are signed out now" (inactivity, remembered-device limit, expired or lost session): cover the screen at once so
   half-loaded pages and their errors are never seen, drop any page still loading, sign out, and land on the sign-in page with the reason shown there. */
let ending = false;
async function endSession(message) {
  if (ending) return; ending = true;
  renderToken++; clearTimeout(idleTimer); clearTimeout(warnTimer); warnToast?.remove(); warnToast = null; idleArmed = false;
  document.body.insertAdjacentHTML('beforeend', '<div class="signing-out" role="status" aria-live="polite"><span class="spinner"></span><span>Signing you out…</span></div>');
  try { try { sessionStorage.setItem('comsca.notice', message); } catch { /* ignore */ } await logout(); await boot(); }
  finally { document.querySelector('.signing-out')?.remove(); ending = false; }
}
function idleExpired() { return idleArmed && Boolean(session()) && !rememberDevice() && Date.now() - lastActive >= IDLE_LIMIT_MS; }
function checkIdle() {
  if (!idleExpired()) return;
  clearTimeout(idleTimer); clearTimeout(warnTimer); warnToast?.remove(); warnToast = null;
  endSession('You were signed out after 10 minutes of inactivity. Please sign in again.');
}
/* Remembered devices: sign out once the officers' day limit (Settings → Users & access) has passed since the last password sign-in. */
function checkRemembered() {
  if (!session() || !rememberExpired(rememberDevice())) return;
  const days = rememberLimitDays();
  endSession(`This device was remembered for ${days} days. Please sign in again.`);
}
function checkSession() { checkIdle(); checkRemembered(); }
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkSession(); });
window.addEventListener('pageshow', checkSession); window.addEventListener('focus', checkSession);
setInterval(checkRemembered, 5 * 60_000);
setInterval(checkIdle, 15_000);

function resetIdleTimer() {
  lastActive = Date.now();
  clearTimeout(idleTimer); clearTimeout(warnTimer);
  warnToast?.remove(); warnToast = null;
  idleArmed = Boolean(session());
  if (!session() || rememberDevice()) return;
  warnTimer = setTimeout(() => {
    warnToast = toast('You will be signed out in 1 minute due to inactivity.', 'warn', { action: { label: 'Stay signed in', onClick: resetIdleTimer } });
  }, IDLE_LIMIT_MS - IDLE_WARN_MS);
  idleTimer = setTimeout(() => {
    checkIdle();
  }, IDLE_LIMIT_MS);
}
['click', 'keydown', 'touchstart', 'pointerdown'].forEach(evt =>
  window.addEventListener(evt, () => { if (session()) { touchSession(); resetIdleTimer(); } }, { passive: true }));

/* ---------------- Connectivity ---------------- */

function paintConnectivity() {
  const el = document.getElementById('conn');
  if (!el) return;
  const on = navigator.onLine;
  el.className = 'pill' + (on ? '' : ' offline');
  el.title = on ? 'Connected. Records are saved to the secure online database.' : 'No internet connection. Changes cannot be saved until you reconnect.';
  el.setAttribute('role', 'status'); el.setAttribute('aria-label', on ? 'Online: connected' : 'Offline');
  el.innerHTML = on ? `<span class="dot"></span>Online` : `${icon('wifioff', 14)}Offline · cannot save`;
}
window.addEventListener('online', () => { paintConnectivity(); toast('Back online.', 'success'); });
window.addEventListener('offline', () => { paintConnectivity(); toast('You are offline. Nothing can be saved until the connection returns.', 'warn'); });

/* ---------------- Shell ---------------- */

/** Names are often typed in capitals; show them in normal capitalisation (mixed-case names are left alone). */
function niceName(n) {
  n = String(n || '');
  return n === n.toUpperCase() && n !== n.toLowerCase() ? n.toLowerCase().replace(/(^|[\s.\-'])([a-zñ])/g, (_, a, b) => a + b.toUpperCase()) : n;
}

function initAccountMenu() {
  const btn = document.getElementById('meBtn'), menu = document.getElementById('meMenu');
  if (!btn || !menu) return;
  const items = () => [...menu.querySelectorAll('[role=menuitem]')];
  const close = (refocus = false) => { if (menu.hidden) return; menu.hidden = true; btn.setAttribute('aria-expanded', 'false'); if (refocus) btn.focus(); };
  const open = () => {
    if (menu.parentElement !== document.body) document.body.appendChild(menu);   // above the page, never clipped by the sidebar
    menu.hidden = false; btn.setAttribute('aria-expanded', 'true');
    const r = btn.getBoundingClientRect(), collapsed = document.querySelector('.shell')?.classList.contains('collapsed');
    menu.style.position = 'fixed';
    menu.style.width = collapsed ? '230px' : Math.max(r.width, 230) + 'px';
    menu.style.left = (collapsed ? r.right + 10 : r.left) + 'px';
    menu.style.bottom = (innerHeight - (collapsed ? r.bottom : r.top) + (collapsed ? 0 : 8)) + 'px';
    items()[0]?.focus();
  };
  btn.addEventListener('click', () => (menu.hidden ? open() : close()));
  document.addEventListener('click', e => { if (!menu.hidden && !menu.contains(e.target) && !btn.contains(e.target)) close(); });
  menu.addEventListener('click', e => { if (e.target.closest('[role=menuitem]')) close(); });
  window.addEventListener('resize', () => close());
  document.addEventListener('keydown', e => {
    if (menu.hidden) return;
    if (e.key === 'Escape') { e.preventDefault(); close(true); }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const a = items(), i = a.indexOf(document.activeElement); a[(i + (e.key === 'ArrowDown' ? 1 : -1) + a.length) % a.length].focus(); }
    if (e.key === 'Tab') close();
  });
}

/* ---------------- Fingerprint unlock (optional, per phone) ---------------- */
let skipLock = false;       // a fresh password sign-in needs no fingerprint
const lockNow = u => showLock(u, { esc, iconSvg: icon, onPassword: () => { logout().then(boot); } });
watchBackground(() => session(), lockNow);
const bioLabel = () => `Fingerprint unlock: ${bioEnabled(session()?.id) ? 'On' : 'Off'}`;
function paintBio() { document.querySelectorAll('.bio-lbl').forEach(el => { el.textContent = bioLabel(); }); refreshBell(); }
window.addEventListener('comsca:bio-changed', paintBio);
async function toggleBio() {
  const u = session(); if (!u) return;
  if (bioEnabled(u.id)) {
    if (!await confirmDialog('The app will no longer ask for your fingerprint on this phone. You can turn it on again any time.', { title: 'Turn off fingerprint unlock?', confirmLabel: 'Turn off' })) return;
    disableBio(u.id); toast('Fingerprint unlock is off.', 'info');
  } else {
    try { await enableBio(u); toast('Fingerprint unlock is on for this phone.', 'success'); }
    catch (ex) { toast(ex?.name === 'NotAllowedError' ? 'Fingerprint was not set up.' : (ex.message || 'Could not turn on fingerprint.'), 'warn'); return; }
  }
  paintBio();
}

async function signOut() {
  await logout();
  boot();
}
window.addEventListener('comsca:session-expired', async e => {
  if (!session()) return;
  await endSession(e.detail?.message || 'Your session expired. Please sign in again.');
});

function buildShell() {
  const user = session();
  app.innerHTML = `
    <a class="skip" href="#view">Skip to content</a>
    <div class="shell">
      <aside class="sidebar" aria-label="Primary">
        <div class="brand"><img class="mark" src="icons/logo-128.png" alt="" width="40" height="40"><div class="brand-text"><b>${esc(BRAND.appName)}</b><span>${esc(BRAND.orgName)}</span></div></div>
        <nav id="nav" aria-label="Main"></nav>
        <button type="button" class="navlink install" id="installBtn" hidden title="Install CoMSCA as an app">${icon('download', 19)}<span>Install app</span></button>
        <div class="me">
          <button type="button" class="me-btn" id="meBtn" aria-haspopup="menu" aria-expanded="false" aria-controls="meMenu" title="${esc(user.name)}">
            <span class="avatar" aria-hidden="true">${esc(initials(user.name))}</span>
            <span class="who"><b>${esc(niceName(user.name))}</b><span>${esc(ROLES[user.role])}</span></span>
            <span class="me-chev" aria-hidden="true">${icon('chevup', 16)}</span>
          </button>
          <div class="me-menu" id="meMenu" role="menu" aria-label="Account" hidden>
            <div class="me-menu-head"><b>${esc(niceName(user.name))}</b><span>${esc(ROLES[user.role])}</span></div>
            <div class="me-theme"><span>Appearance</span>${themeControl(icon)}</div>
            <button type="button" role="menuitem" id="changePw">${icon('key', 18)}<span>Account &amp; password</span></button>
            <button type="button" role="menuitem" id="twoStep">${icon('shield', 18)}<span>Two-step verification</span></button>
            ${bioSupportedNow() ? `<button type="button" role="menuitem" id="bioMenu">${icon('fingerprint', 18)}<span class="bio-lbl">${bioLabel()}</span></button>` : ''}
            <button type="button" role="menuitem" id="helpMenu">${icon('info', 18)}<span>Help &amp; contact</span></button>
            <button type="button" role="menuitem" id="privacyMenu">${icon('shield', 18)}<span>Privacy notice</span></button>
            <hr>
            <button type="button" role="menuitem" id="signOut" class="danger">${icon('logout', 18)}<span>Sign out</span></button>
          </div>
        </div>
      </aside>
      <div class="main-col">
        <header class="topbar">
          <button type="button" class="sb-toggle" id="sbToggle" aria-controls="nav" aria-expanded="true" aria-label="Collapse sidebar" title="Collapse sidebar ( [ )">${icon('panel', 20)}</button>
          <div class="brand-m"><img class="mark" src="icons/logo-128.png" alt="" width="30" height="30"><div class="bm-t"><span>${esc(BRAND.appName)}</span><small id="brandCycle"></small></div></div>
          <div class="spacer"></div>
          <button type="button" class="icon-btn bell" id="bellBtn" aria-label="Notifications" title="Notifications">${icon('bell', 20)}<span class="bell-dot" id="bellDot" hidden></span></button>
          <button type="button" class="pill install-pill" id="installPill" hidden>${icon('download', 14)}<span class="ip-t">Install app</span></button>
          <span id="conn" class="pill" role="status"></span>
          <span id="cyclePill"></span>
        </header>
        <main class="page" id="view" tabindex="-1"></main>
      </div>
    </div>
    <nav class="bottom-nav" id="bottomNav" aria-label="Main"></nav>`;
  document.getElementById('signOut').addEventListener('click', signOut);
  initAccountMenu();
  bindThemeControl(document.getElementById('meMenu'));
  initSidebar();
  initInstallUI();
  initBell();
  document.getElementById('changePw').addEventListener('click', openChangePassword);
  document.getElementById('helpMenu').addEventListener('click', () => { openHelp(); });
  document.getElementById('privacyMenu').addEventListener('click', () => { openPrivacy(); });
  document.getElementById('bioMenu')?.addEventListener('click', toggleBio);
  document.getElementById('twoStep').addEventListener('click', async () => { if (await openTwoStep()) refreshBell(); });
  paintConnectivity();
  document.getElementById('conn')?.addEventListener('click', e => toast(e.currentTarget.title, navigator.onLine ? 'success' : 'error'));
  refreshShell();
}

async function refreshShell() {
  const user = session();
  if (!user) return;
  const routes = allowedRoutes();
  const [cycle, counts] = await Promise.all([activeCycle(), pipelineCounts()]);

  // Badge on Loans: what *this* user is expected to act on.
  const badges = {
    '#/loans': (can('loan.approve') ? counts.pending : 0) + (can('tx.post') ? counts.approved : 0),
  };

  const groups = [...new Set(routes.map(r => r.group))];
  const nav = document.getElementById('nav');
  if (!nav) return;
  nav.innerHTML = groups.map(g => `
    <div class="nav-label">${esc(g)}</div>
    ${routes.filter(r => r.group === g).map(r => `
      <a class="navlink" href="${r.path}" data-route="${r.path}" title="${esc(r.label)}">${icon(r.icon, 19)}<span>${esc(r.label)}</span>
        ${badges[r.path] ? `<span class="nav-badge" aria-label="${badges[r.path]} need action">${badges[r.path]}</span>` : ''}</a>`).join('')}`).join('');

  // Mobile bottom navigation: first four destinations + "More".
  const primary = routes.slice(0, routes.length > 5 ? 4 : routes.length);
  const rest = routes.slice(primary.length);
  const bn = document.getElementById('bottomNav');
  bn.innerHTML = primary.map(r => `
    <a href="${r.path}" data-route="${r.path}">${icon(r.icon, 22)}<span>${esc(r.label)}</span>
      ${badges[r.path] ? `<span class="nav-badge">${badges[r.path]}</span>` : ''}</a>`).join('') +
    `<button type="button" id="moreBtn">${icon('menu', 22)}<span>More</span></button>`;
  bn.querySelector('#moreBtn').addEventListener('click', () => openMore(rest));

  const pill = document.getElementById('cyclePill');
  { const bc = document.getElementById('brandCycle'); if (bc) bc.textContent = cycle ? cycle.name : ''; }
  if (pill) {
    const canCycle = can('cycle.manage');
    pill.innerHTML = cycle
      ? `<a class="pill hide-m" ${canCycle ? 'href="#/settings?tab=cycles"' : ''}>${icon('calendar', 14)}${esc(cycle.name)}</a>`
      : `<a class="pill warn" ${canCycle ? 'href="#/settings?tab=cycles"' : ''}>${icon('warn', 14)}<span class="t-full">No active cycle</span><span class="t-short">No cycle</span></a>`;
  }
  markActive();
  refreshBell();
}

function openMore(rest) {
  const user = session();
  modal({
    title: niceName(user.name), subtitle: esc(ROLES[user.role]), size: 'sm',
    body: `<div class="stack-sm">
      ${rest.map(r => `<a class="btn block" style="justify-content:flex-start" href="${r.path}" data-go>${icon(r.icon, 18)}${esc(r.label)}</a>`).join('')}
      ${installState() !== 'installed' ? `<button type="button" class="btn block" data-install style="justify-content:flex-start">${icon('download', 18)}Install app</button>` : ''}
      <div class="me-theme"><span>Appearance</span>${themeControl(icon)}</div>
      <button type="button" class="btn block" data-pw style="justify-content:flex-start">${icon('key', 18)}Change password</button>
      <button type="button" class="btn block" data-2fa style="justify-content:flex-start">${icon('shield', 18)}Two-step verification</button>
      ${bioSupportedNow() ? `<button type="button" class="btn block" data-bio style="justify-content:flex-start">${icon('fingerprint', 18)}<span class="bio-lbl">${bioLabel()}</span></button>` : ''}
      <button type="button" class="btn block outline-danger" data-out style="justify-content:flex-start">${icon('logout', 18)}Sign out</button></div>`,
    actions: [{ label: 'Close' }],
  });
  bindThemeControl(document.querySelector('.modal'));
  document.querySelectorAll('.modal [data-go]').forEach(a => a.addEventListener('click', () => document.querySelector('.modal [data-close]')?.click()));
  document.querySelector('.modal [data-install]')?.addEventListener('click', () => { document.querySelector('.modal [data-close]')?.click(); setTimeout(runInstall, 60); });
  document.querySelector('.modal [data-2fa]')?.addEventListener('click', () => { document.querySelector('.modal [data-close]')?.click(); setTimeout(async () => { if (await openTwoStep()) refreshBell(); }, 60); });
  document.querySelector('.modal [data-bio]')?.addEventListener('click', toggleBio);
  document.querySelector('.modal [data-pw]')?.addEventListener('click', () => { document.querySelector('.modal [data-close]')?.click(); setTimeout(openChangePassword, 60); });
  document.querySelector('.modal [data-out]')?.addEventListener('click', () => { document.querySelector('.modal [data-close]')?.click(); signOut(); });
}

/* ---------------- Collapsible sidebar ---------------- */

const SB_KEY = 'comsca.sidebar';

function sidebarWanted() {
  try { const v = localStorage.getItem(SB_KEY); if (v) return v === 'collapsed'; } catch { /* storage blocked */ }
  return window.matchMedia('(min-width:981px) and (max-width:1199px)').matches;     // narrow laptops start as a slim rail
}

function setSidebar(collapsed, { persist = true } = {}) {
  const shell = document.querySelector('.shell'), btn = document.getElementById('sbToggle');
  if (!shell || !btn) return;
  shell.classList.toggle('collapsed', collapsed);
  btn.setAttribute('aria-expanded', String(!collapsed));
  const label = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
  btn.setAttribute('aria-label', label); btn.title = `${label} ( [ )`;
  if (persist) { try { localStorage.setItem(SB_KEY, collapsed ? 'collapsed' : 'expanded'); } catch { /* ignore */ } }
}

function initSidebar() {
  setSidebar(sidebarWanted(), { persist: false });
  document.getElementById('sbToggle')?.addEventListener('click', () => setSidebar(!document.querySelector('.shell').classList.contains('collapsed')));
}
document.addEventListener('keydown', e => {
  if (e.key !== '[' || e.ctrlKey || e.metaKey || e.altKey) return;
  if (/^(input|textarea|select)$/i.test(e.target?.tagName || '') || e.target?.isContentEditable) return;
  const shell = document.querySelector('.shell'); if (shell) setSidebar(!shell.classList.contains('collapsed'));
});

/* ---------------- Install as app ---------------- */

function installHelp() {
  const { title, steps, note } = manualSteps();
  modal({
    title, subtitle: 'Install CoMSCA as an app', size: 'sm',
    body: `<ol class="ios-steps">${steps.map(t => `<li>${t}</li>`).join('')}</ol>${note ? `<p class="hint">${esc(note)}</p>` : ''}
      <p class="hint">Installed, CoMSCA opens in its own window with its own icon, and starts faster.</p>`,
    actions: [{ label: 'Got it', primary: true }],
  });
}

async function runInstall() {
  const st = installState();
  if (st === 'prompt') { const r = await promptInstall(); if (r === 'accepted') toast('CoMSCA is being installed.', 'success'); }
  else if (st !== 'installed') installHelp();
}

function initInstallUI() {
  const btn = document.getElementById('installBtn');
  const pill = document.getElementById('installPill');
  const paint = st => { const show = st !== 'installed'; if (btn) btn.hidden = !show; if (pill) pill.hidden = !show; if (!show) document.querySelector('.install-banner')?.remove(); };
  pill?.addEventListener('click', runInstall);
  btn?.addEventListener('click', runInstall);
  onInstallChange(paint); paint(installState());
  // One gentle, dismissible nudge a few seconds in (not on every visit).
  setTimeout(() => {
    const st = installState();
    if (!['prompt', 'ios'].includes(st) || !nudgeAllowed() || document.querySelector('.install-banner') || !document.querySelector('.shell')) return;
    const b = document.createElement('div');
    b.className = 'install-banner'; b.setAttribute('role', 'region'); b.setAttribute('aria-label', 'Install CoMSCA');
    b.innerHTML = `<img src="icons/logo-128.png" alt="" width="44" height="44"><div class="ib-text"><b>Install CoMSCA</b><span>One tap from your home screen, full screen, faster to open.</span></div>
      <div class="ib-acts"><button type="button" class="btn sm primary" data-ib-install>Install</button><button type="button" class="btn sm ghost" data-ib-later>Not now</button></div>`;
    document.body.appendChild(b);
    b.querySelector('[data-ib-install]').addEventListener('click', () => { b.remove(); runInstall(); });
    b.querySelector('[data-ib-later]').addEventListener('click', () => { snoozeNudge(14); b.remove(); });
  }, 6000);
}

function markActive() {
  const { path } = parseHash();
  document.querySelectorAll('[data-route]').forEach(a => {
    if (a.dataset.route === path) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
}

/* ---------------- Router ---------------- */

function parseHash() {
  const raw = location.hash || '';
  const [path, qs = ''] = raw.split('?');
  return { path, params: new URLSearchParams(qs) };
}

async function route() {
  watchHeadings();
  const user = session();
  if (!user) return boot();
  invalidate(); resetLedgerCache();      // always show the database's current state, not a stale copy
  const view = document.getElementById('view');
  if (!view) return boot();

  const { path, params } = parseHash();
  const routes = allowedRoutes();
  let def = routes.find(r => r.path === path);
  if (!def) {
    // Unknown or forbidden → send to the role's home instead of a dead end.
    const home = homeFor(user);
    if (path && path !== home && ROUTES.some(r => r.path === path)) toast('You do not have access to that section.', 'warn');
    if (location.hash !== home) { location.hash = home; return; }
    def = routes[0];
  }

  markActive();
  const token = ++renderToken;
  const holder = h('<div class="pg"></div>');
  holder.innerHTML = skeleton();
  view.replaceChildren(holder);
  document.title = `${def.label} · ${BRAND.appName}`;

  const ctx = { navigate, params, user, refreshShell, reload: () => route() };
  try {
    const stage = h('<div class="pg"></div>');
    await def.render(stage, ctx);
    if (token !== renderToken) return; // user navigated away mid-render
    view.replaceChildren(stage);
    try { enhance(stage, path); } catch { /* decoration only */ }
    view.scrollTop = 0; window.scrollTo(0, 0);
    view.focus({ preventScroll: true });
  } catch (e) {
    if (!e?.sessionExpired) console.error(e);
    if (token !== renderToken) return;
    if (e?.sessionExpired || !session()) return;      // the sign-out handler is already taking the person to the sign-in page
    holder.innerHTML = `<div class="card"><h2>Something went wrong</h2><p class="err">${esc(e.message)}</p>
      <div class="form-actions"><button class="btn primary" id="retry">Try again</button></div></div>`;
    holder.querySelector('#retry').addEventListener('click', route);
  }
}

function navigate(hash) {
  if (location.hash === hash) route(); else location.hash = hash;
}
window.addEventListener('hashchange', route);

/* ---------------- Bootstrap ---------------- */

async function boot() {
  clearTimeout(idleTimer); clearTimeout(warnTimer); idleArmed = false; lastActive = Date.now();
  document.getElementById('modal-root').innerHTML = '';
  document.body.style.overflow = '';

  if (!isConfigured()) {
    app.innerHTML = `<div class="auth-wrap"><div class="card auth-card"><div class="auth-brand"><img class="seal" src="icons/logo-128.png" alt="" width="72" height="72"><h1>CoMSCA</h1></div>
      <h2>Almost ready</h2><p>This site is not connected to its database yet. Open <code>js/config.js</code>, paste your Supabase project URL and anon key, then reload. The README walks through it.</p></div></div>`;
    return;
  }
  if (!(await isSetupComplete())) {
    document.title = `Set up · ${BRAND.appName}`;
    renderSetup(app, () => boot());
    return;
  }
  if (!(await restoreSession())) {
    document.title = `Sign in · ${BRAND.appName}`;
    hideLock();
    renderLogin(app, () => { skipLock = true; boot(); });
    return;
  }
  const user = session();
  await bioSupported();
  if (bioEnabled(user.id) && !skipLock) lockNow(user); else hideLock();
  skipLock = false;
  refreshRememberLimit().then(checkRemembered);
  if (!location.hash || !ROUTES.some(r => parseHash().path === r.path)) location.hash = homeFor(user);
  buildShell();
  await route();
  resetIdleTimer();
}

/* ---------------- Service worker ---------------- */

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('sw.js').catch(err => console.warn('Service worker registration failed:', err));
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController) toast('A new version of CoMSCA is ready.', 'info', { action: { label: 'Reload', onClick: () => location.reload() } });
    });
  });
}

boot().catch(err => {
  console.error(err);
  app.innerHTML = `<div class="boot"><p class="err">Failed to start: ${esc(err.message)}</p><button class="btn primary" id="reloadBtn">Reload</button></div>`;
  document.getElementById('reloadBtn')?.addEventListener('click', () => location.reload());
});


/* ---------------- Notification centre ---------------- */

let bellItems = [], pushSynced = false;

async function refreshBell() {
  const user = session(); if (!user) return;
  try { bellItems = await notify.loadNotifications(user); } catch { return; }      // a failed lookup leaves the old list; never blocks the app
  const dot = document.getElementById('bellDot'), btn = document.getElementById('bellBtn');
  if (!dot || !btn) return;
  const n = notify.unreadOf(bellItems).length;
  dot.hidden = n === 0; dot.textContent = n > 9 ? '9+' : String(n);
  btn.setAttribute('aria-label', n ? `Notifications, ${n} new` : 'Notifications');
  notify.deviceAlert(bellItems);
  if (!pushSynced) { pushSynced = true; notify.syncPush(); }      // keeps this device's push subscription current
}

function initBell() {
  document.getElementById('bellBtn').addEventListener('click', openBell);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshBell(); });
  setInterval(() => { if (!document.hidden) refreshBell(); }, 60_000);       // picks up newly posted transactions while the app is open
  navigator.serviceWorker?.addEventListener('message', e => { if (e.data?.type === 'goto') location.hash = String(e.data.href || '#/').replace(/^[^#]*/, ''); });
}

async function openBell() {
  await refreshBell();
  const items = bellItems, fresh = new Set(notify.unreadOf(items).map(i => i.id));
  notify.markAllSeen(items);
  const dot = document.getElementById('bellDot'); if (dot) dot.hidden = true;
  const list = items.length ? `<ul class="queue notif">${items.map(i => {
    const inner = `<span class="qi ${i.tone}">${icon(i.ic, 18)}</span><span class="qt"><b>${esc(i.title)}${fresh.has(i.id) ? ' <span class="badge info">New</span>' : ''}</b><span>${esc(i.text)}</span></span>${i.href ? `<span class="go">${icon('right', 18)}</span>` : ''}`;
    return `<li>${i.href ? `<a href="${i.href}" data-go>${inner}</a>` : `<div class="qrow">${inner}</div>`}</li>`; }).join('')}</ul>`
    : `<div class="empty"><p><b>You’re all caught up.</b></p><p class="hint">Reminders and approvals will appear here.</p></div>`;
  const supported = notify.alertsSupported();
  const on = notify.alertsOn();
  await modal({
    title: 'Notifications', size: 'sm', subtitle: items.length ? `${items.length} item${items.length === 1 ? '' : 's'}` : '',
    body: `${list}
      ${supported ? `<div class="notif-alerts"><div><b>Device alerts</b><span class="hint">${on ? 'On. You get a notice for urgent items while the app is open or installed.' : 'Get a notice on this device for urgent items. Works while the app is open or installed.'}</span></div>
        <button type="button" class="btn sm ${on ? '' : 'primary'}" id="alertToggle">${on ? 'Turn off' : 'Turn on'}</button></div>` : ''}`,
    onOpen: api => {
      api.root.querySelectorAll('[data-go]').forEach(a => a.addEventListener('click', () => api.root.querySelector('[data-close]')?.click()));
      api.root.querySelector('#alertToggle')?.addEventListener('click', async e => {
        try {
          if (on) { await notify.disableAlerts(); toast('Device alerts are off.', 'info'); }
          else { const r = await notify.enableAlerts(); toast(r.push ? 'Device alerts are on, even when the app is closed.' : 'Device alerts are on while the app is open.', 'success'); notify.deviceAlert(bellItems); }
          api.root.querySelector('[data-close]')?.click();
        } catch (err) { toast(err.message, 'error'); }
      });
    },
    actions: [{ label: 'Close' }],
  });
}

/* Tab strips that scroll sideways: fade the right edge only while there is more to reach, and bring the active tab into view. */
(() => {
  let queued = false;
  const update = () => {
    queued = false;
    document.querySelectorAll('.tabs').forEach(t => {
      if (!t.dataset.hinted) { t.dataset.hinted = '1'; t.addEventListener('scroll', schedule, { passive: true }); t.querySelector('[aria-selected=true], .active')?.scrollIntoView({ block: 'nearest', inline: 'center' }); }
      t.classList.toggle('more', t.scrollWidth - t.clientWidth - t.scrollLeft > 4);
    });
  };
  function schedule() { if (!queued) { queued = true; requestAnimationFrame(update); } }
  new MutationObserver(schedule).observe(document.getElementById('app'), { childList: true, subtree: true });
  window.addEventListener('resize', schedule);
  schedule();
})();
