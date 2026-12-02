/* Install-as-app support. Chrome/Edge/Android fire `beforeinstallprompt`; iOS Safari has no prompt, so we show the manual steps.
   Imported first by main.js so the listener is attached before the browser fires the event. */

let deferred = null;
const listeners = new Set();
const SNOOZE_KEY = 'comsca.install.snooze';

const emit = () => listeners.forEach(fn => { try { fn(installState()); } catch { /* ignore */ } });

window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferred = e; emit(); });
window.addEventListener('appinstalled', () => { deferred = null; emit(); });
window.matchMedia?.('(display-mode: standalone)').addEventListener?.('change', emit);

export const isStandalone = () =>
  window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true;

export const isIOS = () =>
  /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/** 'installed' | 'prompt' (one-tap install available) | 'ios' (manual steps) | 'manual' (browser gave no prompt: show where the menu item is) */
export function installState() {
  if (isStandalone()) return 'installed';
  if (deferred) return 'prompt';
  if (isIOS()) return 'ios';
  return 'manual';
}

/** Browser-specific wording for when there is no one-tap prompt (already installed or dismissed earlier, or the browser has none). */
export function manualSteps() {
  const ua = navigator.userAgent;
  if (isIOS()) return { title: 'Add to your Home Screen', steps: ['Open this page in <b>Safari</b>.', 'Tap the <b>Share</b> button (square with an arrow).', 'Choose <b>Add to Home Screen</b>, then tap <b>Add</b>.'] };
  if (/android/i.test(ua)) return { title: 'Install on Android', steps: ['Open this page in <b>Chrome</b>.', 'Tap the <b>⋮</b> menu at the top right.', 'Choose <b>Install app</b> (or <b>Add to Home screen</b>).'], note: 'If you only see "Open in app", CoMSCA is already installed on this phone.' };
  if (/firefox/i.test(ua)) return { title: 'Install isn’t supported in Firefox', steps: ['Open this page in <b>Chrome</b> or <b>Edge</b> to install it as an app.'] };
  if (/edg\//i.test(ua)) return { title: 'Install on Edge', steps: ['Click the <b>⋯</b> menu at the top right.', 'Choose <b>Apps</b> → <b>Install this site as an app</b>.'], note: 'You can also click the install icon at the right end of the address bar.' };
  if (/chrome|chromium|crios/i.test(ua)) return { title: 'Install on Chrome', steps: ['Click the <b>install icon</b> at the right end of the address bar (a monitor with a down arrow).', 'Or open the <b>⋮</b> menu → <b>Cast, save and share</b> → <b>Install page as app…</b>', 'Confirm with <b>Install</b>.'], note: 'No install option? CoMSCA may already be installed. Look for it in your Start menu / Applications.' };
  if (/safari/i.test(ua)) return { title: 'Install on Safari', steps: ['Choose <b>File</b> → <b>Add to Dock…</b>', 'Click <b>Add</b>.'], note: 'Needs macOS Sonoma or newer.' };
  return { title: 'Install CoMSCA', steps: ['Open this page in <b>Chrome</b> or <b>Edge</b>, then use the browser menu → <b>Install app</b>.'] };
}

export function onInstallChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }

/** Shows the browser's install dialog. Resolves to 'accepted' | 'dismissed' | 'unavailable'. */
export async function promptInstall() {
  if (!deferred) return 'unavailable';
  const ev = deferred; deferred = null;                 // the event can only be used once
  ev.prompt();
  const { outcome } = await ev.userChoice;
  emit();
  return outcome;
}

export function nudgeAllowed() {
  try { return Date.now() > Number(localStorage.getItem(SNOOZE_KEY) || 0); } catch { return true; }
}
export function snoozeNudge(days = 14) {
  try { localStorage.setItem(SNOOZE_KEY, String(Date.now() + days * 864e5)); } catch { /* private mode */ }
}
