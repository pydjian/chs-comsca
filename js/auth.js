/* Identity via Supabase Auth. The browser only holds a short-lived token; the database decides what each role may do.
   CAPS below only decides which buttons and menu items to show — it is NOT the security boundary. */
import { sb, emailFor, rpc, callFunction, friendly } from './supa.js';
import { invalidate } from './db.js';
import { resetLedgerCache } from './ledger.js';

export const ROLES = { admin: 'Administrator', treasurer: 'Treasurer', auditor: 'Auditor', member: 'Member' };
export const CAPS = {
  admin: ['user.manage', 'policy.manage', 'cycle.manage', 'member.manage', 'tx.post', 'loan.prepare', 'loan.approve', 'report.view', 'audit.view', 'integrity.verify', 'social.view', 'social.manage', 'social.shareout'],
  treasurer: ['member.manage', 'tx.post', 'loan.prepare', 'loan.approve', 'report.view', 'integrity.verify', 'social.view', 'social.manage'],
  auditor: ['report.view', 'audit.view', 'integrity.verify', 'social.view'],
  member: ['self.view', 'loan.request'],
};

let current = null;
export const session = () => current;
export function can(cap, user = current) { return Boolean(user && (CAPS[user.role] || []).includes(cap)); }
export function requireCap(cap, user = current) { if (!can(cap, user)) throw new Error('You do not have permission to do that.'); }

async function loadProfile(userId) {
  const c = await sb();
  const { data, error } = await c.from('profiles').select('id, username, full_name, role, member_id, status').eq('id', userId).maybeSingle();
  if (error) throw friendly(error);
  if (!data) return null;
  return { id: data.id, username: data.username, name: data.full_name, role: data.role, memberId: data.member_id, status: data.status };
}

/** Resume a session left by a page refresh (tab-scoped), or null. */
export async function restoreSession() {
  const c = await sb();
  const { data } = await c.auth.getSession();
  if (!data?.session) return null;
  const p = await loadProfile(data.session.user.id).catch(() => null);
  if (!p || p.status !== 'active') { await c.auth.signOut().catch(() => {}); return null; }
  current = p; return current;
}
export function touchSession() { /* idle timeout is enforced in main.js; tokens refresh themselves */ }

export async function login(username, password) {
  const c = await sb();
  const { data, error } = await c.auth.signInWithPassword({ email: emailFor(username), password });
  if (error) throw new Error(/invalid login|credentials/i.test(error.message) ? 'Wrong username or password.' : friendly(error).message);
  const p = await loadProfile(data.user.id).catch(() => null);
  if (!p) { await c.auth.signOut(); throw new Error('This account is not set up for the association. Ask the administrator.'); }
  if (p.status !== 'active') { await c.auth.signOut(); throw new Error('This account is deactivated. Ask the administrator.'); }
  current = p; invalidate(); resetLedgerCache(); return p;
}
export async function logout() {
  current = null; invalidate(); resetLedgerCache();
  try { const c = await sb(); await c.auth.signOut(); } catch { /* already signed out */ }
}

/** First-time setup: create the auth account, sign in, and claim the administrator role with the one-time code. */
export async function bootstrapAdmin({ setupCode, username, name, password, cycleName, startDate, months, policy }) {
  const c = await sb();
  // A failed earlier attempt (e.g. wrong setup code) leaves the auth account behind, so "already registered" is fine: just sign in.
  let { data, error } = await c.auth.signUp({ email: emailFor(username), password });
  const signUpError = error;
  if (!data?.session) { const r = await c.auth.signInWithPassword({ email: emailFor(username), password }); if (r.error) throw signUpError ? friendly(signUpError) : new Error('Could not sign in. If this is a new project, turn OFF "Confirm email" in Supabase while you set up (see README), and make sure the username and password match your first attempt.'); }
  try {
    await rpc('rpc_bootstrap_admin', { p_code: setupCode, p_username: username.trim().toLowerCase(), p_full_name: name, p_cycle_name: cycleName, p_start: startDate, p_months: months, p_policy: policy || {} });
  } catch (e) { await c.auth.signOut().catch(() => {}); throw e; }
  return login(username, password);
}

export async function listUsers() { const { all } = await import('./db.js'); return (await all('users')).sort((a, b) => a.username.localeCompare(b.username)); }
export async function createUser({ name, username, password, role, memberId = null }) {
  const r = await callFunction('admin-users', { action: 'create', name, username, password, role, memberId }); invalidate(); return r;
}
export async function resetPassword(userId, password) { return callFunction('admin-users', { action: 'reset_password', userId, password }); }
/** Change the signed-in user's own password. The current password is re-checked first, so a borrowed, unlocked device can't change it. */
export async function changeOwnPassword(currentPassword, newPassword) {
  if (!current) throw new Error('You are signed out. Please sign in again.');
  if (String(newPassword).length < 10) throw new Error('The new password must be at least 10 characters.');
  if (newPassword === currentPassword) throw new Error('Choose a password different from your current one.');
  const c = await sb();
  const check = await c.auth.signInWithPassword({ email: emailFor(current.username), password: currentPassword });
  if (check.error) throw new Error(/invalid login|credentials/i.test(check.error.message) ? 'Your current password is wrong.' : friendly(check.error).message);
  const { error } = await c.auth.updateUser({ password: newPassword });
  if (error) throw friendly(error);
  try { await rpc('rpc_log_password_change'); } catch { /* the password is already changed; the audit note is best-effort */ }
}
export async function setUserStatus(userId, status) { await rpc('rpc_set_user_status', { p_user: userId, p_status: status }); invalidate(); }
