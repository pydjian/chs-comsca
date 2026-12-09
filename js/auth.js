/* Identity via Supabase Auth. The browser only holds a short-lived token; the database decides what each role may do.
   CAPS below only decides which buttons and menu items to show — it is NOT the security boundary. */
import { sb, emailFor, rpc, callFunction, friendly, rememberDevice, setSignedIn } from './supa.js';
import { invalidate } from './db.js';
import { resetLedgerCache } from './ledger.js';

export const ROLES = { admin: 'Administrator', treasurer: 'Treasurer', auditor: 'Auditor', member: 'Member' };
export const CAPS = {
  admin: ['assembly.manage', 'user.manage', 'policy.manage', 'cycle.manage', 'member.manage', 'tx.post', 'loan.prepare', 'loan.approve', 'report.view', 'audit.view', 'integrity.verify', 'social.view', 'social.manage', 'social.shareout'],
  treasurer: ['assembly.manage', 'member.manage', 'tx.post', 'loan.prepare', 'loan.approve', 'report.view', 'integrity.verify', 'social.view', 'social.manage'],
  auditor: ['report.view', 'audit.view', 'integrity.verify', 'social.view'],
  member: ['self.view', 'loan.request'],
};

let current = null;
export const session = () => current;

/* Remembered devices can be limited to N days after the last password sign-in (officers choose N in Settings; 0 = no limit).
   The number is cached on the device so it can be applied before any data loads. The date comes from the sign-in account itself. */
const LIMIT_KEY = 'comsca.rememberDays';
let signedInAtMs = null;
export const rememberLimitDays = () => { try { return Math.max(0, Math.floor(Number(localStorage.getItem(LIMIT_KEY)) || 0)); } catch { return 0; } };
export function setRememberLimitDays(n) { try { n > 0 ? localStorage.setItem(LIMIT_KEY, String(n)) : localStorage.removeItem(LIMIT_KEY); } catch { /* storage blocked */ } }
export const signedInAt = () => signedInAtMs;
/** True when this sign-in is older than the limit. `rememberOn` = the device is set to stay signed in. */
export function rememberExpired(rememberOn, atMs = signedInAtMs, nowMs = Date.now(), days = rememberLimitDays()) {
  return Boolean(rememberOn && days > 0 && atMs && nowMs - atMs > days * 86_400_000);
}
async function noteSignInTime(c) {
  try { const { data } = await c.auth.getSession(); const t = Date.parse(data?.session?.user?.last_sign_in_at || ''); signedInAtMs = Number.isFinite(t) ? t : Date.now(); }
  catch { signedInAtMs = Date.now(); }
}
export async function refreshRememberLimit() {
  try { const c = await sb(); const { data } = await c.from('org_settings').select('value').eq('key', 'remember_days').maybeSingle(); if (data) setRememberLimitDays(Number(data.value) || 0); } catch { /* keeps the cached number */ }
}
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
  let hadStored = false; try { hadStored = Boolean(localStorage.getItem('comsca.auth') || sessionStorage.getItem('comsca.auth')); } catch { /* ignore */ }
  const { data } = await c.auth.getSession();
  if (!data?.session) {
    // A sign-in was stored on this device but could not be renewed (it expired while the app was closed): say so on the sign-in page.
    if (hadStored) { try { sessionStorage.setItem('comsca.notice', 'Your session expired. Please sign in again.'); } catch { /* ignore */ } }
    return null;
  }
  { const t = Date.parse(data.session.user?.last_sign_in_at || ''); signedInAtMs = Number.isFinite(t) ? t : Date.now();
    if (rememberExpired(rememberDevice())) { await c.auth.signOut().catch(() => {}); try { sessionStorage.setItem('comsca.notice', `This device was remembered for ${rememberLimitDays()} days. Please sign in again.`); } catch { /* ignore */ } return null; } }
  if ((await assurance(c)).pending) { await c.auth.signOut().catch(() => {}); return null; }   // password-only session of a two-step account
  const p = await loadProfile(data.session.user.id).catch(() => null);
  if (!p && await needsEnrollment()) { try { sessionStorage.setItem('comsca.notice', 'Two-step verification is now required for your role. Sign in to set it up.'); } catch { /* ignore */ } }
  if (!p || p.status !== 'active') { await c.auth.signOut().catch(() => {}); return null; }
  current = p; setSignedIn(true); return current;
}
export function touchSession() { /* idle timeout is enforced in main.js; tokens refresh themselves */ }

/** Two-step state of the current session: `pending` = the account has an authenticator but this session has not passed the code check. */
async function assurance(c) {
  try {
    const { data } = await c.auth.mfa.getAuthenticatorAssuranceLevel();
    const pending = data?.nextLevel === 'aal2' && data?.currentLevel !== 'aal2';
    let factorId = null;
    if (pending) { const f = await c.auth.mfa.listFactors(); factorId = (f.data?.totp || []).find(x => x.status === 'verified')?.id || null; }
    return { pending, factorId };
  } catch { return { pending: false, factorId: null }; }   // MFA not available on this project: behave exactly as before
}

