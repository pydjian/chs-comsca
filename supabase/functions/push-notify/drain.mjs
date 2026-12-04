// Drains the push queue. Pure logic, no Deno or Node specifics, so it is unit-tested in Node (supabase/tests/push.mjs).
// sb:   a supabase-js client using the SERVICE ROLE key.
// send: async (subscription, payload) => { status } — status 2xx = delivered, 404/410 = the device is gone and is removed.
export async function drain({ sb, send, before = null, batch = 50, now = () => new Date().toISOString() }) {
  if (before) { try { await before(); } catch { /* reminders must never block delivery of queued notices */ } }
  const { data: pending, error } = await sb.from('push_outbox').select('id').is('sent_at', null).order('id').limit(batch);
  if (error) throw new Error(error.message);
  if (!pending?.length) return { rows: 0, delivered: 0, removed: 0, failed: 0 };
  // Claim the rows first (only rows nobody else has claimed), so two overlapping runs never send the same notice twice.
  const { data: rows, error: e2 } = await sb.from('push_outbox').update({ sent_at: now() }).in('id', pending.map(r => r.id)).is('sent_at', null).select('id, title, body, tag, user_id');
  if (e2) throw new Error(e2.message);
  if (!rows?.length) return { rows: 0, delivered: 0, removed: 0, failed: 0 };
  const { data: subs, error: e3 } = await sb.from('push_subscriptions').select('id, user_id, endpoint, p256dh, auth');
  if (e3) throw new Error(e3.message);
  let delivered = 0, failed = 0; const gone = new Set();
  for (const row of rows) {
    const payload = { title: row.title, body: row.body, tag: row.tag, url: '#/' };
    const targets = (subs || []).filter(s => !gone.has(s.id) && (!row.user_id || s.user_id === row.user_id));   // a private notice goes only to its owner's devices
    for (let i = 0; i < targets.length; i += 20) {
      await Promise.all(targets.slice(i, i + 20).map(async s => {
        try {
          const r = await send(s, payload);
          if (r.status >= 200 && r.status < 300) delivered++;
          else if (r.status === 404 || r.status === 410) gone.add(s.id);
          else failed++;
        } catch { failed++; }
      }));
    }
  }
  if (gone.size) await sb.from('push_subscriptions').delete().in('id', [...gone]);
  // Tidy: forget notices older than two weeks.
  await sb.from('push_outbox').delete().lt('sent_at', new Date(Date.now() - 14 * 864e5).toISOString());
  return { rows: rows.length, delivered, removed: gone.size, failed };
}
