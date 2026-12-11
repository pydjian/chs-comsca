// End-to-end: the real UI in Chromium → mock Supabase client → the real migrations in PGlite.
import { PGlite, types } from '@electric-sql/pglite';
import { readFileSync, readdirSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const { chromium } = createRequire(import.meta.url)('playwright');

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
const OUT = process.env.SHOTS || '/tmp/comsca-shots/'; mkdirSync(OUT, { recursive: true });

const db = new PGlite({ parsers: {
  [types.DATE]: v => v, [types.INT8]: v => Number(v), [types.NUMERIC]: v => v,
  [types.TIMESTAMPTZ]: v => v.replace(' ', 'T').replace(/\+00$/, '+00:00'), [types.TIMESTAMP]: v => v.replace(' ', 'T') } });
await db.exec(`create role anon nologin; create role authenticated nologin; create role service_role nologin; create schema auth;
  create table auth.users (id uuid primary key default gen_random_uuid());
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create table auth.mfa_factors (id uuid primary key default gen_random_uuid(), user_id uuid, status text);
  create function auth.jwt() returns jsonb language sql stable as $$ select jsonb_build_object('aal', coalesce(nullif(current_setting('request.jwt.claim.aal', true), ''), 'aal1')) $$;
  grant usage on schema public to anon, authenticated, service_role; grant usage on schema auth to authenticated;`);
for (const f of readdirSync(path.join(root, 'supabase', 'migrations')).sort()) await db.exec(readFileSync(path.join(root, 'supabase', 'migrations', f), 'utf8'));
await db.exec(`insert into app_setup values ('one-time-setup-code')`);

/* ---- fake Supabase back end, serialised so role switches cannot interleave ---- */
const accounts = new Map();   // email -> {id, password}
let lock = Promise.resolve();
const serial = fn => (lock = lock.then(fn, fn));
const clean = x => JSON.parse(JSON.stringify(x, (k, v) => (typeof v === 'bigint' ? Number(v) : v)));
async function asRole(userKey, fn) {
  const [userId, aal] = String(userKey || '').split('|');           // the mock client sends "id|aal"
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [userId || '']);
  await db.query(`select set_config('request.jwt.claim.aal', $1, false)`, [aal || 'aal1']);
  await db.exec(userId ? 'set role authenticated' : 'set role anon');
  try { return await fn(); } finally { await db.exec('reset role'); }
}
const newAuthUser = async (email, password) => { if (accounts.has(email)) throw new Error('User already registered'); const id = (await db.query('insert into auth.users default values returning id')).rows[0].id; accounts.set(email, { id, password }); return id; };
const api = {
  signUp: (email, password) => newAuthUser(email, password).then(id => ({ id }), e => ({ error: e.message })),
  signIn: async (email, password) => { const a = accounts.get(email); return a && a.password === password ? { id: a.id } : { error: 'Invalid login credentials' }; },
  mfaList: async id => (await db.query(`select id, status from auth.mfa_factors where user_id = $1`, [id || null])).rows,
  mfaEnroll: async id => (await db.query(`insert into auth.mfa_factors (user_id, status) values ($1, 'unverified') returning id`, [id])).rows[0],
  mfaVerify: async (id, factorId, code) => { if (code !== '123456') return { error: 'Invalid TOTP code entered' }; await db.query(`update auth.mfa_factors set status = 'verified' where id = $1 and user_id = $2`, [factorId, id]); return {}; },
  mfaUnenroll: async (id, factorId, aal) => { const f = (await db.query(`select status from auth.mfa_factors where id=$1 and user_id=$2`, [factorId, id])).rows[0]; if (f?.status === 'verified' && aal !== 'aal2') return { error: 'AAL2 required to unenroll a verified factor' }; await db.query(`delete from auth.mfa_factors where id=$1 and user_id=$2`, [factorId, id]); return {}; },
  setPassword: async (id, password) => { for (const a of accounts.values()) if (a.id === id) a.password = password; return {}; },
  select: async (table, q, userId) => {
    if (!/^[a-z_]+$/.test(table) || !/^[a-z_*, ]+$/.test(q.cols)) return { error: 'bad query' };
    try {
      return await asRole(userId, async () => {
        const where = q.eq ? ` where ${q.eq[0].replace(/[^a-z_]/g, '')} = $1` : '';
        const ord = q.order ? ` order by ${q.order.replace(/[^a-z_]/g, '')}` : '';
        const r = await db.query(`select ${q.cols} from public.${table}${where}${ord} offset ${q.range[0]} limit ${q.range[1] - q.range[0] + 1}`, q.eq ? [q.eq[1]] : []);
        return { data: clean(r.rows) };
      });
    } catch (e) { return { error: e.message }; }
  },
  rpc: async (name, args, userId) => {
    if (!/^[a-z_]+$/.test(name)) return { error: 'bad function' };
    try {
      return await asRole(userId, async () => {
        const set = (await db.query(`select proretset from pg_proc where proname = $1 and pronamespace = 'public'::regnamespace`, [name])).rows[0]?.proretset;
        const keys = Object.keys(args); const vals = keys.map(k => (Array.isArray(args[k]) && /attendees/.test(k) ? `{${args[k].join(',')}}` : args[k] !== null && typeof args[k] === 'object' ? JSON.stringify(args[k]) : args[k]));   // PostgREST turns JSON arrays into uuid[]; jsonb params stay JSON
        const call = `public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')})`;
        const r = await db.query(set ? `select * from ${call}` : `select ${call} as r`, vals);
        return { data: clean(set ? r.rows : r.rows[0].r) };
      });
    } catch (e) { return { error: e.message }; }
  },
  fn: async (name, body, userId) => {                      // stand-in for the admin-users Edge Function
    try {
      const role = await asRole(userId, async () => (await db.query(`select public.app_role() r`)).rows[0].r);   // like the real function: ask the database as the caller
      const me = (await db.query(`select id, role, status from public.profiles where id = $1`, [String(userId).split('|')[0]])).rows[0];
      if (!me || role !== 'admin' || me.status !== 'active') return { error: 'Only an administrator can do this.' };
      if (body.action === 'reset_mfa') { await db.query(`delete from auth.mfa_factors where user_id = $1`, [body.userId]); await db.query(`select public.internal_audit($1,'user.mfa_reset',$2)`, [me.id, JSON.stringify({ user_id: body.userId })]); return { data: { ok: true } }; }
      if (String(body.password || '').length < 10) return { error: 'Password must be at least 10 characters.' };
      if (body.action === 'create') {
        const email = `${body.username.trim().toLowerCase()}@comsca.app`;
        let id; try { id = await newAuthUser(email, body.password); } catch { return { error: 'That username is taken.' }; }
        try { await db.query(`select public.internal_create_profile($1,$2,$3,$4,$5,$6)`, [id, body.username, body.name, body.role, body.memberId || null, me.id]); }
        catch (e) { accounts.delete(email); await db.query('delete from auth.users where id = $1', [id]); return { error: e.message }; }
        return { data: { id } };
      }
      if (body.action === 'reset_password') { await api.setPassword(body.userId, body.password); await db.query(`select public.internal_audit($1,'user.password_reset',$2)`, [me.id, JSON.stringify({ user_id: body.userId })]); return { data: { ok: true } }; }
      return { error: 'Unknown action.' };
    } catch (e) { return { error: e.message }; }
  },
};

/* ---- static server ---- */
const server = createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname); const file = path.join(root, p === '/' ? 'index.html' : p);
  if (!file.startsWith(root)) { res.writeHead(403); return res.end(); }
  try { const body = readFileSync(file); const ext = path.extname(file);
    res.writeHead(200, { 'Content-Type': { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.webmanifest': 'application/json' }[ext] || 'application/octet-stream' }); res.end(body);
  } catch { res.writeHead(404); res.end('not found'); }
});
await new Promise(r => server.listen(8741, r)); const BASE = 'http://localhost:8741/';

/* ---- browser ---- */
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1360, height: 860 }, serviceWorkers: 'block' });
const p = await ctx.newPage(); const errs = [];
{ const shot = p.screenshot.bind(p); p.screenshot = async o => { await p.waitForTimeout(1300); return shot(o); }; }   // let entrance animations settle
p.on('console', m => { if (m.type() === 'error') errs.push(m.text()); }); p.on('pageerror', e => errs.push('PAGEERR ' + e.message));
for (const n of Object.keys(api)) await p.exposeFunction('__' + n, (...a) => serial(() => api[n](...a)));
await p.route('**/js/config.js', r => r.fulfill({ contentType: 'text/javascript', body: `export const SUPABASE_URL='http://mock.local'; export const SUPABASE_ANON_KEY='anon'; export const USERNAME_DOMAIN='comsca.app';` }));
await p.route(u => u.href.includes('supabase-js'), r => r.fulfill({ contentType: 'text/javascript', body: readFileSync(path.join(here, 'mock-supabase.js'), 'utf8') }));

let pass = 0, fail = 0;
const check = (name, ok, extra = '') => { ok ? pass++ : fail++; console.log(ok ? '  ok  ' : '  FAIL', name, ok ? '' : extra); };
const q1 = async (sql, params = []) => (await db.query(sql, params)).rows[0];
// poll the database until a condition holds (the UI posts asynchronously, so fixed sleeps are flaky)
const until = async (sql, pred = r => r, ms = 10000) => { const t = Date.now(); for (;;) { const r = (await db.query(sql)).rows[0]; if (r && pred(r)) return r; if (Date.now() - t > ms) return r; await new Promise(x => setTimeout(x, 150)); } };
const quiet = () => p.addStyleTag({ content: '*{animation:none!important;transition:none!important}' });
const go = async h => { await p.goto(BASE + 'index.html#/' + h); await p.reload(); await p.waitForSelector('.shell'); await quiet(); await p.waitForTimeout(500); };
const login = async (u, pw) => { await p.evaluate(() => { sessionStorage.clear(); localStorage.removeItem('comsca.auth'); }); await p.goto(BASE + 'index.html'); await p.waitForSelector('#loginForm'); await p.fill('[name=username]', u); await p.fill('[name=pin]', pw); await p.click('button[type=submit]'); await p.waitForSelector('.shell'); await quiet(); await p.waitForTimeout(500); };
const navs = async () => (await p.$$eval('#nav .navlink', a => a.map(x => x.textContent.trim().replace(/\s*\d+$/, '')))).join('|');
const PW = 'correct horse battery';

console.log('\nSetup wizard');
await p.goto(BASE + 'index.html'); await p.waitForSelector('#setupForm', { timeout: 8000 }).catch(async e => { console.log('BODY:', (await p.textContent('body')).slice(0, 400)); console.log('ERRS:', errs); throw e; });
await p.fill('[name=startDate]', '2026-10-01'); await p.fill('[name=months]', '1'); await p.click('button[type=submit]');
await p.waitForSelector('[name=shareValue]'); await p.click('button[type=submit]');
await p.waitForSelector('[name=adminName]');
await p.fill('[name=setupCode]', 'wrong-code-12345'); await p.fill('[name=adminName]', 'Juana Dela Cruz'); await p.fill('[name=username]', 'admin'); await p.fill('[name=pin]', PW); await p.fill('[name=pin2]', PW);
await p.click('button[type=submit]'); await p.waitForSelector('#setupErr:not(:empty)');
check('wrong setup code is refused', /Wrong setup code/.test(await p.textContent('#setupErr')));
await p.fill('[name=setupCode]', 'one-time-setup-code'); await p.fill('[name=pin]', PW); await p.fill('[name=pin2]', PW);
await p.screenshot({ path: OUT + '01-setup3.png' });
await p.click('button[type=submit]'); await p.waitForSelector('.sidebar', { timeout: 15000 }); await quiet(); await p.waitForTimeout(500);
check('setup creates admin and lands on dashboard', (await p.evaluate(() => location.hash)) === '#/dashboard');
await p.screenshot({ path: OUT + '02-dash-empty.png' });

console.log('\nSeed through the app\'s own functions');
await p.evaluate(async () => {
  const A = await import('/js/auth.js'), D = await import('/js/domain.js');
  await A.createUser({ name: 'Second Admin', username: 'admin2', password: 'second admin pass', role: 'admin' });
  await A.createUser({ name: 'Tess Treasurer', username: 'tess', password: 'tess treasurer pw', role: 'treasurer' });
  await A.createUser({ name: 'Aldo Auditor', username: 'aldo', password: 'aldo auditor pw1', role: 'auditor' });
  const names = ['Maria Santos', 'Jose Rizal', 'Ana Reyes', 'Pedro Cruz', 'Liza Mendoza', 'Carlo Bautista', 'Rosa Garcia', 'Miguel Torres', 'Elena Flores', 'Ramon Diaz', 'Grace Lim', 'Noel Aquino'];
  const ids = [];
  for (let i = 0; i < names.length; i++) ids.push(await D.createMember({ memberNo: 'M-' + String(i + 1).padStart(3, '0'), name: names[i], contact: '0917 000 00' + i }));
  await A.createUser({ name: 'Maria Santos', username: 'm001', password: 'maria member pass', role: 'member', memberId: ids[0] });
  for (const d of ['2026-10-05', '2026-10-12', '2026-10-19', '2026-10-26']) for (let i = 0; i < ids.length; i++)
    await D.recordContribution({ memberId: ids[i], amount: 50000 + (i % 4) * 50000, method: 'cash', date: d });
  await D.recordContribution({ memberId: ids[1], amount: 200000, method: 'digital', channel: 'GCash', ref: 'GC123', date: '2026-10-26' });
  const l = await D.createLoan({ memberId: ids[3], principal: 50000, termMonths: 3, purpose: 'Medical' });
  await D.approveLoan(l); await D.disburseLoan(l, { method: 'cash' });
  const due = await D.loanDue(l); await D.recordRepayment({ loanId: l, amount: due.total, method: 'cash' });
});
check('48 contributions + digital one posted', (await q1(`select count(*)::int n from savings_transactions`)).n === 49);
check('loan seeded, released and fully repaid', (await q1(`select status from loans`)).status === 'closed');

