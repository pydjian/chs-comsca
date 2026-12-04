// Unit test for the push queue drain (supabase/functions/push-notify/drain.mjs) against an in-memory stand-in for supabase-js.
import { drain } from '../functions/push-notify/drain.mjs';
let pass = 0, fail = 0; const eq = (a, b, m = '') => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const test = async (n, f) => { try { await f(); pass++; console.log('  ok  ', n); } catch (e) { fail++; console.log('  FAIL', n, '->', e.message); } };

function fakeSb(tables) {
  const q = name => {
    let rows = tables[name], mode = 'select', patch = null, filters = [], lim = null, cols = null;
    const api = {
      select(c) { if (mode === 'select') cols = c; else mode = mode + '+ret'; return api; },
      update(p) { mode = 'update'; patch = p; return api; }, delete() { mode = 'delete'; return api; },
      is(c, v) { filters.push(r => (r[c] ?? null) === v); return api; }, in(c, vs) { filters.push(r => vs.includes(r[c])); return api; },
      lt(c, v) { filters.push(r => r[c] != null && r[c] < v); return api; }, order() { return api; }, limit(n) { lim = n; return api; },
      then(res, rej) {
        try {
          let hit = rows.filter(r => filters.every(f => f(r)));
          if (lim != null) hit = hit.slice(0, lim);
          if (mode.startsWith('update')) hit.forEach(r => Object.assign(r, patch));
          if (mode === 'delete') tables[name] = rows = rows.filter(r => !hit.includes(r));
          res({ data: mode === 'delete' ? null : hit.map(r => ({ ...r })), error: null });
        } catch (e) { rej(e); }
      },
    }; return api;
  };
  return { from: q };
}
const mk = () => ({
  push_outbox: [{ id: 1, title: 'Contribution posted', body: 'A paid', tag: 't:c:1', sent_at: null }, { id: 2, title: 'Loan released', body: 'B got', tag: 't:l:2', sent_at: null }, { id: 3, title: 'old', body: 'x', tag: 't:c:0', sent_at: '2020-01-01T00:00:00Z' }],
  push_subscriptions: [{ id: 'a', endpoint: 'https://p/a', p256dh: 'k', auth: 's' }, { id: 'b', endpoint: 'https://p/b', p256dh: 'k', auth: 's' }, { id: 'c', endpoint: 'https://p/c', p256dh: 'k', auth: 's' }],
});

await test('sends every pending notice to every device and marks them sent', async () => {
  const t = mk(), sent = []; const r = await drain({ sb: fakeSb(t), send: async (s, p) => { sent.push(s.id + ':' + p.tag); return { status: 201 }; } });
  eq(r, { rows: 2, delivered: 6, removed: 0, failed: 0 }); eq(sent.length, 6);
  eq(t.push_outbox.filter(x => x.sent_at === null).length, 0);
  eq(t.push_outbox.some(x => x.id === 3), false, 'old sent row not purged:');
});
await test('a second run sends nothing (no duplicates)', async () => {
  const t = mk(); const send = async () => ({ status: 201 }); await drain({ sb: fakeSb(t), send });
  let n = 0; const r = await drain({ sb: fakeSb(t), send: async () => { n++; return { status: 201 }; } }); eq(r.rows, 0); eq(n, 0);
});
await test('dead devices (404/410) are removed, failures are counted, and one failure does not stop the rest', async () => {
  const t = mk(); const r = await drain({ sb: fakeSb(t), send: async s => (s.id === 'a' ? { status: 410 } : s.id === 'b' ? { status: 500 } : { status: 201 }) });
  eq(r.removed, 1); eq(r.delivered, 2); eq(r.failed, 2);
  eq(t.push_subscriptions.map(s => s.id), ['b', 'c']);
});
await test('a throwing sender is a failure, not a crash', async () => {
  const t = mk(); const r = await drain({ sb: fakeSb(t), send: async () => { throw new Error('network'); } }); eq(r.failed, 6); eq(r.delivered, 0);
});
await test('payload carries title, body and the same tag the app uses', async () => {
  const t = mk(), got = []; await drain({ sb: fakeSb(t), send: async (s, p) => { if (s.id === 'a') got.push(p); return { status: 201 }; } });
  eq(got[0], { title: 'Contribution posted', body: 'A paid', tag: 't:c:1', url: '#/' });
});
await test('a private notice goes only to its owner\'s devices; reminders hook runs first and cannot break delivery', async () => {
  const t = mk(); t.push_outbox = [{ id: 1, title: 'Payment due', body: 'x', tag: 'u:1', sent_at: null, user_id: 'u1' }];
  t.push_subscriptions = [{ id: 'a', user_id: 'u1', endpoint: 'https://p/a', p256dh: 'k', auth: 's' }, { id: 'b', user_id: 'u2', endpoint: 'https://p/b', p256dh: 'k', auth: 's' }, { id: 'c', user_id: 'u1', endpoint: 'https://p/c', p256dh: 'k', auth: 's' }];
  const got = []; let ran = 0;
  const r = await drain({ sb: fakeSb(t), before: async () => { ran++; throw new Error('db hiccup'); }, send: async s => { got.push(s.id); return { status: 201 }; } });
  eq(got.sort(), ['a', 'c']); eq(r.delivered, 2); eq(ran, 1);
});
await test('respects the batch size', async () => {
  const t = mk(); const r = await drain({ sb: fakeSb(t), send: async () => ({ status: 201 }), batch: 1 }); eq(r.rows, 1); eq(t.push_outbox.filter(x => x.sent_at === null).length, 1);
});
console.log(`\n${pass} passed, ${fail} failed`); if (fail) process.exit(1);
