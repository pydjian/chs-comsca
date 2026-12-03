// Edge Function: admin-only user management (needs the service-role key, which must never reach the browser).
// Deploy:  supabase functions deploy admin-users
// Actions: { action: 'reset_mfa', userId } |
//          { action: 'create', username, name, role, memberId?, password } | { action: 'reset_password', userId, password }
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

const DOMAIN = Deno.env.get('USERNAME_DOMAIN') ?? 'comsca.app';
const ROLES = ['admin', 'treasurer', 'auditor', 'member'];

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const url = Deno.env.get('SUPABASE_URL')!;
    const authHeader = req.headers.get('Authorization') ?? '';
    // Who is calling? Verify with their own token, then confirm they are an active administrator.
    const asCaller = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: authHeader } } });
    const { data: u } = await asCaller.auth.getUser();
    if (!u?.user) return json({ error: 'Not signed in.' }, 401);
    const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    // Ask the database (as the caller) what role they hold; it only answers for an active account.
    const { data: role, error: roleErr } = await asCaller.rpc('app_role');
    if (roleErr) return json({ error: 'Could not check your role: ' + roleErr.message }, 500);
    if (role !== 'admin') return json({ error: 'Only an administrator can do this.' }, 403);
    const me = { id: u.user.id };

    const body = await req.json();

    // Lost phone: remove a user's authenticator so they can sign in with their password again and re-enrol.
    if (body.action === 'reset_mfa') {
      const { data: target } = await asCaller.from('profiles').select('id').eq('id', body.userId).maybeSingle();
      if (!target) return json({ error: 'User not found.' }, 404);
      const { data: list, error: le } = await admin.auth.admin.mfa.listFactors({ userId: body.userId });
      if (le) return json({ error: le.message }, 400);
      for (const f of list?.factors ?? []) {
        const { error } = await admin.auth.admin.mfa.deleteFactor({ id: f.id, userId: body.userId });
        if (error) return json({ error: error.message }, 400);
      }
      await admin.rpc('internal_audit', { p_actor: me.id, p_action: 'user.mfa_reset', p_detail: { user_id: body.userId } });
      return json({ ok: true });
    }

    const password = String(body.password ?? '');
    if (password.length < 10) return json({ error: 'Password must be at least 10 characters.' }, 400);

    if (body.action === 'create') {
      const username = String(body.username ?? '').trim().toLowerCase();
      if (!/^[a-z0-9._-]{3,32}$/.test(username)) return json({ error: 'Username: 3-32 letters, numbers, dot, dash or underscore.' }, 400);
      if (!ROLES.includes(body.role)) return json({ error: 'Invalid role.' }, 400);
      const { data: created, error: e1 } = await admin.auth.admin.createUser({ email: `${username}@${DOMAIN}`, password, email_confirm: true });
      if (e1) return json({ error: /already/i.test(e1.message) ? 'That username is taken.' : e1.message }, 400);
      const { error: e2 } = await admin.rpc('internal_create_profile', {
        p_id: created.user!.id, p_username: username, p_full_name: String(body.name ?? username),
        p_role: body.role, p_member_id: body.memberId ?? null, p_actor: me.id,
      });
      if (e2) { await admin.auth.admin.deleteUser(created.user!.id); return json({ error: e2.message }, 400); }
      return json({ id: created.user!.id });
    }

    if (body.action === 'reset_password') {
      const { data: target } = await asCaller.from('profiles').select('id').eq('id', body.userId).maybeSingle();
      if (!target) return json({ error: 'User not found.' }, 404);
      const { error } = await admin.auth.admin.updateUserById(body.userId, { password });
      if (error) return json({ error: error.message }, 400);
      await admin.rpc('internal_audit', { p_actor: me.id, p_action: 'user.password_reset', p_detail: { user_id: body.userId } });
      return json({ ok: true });
    }
    return json({ error: 'Unknown action.' }, 400);
  } catch (e) {
    return json({ error: String((e as Error).message ?? e) }, 500);
  }
});