/** True when the rule "administrators and treasurers must use two-step verification" is on and this account has none yet. */
async function needsEnrollment() {
  try { const g = await rpc('rpc_session_gate'); return g?.needs_enrollment === true; }
  catch { return false; }   // migration 0031 not installed yet: no such rule
}

async function finishLogin(c, userId) {
  const p = await loadProfile(userId).catch(() => null);
  if (!p) { await c.auth.signOut(); throw new Error('This account is not set up for the association. Ask the administrator.'); }
  if (p.status !== 'active') { await c.auth.signOut(); throw new Error('This account is deactivated. Ask the administrator.'); }
  current = p; setSignedIn(true); await noteSignInTime(c); invalidate(); resetLedgerCache(); return p;
}

/** Returns the signed-in profile, or { mfaRequired: true, factorId } when the account needs its authenticator code. */
export async function login(username, password) {
  const c = await sb();
  const { data, error } = await c.auth.signInWithPassword({ email: emailFor(username), password });
  if (error) throw new Error(/invalid login|credentials/i.test(error.message) ? 'Wrong username or password.' : friendly(error).message);
  const a = await assurance(c);
  if (a.pending) {
    if (!a.factorId) { await c.auth.signOut(); throw new Error('Two-step verification is set up but could not be loaded. Try again, or ask the administrator to reset it.'); }
    return { mfaRequired: true, factorId: a.factorId };
  }
  if (await needsEnrollment()) return { enrollRequired: true };
  return finishLogin(c, data.user.id);
}

/** Second step of sign-in: check the 6-digit code from the authenticator app. */
export async function completeMfaLogin(factorId, code) {
  const c = await sb();
  const { error } = await c.auth.mfa.challengeAndVerify({ factorId, code: String(code).replace(/\s/g, '') });
  if (error) { if (/invalid|expired|code/i.test(error.message)) throw new Error('That code is not right or has expired. Enter the current code from your authenticator app.'); throw friendly(error); }
  const { data } = await c.auth.getUser();
  return finishLogin(c, data.user.id);
}

/** Forced set-up during sign-in: check the first code, which also makes this session code-checked, then finish signing in. */
export async function completeEnrollLogin(factorId, code) {
  await mfaConfirmEnroll(factorId, code);
  const c = await sb(); const { data } = await c.auth.getUser();
  return finishLogin(c, data.user.id);
}

/* ---------------- Two-step verification (authenticator app) ---------------- */
export async function mfaStatus() {
  try {
    const c = await sb(); const f = await c.auth.mfa.listFactors();
    const v = (f.data?.totp || []).find(x => x.status === 'verified');
    return { available: true, enabled: Boolean(v), factorId: v?.id || null };
  } catch { return { available: false, enabled: false, factorId: null }; }
}
export async function mfaEnroll() {
  const c = await sb();
  // Clear abandoned half-finished enrolments first, otherwise Supabase refuses a second one.
  const f = await c.auth.mfa.listFactors();
  for (const x of (f.data?.all || []).filter(x => x.status === 'unverified')) await c.auth.mfa.unenroll({ factorId: x.id }).catch(() => {});
  const { data, error } = await c.auth.mfa.enroll({ factorType: 'totp', friendlyName: `CoMSCA ${new Date().toISOString().slice(0, 10)}` });
  if (error) throw friendly(error);
  return { factorId: data.id, qr: data.totp.qr_code, secret: data.totp.secret };
}
export async function mfaConfirmEnroll(factorId, code) {
  const c = await sb();
  const { error } = await c.auth.mfa.challengeAndVerify({ factorId, code: String(code).replace(/\s/g, '') });
  if (error) throw new Error('That code is not right or has expired. Enter the current code from your authenticator app.');
  try { await rpc('rpc_log_mfa_change', { p_enabled: true }); } catch { /* audit note is best-effort */ }
}
export async function mfaCancelEnroll(factorId) { const c = await sb(); await c.auth.mfa.unenroll({ factorId }).catch(() => {}); }
export async function mfaDisable(factorId) {
  const c = await sb(); const { error } = await c.auth.mfa.unenroll({ factorId });
  if (error) throw friendly(error);
  try { await rpc('rpc_log_mfa_change', { p_enabled: false }); } catch { /* audit note is best-effort */ }
}
/** Administrator: remove another user's authenticator (lost phone). */
export async function resetUserMfa(userId) { return callFunction('admin-users', { action: 'reset_mfa', userId }); }

export async function logout() {
  current = null; setSignedIn(false); invalidate(); resetLedgerCache();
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