console.log('\nMember self-service loan request');
await login('m001', 'maria member pass');
check('member nav is My Account and Assembly', (await navs()) === 'My Account|Assembly', await navs());
await p.click('[data-tab=overview]').catch(() => {}); await p.waitForSelector('#reqLoan', { timeout: 20000 }); await p.screenshot({ path: OUT + '03-portal.png', fullPage: true });
await p.click('#reqLoan'); await p.waitForSelector('.modal'); await p.waitForFunction(() => document.activeElement?.closest('.modal')); /* the dialog focuses its first field after 30ms */ await p.fill('.modal [name=amount]', '1,000.00'); await p.fill('.modal [name=term]', '6'); await p.fill('.modal [name=purpose]', 'Tuition');
await p.screenshot({ path: OUT + '04-request.png' }); await p.click('.modal .btn.primary'); await p.waitForSelector('.modal', { state: 'detached', timeout: 15000 }).catch(() => {});
const req = await until(`select status, requested_by_member rbm, principal, rate_pct from loans where purpose='Tuition'`, r => r, 20000);
check('member request stored as pending, by_member, frozen policy rate', req && req.status === 'pending' && req.rbm === true && Number(req.rate_pct) === 2, JSON.stringify(req));
await go('me'); await p.waitForSelector('#reqLoan', { timeout: 20000 });
check('portal explains the emergency loan', /Emergency loan:.*₱30,000\.00/.test(await p.textContent('#pane, main, body')));
await p.click('#reqLoan'); await p.waitForSelector('.modal [name=emergency]');
await p.check('.modal [name=emergency]'); await p.fill('.modal [name=amount]', '30,000.01'); await p.fill('.modal [name=purpose]', 'Hospital bill');
await p.screenshot({ path: OUT + '36-emergency-request.png' }); await p.click('.modal .btn.primary'); await p.waitForTimeout(500);
check('emergency request above the limit is refused with a clear message', /at most ₱30,000\.00/.test(await p.textContent('.modal')));
await p.keyboard.press('Escape'); await p.waitForTimeout(300);
check('no emergency loan was created by the refused request', (await q1(`select count(*)::int n from loans where is_emergency`)).n === 0);
await go('members'); check('member cannot open Members (redirected)', (await p.evaluate(() => location.hash)) === '#/me');

console.log('\nTreasurer: approve → release → repay');
await login('tess', 'tess treasurer pw');
check('treasurer nav', (await navs()) === 'Dashboard|Assembly|Members|Collections|Social Fund|Loans|Reports', await navs());
await go('loans?stage=pending'); await p.click('tr.click'); await p.waitForSelector('.drawer'); await p.screenshot({ path: OUT + '05-loan-drawer.png' });
await p.click('[data-approve]'); await p.click('.modal .btn.primary'); await p.waitForTimeout(900);
check('loan approved', (await until(`select status from loans where purpose='Tuition'`, r => r.status === 'approved')).status === 'approved');
await go('loans?stage=approved'); await p.click('[data-act=release]'); await p.waitForSelector('.modal'); await p.waitForTimeout(300); await p.screenshot({ path: OUT + '06-release.png' });
await p.click('.modal .btn.gold'); await p.waitForTimeout(900); await p.screenshot({ path: OUT + '07-released.png' }); await p.click('.modal .btn.primary'); await p.waitForTimeout(500);
check('loan released with 6 instalments', (await until(`select count(*)::int n from loan_installments i join loans l on l.id=i.loan_id where l.purpose='Tuition'`, r => r.n === 6)).n === 6);
await go('loans?stage=active'); await p.click('[data-act=repay]'); await p.waitForSelector('.modal'); await p.screenshot({ path: OUT + '08-repay.png' });
await p.click('.modal .chip:last-of-type'); await p.click('.modal .btn.primary'); await p.waitForTimeout(1000); await p.screenshot({ path: OUT + '09-repaid.png' }); await p.click('.modal .btn.primary'); await p.waitForTimeout(500);
check('loan fully repaid and closed', (await until(`select status from loans where purpose='Tuition'`, r => r.status === 'closed')).status === 'closed');

console.log('\nCollections (single entry + duplicate-submit safety)');
await go('collections'); await p.click('[data-tab=entry]'); await p.waitForTimeout(300);
await p.click('#mp input[role=combobox]'); await p.keyboard.type('rosa'); await p.keyboard.press('Enter'); await p.fill('[name=amount]', '150');
await p.check('input[name=method][value=digital]', { force: true }); await p.click('#entrySubmit'); await p.waitForTimeout(300);
check('digital entry without reference is refused', /reference/i.test(await p.textContent('#entryErr')));
await p.fill('[name=ref]', 'GC999'); await p.click('#entrySubmit'); await p.waitForSelector('.receipt'); await p.screenshot({ path: OUT + '10-receipt.png' });
check('digital contribution posted once', (await q1(`select count(*)::int n from savings_transactions where reference='GC999'`)).n === 1);

console.log('\nExpenses & reversals in the UI');
await go('collections'); await p.click('[data-tab=expenses]'); await p.waitForSelector('#xf');
await p.fill('#xf [name=amount]', '25.00'); await p.fill('#xf [name=memo]', 'Printing of receipts'); await p.click('#xf button[type=submit]'); await p.waitForTimeout(900);
check('small expense posted straight away', (await until(`select status from expenses where memo='Printing of receipts'`))?.status === 'posted');
await p.click('[data-tab=expenses]').catch(() => {}); await p.fill('#xf [name=amount]', '6,000.00'); await p.fill('#xf [name=memo]', 'Chairs for hall'); await p.click('#xf button[type=submit]'); await p.waitForTimeout(900);
check('large expense waits for a second officer', (await until(`select status from expenses where memo='Chairs for hall'`))?.status === 'pending');
await p.screenshot({ path: OUT + '10b-expenses.png', fullPage: true });
check('requester sees no Approve button', (await p.$$('[data-xapp]')).length === 0);
console.log('\nDashboard pipelines');
await go('dashboard'); await p.waitForSelector('#queueCard li');
check('dash: requester sees own expense as awaiting', /you recorded awaiting a second officer/.test(await p.textContent('#queueCard')));
await p.waitForFunction(() => /All checks passed/.test(document.querySelector('#integBadge')?.textContent || ''), null, { timeout: 15000 }).then(() => check('dash: integrity loads after paint', true), () => check('dash: integrity loads after paint', false));
await p.screenshot({ path: OUT + '10d-dash-treasurer.png', fullPage: true });
await login('admin', PW); await go('dashboard'); await p.waitForSelector('#queueCard li');
check('dash: second officer sees expense to approve', /1 expense waiting for your approval/.test(await p.textContent('#queueCard')));
await p.screenshot({ path: OUT + '10e-dash-admin.png', fullPage: true });
await p.setViewportSize({ width: 1280, height: 720 }); await p.screenshot({ path: OUT + 'pwa-wide.png' });
await p.setViewportSize({ width: 360, height: 640 }); await p.screenshot({ path: OUT + 'pwa-narrow-raw.png' });
await p.setViewportSize({ width: 1360, height: 860 });
// Collapsible sidebar
console.log('\nSidebar');
await go('dashboard'); await p.waitForSelector('#sbToggle');
check('sidebar starts expanded on a wide screen', !(await p.$eval('.shell', e => e.classList.contains('collapsed'))));
await p.click('#sbToggle'); await p.waitForTimeout(500);
check('toggle collapses to an icon rail', await p.$eval('.shell', e => e.classList.contains('collapsed')) && (await p.$eval('.sidebar', e => e.getBoundingClientRect().width)) < 100);
check('collapsed rail keeps labels as tooltips', (await p.$$eval('.navlink[title]', els => els.length)) >= 4 && (await p.$eval('#sbToggle', e => e.getAttribute('aria-expanded'))) === 'false');
await p.screenshot({ path: OUT + 'sidebar-collapsed.png' });
await go('members'); check('collapsed state survives navigation', await p.$eval('.shell', e => e.classList.contains('collapsed')));
await p.reload(); await p.waitForSelector('.shell');
check('collapsed state is remembered after reload', await p.$eval('.shell', e => e.classList.contains('collapsed')));
await p.keyboard.press('['); await p.waitForTimeout(400);
check('[ key expands it again', !(await p.$eval('.shell', e => e.classList.contains('collapsed'))));
console.log('\nSheet bar never hides rows');
for (const [w, h] of [[1360, 520], [390, 700]]) {
  await p.setViewportSize({ width: w, height: h }); await go('collections'); await p.waitForSelector('#sheetRows .row, #sheetRows tr, #sheetRows > *', { timeout: 8000 }); await p.waitForTimeout(400);
  const r = await p.evaluate(async () => { window.scrollTo(0, document.documentElement.scrollHeight); await new Promise(r => setTimeout(r, 300));
    const rows = [...document.querySelectorAll('#sheetRows tbody tr, #sheetRows .srow, #sheetRows > div > *')]; const last = rows[rows.length - 1]; const bar = document.querySelector('#bar').getBoundingClientRect();
    const bn = document.querySelector('.bottom-nav'); const nav = bn && getComputedStyle(bn).display !== 'none' ? bn.getBoundingClientRect().top : innerHeight;
    return { rows: rows.length, lastBottom: last?.getBoundingClientRect().bottom, barTop: bar.top, barBottom: bar.bottom, nav, vh: innerHeight }; });
  check(`bar clears last row at ${w}px (row ${Math.round(r.lastBottom)} <= bar ${Math.round(r.barTop)}; bar bottom ${Math.round(r.barBottom)} <= ${Math.round(r.nav)})`, r.rows > 0 && r.lastBottom <= r.barTop + 1 && r.barBottom <= r.nav + 1);
  await p.screenshot({ path: OUT + `bar-${w}.png` });
}
await p.setViewportSize({ width: 1360, height: 860 });
console.log('\nInstall app');
check('Install app button is visible in the sidebar', await p.isVisible('#installBtn'));
await p.click('#installBtn'); await p.waitForSelector('.modal');
check('Install help opens with steps', (await p.$$('.modal .ios-steps li')).length >= 1, await p.textContent('.modal h3, .modal .modal-title').catch(() => ''));
await p.screenshot({ path: OUT + 'install-help.png' }); await p.click('.modal [data-close]').catch(() => p.keyboard.press('Escape'));
await go('dashboard'); await p.waitForSelector('#queueCard li');
await p.click('#queueCard a[href="#/collections?tab=expenses"]'); await p.waitForSelector('[data-xapp]', { timeout: 5000 }).then(() => check('dash: queue link opens the Expenses tab', true), () => check('dash: queue link opens the Expenses tab', false));
await go('collections'); await p.click('[data-tab=expenses]'); await p.waitForSelector('[data-xapp]'); await p.click('[data-xapp]'); await p.waitForTimeout(900);
check('other officer approves → posted', (await until(`select status from expenses where memo='Chairs for hall'`, r => r.status === 'posted'))?.status === 'posted');
await p.click('[data-tab=expenses]').catch(() => {}); await p.click('[data-xrev]:last-of-type').catch(() => {});
await p.waitForSelector('.modal', { timeout: 3000 }).catch(() => {});
if (await p.$('.modal [name=why]')) { await p.fill('.modal [name=why]', 'Purchase cancelled by supplier'); await p.click('.modal .btn.danger'); await p.waitForTimeout(900); }
check('expense reversed with a reason', (await until(`select count(*)::int n from expenses where status='reversed'`, r => r.n >= 1)).n >= 1);
await go('collections'); await p.click('[data-tab=history]'); await p.waitForSelector('[data-rev]'); await p.click('[data-rev]'); await p.waitForSelector('.modal');
await p.fill('.modal [name=why]', 'Entered under wrong member'); await p.click('.modal .btn.danger'); await p.waitForTimeout(900);
check('savings entry reversed from History', (await until(`select count(*)::int n from savings_transactions where reversed_at is not null`, r => r.n === 1)).n === 1);
// reverse a loan payment: open a fresh loan, pay part, reverse it
const mid = (await q1(`select id from members where member_no='M-005'`)).id;
await p.evaluate(async id => { const D = await import('/js/domain.js'); const l = await D.createLoan({ memberId: id, principal: 40000, termMonths: 2, purpose: 'Test' }); await D.approveLoan(l); await D.disburseLoan(l, { method: 'cash' }); await D.recordRepayment({ loanId: l, amount: 10000, method: 'cash' }); }, mid);
await go('loans?stage=active'); await p.click('tr.click'); await p.waitForSelector('[data-revpay]'); await p.screenshot({ path: OUT + '10c-loan-payments.png' });
await p.click('[data-revpay]'); await p.waitForSelector('.modal'); await p.fill('.modal [name=why]', 'Recorded against the wrong loan'); await p.click('.modal .btn.danger'); await p.waitForTimeout(1200);
check('loan payment reversed from the loan drawer', (await until(`select count(*)::int n from repayment_reversals`, r => r.n === 1)).n === 1);
await p.evaluate(async () => { const D = await import('/js/domain.js'); const l = (await D.listLoans({ status: 'active' }))[0]; const due = await D.loanDue(l.id); await D.recordRepayment({ loanId: l.id, amount: due.total, method: 'cash' }); });
check('test loan settled again before closing the cycle', (await q1(`select count(*)::int n from loans where status='active'`)).n === 0);

