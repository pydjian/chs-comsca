/* Notification centre: one list of "what needs you" for every role, plus optional device alerts.
   - Staff see the same work queue as the dashboard (shared buildQueue), so the bell and the dashboard never disagree.
   - Members see their own loans and dividends only.
   Device alerts use the browser Notification API and fire while the app is open or installed and running.
   Phone locked / app closed is handled by Web Push (syncPush below + the push-notify Edge Function; see README). */

import { can, mfaStatus } from './auth.js';
import { bioSupportedNow, bioEnabled, bioNoticeSeen } from './biometric.js';
import { rpc, selectAll } from './supa.js';
import { today } from './ledger.js';
import { byIndex, all } from './db.js';
import { activeCycle, memberStatement } from './domain.js';
import { attentionFacts, nextInstalment, loanOverdue } from './queries.js';
import { buildQueue } from './views/dashboard.js';
import { money, fmtDate } from './ui.js';
import { backupAgeDays, STALE_DAYS } from './backup.js';

const SEEN_KEY = 'comsca.notify.seen.v1', ALERT_KEY = 'comsca.notify.alerts.v1', SENT_KEY = 'comsca.notify.sent.v1', TX_KEY = 'comsca.notify.tx.v1';
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k) ?? 'null') ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage blocked: bell still works, just forgets */ } },
};
const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
const daysTo = d => Math.round((new Date(d + 'T00:00:00') - new Date(today() + 'T00:00:00')) / 86400000);

/** Pure: a member's own facts in, notifications out. */
export function memberNotifications({ loans, dividends, polls = [], myVotes = [], news = [], t = today() }) {
  const out = []; const add = (tone, ic, title, text, href) => out.push({ tone, ic, title, text, href, id: `m:${slug(title)}` });
  for (const l of loans) {
    if (l.status === 'approved') add('ok', 'landmark', 'Your loan was approved', `${money(l.principal)}. The treasurer will release the funds.`, '#/portal');
    if (l.status === 'pending') add('info', 'clock', 'Loan request under review', `${money(l.principal)} is waiting for an administrator.`, '#/portal');
    if (l.status !== 'active') continue;
    const od = loanOverdue(l), nx = nextInstalment(l);
    if (od.count) add('danger', 'warn', 'Overdue loan payment', `${money(od.amount)} is past the grace period (${od.days} day${od.days === 1 ? '' : 's'}). Please see the treasurer.`, '#/portal');
    else if (nx) {
      const d = daysTo(nx.dueDate);
      if (d >= 0 && d <= 7) add('warn', 'calendar', d === 0 ? 'Loan payment due today' : `Loan payment due in ${d} day${d === 1 ? '' : 's'}`, `${money(nx.owed)} on ${fmtDate(nx.dueDate)}.`, '#/portal');
    }
  }
  const unpaid = dividends.filter(d => !d.paidAt && d.share > 0);
  if (unpaid.length) add('ok', 'gift', 'Dividend ready', `${money(unpaid.reduce((s, d) => s + d.share, 0))} is waiting to be paid out to you.`, '#/portal');
  const voted = new Set(myVotes.map(v => v.pollId));
  for (const p of polls) if (p.status === 'open' && !(p.closesOn && p.closesOn < t) && !voted.has(p.id))
    out.push({ tone: 'warn', ic: 'circlecheck', title: 'A vote needs your ballot', text: p.question, href: '#/assembly?tab=votes', id: `v:${p.id}` });
  for (const a of news) if (!a.archivedAt && !(a.expiresOn && a.expiresOn < t) && (a.pinned || daysTo(a.createdAt.slice(0, 10)) >= -7))
    out.push({ tone: 'info', ic: 'megaphone', title: a.title, text: a.body.length > 90 ? a.body.slice(0, 87) + '…' : a.body, href: '#/assembly', id: `n:${a.id}` });
  return out;
}

/* ---------------- Transparency feed ----------------
   When an administrator turns on "transparency alerts" (Settings), the server returns every posted contribution, loan payment
   and released loan for all signed-in people through rpc_transparency_feed (empty when the setting is off). */
