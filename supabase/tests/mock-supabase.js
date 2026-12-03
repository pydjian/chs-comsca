// Browser-side stand-in for @supabase/supabase-js used ONLY by the end-to-end test. Every call is forwarded to the
// real migrations running in PGlite (see e2e.mjs), so the front-end is exercised against the real database rules.
export function createClient() {
  const call = (fn, ...a) => window['__' + fn](...a);
  let session = null;
  try { session = JSON.parse(sessionStorage.getItem('mock.session') || 'null'); } catch {}
  const save = () => sessionStorage.setItem('mock.session', JSON.stringify(session));
  const uid = () => (session?.user?.id ? session.user.id + '|' + (session.aal || 'aal1') : null);   // id|aal, split by the test server
  const auth = {
    async signUp({ email, password }) { const r = await call('signUp', email, password); if (r.error) return { data: {}, error: { message: r.error } }; session = { user: { id: r.id } }; save(); return { data: { user: { id: r.id }, session }, error: null }; },
    async signInWithPassword({ email, password }) { const r = await call('signIn', email, password); if (r.error) return { data: {}, error: { message: r.error } }; session = { user: { id: r.id } }; save(); return { data: { user: { id: r.id }, session }, error: null }; },
    async signOut() { session = null; save(); return { error: null }; },
    async getSession() { return { data: { session } }; },
    async getUser() { return { data: { user: session?.user || null }, error: null }; },
    mfa: {
      async listFactors() { const r = await call('mfaList', session?.user?.id); return { data: { totp: r.filter(f => f.status === 'verified'), all: r }, error: null }; },
      async getAuthenticatorAssuranceLevel() { const r = await call('mfaList', session?.user?.id); const has = r.some(f => f.status === 'verified'); return { data: { currentLevel: session?.aal || 'aal1', nextLevel: has ? 'aal2' : (session?.aal || 'aal1') }, error: null }; },
      async enroll() { const r = await call('mfaEnroll', session.user.id); return { data: { id: r.id, totp: { qr_code: 'data:image/svg+xml;utf8,<svg xmlns=%22http://www.w3.org/2000/svg%22 width=%22176%22 height=%22176%22><rect width=%22176%22 height=%22176%22 fill=%22%23ccc%22/></svg>', secret: 'JBSWY3DPEHPK3PXP' } }, error: null }; },
      async challengeAndVerify({ factorId, code }) { const r = await call('mfaVerify', session.user.id, factorId, code); if (r.error) return { data: null, error: { message: r.error } }; session.aal = 'aal2'; save(); return { data: {}, error: null }; },
      async unenroll({ factorId }) { const r = await call('mfaUnenroll', session.user.id, factorId, session.aal || 'aal1'); return r.error ? { data: null, error: { message: r.error } } : { data: {}, error: null }; },
    },
    async updateUser({ password }) { const r = await call('setPassword', uid(), password); return { error: r.error ? { message: r.error } : null }; },
  };
  const from = name => {
    const q = { cols: '*', order: null, range: [0, 999], eq: null };
    const b = {
      select(c) { q.cols = c; return b; }, order(c) { q.order = c; return b; }, range(a, z) { q.range = [a, z]; return b; }, eq(c, v) { q.eq = [c, v]; return b; },
      async maybeSingle() { const r = await call('select', name, q, uid()); return r.error ? { data: null, error: { message: r.error } } : { data: r.data[0] || null, error: null }; },
      then(res, rej) { return call('select', name, q, uid()).then(r => res(r.error ? { data: null, error: { message: r.error } } : { data: r.data, error: null }), rej); },
    };
    return b;
  };
  return {
    auth, from,
    async rpc(n, a) { const r = await call('rpc', n, a || {}, uid()); return r.error ? { data: null, error: { message: r.error } } : { data: r.data, error: null }; },
    functions: { async invoke(n, { body }) { const r = await call('fn', n, body, uid()); return r.error ? { data: null, error: { message: r.error } } : { data: r.data, error: null }; } },
  };
}