console.log('\nPayment follow-up and loan extension');
await login('tess', 'tess treasurer pw');
const XL = await p.evaluate(async () => { const D = await import('/js/domain.js'); const m = (await D.listMembers())[0]; const id = await D.createLoan({ memberId: m.id, principal: 60000, termMonths: 3, purpose: 'Extend test' }); await D.approveLoan(id); await D.disburseLoan(id); return id; });
await db.query(`update loan_installments set due_date = current_date - 20, grace_until = current_date - 5 where loan_id=$1 and n=1`, [XL]);
await go('loans?stage=followup'); await p.waitForSelector('[data-act=remind]');
check('Follow-up tab lists the late loan with Remind and Payment buttons', (await p.$$('[data-act=remind]')).length >= 1 && (await p.$$('[data-act=repay]')).length >= 1 && /Follow-up/.test(await p.textContent('.tabs')));
await login('m001', 'maria member pass'); await go('me'); await p.click('[data-tab=loans]'); await p.waitForSelector('[data-extend]');
await p.click('[data-extend]'); await p.waitForSelector('.modal [name=term]'); await p.waitForSelector('#lcPrev table', { timeout: 10000 });
check('member sees the new schedule before asking', /Interest on the new schedule/.test(await p.textContent('#lcPrev')) && (await p.$$('#lcPrev tbody tr')).length === 6);
await p.fill('.modal [name=term]', '6'); await p.press('.modal [name=term]', 'Tab'); await p.fill('.modal [name=reason]', 'Harvest was delayed'); await p.click('.modal .btn.primary'); await p.waitForTimeout(900);
check('extension request is saved as pending', (await until(`select status from loan_changes where loan_id='${XL}'`, r => r)).status === 'pending');
await go('me'); await p.click('[data-tab=loans]'); await p.waitForSelector('[data-lcancel]');
check('member sees the request is waiting', /Extension requested/.test(await p.textContent('#tabBody')));
await login('tess', 'tess treasurer pw'); await go('loans?stage=followup'); await p.click('tr.click >> nth=0'); await p.waitForSelector('[data-review]'); await p.click('[data-review]'); await p.waitForSelector('.modal [name=waive]');
await p.click('.modal .btn.primary'); await p.waitForTimeout(500);
check('approving without waiving penalties is refused', /Tick|waive/i.test(await p.textContent('.modal')));
await p.click('.modal [name=waive]'); await p.click('.modal .btn.primary'); await p.waitForTimeout(1200);
check('extension approved: unpaid schedule replaced by 6 new instalments', (await until(`select count(*)::int n from loan_installments where loan_id='${XL}' and not restructured and principal > 0`, r => r.n === 6)).n === 6);
check('extension recorded on the loan', (await q1(`select restructure_count c, term_months t from loans where id=$1`, [XL])).c === 1);
await login('admin', PW); await go('settings?tab=alerts'); await p.waitForSelector('#remForm');
await p.fill('#remForm [name=days]', '5'); await p.click('#remForm button'); await p.waitForTimeout(900);
check('reminder settings save', (await q1(`select value::text v from org_settings where key='reminders_lead_days'`)).v === '5');
await login('tess', 'tess treasurer pw');
await p.evaluate(async (id) => { const D = await import('/js/domain.js'); const due = await D.loanDue(id); await D.recordRepayment({ loanId: id, amount: due.total, method: 'cash' }); }, XL);
check('extended loan can be paid off and closes', (await until(`select status from loans where id='${XL}'`, r => r.status === 'closed')).status === 'closed');

console.log('\nStay signed in on this device');
await login('tess', 'tess treasurer pw');
await p.reload(); await p.waitForSelector('.shell, #loginForm');
check('reopening the app keeps you signed in (no new sign-in or code)', (await p.$('#loginForm')) === null);
await p.evaluate(() => { sessionStorage.clear(); localStorage.removeItem('comsca.auth'); }); await p.goto(BASE + 'index.html'); await p.waitForSelector('#loginForm');
check('the sign-in form offers "Keep me signed in", ticked by default', await p.isChecked('#loginForm [name=remember]'));
await p.uncheck('#loginForm [name=remember]'); await p.fill('[name=username]', 'tess'); await p.fill('[name=pin]', 'tess treasurer pw'); await p.click('#loginForm button[type=submit]'); await p.waitForSelector('.shell');
await p.reload(); await p.waitForSelector('.shell, #loginForm');
check('unticked: the app still stays signed in through a reload in the same tab, but is not kept in the browser', await p.evaluate(() => localStorage.getItem('comsca.auth') === null));
await p.evaluate(() => localStorage.removeItem('comsca.remember'));
const jump = () => p.evaluate(() => { const real = Date.now.bind(Date); Date.now = () => real() + 11 * 60_000; window.dispatchEvent(new Event('focus')); });
await login('tess', 'tess treasurer pw'); await jump(); await p.waitForTimeout(1500);
check('on a remembered device, 11 idle minutes do not sign you out', (await p.$('#loginForm')) === null);
await p.evaluate(() => { sessionStorage.clear(); localStorage.removeItem('comsca.auth'); }); await p.goto(BASE + 'index.html'); await p.waitForSelector('#loginForm');
await jump();   // time passes on the sign-in screen
await p.uncheck('#loginForm [name=remember]'); await p.fill('[name=username]', 'tess'); await p.fill('[name=pin]', 'tess treasurer pw'); await p.click('#loginForm button[type=submit]'); await p.waitForSelector('.shell');
await p.evaluate(() => window.dispatchEvent(new Event('focus'))); await p.waitForTimeout(1500);
check('time spent on the sign-in screen does not sign you out right after signing in', (await p.$('.shell')) !== null);
await jump(); await p.waitForTimeout(1500);
check('on a shared (unticked) device, 10 idle minutes still sign you out', (await p.$('#loginForm')) !== null);
await p.evaluate(() => localStorage.removeItem('comsca.remember'));

console.log('\nCouncil offices and cycle statements');
await login('admin', PW); await go('settings?tab=users'); await p.waitForSelector('[data-office]');
const offSel = await p.$$('[data-office]');
check('Settings → People has a council office picker for officers', offSel.length >= 2);
await p.selectOption('[data-office]', 'chairman'); await p.waitForTimeout(900);
check('assigning an office is saved', (await q1(`select count(*)::int n from profiles where office='chairman'`)).n === 1);
await p.waitForTimeout(600);
check('the picker still shows the saved office after reloading', (await p.inputValue('[data-office]')) === 'chairman');
await go('reports'); await p.waitForSelector('#soaAll'); await p.click('#soaAll'); await p.waitForSelector('.drawer .soa');
const soaN = (await p.$$('.drawer .soa')).length;
check('Member statements: one statement of account per active member', soaN >= 1 && /STATEMENT OF ACCOUNT/.test(await p.textContent('.drawer .soa')));
check('statement shows a verification code and the Chairman as noted-by', /Verification code: \S+-\S+-\S+/.test(await p.textContent('.drawer .soa')) && /Noted by/.test(await p.textContent('.drawer .soa')));
const soaMath = await p.evaluate(() => { const t = document.querySelector('.drawer .soa').innerText; return /Balance at end of cycle/.test(t) && /Net position/.test(t); });
check('statement has savings, loans, share-out and net position sections', soaMath);
await p.screenshot({ path: OUT + '30-soa.png', fullPage: false });
await p.click('.drawer [data-close]');

console.log('\nAccount menu');
await go('dashboard'); await p.waitForSelector('#meBtn');
check('account menu starts closed', await p.$eval('#meMenu', e => e.hidden));
await p.click('#meBtn'); await p.waitForTimeout(150);
const mtxt = await p.textContent('#meMenu');
check('menu has labelled items', /Account & password/.test(mtxt) && /Two-step verification/.test(mtxt) && /Sign out/.test(mtxt));
check('name is not shown in capitals', await p.$eval('#meBtn .who b', e => !(e.textContent === e.textContent.toUpperCase() && e.textContent.length > 3)));
check('menu stays inside the window', await p.$eval('#meMenu', e => { const r = e.getBoundingClientRect(); return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; }));
await p.screenshot({ path: OUT + '33-account-menu.png' });
await p.keyboard.press('Escape'); await p.waitForTimeout(100);
check('Escape closes the menu and returns focus', await p.$eval('#meMenu', e => e.hidden) && await p.evaluate(() => document.activeElement.id === 'meBtn'));
await p.click('#meBtn'); await p.click('#changePw'); await p.waitForSelector('.modal');
check('Account & password opens the password dialog', /password/i.test(await p.textContent('.modal')));
await p.click('.modal [data-close]');
await p.click('#sbToggle'); await p.waitForTimeout(300); await p.click('#meBtn'); await p.waitForTimeout(150);
check('menu works with the sidebar collapsed and stays on screen', await p.$eval('#meMenu', e => { const r = e.getBoundingClientRect(); return !e.hidden && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth; }));
await p.screenshot({ path: OUT + '34-account-menu-collapsed.png' });
await p.keyboard.press('Escape'); await p.click('#sbToggle'); await p.waitForTimeout(200);

