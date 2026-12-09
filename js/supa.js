/* Single doorway to Supabase: client, RPC calls, paged reads, friendly errors. */
import { SUPABASE_URL, SUPABASE_ANON_KEY, USERNAME_DOMAIN } from './config.js';

export const isConfigured = () => Boolean(SUPABASE_URL && SUPABASE_ANON_KEY);
export const emailFor = username => `${String(username).trim().toLowerCase()}@${USERNAME_DOMAIN}`;

/* Where the sign-in lives. "Keep me signed in on this device" (the default) keeps it in this browser, so the authenticator code is only
   asked on the first sign-in here and again after signing out. Unticked, it lasts only until the tab or app is closed. */
const REMEMBER_KEY = 'comsca.remember';
export const rememberDevice = () => { try { return localStorage.getItem(REMEMBER_KEY) !== 'no'; } catch { return false; } };
export const setRememberDevice = on => { try { localStorage.setItem(REMEMBER_KEY, on ? 'yes' : 'no'); } catch { /* storage blocked: session only */ } };
const authStore = {
  getItem: k => { try { return localStorage.getItem(k) ?? sessionStorage.getItem(k); } catch { return sessionStorage.getItem(k); } },
  setItem: (k, v) => { try { const keep = rememberDevice(); (keep ? localStorage : sessionStorage).setItem(k, v); (keep ? sessionStorage : localStorage).removeItem(k); } catch { sessionStorage.setItem(k, v); } },
  removeItem: k => { try { localStorage.removeItem(k); } catch { /* ignore */ } sessionStorage.removeItem(k); },
};

let client = null;
export async function sb() {
  if (client) return client;
  const { createClient } = await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/+esm');
  client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, storageKey: 'comsca.auth', storage: authStore },
  });
  client.auth.onAuthStateChange?.(event => { if (event === 'SIGNED_OUT' && signedIn) window.dispatchEvent(new CustomEvent('comsca:session-expired')); });
  return client;
}

/** Turn transport / database errors into something a treasurer can act on. */
/* Is someone signed in (as far as the app knows)? If the server-side session disappears under a signed-in app (a refresh token that
   expired while the phone slept, a sign-out on another tab), every request would otherwise fail with "permission denied" or return empty
   lists and the pages would look blank. So requests check first, and the app is sent back to the sign-in page. */
let signedIn = false;
export const setSignedIn = v => { signedIn = Boolean(v); };
async function sessionAlive(c) {
  if (!signedIn) return true;
  try { const { data } = await c.auth.getSession(); if (data?.session) return true; } catch { /* treat as gone */ }
  window.dispatchEvent(new CustomEvent('comsca:session-expired'));
  return false;
}
const expiredError = () => Object.assign(new Error('Your session has expired. Please sign in again.'), { sessionExpired: true });

export function friendly(err) {
  const msg = String(err?.message || err || 'Something went wrong.');
  if (/failed to fetch|networkerror|load failed/i.test(msg)) return new Error('Cannot reach the server. Check your internet connection and try again.');
  if (/set up two-step verification to continue/i.test(msg)) { window.dispatchEvent(new CustomEvent('comsca:session-expired', { detail: { message: 'Two-step verification is now required for your role. Sign in to set it up.' } })); return expiredError(); }
  if (/jwt|not signed in|refresh token/i.test(msg)) { window.dispatchEvent(new CustomEvent('comsca:session-expired')); return expiredError(); }
  if (/permission denied|row-level security/i.test(msg)) return new Error('You do not have permission to do that.');
  if (/violates check constraint|violates foreign key|violates unique/i.test(msg)) return new Error('That change was rejected by the database rules. Please review the entries.');
  return new Error(msg.replace(/^error:\s*/i, ''));
}

export async function rpc(name, args = {}) {
  const c = await sb();
  if (!await sessionAlive(c)) throw expiredError();
  let res;
  try { res = await c.rpc(name, args); } catch (e) { throw friendly(e); }
  if (res.error) throw friendly(res.error);
  return res.data;
}

/** Read a whole table in pages of 1000 (PostgREST's default cap). */
export async function selectAll(table, orderBy = null) {
  const c = await sb();
  if (!await sessionAlive(c)) throw expiredError();
  const out = [];
  for (let from = 0; ; from += 1000) {
    let q = c.from(table).select('*').range(from, from + 999);
    if (orderBy) q = q.order(orderBy, { ascending: true });
    let res;
    try { res = await q; } catch (e) { throw friendly(e); }
    if (res.error) throw friendly(res.error);
    out.push(...res.data);
    if (res.data.length < 1000) break;
  }
  return out;
}

export async function callFunction(name, body) {
  const c = await sb();
  if (!await sessionAlive(c)) throw expiredError();
  let res;
  try { res = await c.functions.invoke(name, { body }); } catch (e) { throw friendly(e); }
  if (res.error) {
    let detail = res.error.message;
    try { const j = await res.error.context?.json?.(); if (j?.error) detail = j.error; } catch { /* keep generic */ }
    throw friendly(new Error(detail));
  }
  if (res.data?.error) throw friendly(new Error(res.data.error));
  return res.data;
}