const TX_TEXT = { contribution: ['Contribution posted', 'contributed', 'savings'], repayment: ['Loan payment posted', 'paid', 'a loan instalment'], loan: ['Loan released', 'received a loan of', ''] };
export function transactionNotification(r) {
  const [title, verb, what] = TX_TEXT[r.kind] || ['Transaction posted', 'had a transaction of', ''];
  const on = r.tx_date ? ` on ${fmtDate(r.tx_date)}` : '';   // the date the transaction is recorded for
  const text = r.kind === 'loan' ? `${r.member_name} ${verb} ${money(r.amount)}${on}.` : `${r.member_name} ${verb} ${money(r.amount)}${what && r.kind === 'repayment' ? ' towards ' + what : ' to ' + what}${on}.`;
  return { tone: 'info', ic: r.kind === 'loan' ? 'landmark' : 'banknote', title, text, href: null, id: `t:${r.id}`, tx: true, at: r.at };
}
export async function loadTransactions() {
  try { return ((await rpc('rpc_transparency_feed', {})) || []).slice(0, 15).map(transactionNotification); } catch { return []; }
}

export async function loadNotifications(user) {
  const base = await loadOwnNotifications(user);
  if (!user) return base;
  const tx = await loadTransactions();
  return tx.length ? [...base, ...tx] : base;
}

async function loadOwnNotifications(user) {
  if (!user) return [];
  if (user.role === 'member') {
    if (!user.memberId) return [];
    const [stmt, dividends, polls, myVotes, news] = await Promise.all([memberStatement(user.memberId), byIndex('dividends', 'memberId', user.memberId).catch(() => []),
      all('polls').catch(() => []), all('myVotes').catch(() => []), all('announcements').catch(() => [])]);
    const items = memberNotifications({ loans: stmt.loans, dividends, polls, myVotes, news });
    if (bioSupportedNow() && !bioEnabled(user.id) && !bioNoticeSeen(user.id)) items.push({ tone: 'info', ic: 'fingerprint', title: 'New: unlock with your fingerprint', text: 'Optional. Keep the app locked on your phone so only you can open it.', href: '#/me', id: 's:bio' });
    return items;
  }
  const [cycle, f] = await Promise.all([activeCycle(), attentionFacts(user.id)]);
  const age = backupAgeDays(), items = [];
  if (can('user.manage') && (age === null || age > STALE_DAYS)) items.push({ tone: 'warn', ic: 'database', title: 'Back up your records', text: age === null ? 'No backup has been made on this device yet.' : `Last backup on this device was ${age} days ago.`, href: '#/settings?tab=data', id: 's:backup' });
  const mfa = await mfaStatus();
  if (mfa.available && !mfa.enabled) items.push({ tone: 'info', ic: 'shield', title: 'Turn on two-step verification', text: 'Protect this account with a code from your phone. Use the shield button at the bottom of the menu.', href: '', id: 's:mfa' });
  return [...items, ...buildQueue({ user, cycle, f, integrity: null }).map(i => ({ tone: i.tone, ic: i.ic, title: i.t, text: i.s, href: i.href, id: `s:${slug(i.t.replace(/\d[\d,.]*/g, '#'))}` }))];
}

/* Unread = ids the person has not opened the panel on yet. Resets when an item disappears and later returns. */
export function unreadOf(items) { const seen = new Set(store.get(SEEN_KEY, [])); return items.filter(i => !seen.has(i.id)); }
export function markAllSeen(items) { store.set(SEEN_KEY, items.map(i => i.id)); }

/* ---------------- Device alerts ---------------- */
export const alertsSupported = () => typeof Notification !== 'undefined';
export const alertsOn = () => alertsSupported() && Notification.permission === 'granted' && store.get(ALERT_KEY, false) === true;
export async function enableAlerts() {
  if (!alertsSupported()) throw new Error('This browser does not support device notifications.');
  const p = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
  if (p !== 'granted') throw new Error('Notifications are blocked. Allow them in your browser or phone settings, then try again.');
  store.set(ALERT_KEY, true);
  return { push: (await syncPush()) === 'on' };
}
export async function disableAlerts() {
  store.set(ALERT_KEY, false);
  try {
    const reg = await navigator.serviceWorker?.getRegistration?.(); const sub = await reg?.pushManager?.getSubscription();
    if (sub) { await rpc('rpc_push_unsubscribe', { p_endpoint: sub.endpoint }).catch(() => {}); await sub.unsubscribe(); }
  } catch { /* the local switch is already off */ }
}