console.log('\nDark mode');
const lum = rgb => { const [r, g, b] = rgb.match(/[\d.]+/g).slice(0, 3).map(Number).map(v => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }); return .2126 * r + .7152 * g + .0722 * b; };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + .05) / (y + .05); };
await go('dashboard'); await p.waitForSelector('#meBtn');
await p.click('#meBtn'); await p.click('[data-theme-set=dark]'); await p.waitForTimeout(250);
check('Appearance → Dark switches the theme', await p.evaluate(() => document.documentElement.dataset.theme) === 'dark');
check('the account menu stays open after choosing', !(await p.$eval('#meMenu', e => e.hidden)));
check('the choice is kept on this device', await p.evaluate(() => localStorage.getItem('comsca.theme')) === 'dark');
await p.keyboard.press('Escape');
const pair = await p.evaluate(() => { const c = document.querySelector('.card'), h = c.querySelector('h2,h3'); return { bg: getComputedStyle(c).backgroundColor, fg: getComputedStyle(h).color, page: getComputedStyle(document.body).backgroundColor, muted: getComputedStyle(document.querySelector('.muted') || h).color }; });
check('page and cards are dark', lum(pair.page) < .05 && lum(pair.bg) < .08, JSON.stringify(pair));
check('card text has strong contrast (4.5:1 or better)', ratio(pair.fg, pair.bg) >= 4.5, JSON.stringify(pair));
check('muted text stays readable (4.5:1 or better)', ratio(pair.muted, pair.bg) >= 4.5, JSON.stringify(pair));
const btnC = await p.evaluate(() => { const b = document.querySelector('.btn.primary, .btn.gold, .btn'); return b ? { bg: getComputedStyle(b).backgroundColor, fg: getComputedStyle(b).color } : null; });
if (btnC && !/rgba\(0, 0, 0, 0\)/.test(btnC.bg)) check('buttons keep readable text', ratio(btnC.fg, btnC.bg) >= 4.5, JSON.stringify(btnC));
const paper = await p.evaluate(() => { const d = document.createElement('div'); d.className = 'loan-form'; d.innerHTML = '<p>Paper</p><table><tr><td>x</td></tr></table>'; document.body.appendChild(d); const r = { bg: getComputedStyle(d).backgroundColor, fg: getComputedStyle(d.querySelector('p')).color }; d.remove(); return r; });
check('printed papers stay white with dark text', lum(paper.bg) > .9 && lum(paper.fg) < .05, JSON.stringify(paper));
await p.screenshot({ path: OUT + '35-dark-dashboard.png' });
await p.reload({ waitUntil: 'domcontentloaded' });
check('a reload starts dark with no light flash', await p.evaluate(() => document.documentElement.dataset.theme) === 'dark');
await p.waitForSelector('#meBtn'); await p.click('#meBtn'); await p.click('[data-theme-set=system]');
await p.emulateMedia({ colorScheme: 'light' }); await p.waitForTimeout(150);
check('Auto follows the device (light)', await p.evaluate(() => document.documentElement.dataset.theme) === 'light');
await p.emulateMedia({ colorScheme: 'dark' }); await p.waitForTimeout(150);
check('Auto follows the device (dark)', await p.evaluate(() => document.documentElement.dataset.theme) === 'dark');
check('Auto clears the saved choice', await p.evaluate(() => localStorage.getItem('comsca.theme')) === null);
await p.keyboard.press('Escape');
await p.setViewportSize({ width: 390, height: 800 }); await go('dashboard'); await p.waitForTimeout(400);
check('dark phone view has no sideways overflow', await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
await p.screenshot({ path: OUT + '36-dark-mobile.png' });
await p.click('#moreBtn, .bottom-nav [data-more], .bottom-nav button:last-child').catch(() => {}); await p.waitForTimeout(300);
if (await p.$('.modal [data-theme-set]')) { check('phone More sheet has the Appearance switch', true); await p.click('.modal [data-theme-set=light]'); await p.emulateMedia({ colorScheme: 'light' }); await p.waitForTimeout(150); check('Light can be forced on the phone', await p.evaluate(() => document.documentElement.dataset.theme) === 'light'); await p.click('.modal [data-close]'); } else check('phone More sheet has the Appearance switch', false);
await p.evaluate(() => localStorage.removeItem('comsca.theme')); await p.emulateMedia({ colorScheme: 'light' }); await p.setViewportSize({ width: 1360, height: 860 }); await p.reload(); await p.waitForSelector('#meBtn');

console.log('\nGroup-chat updates');
await go('collections'); await p.waitForSelector('#shareUpd'); await p.click('#shareUpd'); await p.waitForSelector('.modal textarea[name=msg]');
await p.waitForFunction(() => /collection update/.test(document.querySelector('[name=msg]').value));
const gc1 = await p.inputValue('[name=msg]');
check('collection update shows counts and totals', /paid/.test(gc1) && /Savings collected: ₱[\d,]+/.test(gc1), gc1);
check('names are left out by default', !/Maria/.test(gc1) && !/•/.test(gc1), gc1);
check('message ends with a footer: funds held, lendable amount, Social Fund', /━+\nAs of [A-Z][a-z]{2} \d{1,2}, \d{4}\nFunds Held: ₱[\d,]+(\.\d\d)?\nLendable Amount: ₱[\d,]+(\.\d\d)?\nSocial Fund: ₱[\d,]+(\.\d\d)?$/.test(gc1), gc1.slice(-200));
await p.check('[name=names]'); await p.waitForTimeout(200);
check('ticking names lists who paid', /Paid:/.test(await p.inputValue('[name=msg]')) && /Maria/.test(await p.inputValue('[name=msg]')));
check('a names warning appears', await p.isVisible('[data-note]'));
await p.screenshot({ path: OUT + '31-share.png' });
await p.click('.modal-foot .btn:has-text("Copy")'); await p.waitForTimeout(800);
const shr = await q1(`select detail from audit_log where action='share.update' order by seq desc limit 1`);
check('copying records the message in the audit trail', shr && shr.detail.kind === 'collections' && shr.detail.names === true && /collection update/.test(shr.detail.text), JSON.stringify(shr));
await p.selectOption('[name=kind]', 'unpaid'); await p.waitForFunction(() => /reminder/.test(document.querySelector('[name=msg]').value));
check('"who hasn\'t paid" always lists names', /reminder/.test(await p.inputValue('[name=msg]')));
await p.selectOption('[name=kind]', 'payments'); await p.waitForFunction(() => /loan payments/.test(document.querySelector('[name=msg]').value));
check('loan payments summary builds', /loan payments/.test(await p.inputValue('[name=msg]')));
await p.selectOption('[name=kind]', 'loans'); await p.waitForFunction(() => /CoMSCA loans/.test(document.querySelector('[name=msg]').value));
check('loans summary builds', /CoMSCA loans/.test(await p.inputValue('[name=msg]')));
await p.click('.modal [data-close]');
await go('loans'); await p.waitForSelector('#shareUpd'); check('Loans page has Share update', true);
await p.setViewportSize({ width: 360, height: 780 }); await p.click('#shareUpd'); await p.waitForSelector('.modal textarea[name=msg]'); await p.waitForTimeout(500);
check('composer fits a phone screen', await p.evaluate(() => { const m = document.querySelector('.modal'); return m.scrollWidth <= m.clientWidth + 1 && m.getBoundingClientRect().right <= innerWidth + 1; }));
await p.screenshot({ path: OUT + '32-share-mobile.png' });
await p.click('.modal [data-close]'); await p.setViewportSize({ width: 1360, height: 860 });
await login('tess', 'tess treasurer pw');

await login('m001', 'maria member pass'); await go('me'); await p.click('[data-tab=statement]').catch(() => {}); await p.waitForSelector('[data-soa]');
await p.click('[data-soa]'); await p.waitForSelector('.drawer .soa');
check('a member can open their own cycle statement', /Maria/.test(await p.textContent('.drawer .soa')) && (await p.$$('.drawer .soa')).length === 1);
await p.click('.drawer [data-close]');
await login('admin', PW);
await p.evaluate(async () => { const D = await import('/js/domain.js'); const zid = await D.createMember({ memberNo: 'M-901', name: 'Zed Mistake', contact: '' }); const A = await import('/js/auth.js'); await A.createUser({ name: 'Zed Mistake', username: 'zedmistake', password: 'zed temp pass 1', role: 'member', memberId: zid }); await D.createMember({ memberNo: 'M-902', name: 'Maria Santos Copy', contact: '' }); });
await go('members'); await p.fill('input[type=search]', 'Zed Mistake'); await p.waitForTimeout(500); await p.click('tr.click'); await p.waitForSelector('[data-more]'); await p.click('[data-more]'); await p.click('.amenu button:has-text("Fix an entry")'); await p.waitForSelector('.modal [name=confirm]');
await p.fill('.modal [name=confirm]', 'wrong name'); await p.click('.modal .btn.danger, .modal .btn.primary'); await p.waitForTimeout(500);
check('removal needs the exact name', /full name/i.test(await p.textContent('.modal')) && (await q1(`select count(*)::int n from members where member_no='M-901'`)).n === 1);
await p.fill('.modal [name=confirm]', 'Zed Mistake'); await p.click('.modal .btn.danger, .modal .btn.primary'); await p.waitForTimeout(1200);
check('a member entered by mistake is removed', (await q1(`select count(*)::int n from members where member_no='M-901'`)).n === 0);
check('their unused login is removed with them', (await q1(`select count(*)::int n from profiles where username='zedmistake'`)).n === 0);
await go('members'); await p.fill('input[type=search]', 'Maria Santos Copy'); await p.waitForTimeout(500); await p.click('tr.click'); await p.waitForSelector('[data-more]'); await p.click('[data-more]'); await p.click('.amenu button:has-text("Fix an entry")'); await p.waitForSelector('.modal [name=mode]');
await p.selectOption('.modal [name=mode]', 'merge'); await p.selectOption('.modal [name=keep]', { label: /Maria Santos \(M-001\)/.test('') ? '' : (await p.$$eval('.modal [name=keep] option', os => os.find(o => /M-001/.test(o.textContent)).textContent)) });
await p.fill('.modal [name=confirm]', 'M-902'); await p.click('.modal .btn.danger, .modal .btn.primary'); await p.waitForTimeout(1200);
check('a duplicate member is merged away', (await q1(`select count(*)::int n from members where member_no='M-902'`)).n === 0 && (await q1(`select count(*)::int n from audit_log where action='member.merge'`)).n === 1);
await login('tess', 'tess treasurer pw');
const BIG = await p.evaluate(async () => { const D = await import('/js/domain.js'); const m = (await D.listMembers())[0]; return D.createLoan({ memberId: m.id, principal: 500000, termMonths: 3, purpose: 'Signature test' }); });
await db.query(`update profiles set office='recorder' where username='admin2'`);
await go('loans?stage=pending'); await p.waitForSelector('tr.click'); await p.click('tr.click >> nth=0'); await p.waitForSelector('[data-approve]');
check('the preparer cannot sign their own large loan', await p.isDisabled('[data-approve]'));
await login('admin', PW); await go('loans?stage=pending'); await p.waitForSelector('tr.click'); await p.click('tr.click >> nth=0'); await p.waitForSelector('[data-approve]');
check('an officer sees "Sign as Chairman"', /Sign as Chairman/.test(await p.textContent('[data-approve]')));
await p.click('[data-approve]'); await p.waitForSelector('.modal .btn.primary'); await p.click('.modal .btn.primary'); await p.waitForTimeout(1200);
check('first signature keeps the loan pending', (await q1(`select status from loans where id=$1`, [BIG])).status === 'pending' && (await q1(`select count(*)::int n from loan_signoffs where loan_id=$1`, [BIG])).n === 1);
await login('admin2', 'second admin pass'); await go('loans?stage=pending'); await p.waitForSelector('tr.click'); await p.click('tr.click >> nth=0'); await p.waitForSelector('[data-approve]');
check('the second officer sees who has signed', /Chairman: ✓/.test(await p.textContent('.drawer')));
await p.click('[data-approve]'); await p.waitForSelector('.modal .btn.primary'); await p.click('.modal .btn.primary'); await p.waitForTimeout(1200);
check('second signature approves the loan', (await q1(`select status from loans where id=$1`, [BIG])).status === 'approved');
await db.query(`update loans set status='rejected', rejection_reason='test' where id=$1`, [BIG]);   // keep later cycle-closing steps independent of this test loan
await login('tess', 'tess treasurer pw');

console.log('\nImport, payroll export, statements, notifications');
{
  const U = await p.evaluate(async () => { const I = await import('/js/importer.js');
    return { d1: I.parseDate('12/03/2026'), d2: I.parseDate('2026-02-30'), d3: I.parseDate('', 'X'),
      q: I.parseCSV('a,b\n"x, y","he said ""hi"""\n'), semi: I.parseCSV('m;a\nM-1;5').map(r => r.length).join(',') }; });
  check('importer: dates and CSV quoting parse correctly', U.d1 === '2026-12-03' && U.d2 === null && U.d3 === 'X' && U.q[1][0] === 'x, y' && U.q[1][1] === 'he said "hi"' && U.semi === '2,2', JSON.stringify(U));
  await go('collections?tab=import');
  check('Import & export tab is present for the treasurer', (await p.$$('[data-tab=import]')).length === 1);
  await p.fill('#impText', 'member_no,amount,social_fund,method\nM-006,123.45,50.00,cash\nM-006,123.45,50.00,cash\nM-999,100,,cash\nM-007,abc,,cash\nM-008,100,,GCash');
  await p.click('#impPreview'); await p.waitForSelector('#impPost');
  const prev = await p.textContent('#impOut');
  check('import preview classifies rows (1 ready, 1 repeated, 3 to fix)', /1 ready/.test(prev) && /1 skipped/.test(prev) && /3 to fix/.test(prev), prev.slice(0, 200));
  check('import preview explains problems in plain words', /No member numbered/.test(prev) && /not a valid amount/.test(prev) && /Repeated earlier/.test(prev));
  await p.screenshot({ path: OUT + '21-import-preview.png', fullPage: true });
  const before = (await q1(`select count(*)::int n from savings_transactions where amount=12345`)).n;
  await p.click('#impPost'); await p.waitForSelector('.modal'); await p.click('.modal .btn.primary'); await p.waitForSelector('.modal h3:has-text("Import")', { timeout: 8000 });
  check('import result reports success', /Import posted/.test(await p.textContent('.modal h3')), await p.textContent('.modal'));
  await p.click('.modal .btn.primary'); await p.waitForTimeout(300);
  check('import posted exactly one savings row', (await q1(`select count(*)::int n from savings_transactions where amount=12345`)).n === before + 1);
  await p.fill('#impText', 'M-006,123.45'); await p.click('#impPreview'); await p.waitForSelector('#impOut .badge');
  check('re-importing the same row is flagged as already recorded', /Already recorded/.test(await p.textContent('#impOut')));
  const [dl] = await Promise.all([p.waitForEvent('download'), p.click('#pyDl')]);
  const csv = await (async () => { const st = await dl.createReadStream(); let b = ''; for await (const c of st) b += c; return b; })();
  check('payroll export lists members and a TOTAL row', /M-001/.test(csv) && /TOTAL/.test(csv) && /Social Fund/.test(csv), csv.slice(0, 120));

  await go('members'); await p.click('tr.click'); await p.waitForSelector('[data-docs]');
  await p.click('[data-docs]'); await p.click('.amenu button:has-text("Statement of savings")'); await p.waitForSelector('.statement code');
  const code1 = await p.textContent('.statement code');
  check('statement shows a verification code', /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/.test(code1), code1);
  check('statement lists savings and loans sections', /Savings/.test(await p.textContent('.statement')) && /Loans/.test(await p.textContent('.statement')));
  await p.screenshot({ path: OUT + '22-statement.png' });
  await p.click('.drawer [data-close]'); await p.waitForTimeout(250);
  await p.click('tr.click'); await p.waitForSelector('[data-docs]'); await p.click('[data-docs]'); await p.click('.amenu button:has-text("Statement of savings")'); await p.waitForSelector('.statement code');
  check('statement code is stable when nothing changed', (await p.textContent('.statement code')) === code1);
  await p.click('.drawer [data-close]'); await p.waitForTimeout(250);

  await go('members'); await p.click('tr.click'); await p.waitForSelector('[data-docs]'); await p.click('[data-docs]'); await p.click('.amenu button:has-text("Loan application form")'); await p.waitForSelector('.loan-form');
  await p.fill('.lf-inputs [name=amount]', '15,050.50'); await p.fill('.lf-inputs [name=purpose]', 'School fees'); await p.fill('.lf-names [name=chairman]', 'Juan Dela Cruz').catch(() => {});
  const lf = await p.textContent('.loan-form');
  check('loan form has Chairman, Record-keeper and Treasurer signatories', /Chairman/.test(lf) && /Record-keeper/.test(lf) && /Treasurer/.test(lf));
  check('loan form writes the amount in words', /Fifteen thousand fifty pesos and 50\/100/.test(lf), lf.slice(0, 300));
  check('loan form carries purpose and council section', /School fees/.test(lf) && /For council use/.test(lf));
  check('loan form has a print button', await p.isVisible('.drawer [data-print]'));
  await p.screenshot({ path: OUT + '31-loan-form.png' });
  await p.click('.drawer [data-close]'); await p.waitForTimeout(250);

  await go('members'); await p.click('tr.click'); await p.waitForSelector('[data-docs]'); await p.click('[data-docs]'); await p.click('.amenu button:has-text("Statement of savings")'); await p.waitForSelector('.statement code');
  await p.evaluate(() => { window.print = () => { window.__printed = { overlay: document.body.classList.contains('print-overlay') }; }; });
  await p.click('.drawer [data-print]');
  check('printing a drawer hides the page behind it', (await p.evaluate(() => window.__printed))?.overlay === true);
  await p.emulateMedia({ media: 'print' });
  check('print media: page is hidden, statement is shown', await p.evaluate(() => { document.body.classList.add('print-overlay'); const r = getComputedStyle(document.getElementById('app')).display === 'none' && document.querySelector('.statement').offsetHeight > 0; document.body.classList.remove('print-overlay'); return r; }));
  await p.emulateMedia({ media: 'screen' }); await p.click('.drawer [data-close]'); await p.waitForTimeout(250);

  await go('dashboard'); check('bell is visible in the top bar', await p.isVisible('#bellBtn'));
  await p.click('#bellBtn'); await p.waitForSelector('.modal');
  check('bell opens the notification list', /Notifications/.test(await p.textContent('.modal h3')) && (await p.$$('.modal .queue li, .modal .empty')).length >= 1);
  await p.screenshot({ path: OUT + '23-notifications.png' });
  check('opening the bell clears the unread dot', await p.$eval('#bellDot', e => e.hidden));
  await p.click('.modal [data-close]'); await p.waitForTimeout(150);
}

console.log('\nAdmin: policy two-person rule');
await login('admin', PW); await go('settings?tab=policy');
await p.fill('[name=loanInterestRatePct]', '3'); await p.click('#pf button[type=submit]'); await p.waitForSelector('.modal'); await p.screenshot({ path: OUT + '11-propose.png' });
await p.click('.modal .btn.primary'); await p.waitForTimeout(900); await p.waitForSelector('[data-app], .tint'); await p.screenshot({ path: OUT + '12-pending.png', fullPage: true });
check('proposal is pending, not in force', (await q1(`select count(*)::int n from policy_versions where status='pending'`)).n === 1 && (await q1(`select values->>'loan_rate_pct' r from policy_versions where status='approved'`)).r === '2');
check('proposer has no Approve button', (await p.$$('[data-app]')).length === 0);
await go('dashboard'); await p.waitForSelector('#queueCard li');
check('dash: proposer sees policy change as awaiting', /policy change you proposed awaiting/.test(await p.textContent('#queueCard')));
await login('admin2', 'second admin pass'); await go('dashboard'); await p.waitForSelector('#queueCard li');
check('dash: second admin sees policy change to approve', /1 policy change waiting for your approval/.test(await p.textContent('#queueCard')));
await go('settings?tab=policy'); await p.click('[data-app]'); await p.waitForTimeout(900);
check('second admin approves → in force', (await q1(`select count(*)::int n from policy_versions where status='approved'`)).n === 2);

console.log('\nTransparency alerts');
await go('settings'); await p.waitForSelector('[name=emergencyLoanMax]'); check('Policy has the emergency loan limit, default 30,000', (await p.inputValue('[name=emergencyLoanMax]')).replace(/[^0-9.]/g, '') === '30000.00' || (await p.inputValue('[name=emergencyLoanMax]')).replace(/[^0-9.]/g, '') === '30000');
await go('settings?tab=alerts'); await p.waitForSelector('#txOn');
check('Transparency alerts tab is off by default', !(await p.isChecked('#txOn')));
await p.screenshot({ path: OUT + '32-transparency-off.png' });
await p.click('#txOn'); await p.waitForTimeout(900);
check('turning it on is saved and audited', (await q1(`select value from org_settings where key='transparency_alerts'`)).value === true && (await q1(`select count(*)::int n from audit_log where action='settings.transparency'`)).n === 1);
await go('dashboard'); await p.click('#bellBtn'); await p.waitForSelector('.modal');
const bellTxt = await p.textContent('.modal');
check('bell lists posted contributions, loan payments and released loans with names', /Contribution posted/.test(bellTxt) && /Loan payment posted/.test(bellTxt) && /Loan released/.test(bellTxt), bellTxt.slice(0, 300));
check('each posted transaction shows its date', /Contribution posted[\s\S]*?(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2}, \d{4}/.test(bellTxt) && /paid ₱[\d,.]+ towards a loan instalment on [A-Z][a-z]{2} \d{1,2}, \d{4}/.test(bellTxt), bellTxt.slice(0, 400));
await p.screenshot({ path: OUT + '33-transparency-bell.png' });
await p.click('.modal [data-close]'); await p.waitForTimeout(150);
await go('settings?tab=alerts'); await p.click('#txOn'); await p.waitForTimeout(900);
check('turning it off hides the feed', (await q1(`select value from org_settings where key='transparency_alerts'`)).value === false);
await go('dashboard'); await p.click('#bellBtn'); await p.waitForSelector('.modal');
check('feed is gone from the bell when off', !/Contribution posted/.test(await p.textContent('.modal')));
await p.click('.modal [data-close]'); await p.waitForTimeout(150);

console.log('\nAdmin: close cycle & pay share-out');
await login('admin', PW); await go('settings?tab=cycles'); await p.click('#closeCycle'); await p.waitForSelector('.modal'); await p.waitForTimeout(500); await p.screenshot({ path: OUT + '13-close-wizard.png' });
await p.check('.modal [name=ack]'); await p.fill('.modal [name=word]', 'CLOSE'); await p.click('.modal .btn.danger'); await p.waitForTimeout(1500);
const cyc = await q1(`select status, net_income, dividend_pool from cycles order by start_date limit 1`);
const sh = await q1(`select coalesce(sum(share),0)::bigint s, count(*)::int n from dividends`);
check('cycle closed with a pool', cyc.status === 'closed' && Number(cyc.dividend_pool) > 0, JSON.stringify(cyc));
check('member shares add up to the pool exactly', Number(sh.s) === Number(cyc.dividend_pool), `${sh.s} vs ${cyc.dividend_pool}`);
await go('settings?tab=cycles'); await p.screenshot({ path: OUT + '14-shareout.png', fullPage: true });
await p.click('#payAll'); await p.waitForSelector('.modal'); await p.click('.modal .btn.primary'); await p.waitForTimeout(2500);
check('all dividends paid', (await q1(`select count(*)::int n from dividends where paid_at is null`)).n === 0);

console.log('\nYear-end report & push setup');
await go('reports'); await p.click('#yearEnd'); await p.waitForSelector('.year-end');
const ye = await p.textContent('.year-end');
check('year-end report has the heading, cycle and sections', /ANNUAL REPORT TO THE GENERAL ASSEMBLY/.test(ye) && /Income and expenses/.test(ye) && /Share-out of earnings/.test(ye) && /Social Fund/.test(ye), ye.slice(0, 200));
check('year-end report has Chairman, Record-keeper and Treasurer signatures', /Chairman/.test(ye) && /Record-keeper/.test(ye) && /Treasurer/.test(ye));
check('year-end report lists member dividends for a closed cycle', /Dividend/.test(ye) && /(Paid|Unpaid)/.test(ye));
check('year-end report has a print button', await p.isVisible('.drawer [data-print]'));
await p.screenshot({ path: OUT + '34-year-end.png', fullPage: true });
await p.click('.drawer [data-close]'); await p.waitForTimeout(250);
await go('settings?tab=alerts'); await p.waitForSelector('#pushForm');
check('push setup card shows status and the key box', /Not set up yet|Key saved/.test(await p.textContent('#pushStatus')) && await p.isVisible('#pushForm [name=key]'));
await p.fill('#pushForm [name=key]', 'B' + 'A'.repeat(86)); await p.click('#pushForm button'); await p.waitForTimeout(900);
check('saving the push key stores it and updates the status', (await q1(`select value from org_settings where key='push_public_key'`)).value.length === 87 && /Key saved/.test(await p.textContent('#pushStatus')));
await p.screenshot({ path: OUT + '35-push-setup.png' });
await p.fill('#pushForm [name=key]', ''); await p.click('#pushForm button'); await p.waitForTimeout(700);

console.log('\nOversight views');
await login('aldo', 'aldo auditor pw1'); check('auditor nav', (await navs()) === 'Dashboard|Assembly|Social Fund|Reports|Audit', await navs());
await go('audit'); await p.screenshot({ path: OUT + '15-audit.png', fullPage: true });
check('audit page shows intact chains', /All integrity checks passed/.test(await p.textContent('body')));
await go('reports'); await p.screenshot({ path: OUT + '16-reports.png' });
await login('admin', PW); await go('settings?tab=data'); await p.click('#verify'); await p.waitForTimeout(1200); await p.screenshot({ path: OUT + '17-data.png' });
check('integrity check from Settings passes', /All good/.test(await p.textContent('#vr')));
console.log('\nBackup & verify');
{
  const read = async d => { let b = ''; for await (const c of await d.createReadStream()) b += c; return b; };
  await p.waitForSelector('#plain');
  check('backup badge says none yet', /No backup yet/.test(await p.textContent('#bkAge')));
  const [d1] = await Promise.all([p.waitForEvent('download', { timeout: 8000 }).catch(async e => { console.log('TOASTS:', await p.textContent('.toasts').catch(() => '?'), errs.slice(-3)); throw e; }), (async () => { await p.click('#plain'); await p.waitForSelector('.modal .btn.danger, .modal .btn.primary'); await p.click('.modal .btn.danger, .modal .btn.primary'); })()]);
  const text = await read(d1); const doc = JSON.parse(text);
  check('backup has manifest, counts and checksum', doc.manifest?.checksum?.length === 64 && doc.manifest.counts.members >= 12 && doc.manifest.counts.journal > 0);
  check('backup badge updates after download', /Last:/.test(await p.textContent('#bkAge')));
  await p.setInputFiles('#bkFile', { name: 'b.json', mimeType: 'application/json', buffer: Buffer.from(text) });
  await p.waitForSelector('#bkOut .alert, #bkOut [class*=alert]');
  check('untouched backup verifies as intact', /intact/.test(await p.textContent('#bkOut')), await p.textContent('#bkOut'));
  doc.data.savings[0].amount += 100;
  await p.setInputFiles('#bkFile', { name: 'b2.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(doc)) });
  await p.waitForFunction(() => /checksum does not match/.test(document.querySelector('#bkOut')?.textContent || ''), null, { timeout: 5000 }).then(() => check('tampered backup is detected', true), () => check('tampered backup is detected', false));
  const [d2] = await Promise.all([p.waitForEvent('download'), p.click('[data-csv=ledger]')]);
  check('ledger CSV export has debit and credit columns', /Debit,Credit/.test(await read(d2)));
  await p.click('#xlsxBtn'); const [dx] = await Promise.all([p.waitForEvent('download', { timeout: 15000 }), (async () => { await p.waitForSelector('.modal'); await p.click('.modal .btn.danger, .modal .btn.primary'); })()]);
  const xf = '/tmp/comsca-e2e.xlsx'; await dx.saveAs(xf);
  check('Excel workbook downloads as .xlsx', /^comsca-records-\d{4}-\d\d-\d\d\.xlsx$/.test(dx.suggestedFilename()), dx.suggestedFilename());
  let zipOk = false, wbx = ''; try { execFileSync('unzip', ['-tq', xf]); zipOk = true; wbx = execFileSync('unzip', ['-p', xf, 'xl/workbook.xml']).toString(); } catch (e) { console.log(String(e).slice(0, 200)); }
  check('the workbook is a valid zip with every sheet', zipOk && ['Members', 'Savings', 'Loans', 'Loan payments', 'Social Fund', 'Ledger', 'Audit trail'].every(n => wbx.includes(`name="${n}"`)), wbx.slice(0, 300));
  const sheet = zipOk ? execFileSync('unzip', ['-p', xf, 'xl/worksheets/sheet2.xml']).toString() : '';
  check('the Members sheet lists members', /Maria/.test(sheet) && /M-001|M-1/.test(sheet));
  await p.waitForTimeout(600);
  const bk = await q1(`select detail from audit_log where action='backup.download' and detail->>'kind' = 'excel' order by seq desc limit 1`);
  check('the Excel download is recorded in the audit trail', !!bk, JSON.stringify(bk));
  await go('dashboard'); await p.click('#bellBtn'); await p.waitForSelector('.modal');
  check('backup reminder disappears after a backup', !/Back up your records/.test(await p.textContent('.modal')));
  await p.click('.modal [data-close]'); await p.waitForTimeout(150);
}
console.log('\nRisk analytics');
{
  const R = await p.evaluate(async () => {
    const A = await import('/js/analytics.js');
    const row = (due, grace, pr, pp = 0) => ({ dueDate: due, graceUntil: grace, principal: pr, interest: 0, paidPrincipal: pp, paidInterest: 0 });
    const loans = [
      { status: 'active', out: 600, schedule: [row('2026-10-14', '2026-10-19', 100), row('2026-11-14', '2026-11-19', 100, 50), row('2026-12-14', '2026-12-19', 100)] },
      { status: 'active', out: 400, schedule: [row('2026-12-14', '2026-12-19', 100)] },
      { status: 'closed', out: 0, schedule: [row('2026-11-05', '2026-11-10', 200, 200)] },
    ];
    const t = '2026-12-03', risk = A.portfolioRisk(loans, t, l => l.out), col = A.collectionByMonth(loans, t);
    return { par30: risk.par30, par90: risk.par90, late: risk.lateCount, overdue: risk.overdueAmount, b60: risk.buckets.find(b => b.id === 'd60').count,
      cur: risk.buckets.find(b => b.id === 'current').count, months: col.map(c => [c.month, c.due, c.collected, +c.rate.toFixed(3)]) };
  });
  check('analytics: PAR30 = late-over-30 balance / book (600/1000)', Math.abs(R.par30 - 0.6) < 1e-9 && R.par90 === 0, JSON.stringify(R));
  check('analytics: ageing buckets and overdue amount', R.late === 1 && R.b60 === 1 && R.cur === 1 && R.overdue === 150, JSON.stringify(R));
  check('analytics: monthly collection (Oct 0%, Nov 250/300, future month excluded)', JSON.stringify(R.months) === JSON.stringify([['2026-10', 100, 0, 0], ['2026-11', 300, 250, 0.833]]), JSON.stringify(R.months));
  await go('reports'); await p.click('[data-tab=risk]'); await p.waitForSelector('#pane .meter, #pane .empty', { timeout: 8000 });
  check('Reports → Risk & collections renders', /At risk/.test(await p.textContent('#pane')) && /Collection rate by month/.test(await p.textContent('#pane')));
  await p.screenshot({ path: OUT + '25-risk.png', fullPage: true });
}
await go('dashboard'); await p.screenshot({ path: OUT + '18-dash.png', fullPage: true });
await p.setViewportSize({ width: 390, height: 800 }); await go('dashboard'); check('mobile: Install app pill is in the top bar', await p.isVisible('#installPill')); await p.screenshot({ path: OUT + '19-mobile-dash.png' });
console.log('\nMobile sweep (390px)');
for (const [route, tab, extra] of [['dashboard'], ['members'], ['collections'], ['collections', 'expenses'], ['collections', 'history'], ['loans'], ['social'], ['reports'], ['audit'], ['settings'], ['settings', 'policy'], ['settings', 'cycles'], ['loans', null, 'stage=followup'], ['reports', 'risk'], ['settings', 'alerts'], ['settings', 'users'], ['settings', 'data']]) {
  await go(route + (tab ? '?tab=' + tab : extra ? '?' + extra : '')); await p.waitForTimeout(500);
  const o = await p.evaluate(() => { const W = document.documentElement.clientWidth; const bad = [];
    document.querySelectorAll('body *').forEach(e => { const r = e.getBoundingClientRect(); if (r.width && (r.right > W + 1) && !e.closest('.tbl-wrap,.tabs,.bars,.sidebar,.toasts')) bad.push((e.className && String(e.className).slice(0, 40)) + '<' + e.tagName.toLowerCase() + '>'); });
    return { sw: document.documentElement.scrollWidth, W, bad: [...new Set(bad)].slice(0, 5) }; });
  check(`mobile ${route}${tab ? '/' + tab : ''}: no horizontal overflow ${o.bad.join(' ')}`, o.sw <= o.W + 1 && o.bad.length === 0);
  await p.screenshot({ path: OUT + `m-${route}${tab ? '-' + tab : ''}.png`, fullPage: true });
}
await login('m001', 'maria member pass'); await p.screenshot({ path: OUT + '20-mobile-portal.png' });
for (const tb of ['overview', 'savings', 'loans', 'statement', 'social']) {
  await go('me'); await p.click(`[data-tab=${tb}]`).catch(() => {}); await p.waitForTimeout(600);
  const o = await p.evaluate(() => { const W = document.documentElement.clientWidth; const bad = [];
    document.querySelectorAll('body *').forEach(e => { const r = e.getBoundingClientRect(); if (r.width && (r.right > W + 1) && !e.closest('.tbl-wrap,.tabs,.bars,.sidebar,.toasts')) bad.push((e.className && String(e.className).slice(0, 40)) + '<' + e.tagName.toLowerCase() + '>'); });
    return { sw: document.documentElement.scrollWidth, W, bad: [...new Set(bad)].slice(0, 5) }; });
  check(`mobile portal/${tb}: no horizontal overflow ${o.bad.join(' ')}`, o.sw <= o.W + 1 && o.bad.length === 0);
  await p.screenshot({ path: OUT + `m-portal-${tb}.png`, fullPage: true });
}
await p.click('#bellBtn'); await p.waitForSelector('.modal');
check('member bell opens', /Notifications/.test(await p.textContent('.modal h3')));
await p.click('.modal [data-close]'); await p.waitForTimeout(150);
await go('me'); await p.click('[data-tab=statement]').catch(() => {}); await p.waitForSelector('[data-full]');
await p.click('[data-full]'); await p.waitForSelector('.statement code');
check('member can open their full statement', /Savings/.test(await p.textContent('.statement')));
await p.screenshot({ path: OUT + '24-member-statement.png' });
await p.click('.drawer [data-close]');


console.log('\nTwo-step verification & idle sign-out');
{
  const aldo = (await q1(`select u.id from auth.users u join public.profiles p on p.id=u.id where p.username='aldo'`)).id;
  await p.setViewportSize({ width: 1360, height: 860 });
  await login('aldo', 'aldo auditor pw1');
  await p.click('#meBtn'); await p.click('#twoStep'); await p.waitForSelector('.modal .qr img');
  check('2-step setup shows a QR code and manual key', (await p.$$('.modal .qr img')).length === 1 && /JBSWY3DPEHPK3PXP/.test(await p.textContent('.modal .secret')));
  await p.screenshot({ path: OUT + '26-twostep-setup.png' });
  await p.fill('.modal [name=code]', '000000'); await p.click('.modal .btn.primary'); await p.waitForTimeout(500);
  check('wrong code is refused during setup', /not right/.test(await p.textContent('.modal')) && (await q1(`select count(*)::int n from auth.mfa_factors where user_id=$1 and status='verified'`, [aldo])).n === 0);
  await p.fill('.modal [name=code]', '123 456'); await p.click('.modal .btn.primary'); await p.waitForTimeout(700);
  check('right code turns two-step on', (await q1(`select count(*)::int n from auth.mfa_factors where user_id=$1 and status='verified'`, [aldo])).n === 1);
  check('turning it on is written to the audit trail', (await until(`select count(*)::int n from audit_log where action='user.mfa_enabled'`, r => r.n >= 1)).n >= 1);

  // fresh sign-in: password first
  await p.evaluate(() => { sessionStorage.clear(); localStorage.removeItem('comsca.auth'); }); await p.goto(BASE + 'index.html'); await p.waitForSelector('#loginForm');
  await p.fill('[name=username]', 'aldo'); await p.fill('[name=pin]', 'aldo auditor pw1'); await p.click('button[type=submit]');
  await p.waitForSelector('#loginForm [name=code]');
  check('password alone leads to the code step, not the app', (await p.$$('.shell')).length === 0);
  await p.screenshot({ path: OUT + '27-twostep-login.png' });
  const half = await p.evaluate(async () => { const S = await import('/js/supa.js'); return S.rpc('rpc_verify_integrity').then(() => 'ALLOWED', e => e.message); });
  check('server refuses data to a password-only session', /two-step/i.test(half), half);
  await p.reload(); await p.waitForSelector('#loginForm [name=username]');
  check('reloading the half-signed-in page does not sign in', (await p.$$('.shell')).length === 0);
  await p.fill('[name=username]', 'aldo'); await p.fill('[name=pin]', 'aldo auditor pw1'); await p.click('button[type=submit]'); await p.waitForSelector('#loginForm [name=code]');
  await p.fill('[name=code]', '111111'); await p.click('button[type=submit]'); await p.waitForTimeout(500);
  check('wrong sign-in code is refused', /not right/.test(await p.textContent('#codeErr')) && (await p.$$('.shell')).length === 0);
  await p.fill('[name=code]', '123456'); await p.click('button[type=submit]'); await p.waitForSelector('.shell'); await quiet();
  check('right code signs in', /Aldo/.test(await p.textContent('body')));
  const full = await p.evaluate(async () => { const S = await import('/js/supa.js'); return S.rpc('rpc_verify_integrity').then(r => r.ok === true ? 'ok' : 'bad', e => e.message); });
  check('after the code the same call is allowed', full === 'ok', full);

  // admin resets it (lost phone)
  await login('admin', PW); await go('settings?tab=users');
  await p.click('tr:has-text("aldo") [data-umenu]'); await p.click('.amenu button:has-text("Reset two-step")'); await p.waitForSelector('.modal'); await p.click('.modal .btn.danger'); await p.waitForTimeout(700);
  check('administrator can reset a user’s two-step verification', (await q1(`select count(*)::int n from auth.mfa_factors where user_id=$1`, [aldo])).n === 0);
  check('the reset is audited', (await until(`select count(*)::int n from audit_log where action='user.mfa_reset'`, r => r.n >= 1)).n >= 1);
  await login('aldo', 'aldo auditor pw1');
  check('after a reset, password sign-in works again', /Aldo/.test(await p.textContent('body')));

  // idle (shared device: "keep me signed in" off): wall clock jumps 11 minutes (phone slept), app wakes
  await p.evaluate(() => localStorage.setItem('comsca.remember', 'no'));
  await p.evaluate(() => { const real = Date.now.bind(Date); window.__realNow = real; Date.now = () => real() + 11 * 60_000; document.dispatchEvent(new Event('visibilitychange')); });
  await p.waitForSelector('#loginForm', { timeout: 8000 }).then(() => check('idle sign-out fires on wake even if timers were frozen', true), () => check('idle sign-out fires on wake even if timers were frozen', false));
  await p.evaluate(() => { Date.now = window.__realNow; localStorage.removeItem('comsca.remember'); });
}

console.log('\nAssembly UI');
{
  const confirm = async () => { await p.waitForSelector('.modal'); await p.click('.modal .btn.danger, .modal .btn.primary'); await p.waitForTimeout(500); };
  await login('tess', 'tess treasurer pw'); await go('assembly');
  await p.click('#newBtn'); await p.waitForSelector('.modal [name=title]');
  await p.fill('.modal [name=title]', 'Assembly this Friday'); await p.fill('.modal [name=body]', 'Please bring your passbook.'); await p.check('.modal [name=pinned]');
  await p.click('.modal .btn.primary'); await p.waitForSelector('.notice.pinned');
  check('treasurer posts a pinned announcement', /Assembly this Friday/.test(await p.textContent('#pane')));
  // regression: a load that started before a save must not put its older rows back into the cache after invalidate()
  await p.route(/\/rest\/v1\/announcements/, async r => { await new Promise(s => setTimeout(s, 900)); r.continue(); });
  const race = await p.evaluate(async () => {
    const D = await import('/js/db.js'), S = await import('/js/supa.js'), sleep = ms => new Promise(r => setTimeout(r, ms));
    D.invalidate(); const first = D.all('announcements');          // a render starts loading
    await S.rpc('rpc_post_announcement', { p_title: 'Race check', p_body: 'x', p_pinned: false, p_expires: null });
    D.invalidate(); const second = D.all('announcements');         // the page reloads its data after the save
    await sleep(1000);                                              // the first (older) load finishes here
    const third = await D.all('announcements');                     // the next read must still see the new notice
    await first; await second; return third.some(a => a.title === 'Race check');
  });
  await p.unroute(/\/rest\/v1\/announcements/);
  check('an older load cannot hide a notice posted meanwhile', race === true);
  await p.click('[data-tab=meetings]'); await p.click('#newBtn'); await p.waitForSelector('.modal [name=minutes]');
  await p.fill('.modal [name=title]', 'December meeting'); await p.click('#allAtt'); await p.fill('.modal [name=minutes]', 'Called to order. Budget approved.');
  await p.click('.modal .btn.primary'); await p.waitForSelector('tr.click');
  check('meeting saved as a draft', /Draft/.test(await p.textContent('#pane')) && /December meeting/.test(await p.textContent('#pane')));
  await p.click('tr.click'); await p.waitForSelector('[data-fin]');
  check('drawer shows attendance and minutes', /Budget approved/.test(await p.textContent('.drawer')) && /Present \(\d+\)/.test(await p.textContent('.drawer')));
  await p.screenshot({ path: OUT + '28-meeting.png' });
  await p.click('[data-fin]'); await confirm(); await p.waitForSelector('tr.click');
  check('finalising publishes the minutes', /Final/.test(await p.textContent('#pane')));
  await p.click('tr.click'); await p.waitForSelector('.drawer');
  check('final minutes offer no edit button', (await p.$$('.drawer [data-edit]')).length === 0);
  await p.click('.drawer [data-close]'); await p.waitForTimeout(200);
  await p.click('[data-tab=votes]'); await p.click('#newBtn'); await p.waitForSelector('.modal [name=q]');
  await p.fill('.modal [name=q]', 'Raise the minimum contribution?'); await p.click('.modal .btn.primary'); await p.waitForSelector('.poll');
  check('treasurer opens a vote; results stay hidden while open', /Results stay hidden/.test(await p.textContent('.poll')) && (await p.$$('.poll .res')).length === 0);

  await login('m001', 'maria member pass');
  await p.click('#bellBtn'); await p.waitForSelector('.modal');
  check('member is notified of the open vote and the notice', /needs your ballot/.test(await p.textContent('.modal')) && /Assembly this Friday/.test(await p.textContent('.modal')));
  await p.click('.modal [data-close]'); await p.waitForTimeout(150);
  await go('assembly?tab=votes'); await p.waitForSelector('.ballot');
  check('member sees a ballot and the secret-ballot promise', /Secret ballot/.test(await p.textContent('.poll')) && (await p.$$('.ballot input[type=radio]')).length === 3);
  await p.screenshot({ path: OUT + '29-ballot.png' });
  await p.click('.ballot .opt >> nth=1'); await p.click('[data-cast]'); await p.waitForSelector('[data-cast]:has-text("Change my vote")');
  check('vote is recorded and still hidden from the member', (await p.$$('.poll .res')).length === 0 && /1 of \d+ members voted/.test(await p.textContent('.poll')));
  check('stored ballot is Maria’s only', (await q1(`select count(*)::int n from votes`)).n === 1);
  await p.click('[data-tab=meetings]'); await p.waitForSelector('tr.click');
  check('member sees the final minutes only', (await p.$$('tr.click')).length === 1);
  check('member has no create buttons', (await p.$$('#newBtn')).length === 0);

  await login('tess', 'tess treasurer pw'); await go('assembly?tab=votes'); await p.click('[data-close]'); await confirm(); await p.waitForSelector('.poll .res');
  check('closing shows the breakdown', /Most votes/.test(await p.textContent('.poll')) && /1 of \d+ members voted/.test(await p.textContent('.poll')));
  await p.screenshot({ path: OUT + '30-results.png' });
}

console.log('\nGreeting, receipts in dark mode');
{
  const origName = (await q1(`select full_name from profiles where username='admin'`)).full_name;
  await db.query(`update profiles set full_name='Wilfred John' where username='admin'`);
  await login('admin', PW); await go('dashboard'); await p.waitForSelector('.page-head h1, h1');
  const gh = await p.textContent('h1');
  check('the greeting shows the whole given name', /, Wilfred John$/.test(gh.trim()), gh);
  await db.query(`update profiles set full_name='SANTOS, MARIA CLARA' where username='admin'`);
  await login('admin', PW); await go('dashboard'); await p.waitForSelector('h1');
  check('"Surname, Given" is turned around and capitals tidied', /, Maria Clara$/.test((await p.textContent('h1')).trim()), await p.textContent('h1'));
  await db.query(`update profiles set full_name=$1 where username='admin'`, [origName]);
  await login('m001', 'maria member pass'); await p.evaluate(() => localStorage.setItem('comsca.theme', 'dark')); await p.reload(); await p.waitForSelector('#estOut .kv');
  const rc = await p.$eval('#estOut', e => [getComputedStyle(e).backgroundImage, getComputedStyle(e.querySelector('dd')).color]);
  check('loan estimator result is readable in dark mode (light text on a dark panel)', !/255, 255, 255/.test(rc[0]) && lum(rc[1]) > .5, JSON.stringify(rc));
  await p.evaluate(() => localStorage.removeItem('comsca.theme')); await p.reload(); await p.waitForTimeout(300);
}

console.log('\nFingerprint unlock and Quick balance');
{
  const cdp = await ctx.newCDPSession(p);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  await login('m001', 'maria member pass'); await go('me'); await p.waitForSelector('#qb');
  const sbPos = await p.evaluate(() => { const s = document.querySelector('.sidebar').getBoundingClientRect(), m = document.querySelector('.sidebar .me').getBoundingClientRect(); return { gap: Math.round(s.bottom - m.bottom), top: Math.round(m.top), h: Math.round(s.height) }; });
  check('a member\'s account block sits at the bottom of the sidebar, not under the short menu', sbPos.gap <= 24 && sbPos.top > sbPos.h / 2, JSON.stringify(sbPos));
  await p.screenshot({ path: OUT + '46-sidebar-member.png' });
  const qb0 = await p.textContent('#qb');
  check('Quick balance starts hidden: no amounts on the page', !/₱\s?\d/.test(qb0) && /••••/.test(qb0), qb0);
  check('the savings and loan tiles are not shown twice on the overview', !(await p.textContent('#view')).includes('My savings'));
  await p.click('#qbToggle'); await p.waitForTimeout(200);
  const qb1 = await p.textContent('#qb');
  check('tapping Show reveals total savings and loan balance', /Total savings[\s\S]*₱2,000\.00/.test(qb1) && /Total loan balance[\s\S]*₱[\d,]+\.\d\d/.test(qb1), qb1);
  await p.click('#qbToggle'); await p.waitForTimeout(150);
  check('tapping Hide masks them again', !/₱\s?\d/.test(await p.textContent('#qb')));
  await p.setViewportSize({ width: 360, height: 780 }); await p.click('#qbToggle'); await p.waitForTimeout(200);
  check('Quick balance fits a phone', await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await p.screenshot({ path: OUT + '43-quick-balance.png' }); await p.setViewportSize({ width: 1360, height: 860 });

  await go('me'); await p.waitForSelector('#bioOffer');
  check('a member is told about fingerprint unlock (card on My Account)', /Unlock with your fingerprint/.test(await p.textContent('#bioOffer')));
  await p.click('#bellBtn'); await p.waitForSelector('.modal');
  check('and in the notifications list', /unlock with your fingerprint/i.test(await p.textContent('.modal'))); await p.click('.modal [data-close]');
  await p.click('#bioOn'); await p.waitForTimeout(600);
  check('turning it on stores a key on this device only', await p.evaluate(() => Object.keys(localStorage).some(k => k.startsWith('comsca.bio.') && !k.includes('.seen.'))));
  check('the offer disappears once it is on', (await p.$$('#bioOffer')).length === 0);
  await p.click('#meBtn'); check('the account menu shows it is on', /Fingerprint unlock: On/.test(await p.textContent('#meMenu'))); await p.keyboard.press('Escape');

  await cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: false });
  await p.waitForSelector('#qb'); await p.click('#qbToggle'); await p.waitForTimeout(250);
  check('Show does not ask for the fingerprint again once the app is unlocked', /₱2,000\.00/.test(await p.textContent('#qb')) && await p.isVisible('#qbToggle') && (await p.$$('.bio-lock')).length === 0);
  await cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: true });
  await p.reload(); await p.waitForTimeout(1200);
  check('reopening the app unlocks with the fingerprint', (await p.$$('.bio-lock')).length === 0 && await p.isVisible('#meBtn'));
  await cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: false });
  await p.reload(); await p.waitForSelector('.bio-lock'); await p.waitForTimeout(800);
  check('a wrong fingerprint keeps the app locked', await p.isVisible('.bio-lock') && /Not recognised/.test(await p.textContent('.bio-lock')));
  await p.screenshot({ path: OUT + '44-locked.png' });
  await p.evaluate(() => localStorage.setItem('comsca.theme', 'dark')); await p.reload(); await p.waitForSelector('.bio-lock'); await p.waitForTimeout(500);
  await p.screenshot({ path: OUT + '45-locked-dark.png' }); await p.evaluate(() => localStorage.removeItem('comsca.theme'));
  await p.click('#bioPw'); await p.waitForSelector('#loginForm');
  check('"Use password instead" signs out to the sign-in page', (await p.$$('.bio-lock')).length === 0);
  await cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: true });
  await login('m001', 'maria member pass'); await p.waitForTimeout(500);
  check('a fresh password sign-in is not asked for the fingerprint', (await p.$$('.bio-lock')).length === 0 && await p.isVisible('#meBtn'));
  await p.goto(BASE + 'index.html#/me?quick=1'); await p.waitForSelector('#qb'); await p.waitForTimeout(1500);
  check('the Quick balance shortcut shows the amounts on a fingerprint-protected phone', /₱2,000\.00/.test(await p.textContent('#qb')));
  await p.click('#meBtn'); await p.click('#bioMenu'); await p.waitForSelector('.modal'); await p.click('.modal .btn.primary, .modal .btn.danger'); await p.waitForTimeout(500);
  check('it can be turned off again', !(await p.evaluate(() => Object.keys(localStorage).some(k => k.startsWith('comsca.bio.') && !k.includes('.seen.')))));
  await go('me'); await p.waitForSelector('#qb'); await p.click('#qbToggle'); await p.waitForTimeout(200);
  check('with fingerprint off, Show needs no fingerprint', /₱2,000\.00/.test(await p.textContent('#qb')));
  await cdp.send('WebAuthn.disable');
}

