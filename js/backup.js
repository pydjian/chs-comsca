/* Backup file format and offline verification.
   A backup is { manifest, data }. The manifest records when it was made, how many records each data set holds, and a SHA-256
   checksum of `data`. Verifying a file later re-computes the checksum and re-checks that every ledger entry balances, so an
   officer can prove a stored copy is complete and unaltered without touching the live database. */

import { sha256Hex } from './crypto.js';

const KEY = 'comsca.backup.last.v1';
export const BACKUP_VERSION = 1;
export const STALE_DAYS = 30;

export async function buildBackup(data, now = new Date()) {
  const counts = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v.length]));
  return { manifest: { app: 'comsca-chs', version: BACKUP_VERSION, exportedAt: now.toISOString(), counts, checksum: await sha256Hex(JSON.stringify(data)) }, data };
}

/** Returns { ok, problems[], info } for the text of a backup file. */
export async function verifyBackup(text) {
  const problems = []; let doc;
  try { doc = JSON.parse(text); } catch { return { ok: false, problems: ['This file is not valid JSON, so it is not a backup made by this app.'], info: null }; }
  if (doc?.app === 'comsca-chs' && !doc.manifest) return { ok: false, problems: ['This is an older export without a checksum. It can be read, but its integrity cannot be proven. Make a new backup from Settings.'], info: { exportedAt: doc.exportedAt } };
  const { manifest: m, data } = doc || {};
  if (!m || m.app !== 'comsca-chs' || !data || typeof data !== 'object') return { ok: false, problems: ['This does not look like a CoMSCA backup file.'], info: null };
  if ((await sha256Hex(JSON.stringify(data))) !== m.checksum) problems.push('The checksum does not match: the file was changed or damaged after it was made.');
  for (const [k, n] of Object.entries(m.counts || {})) if (!Array.isArray(data[k]) || data[k].length !== n) problems.push(`“${k}” should hold ${n} records but holds ${Array.isArray(data[k]) ? data[k].length : 0}.`);
  const unbalanced = (data.journal || []).filter(e => e.lines.reduce((s, l) => s + l.dr, 0) !== e.lines.reduce((s, l) => s + l.cr, 0));
  if (unbalanced.length) problems.push(`${unbalanced.length} ledger entr${unbalanced.length === 1 ? 'y does' : 'ies do'} not balance (first: #${unbalanced[0].seq}).`);
  const seqs = (data.journal || []).map(e => e.seq).sort((a, b) => a - b);
  if (seqs.some((s, i) => i && s !== seqs[i - 1] + 1)) problems.push('There are gaps in the ledger sequence numbers.');
  return { ok: problems.length === 0, problems, info: { exportedAt: m.exportedAt, counts: m.counts } };
}

/* "Last backup on this device", used for a gentle reminder. Other devices keep their own record. */
export function recordBackup(now = new Date()) { try { localStorage.setItem(KEY, now.toISOString()); } catch { /* ignore */ } }
export function lastBackup() { try { return localStorage.getItem(KEY); } catch { return null; } }
/** The newest backup anyone made (recorded in the database), so every device and every administrator sees the same reminder. */
export async function sharedBackupAt() {
  try { const { selectAll } = await import('./supa.js'); const v = (await selectAll('org_settings')).find(r => r.key === 'last_backup_at')?.value; return typeof v === 'string' ? v : null; }
  catch { return null; }
}
/** Days since the newest backup, looking at this device and the database; null when none is known. */
export async function backupAgeAny(now = new Date()) {
  const times = [lastBackup(), await sharedBackupAt()].filter(Boolean).map(t => new Date(t).getTime()).filter(Number.isFinite);
  return times.length ? Math.max(0, Math.floor((now - Math.max(...times)) / 86400000)) : null;
}
export function backupAgeDays(now = new Date()) { const l = lastBackup(); return l ? Math.floor((now - new Date(l)) / 86400000) : null; }
