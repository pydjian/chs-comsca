/* Light / Dark / System appearance. The choice is kept on this device only (localStorage); "System" follows the phone or computer setting.
   index.html runs a tiny copy of applyTheme before the page paints, so the screen never flashes light first. */

const KEY = 'comsca.theme';
const mq = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null;
const BAR = { light: '#0a3d2f', dark: '#08201a' };

export function getThemePref() {
  try { const v = localStorage.getItem(KEY); return v === 'light' || v === 'dark' ? v : 'system'; } catch { return 'system'; }
}
export const resolvedTheme = (pref = getThemePref()) => (pref === 'system' ? (mq && mq.matches ? 'dark' : 'light') : pref);

export function applyTheme(pref = getThemePref()) {
  const t = resolvedTheme(pref), root = document.documentElement;
  root.dataset.theme = t; root.style.colorScheme = t;
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', BAR[t]);
}
export function setThemePref(pref) {
  try { if (pref === 'light' || pref === 'dark') localStorage.setItem(KEY, pref); else localStorage.removeItem(KEY); } catch { /* storage blocked: applies for this visit only */ }
  applyTheme(pref === 'light' || pref === 'dark' ? pref : 'system');
}
if (mq) (mq.addEventListener ? mq.addEventListener.bind(mq, 'change') : mq.addListener.bind(mq))(() => { if (getThemePref() === 'system') applyTheme(); });

const OPTS = [['light', 'Light', 'sun'], ['dark', 'Dark', 'moon'], ['system', 'Auto', 'monitor']];
/** Three-way switch. `iconFn` is passed in so this file needs no imports. */
export function themeControl(iconFn) {
  const cur = getThemePref();
  return `<div class="theme-seg" role="radiogroup" aria-label="Appearance">${OPTS.map(([v, l, ic]) =>
    `<button type="button" role="radio" aria-checked="${v === cur}" data-theme-set="${v}" title="${v === 'system' ? 'Match this device' : l}">${iconFn(ic, 16)}<span>${l}</span></button>`).join('')}</div>`;
}
export function bindThemeControl(root) {
  const paint = () => root.querySelectorAll('[data-theme-set]').forEach(b => b.setAttribute('aria-checked', String(b.dataset.themeSet === getThemePref())));
  root.querySelectorAll('[data-theme-set]').forEach(b => b.addEventListener('click', e => { e.stopPropagation(); setThemePref(b.dataset.themeSet); paint(); }));
}