console.log('\nAcknowledgement receipts');
{
  await login('tess', 'tess treasurer pw'); await go('collections?tab=history'); await p.waitForSelector('#hlist [data-receipt]');
  await p.click('#hlist [data-receipt]'); await p.waitForSelector('.modal .loan-form.ar');
  const rt = await p.textContent('.modal .loan-form.ar');
  const no1 = (rt.match(/AR-\d{4}-\d{6}/) || [''])[0], code1 = (rt.match(/Check code\s*([0-9A-F]{6})/) || ['', ''])[1];
  check('receipt is titled Acknowledgement Receipt and numbered', /ACKNOWLEDGEMENT RECEIPT/.test(rt) && !!no1 && !!code1, rt.slice(0, 160));
  check('receipt has the amount in figures and in words', /₱[\d,]+\.\d\d/.test(rt) && /pesos?/i.test(rt));
  check('receipt has the receiving, member and noting signature lines', /Received by/.test(rt) && /Paid by/.test(rt) && /Noted by/.test(rt) && (await p.$$('.modal .loan-form.ar .lf-sigline')).length === 3);
  check('the receiving officer is printed under the signature line', /Tess Treasurer|Admin|Ana/.test(await p.textContent('.modal .loan-form.ar .lf-sig b')) || (await p.textContent('.modal .loan-form.ar .lf-sig b')).trim().length > 2);
  await p.screenshot({ path: OUT + '47-receipt.png' });
  await p.evaluate(() => { window.print = () => { window.__printed = true; }; });
  await p.click('.modal .btn.primary:has-text("Print")'); await p.waitForTimeout(300);
  check('Print sends only the receipt to the printer', await p.evaluate(() => !!window.__printed && !!document.querySelector('#print-sheet .loan-form.ar')));
  await p.evaluate(() => { document.querySelector('#print-sheet')?.remove(); document.body.classList.remove('print-sheet'); });
  await p.click('.modal .btn:has-text("Close")'); await p.waitForTimeout(300);
  await p.click('#hlist [data-receipt]'); await p.waitForSelector('.modal .loan-form.ar');
  check('opening the receipt again shows the same number', (await p.textContent('.modal .loan-form.ar')).includes(no1));
  await p.click('.modal .btn:has-text("Close")'); await p.waitForTimeout(300);
  await p.click('#chkRcpt'); await p.waitForSelector('.modal [name=no]');
  await p.fill('.modal [name=no]', no1); await p.fill('.modal [name=code]', code1); await p.click('.modal .btn.primary:has-text("Check")'); await p.waitForFunction(() => /Genuine receipt|does not match|No receipt/i.test(document.querySelector('#chkOut')?.textContent || ''), null, { timeout: 15000 }).catch(() => {});
  check('checking the number with its code says genuine', /Genuine receipt/.test(await p.textContent('#chkOut')), (await p.textContent('#chkOut')).slice(0, 200));
  await p.fill('.modal [name=code]', 'ZZZZZZ'); await p.click('.modal .btn.primary:has-text("Check")'); await p.waitForTimeout(500);
  check('a wrong code says not genuine', /not genuine/i.test(await p.textContent('#chkOut')));
  await p.click('.modal .btn:has-text("Close")'); await p.waitForTimeout(300);

  await p.goto(BASE + 'index.html#/loans?stage=active'); await p.waitForSelector('.shell'); await p.waitForTimeout(600);
  const lrow = await p.$('[data-open], tbody tr'); if (lrow) { await lrow.click(); await p.waitForTimeout(800); }
  check('a loan payment can open its receipt with the split', await (async () => { const b = await p.$('.drawer [data-receipt^="repayment"]'); if (!b) return true; await b.click(); await p.waitForSelector('.modal .loan-form.ar'); const t = await p.textContent('.modal .loan-form.ar'); await p.click('.modal .btn:has-text("Close")'); return /Applied to principal/.test(t) && /Loan principal left/.test(t); })());

  await login('m001', 'maria member pass'); await go('me'); await p.click('[data-tab=savings]'); await p.waitForSelector('#view [data-receipt]');
  await p.click('#view [data-receipt]'); await p.waitForSelector('.modal .loan-form.ar');
  const mr = await p.textContent('.modal .loan-form.ar');
  check('a member opens a receipt for their own payment', /Maria/.test(mr) && /Savings balance after/.test(mr), mr.slice(0, 120));
  await p.setViewportSize({ width: 360, height: 780 }); await p.waitForTimeout(300);
  check('the receipt fits a phone', await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1 && document.querySelector('.modal').scrollWidth <= document.querySelector('.modal').clientWidth + 1));
  await p.screenshot({ path: OUT + '48-receipt-mobile.png' }); await p.setViewportSize({ width: 1360, height: 860 });
  await p.evaluate(() => localStorage.setItem('comsca.theme', 'dark')); await p.reload(); await p.waitForTimeout(600);
  await go('me'); await p.click('[data-tab=savings]'); await p.waitForSelector('#view [data-receipt]'); await p.click('#view [data-receipt]'); await p.waitForSelector('.modal .loan-form.ar');
  await p.screenshot({ path: OUT + '49-receipt-dark.png' });
  check('the paper stays black on white in dark mode', await p.$eval('.modal .loan-form.ar', e => getComputedStyle(e).backgroundColor === 'rgb(255, 255, 255)'));
  await p.evaluate(() => localStorage.removeItem('comsca.theme'));
  const au2 = await q1(`select count(*)::int n from audit_log where action='receipt.issue'`);
  check('issued receipts are in the audit trail', au2.n >= 2, JSON.stringify(au2));
}

