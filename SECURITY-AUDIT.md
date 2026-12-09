# CoMSCA security audit — 8 December 2026

Scope: the Postgres schema and `rpc_*` functions (migrations 0001–0028), the two Edge Functions (`admin-users`, `push-notify`), the browser app, the service worker and the sign-in/session handling. Method: reading the code, inspecting the database catalogue in a test database built from the real migrations, calling every function as a member and as a signed-out visitor, and driving the real UI in a browser with booby-trapped data.

## Fixed in this batch

| # | Finding | Risk | Fix |
|---|---------|------|-----|
| 1 | **Stored script injection.** The receipt window and the "Reverse this entry?" window printed the member's name into the page without escaping. Officers type member names, and other officers (including an administrator) open those windows, so a malicious name could run code in an administrator's session. Confirmed with a test name containing an `<img onerror>` tag. | High | Both places now escape the name (`js/receipt.js`, `js/views/collections.js`). A regression test opens both windows with a trapped name. More than 30 other pages and windows were then crawled as an officer and as a member with trapped data in names, contacts, notes, loan purposes, announcements, votes, Social Fund requests and expenses; nothing else ran. |
| 2 | **No Content-Security-Policy.** Nothing limited what a page could load or run, so any injection bug (like #1) had full reach, including the saved sign-in token. | Medium | Added a CSP: scripts only from the app itself and jsDelivr (for the Supabase library), connections only to Supabase, no plug-ins, no inline scripts. The inline theme script moved to `js/theme-init.js` and the one inline click handler was removed. |
| 3 | **Push endpoint accepted any https:// address.** The `push-notify` function sends a request to every stored endpoint, so a signed-in user could point the server at an address of their choosing (server-side request forgery, blind). | Medium | Migration `0029_push_endpoint_allowlist.sql`: only the real browser push services are accepted (Google/FCM, Mozilla, Apple, Windows). Existing odd rows are removed. Tests cover look-alike hosts and internal addresses. |

## Fixed in a follow-up (9 December 2026)

| Was recommendation | Change |
|---|---|
| 3. Administrators could reset another administrator's password | The `admin-users` function now refuses to reset another administrator's password or two-step verification (HTTP 403), and the Users table no longer shows those buttons for other administrators. An administrator can still change their own password (Account → Change password). If an administrator is truly locked out, the project owner resets it in the Supabase dashboard. |
| 6. Self-reported audit lines had no limit | Migration `0030_audit_log_limits.sql`: at most 5 "password changed" and 5 "two-step changed" lines per person per hour; extra calls are ignored quietly. |
| 7. Edge Functions echoed internal error text | `admin-users` and `push-notify` now return plain sentences for anything unexpected and log the detail on the server (Supabase → Edge Functions → Logs). Messages written for people (password too short, username taken, and so on) still come through. |

## Recommendation 1 implemented (9 December 2026, optional switch)

Migration `0031_require_staff_mfa.sql` adds **Settings → Users & access → Required two-step verification**. It is **off by default**, so deploying it locks nobody out. An administrator who has turned on two-step verification for their own account can switch it on. From then on an administrator or treasurer without it is walked through setting it up at sign-in, and the database refuses them any data until they have. An existing session is held at the same gate. If everyone is somehow locked out, run in the Supabase SQL editor: `update org_settings set value = 'false' where key = 'require_staff_mfa';`

## Checked and found sound

- Every table has row-level security on. Browsers can read only what their role allows and cannot write to any table directly; every change goes through an `rpc_*` function.
- All `SECURITY DEFINER` functions have a fixed `search_path`.
- Signed-out visitors can run only `rpc_is_setup` (yes/no: is the app set up), `mfa_satisfied` and two harmless helpers. Every later migration revokes execute from `public` and `anon`, so a new function is not exposed by accident.
- Every `rpc_*` function was called as a member and as a signed-out visitor with dummy arguments: none of the officer functions ran. Members can open only their own loans, schedules, extension requests and receipts.
- Setup code: one use, consumed on success, refused afterwards.
- Two-step verification (when switched on) gates every role helper, so a password alone cannot reach that account's data or the `admin-users` function.
- The service-role key exists only inside Supabase; the anon key in `js/config.js` is the public one and is safe there.
- `push-notify` requires a secret header and compares it in constant time.
- Ledger and audit log are hash-chained; no one can edit or delete them through the app.

## Recommendations (not changed — your decision)

1. **Make two-step verification mandatory for administrators and treasurers.** Today it is optional: a staff account without it is protected by its password alone, and that account can post money. This is the biggest remaining risk. It needs a forced "set up two-step verification" screen at next sign-in so nobody is locked out.
2. **Host the Supabase library yourself.** `js/supa.js` loads it from jsDelivr at run time with no integrity check. If that CDN were ever compromised, the attacker's script would see every sign-in. Bundling version 2.45.4 into the repository removes that dependency (and the CSP can then drop jsDelivr).
3. **Transparency alerts** (Settings) show every member the names and amounts of other members' contributions, repayments and loans. This is a deliberate opt-in; make sure members have been told.
4. **Supabase dashboard settings to confirm:** rate limits on sign-in, minimum password length (the app asks for 10). The sign-in rate limit of 30 requests per 5 minutes per IP is reasonable; note that a whole school behind one network shares one IP, so do not lower it much, leaked-password protection if your plan has it, and email sign-ups disabled so no one can register their own account.
