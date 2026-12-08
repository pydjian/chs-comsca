// Edge Function: sends queued transparency notifications to every subscribed device, even when the app is closed.
// Deploy:   supabase functions deploy push-notify --no-verify-jwt
// Secrets:  supabase secrets set VAPID_PUBLIC_KEY=... VAPID_PRIVATE_KEY=... VAPID_SUBJECT=mailto:you@example.com PUSH_SECRET=<long random text>
// Schedule: Supabase Dashboard -> Integrations -> Cron -> new job, every minute, type "Supabase Edge Function" = push-notify,
//           with the HTTP header   x-push-secret: <the same PUSH_SECRET>
// The function only accepts calls that carry the secret. It reads and writes the queue with the service-role key,
// which exists only inside Supabase and never reaches the browser.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';
import webpush from 'npm:web-push@3.6.7';
import { drain } from './drain.mjs';

const same = (a: string, b: string) => { // constant-time compare
  if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0;
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  const secret = Deno.env.get('PUSH_SECRET') ?? '';
  if (!secret || !same(req.headers.get('x-push-secret') ?? '', secret)) return json({ error: 'Not allowed.' }, 401);
  const pub = Deno.env.get('VAPID_PUBLIC_KEY'), priv = Deno.env.get('VAPID_PRIVATE_KEY');
  if (!pub || !priv) return json({ error: 'VAPID keys are not set.' }, 500);
  webpush.setVapidDetails(Deno.env.get('VAPID_SUBJECT') ?? 'mailto:admin@example.com', pub, priv);
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  try {
    const result = await drain({
      sb,
      before: () => sb.rpc('run_payment_reminders'),
      send: async (s: { endpoint: string; p256dh: string; auth: string }, payload: unknown) => {
        try { const r = await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload), { TTL: 86400, urgency: 'normal' }); return { status: r.statusCode }; }
        catch (e) { return { status: (e as { statusCode?: number }).statusCode ?? 0 }; }
      },
    });
    return json(result);
  } catch (e) { console.error('push-notify', (e as Error).message); return json({ error: 'Something went wrong.' }, 500); }
});