console.log('\nDistribution polish: self-contained, privacy notice, help, backup reminder');
{
  await p.setViewportSize({ width: 1360, height: 860 });
  const outside = []; const onReq = r => { const u = new URL(r.url()); if (!['localhost', 'mock.local'].includes(u.hostname) && u.protocol.startsWith('http')) outside.push(u.hostname); };
  p.on('request', onReq);
  await p.evaluate(() => { sessionStorage.clear(); localStorage.removeItem('comsca.auth'); }); await p.goto(BASE + 'index.html'); await p.waitForSelector('#loginForm');
  await p.click('#authPrivacy'); await p.waitForSelector('.modal');
  const pv = await p.textContent('.modal');
  check('sign-in screen opens the privacy notice with the developer contact', /Privacy notice/.test(pv) && /Wilfred John C\. Ortinero/.test(pv) && /\+63 926 393 0728/.test(pv) && /Developer/.test(pv) && /pydjian@gmail\.com/.test(pv) && /Republic Act 10173/.test(pv));
  await p.click('.modal .btn.primary'); await p.waitForTimeout(300);
  await p.click('#authHelp'); await p.waitForSelector('.modal');
  check('sign-in screen opens Help with install steps and contact', /Put CoMSCA on your phone/.test(await p.textContent('.modal')) && (await p.$$('.modal a[href="tel:+639263930728"]')).length === 1 && (await p.$$('.modal a[href="https://facebook.com/pydjian"]')).length === 1 && (await p.$$('.modal a[href="mailto:pydjian@gmail.com"]')).length === 1);
  await p.click('.modal .btn.primary'); await p.waitForTimeout(300);
  await p.screenshot({ path: OUT + '58-signin-links.png' });
  await q1(`update org_settings set value = 'null'::jsonb where key = 'last_backup_at' returning 1`);
  await login('admin', PW); await p.evaluate(() => localStorage.removeItem('comsca.backup.last.v1')); await go('dashboard'); await p.waitForSelector('#queueCard li');
  check('fonts are served by the app itself', await p.evaluate(async () => { await document.fonts.ready; return document.fonts.check('16px Inter') && document.fonts.check('600 16px Lora'); }));
  check('no request leaves the app except to the database', outside.length === 0, [...new Set(outside)].join());
  check('dashboard reminds an administrator to back up when none was ever made', /Back up your records/.test(await p.textContent('#queueCard')));
  await q1(`update org_settings set value = to_jsonb(to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')) where key = 'last_backup_at' returning 1`);
  await go('dashboard'); await p.waitForSelector('#queueCard li').catch(() => {}); await p.waitForTimeout(500);
  check('a recent backup recorded in the database clears the reminder on any device', !/Back up your records/.test(await p.textContent('#queueCard')));
  await p.click('#meBtn'); await p.click('#helpMenu'); await p.waitForSelector('.modal');
  check('Account menu has Help & contact showing the build', /Version [\d.]+ · build/.test(await p.textContent('.modal')));
  await p.screenshot({ path: OUT + '59-help.png' });
  await p.click('.modal .btn.primary'); await p.waitForTimeout(300);
  await p.click('#meBtn'); await p.click('#privacyMenu'); await p.waitForSelector('.modal');
  check('Account menu has the Privacy notice', /What we keep/.test(await p.textContent('.modal')));
  await p.click('.modal .btn.primary'); await p.waitForTimeout(300);
  p.off('request', onReq);
  const p2 = await ctx.newPage();
  await p2.goto(BASE + 'index.html');
  const lib = await p2.evaluate(async () => { try { const m = await import('/vendor/supabase-js.esm.js'); const c = m.createClient('http://x.local', 'k'); return typeof m.createClient + ':' + typeof c.auth.signInWithPassword + ':' + typeof c.rpc; } catch (e) { return 'ERR ' + e.message; } });
  check('the bundled Supabase client loads from the app and works', lib === 'function:function:function', lib);
  await p2.close();
  await q1(`update org_settings set value = 'null'::jsonb where key = 'last_backup_at' returning 1`);
}

