// Browser-side stand-in for @supabase/supabase-js used ONLY by the end-to-end test. Every call is forwarded to the
// real migrations running in PGlite (see e2e.mjs), so the front-end is exercised against the real database rules.
export function createClient() {
  const call = (fn, ...a) => window['__' + fn](...a);
  let session = null;
  try { session = JSON.parse(sessionStorage.getItem('mock.session') || 'null'); } catch {}
  const save = () => sessionStorage.setItem('mock.session', JSON.stringify(session));
  const uid = () => session?.user?.id || null;
  const auth = {
    async signUp({ email, password }) { const r = await call('signUp', email, password); if (r.error) return { data: {}, error: { message: r.error } }; session = { user: { id: r.id } }; save(); return { data: { user: { id: r.id }, session }, error: null }; },
    async signInWithPassword({ email, password }) { const r = await call('signIn', email, password); if (r.error) return { data: {}, error: { message: r.error } }; session = { user: { id: r.id } }; save(); return { data: { user: { id: r.id }, session }, error: null }; },
    async signOut() { session = null; save(); return { error: null }; },
    async getSession() { return { data: { session } }; },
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
