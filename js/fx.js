/* Small motion helpers. Everything here is decoration: if it fails or motion is reduced, the page is still complete. */

const reduced = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
let lastPath = null;

const MONEY = /^(\s*)(-?)₱([\d,]+)\.(\d{2})(\s*)$/;
const INT = /^(\s*)(\d{1,6})(\s*)$/;

function countUp(el) {
  const raw = el.textContent;
  let m = raw.match(MONEY), money = true;
  if (!m) { m = raw.match(INT); money = false; }
  if (!m) return;
  const target = money ? Number(m[3].replace(/,/g, '') + m[4]) / 100 : Number(m[2]);
  if (!Number.isFinite(target) || target === 0) return;
  const sign = money ? m[2] : '';
  const fmt = v => money
    ? `${sign}₱${v.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : String(Math.round(v));
  const t0 = performance.now(), dur = 900;
  el.setAttribute('aria-label', raw.trim());                 // screen readers get the final figure, not the animation
  const tick = now => {
    const p = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - p, 4);
    el.textContent = p < 1 ? fmt(target * e) : raw;           // finish on the exact original text
    if (p < 1) requestAnimationFrame(tick);
  };
  el.textContent = fmt(0);
  requestAnimationFrame(tick);
}

/** Call after a view has been mounted. Animates only when the section changed (not after a save that re-renders it). */
export function enhance(stage, path) {
  if (!stage || reduced()) { lastPath = path; return; }
  const entering = path !== lastPath;
  lastPath = path;
  if (!entering) return;
  [...stage.children].forEach((c, i) => c.style.setProperty('--i', Math.min(i, 8)));
  stage.querySelectorAll('.queue li').forEach((li, j) => li.style.setProperty('--j', Math.min(j, 8)));
  stage.classList.add('enter');
  stage.querySelectorAll('.kpi .value, .hero-num').forEach(el => { if (!el.children.length) countUp(el); });
}