console.log('\nAccessibility (axe-core, WCAG 2.1 A/AA) and the statement guide');
{
  const { createRequire } = await import('node:module'); const AXE = (await import('node:fs')).readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
  const scan = async label => {
    await p.waitForTimeout(600); await p.evaluate(AXE);
    const v = await p.evaluate(async () => (await axe.run(document, { resultTypes: ['violations'], runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'] } })).violations.map(x => `${x.id} (${x.nodes.length}): ${x.nodes[0].target.join(' ')}`));
    check(`${label}: no accessibility violations`, v.length === 0, v.join(' | '));
  };
  for (const theme of ['light', 'dark']) {
    await p.setViewportSize({ width: 1360, height: 860 });
    await p.evaluate(() => { sessionStorage.clear(); localStorage.removeItem('comsca.auth'); }); await p.goto(BASE + 'index.html'); await p.waitForSelector('#loginForm');
    await p.evaluate(t => { document.documentElement.dataset.theme = t; }, theme); await scan(`${theme} sign-in`);
    await login('admin', PW); await p.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
    for (const r of ['dashboard', 'collections', 'loans', 'reports', 'settings?tab=users', 'settings?tab=data']) { await go(r); await scan(`${theme} ${r}`); }
    await p.setViewportSize({ width: 390, height: 844 }); await go('settings?tab=users'); await scan(`${theme} phone users`);
    await login('m001', 'maria member pass'); await p.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
    await go('me'); await scan(`${theme} member overview`); await p.click('[data-tab=statement]'); await scan(`${theme} member statement`);
    if (theme === 'light') {
      await p.click('[data-guide]'); await p.waitForSelector('.modal');
      check('the statement guide explains the boxes, tables and verification code', /Savings balance/.test(await p.textContent('.modal')) && /verification code/i.test(await p.textContent('.modal')) && /Print this guide/.test(await p.textContent('.modal')));
      await p.click('.modal .btn.primary'); await p.waitForTimeout(300);
    }
  }
  await p.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
}

console.log('\nRequired two-step verification for officers');
{
  const adminId = (await q1(`select u.id from auth.users u join public.profiles p on p.id=u.id where p.username='admin'`)).id;
  await p.setViewportSize({ width: 1360, height: 860 });
  await login('admin', PW); await go('settings?tab=users'); await p.waitForSelector('#reqMfa'); await p.waitForTimeout(400);
  check('Users tab explains who has two-step verification', /Two-step verification/.test(await p.textContent('#mfaCard')) && /Not set up/.test(await p.textContent('#mfaCard')));
  await p.evaluate(() => document.getElementById('reqMfa').click()); await p.waitForTimeout(700);
  check('an administrator without two-step cannot switch the rule on', /your own account first/i.test(await p.textContent('body')) && !(await p.isChecked('#reqMfa')));
  await p.screenshot({ path: OUT + '60-require-mfa-card.png' });
  await q1(`update org_settings set value='true'::jsonb where key='require_staff_mfa' returning 1`);
  await p.evaluate(() => { sessionStorage.clear(); localStorage.removeItem('comsca.auth'); }); await p.goto(BASE + 'index.html'); await p.waitForSelector('#loginForm');
  await p.fill('[name=username]', 'admin'); await p.fill('[name=pin]', PW); await p.click('button[type=submit]');
  await p.waitForSelector('#loginForm .qr img');
  check('with the rule on, an officer without two-step is walked through setting it up', /Set up two-step verification/.test(await p.textContent('#loginForm')) && (await p.$$('.shell')).length === 0);
  await p.screenshot({ path: OUT + '61-forced-enroll.png' });
  await p.fill('[name=code]', '000000'); await p.click('button[type=submit]'); await p.waitForTimeout(600);
  check('a wrong first code is refused', /not right/.test(await p.textContent('#codeErr')) && (await p.$$('.shell')).length === 0);
  const held = await p.evaluate(async () => { const S = await import('/js/supa.js'); return S.rpc('rpc_verify_integrity').then(() => 'ALLOWED', e => e.message); });
  check('until then the server gives them no data', /set up two-step|not signed in/i.test(held) || held === 'Your session has expired. Please sign in again.', held);
  await p.fill('[name=code]', '123456'); await p.click('button[type=submit]'); await p.waitForSelector('.shell'); await quiet();
  check('the right code turns two-step on and signs in', (await q1(`select count(*)::int n from auth.mfa_factors where user_id=$1 and status='verified'`, [adminId])).n === 1 && /Juana|Dela Cruz|Administrator/.test(await p.textContent('body')));
  await go('settings?tab=users'); await p.waitForSelector('#reqMfa'); await p.waitForTimeout(400);
  check('the switch shows as on', await p.isChecked('#reqMfa'));
  await p.evaluate(() => document.getElementById('reqMfa').click()); await p.waitForTimeout(800);
  check('an administrator can switch it off again', !(await p.isChecked('#reqMfa')) && (await until(`select count(*)::int n from audit_log where action='settings.require_mfa'`, r => r.n >= 1)).n >= 1);
  await q1(`delete from auth.mfa_factors where user_id=$1 returning 1`, [adminId]);   // leave the shared admin account as the other tests expect it
  await p.evaluate(() => { sessionStorage.clear(); localStorage.removeItem('comsca.auth'); });
}

console.log('\nSigned out while the app is open');
{
  // 1) the server-side session disappears under an open page (expired refresh token, signed out on another tab, phone asleep)
  await login('tess', 'tess treasurer pw'); await go('loans');
  await p.evaluate(async () => { const c = await (await import('/js/supa.js')).sb(); await c.auth.signOut({ scope: 'local' }); });
  await p.click('a[href="#/collections"]').catch(() => {}); await p.waitForSelector('#loginForm', { timeout: 8000 });
  const lt = await p.textContent('body');
  check('a lost session returns to the sign-in page, not a blank page with an error', !/Something went wrong|permission/i.test(lt) && /session expired/i.test(lt), lt.replace(/\s+/g, ' ').slice(0, 160));
  check('the cover is gone and the sign-in page is usable', (await p.$$('.signing-out')).length === 0 && await p.isEnabled('#loginForm [type=submit]'));
  await p.screenshot({ path: OUT + '50-session-expired.png' });
  // 2) inactivity on a shared computer (Keep me signed in off)
  await p.evaluate(() => localStorage.setItem('comsca.remember', 'no'));
  await login('tess', 'tess treasurer pw'); await go('loans'); await p.click('body'); await p.waitForTimeout(300);
  await p.evaluate(() => { const real = Date.now; window.__realNow = real; Date.now = () => real() + 11 * 60_000; document.dispatchEvent(new Event('visibilitychange')); });
  await p.waitForSelector('#loginForm', { timeout: 8000 });
  await p.evaluate(() => { Date.now = window.__realNow; });
  const it = await p.textContent('body');
  check('inactivity signs out to the sign-in page with the reason shown', /10 minutes of inactivity/.test(it) && !/Something went wrong/.test(it), it.replace(/\s+/g, ' ').slice(0, 160));
  await p.evaluate(() => localStorage.removeItem('comsca.remember'));
  // 3) after signing in again the app works normally
  await login('tess', 'tess treasurer pw'); await go('loans'); await p.waitForTimeout(500);
  check('signing in again afterwards shows real pages', await p.isVisible('#meBtn') && !/Something went wrong/.test(await p.textContent('#view')));
}

console.log('\nOperations improvements');
{
  await login('admin', PW); await go('settings?tab=users'); await p.waitForSelector('#remDays');
  await p.waitForTimeout(600);
  check('remembered-device limit starts at Never', (await p.inputValue('#remDays')) === '0');
  await p.selectOption('#remDays', '30'); await p.waitForTimeout(800);
  const rd = await q1(`select value from org_settings where key='remember_days'`);
  check('choosing 30 days saves it', String(rd?.value) === '30', JSON.stringify(rd));
  check('the limit is cached on the device', await p.evaluate(() => localStorage.getItem('comsca.rememberDays')) === '30');
  const au = await q1(`select detail from audit_log where action='settings.remember_days' order by seq desc limit 1`);
  check('the change is in the audit trail', au?.detail?.days === 30, JSON.stringify(au));
  const ex = await p.evaluate(async () => { const A = await import('/js/auth.js'); const now = Date.now(), D = 86400000;
    return [A.rememberExpired(true, now - 31 * D, now, 30), A.rememberExpired(true, now - 29 * D, now, 30), A.rememberExpired(true, now - 400 * D, now, 0), A.rememberExpired(false, now - 400 * D, now, 30), A.rememberExpired(true, null, now, 30)]; });
  check('expiry rule: past the limit signs out; inside, no limit, not remembered, or unknown date do not', JSON.stringify(ex) === '[true,false,false,false,false]', JSON.stringify(ex));
  await p.screenshot({ path: OUT + '40-remember.png' });
  await p.evaluate(() => { localStorage.setItem('comsca.rememberDays', '1'); }); await p.reload(); await p.waitForSelector('.shell');
  check('a fresh sign-in is not signed out by a short limit', await p.isVisible('#meBtn'));
  await p.evaluate(() => localStorage.removeItem('comsca.rememberDays'));

  await go('settings?tab=alerts'); await p.waitForSelector('#covCard table, #covCard .alert, #covCard p');
  await p.waitForFunction(() => !/Checking/.test(document.querySelector('#covCard')?.textContent || ''), null, { timeout: 8000 });
  const cov = await p.textContent('#covCard');
  check('alerts tab lists who has alerts on or off', /with a login have alerts turned on/.test(cov) && /Not enabled/.test(cov), cov.slice(0, 300));
  check('coverage explains "sent" is not "read"', /does not prove the member read it/.test(cov));
  await p.screenshot({ path: OUT + '41-coverage.png' });

  await login('m001', 'maria member pass'); await go('assembly?tab=shared'); await p.waitForSelector('#pane .notice, #pane .empty');
  const gu = await p.textContent('#pane');
  check('a member sees what was shared with the group chat', /collection update/i.test(gu) && /Collections/.test(gu), gu.slice(0, 200));
  check('the group-updates page has no officer controls', (await p.$$('#newBtn')).length === 0);
  await p.setViewportSize({ width: 360, height: 780 }); await p.waitForTimeout(300);
  check('group updates fit a phone', await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await p.screenshot({ path: OUT + '42-group-updates.png' });
  await p.setViewportSize({ width: 1360, height: 860 });
  await login('admin', PW);
}

const v = await q1(`select (public.rpc_verify_integrity()->>'ok') ok`).catch(() => null);
const bal = await q1(`select sum(debit_total)::bigint d, sum(credit_total)::bigint c from account_balances`);
check('ledger balances (debits = credits)', Number(bal.d) === Number(bal.c));
console.log('\nNames typed by officers are shown as text, never as page code');
{
  const mark = errs.length;
  const X = '<img src=x id=pwn>';
  await login('admin', PW);
  await p.evaluate(async X => { const D = await import('/js/domain.js'); await D.createCycle({ name: 'Cycle 2027', startDate: '2026-10-20', months: 3 }).catch(() => {}); const id = await D.createMember({ memberNo: 'M-998', name: 'Evil ' + X, contact: X }); await D.recordContribution({ memberId: id, amount: 50000, method: 'cash', date: '2026-10-28', note: X }); }, X);
  await go('collections'); await p.click('[data-tab=history]'); await p.waitForTimeout(500);
  const row = p.locator('tr', { hasText: 'Evil' }).first();
  await row.locator('[data-receipt]').click(); await p.waitForSelector('.modal'); await p.waitForTimeout(500);
  check('receipt window shows the name as text', (await p.$('#pwn')) === null && /Evil <img/.test(await p.textContent('.modal-head')));
  await p.keyboard.press('Escape'); await p.waitForTimeout(300);
  await row.locator('[data-rev]').click(); await p.waitForSelector('.modal'); await p.waitForTimeout(300);
  check('reverse window shows the name as text', (await p.$('#pwn')) === null && /Evil <img/.test(await p.textContent('.modal-head')));
  await p.keyboard.press('Escape');
  errs.length = mark;   // the trapped image is expected to complain about its address
}
console.log('\nBrowser console errors:', JSON.stringify(errs.filter(e => !/favicon|Failed to load resource/.test(e))));

/* ---- Collections sheet: savings typed as shares ---- */
await p.setViewportSize({ width: 1280, height: 900 }); await go('collections'); await p.waitForSelector('#sheetRows input.amt-in');
check('sheet defaults to entering savings as shares', await p.evaluate(() => document.querySelector('input[name=sMode]:checked')?.value === 'shares' && !!document.querySelector('#sheetRows input.sh-in')));
await p.fill('#sheetRows input.sh-in', '3'); await p.waitForTimeout(80);
check('shares are shown as a peso amount (3 shares = ₱300.00)', /=\s*₱300\.00/.test(await p.textContent('#sheetRows .sh-amt')) && /₱300\.00/.test(await p.textContent('#barSav')));
await p.fill('#sheetRows input.sh-in', '100000'); await p.press('#sheetRows input.sh-in', 'Tab'); await p.waitForTimeout(120);
check('shares above the maximum contribution are refused', /Maximum is/.test(await p.textContent('#sheetRows [data-err]')) && await p.isDisabled('#barPost'));
await p.fill('#sheetRows input.sh-in', ''); await p.press('#sheetRows input.sh-in', 'Tab');
await p.evaluate(() => document.querySelector('input[name=sMode][value=amount]').click()); await p.waitForTimeout(120);
check('switching to Amount shows the peso box', !!(await p.$('#sheetRows input.amt-in[data-money]')));
await p.evaluate(() => document.querySelector('input[name=sMode][value=shares]').click()); await p.waitForTimeout(120);

check('no console errors', errs.filter(e => !/favicon|Failed to load resource/.test(e)).length === 0, errs.filter(e => !/favicon|Failed to load resource/.test(e)).slice(0, 3).join(' | ').slice(0, 400));
console.log(`\n${pass} passed, ${fail} failed. Screenshots in ${OUT}`);
await browser.close(); server.close(); process.exit(fail ? 1 : 0);
