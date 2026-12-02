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

/** 'installed' | 'prompt' (one-tap install available) | 'ios' (manual steps) | 'unavailable' */
export function installState() {
  if (isStandalone()) return 'installed';
  if (deferred) return 'prompt';
  if (isIOS()) return 'ios';
  return 'unavailable';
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