/* ---------------- Push to a closed app ----------------
   When an administrator has saved a VAPID public key (Settings -> Transparency alerts), a device that turns on Device alerts
   also registers a Web Push subscription. The server then wakes the device for each posted transaction. */
export const pushSupported = () => typeof navigator !== 'undefined' && 'serviceWorker' in navigator && typeof PushManager !== 'undefined';
export async function pushKey() {
  try { const v = (await selectAll('org_settings')).find(r => r.key === 'push_public_key')?.value; return typeof v === 'string' ? v : ''; } catch { return ''; }
}
const keyBytes = b64 => { const pad = '='.repeat((4 - (b64.length % 4)) % 4); const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(raw, c => c.charCodeAt(0)); };
const sameKey = (buf, bytes) => { if (!buf) return false; const a = new Uint8Array(buf); return a.length === bytes.length && a.every((v, i) => v === bytes[i]); };
/** Returns 'on' (subscribed and saved), 'nokey' (admin has not set it up), 'unsupported' or 'error'. Safe to call often. */
export async function syncPush() {
  if (!pushSupported() || !alertsOn()) return 'unsupported';
  try {
    const key = await pushKey(); if (!key) return 'nokey';
    const bytes = keyBytes(key), reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (sub && !sameKey(sub.options?.applicationServerKey, bytes)) { await sub.unsubscribe(); sub = null; }   // the admin changed the key
    sub ||= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes });
    const j = sub.toJSON();
    await rpc('rpc_push_subscribe', { p_endpoint: j.endpoint, p_p256dh: j.keys.p256dh, p_auth: j.keys.auth, p_ua: navigator.userAgent });
    return 'on';
  } catch { return 'error'; }
}

/** Show each urgent/warning item at most once per day. Nothing is sent to any server. */
export async function deviceAlert(items) {
  if (!alertsOn()) return 0;
  const day = today(); const sent = store.get(SENT_KEY, {});
  const fresh = items.filter(i => !i.tx && (i.tone === 'danger' || i.tone === 'warn') && sent[i.id] !== day).slice(0, 3);
  const reg = await navigator.serviceWorker?.getRegistration?.().catch(() => null);
  const txCount = await txAlert(items, reg);
  if (!fresh.length) return txCount;
  for (const i of fresh) {
    const opts = { body: i.text, icon: 'icons/icon-192.png', badge: 'icons/favicon-32.png', tag: i.id, data: { href: i.href || '#/' } };
    try { reg ? await reg.showNotification(i.title, opts) : new Notification(i.title, opts); sent[i.id] = day; } catch { /* a blocked or failed alert never breaks the app */ }
  }
  store.set(SENT_KEY, Object.fromEntries(Object.entries(sent).filter(([, v]) => v === day)));
  return fresh.length;
}

/** One alert per new transaction (at most 3, then a single "and N more"). Each transaction is announced once per device.
    The first time on a device nothing is replayed: the history is marked as seen and only later activity alerts. */
async function txAlert(items, reg) {
  const txs = items.filter(i => i.tx), seen = store.get(TX_KEY, null);
  if (!txs.length) { if (!seen) store.set(TX_KEY, []); return 0; }
  const remember = () => store.set(TX_KEY, txs.map(i => i.id).concat(seen || []).slice(0, 200));
  if (!seen) { remember(); return 0; }
  const known = new Set(seen), fresh = txs.filter(i => !known.has(i.id)); if (!fresh.length) return 0;
  const show = async (title, body, tag) => { const o = { body, icon: 'icons/icon-192.png', badge: 'icons/favicon-32.png', tag, data: { href: '#/' } };
    try { reg ? await reg.showNotification(title, o) : new Notification(title, o); } catch { /* never breaks the app */ } };
  for (const i of fresh.slice(0, 3)) await show(i.title, i.text, i.id);
  if (fresh.length > 3) await show('More transactions posted', `${fresh.length - 3} more transaction${fresh.length - 3 === 1 ? '' : 's'} were posted. Open the bell to see them.`, 'tx-more');
  remember(); return Math.min(fresh.length, 4);
}
