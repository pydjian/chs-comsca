# CoMSCA · Cabalinadan High School — online edition

A web app for a school savings-and-credit association. **Front end:** static HTML/JS hosted free on GitHub Pages.
**Back end:** Supabase (Postgres + Auth). Every financial rule lives in the database, so the browser cannot bypass it.

```
Browser (GitHub Pages) ──HTTPS──▶ Supabase
  index.html, js/, css/              ├─ Auth            (usernames → sign-in, passwords ≥ 10 chars)
  no secrets, no build step          ├─ Postgres        (tables are read-only to the browser; row-level security)
                                     ├─ rpc_* functions (the ONLY way to write: one transaction each)
                                     └─ Edge Function   admin-users (creates logins; holds the service-role key)
```

## What the database guarantees

| Rule | How it is enforced |
|---|---|
| Every peso is accounted for | Double-entry journal; a deferred trigger rejects any entry whose debits ≠ credits |
| Nothing is edited or deleted | Triggers forbid UPDATE/DELETE on journal, lines, audit log, repayments; other records cannot be deleted |
| Corrections are traceable | Savings entries, loan payments (latest first) and expenses are corrected with a mirror (compensating) entry linked to the original, with a reason; one reversal per entry. Reversed payments restore the loan balance and reopen a closed loan |
| Tamper-evident | SHA-256 hash chain over journal and audit log; `rpc_verify_integrity` re-computes everything and checks sub-ledgers against the general ledger |
| No double posting | Idempotency key on every contribution, withdrawal, loan request, repayment and expense |
| No lost centavos | Integer centavos; share-out uses largest-remainder so member shares add up to the pool exactly; overpayments are rejected, not absorbed |
| Can't spend money you don't have | Cash / digital balance checked before every payout, release and withdrawal |
| Rules can't be quietly changed | Policy is versioned, effective-dated, and needs a *different* administrator to approve; each loan freezes the rate/grace/penalty it was requested under |
| Two-person control | Loans **and expenses** at/above the threshold cannot be approved by the person who requested them; policy changes need a second administrator |
| Role access | Admin · Treasurer · Auditor · Member, checked inside every function and by row-level security (members see only their own rows) |
| Full audit trail | Every action writes an audit record in the same transaction as the change |

Business dates use the Philippine calendar (Asia/Manila) regardless of the device's timezone.

## Set-up (about 20 minutes)

### 1. Create the Supabase project
1. Sign up at supabase.com → **New project** (choose a region near the Philippines, e.g. Singapore). Save the database password.
2. **Authentication → Sign In / Providers → Email**: keep *Enable email provider* on; turn **Confirm email OFF** (usernames are not real emails).
3. **Authentication → Policies** (or *Sign In / Providers → Email*): set **minimum password length to 10**.

### 2. Create the database
Open **SQL Editor** and run these files from `supabase/migrations/` **in order**, one at a time: `0001_schema.sql`, `0002_core.sql`, `0003_money.sql`, `0004_reports_rls.sql`, `0005_reversals_expenses.sql`.

### 3. Deploy the user-management function
Install the [Supabase CLI](https://supabase.com/docs/guides/cli), then:
```bash
supabase login
supabase link --project-ref szotpwvnrpocokebfwpw
supabase functions deploy admin-users
```
(Optional) `supabase secrets set USERNAME_DOMAIN=comsca.app` — keep it identical to `USERNAME_DOMAIN` in `js/config.js`.

### 4. Choose a one-time setup code
In the SQL Editor run (pick your own long random phrase):
```sql
insert into app_setup(code) values ('chs-comsca-2027');
```
Whoever knows this code, and opens the site first, becomes the administrator. It is deleted automatically after use.

### 5. Connect the front end
Edit `js/config.js`: paste **Project URL** and the **anon / publishable key** (Project Settings → API). The anon key is meant to be public; the
**service-role key must never go in this repo**.

### 6. Publish on GitHub Pages
Push this folder to a GitHub repository → **Settings → Pages → Deploy from branch → `main` / root**. Open the site address.

### 7. First run
Open the site → the setup wizard appears → enter the setup code → create the administrator.
Then, **immediately**:
1. **Authentication → Sign In / Providers → turn "Allow new users to sign up" OFF** (all later logins are created by the admin).
2. Settings → Users → add a **second administrator** (policy changes need two) and the treasurer / auditor.
3. Supabase → Database → **Backups**: confirm daily backups (paid plans) or schedule your own `pg_dump`. Keep an off-site copy.

## Using the app
* **Treasurer** — Collections (meeting sheet, single entry, **expenses**, history with **Reverse**), Loans (approve → release → repay, **reverse the latest payment**), Members.
* **Administrator** — everything above, plus Settings: policy proposals, cycles & share-out, users.
* **Auditor** — read-only: Reports and Audit (with a one-click integrity check).
* **Member** — My Account: balances, statement, repayment schedule, and **Request a loan**.

Closing a cycle requires: the end date reached and every loan settled. It posts closing entries, sets aside the share-out pool,
and splits it by each member's time-weighted savings balance. Payouts are then made from Settings → Cycles.

## Testing
```bash
cd supabase && npm install
npm test            # 29 database tests: money rules, RLS, immutability, tamper detection (Postgres via PGlite)
node tests/e2e.mjs  # 32 checks; drives the real UI in Chromium against the same migrations (needs Playwright)
```

## Privacy (Data Privacy Act of 2012)
The database holds members' names, contact details and financial records. Collect only what you need, tell members why, restrict who has
staff accounts, use strong passwords, and keep downloaded exports secure. Supabase processes data on your behalf; choose the project region deliberately.

## Known limits
* Reversals are blocked once a cycle is closed (its books are final); correct later periods in the new cycle.
* A payment can only be reversed if it is the most recent one on that loan.
* The app needs an internet connection (that is the point of the online edition).

## Notifications, statements and bulk import

- **Bell (top bar):** a list of what needs you. Staff see the same queue as the dashboard; members see their own loan and dividend reminders. "Device alerts" shows a notice for urgent items while the app is open or installed. Phone-locked or app-closed push is **not** included: it needs a server component (a Supabase Edge Function on a schedule plus Web Push keys).
- **Statements:** Members → a member → Statement (and My Account → Statement → Full statement). Print or save as PDF. The verification code is a checksum of the figures; it matches only if the records are unchanged.
- **Collections → Import & export:** paste or upload a CSV (`member_no, amount, date, method, reference, social_fund`), review the preview, then post. The same tab downloads a payroll deduction list for any month.

## Backups

Settings → Records & export: **Download backup** writes a sealed JSON (manifest + SHA-256 checksum), **Check a backup file** proves a saved copy is complete and unaltered (offline, nothing uploaded), and four CSV exports open in Excel. Administrators get a bell reminder when this device has no backup in 30 days.

## Risk analytics, two-step verification, Assembly (migrations 0014 and 0015)

Run in the Supabase SQL editor, in order: `0014_mfa_gate.sql`, then `0015_assembly.sql`. Then redeploy the `admin-users` Edge Function (it gained a `reset_mfa` action).

- **Reports → Risk & collections:** ageing buckets, portfolio at risk (over 30 days), collection rate by month, and a watchlist. Read-only, computed from existing loans.
- **Two-step verification (authenticator app):** the shield button in the sidebar (or More menu on phones). Uses Supabase Auth TOTP (Authentication → Multi-Factor must have TOTP enabled; it is by default). Migration 0014 makes the *database* refuse a password-only session for any account that has a verified authenticator, so it cannot be bypassed from the browser. Lost phone: another administrator uses Settings → Users → **Reset 2-step**. If the only administrator is locked out: Supabase dashboard → Authentication → Users → the user → remove the factor (or `delete from auth.mfa_factors where user_id = '<id>';`).
- **Idle sign-out:** unchanged at 10 minutes, now also checked when a phone wakes or a tab returns (timers pause while a device sleeps).
- **Assembly:** announcements, meeting minutes (draft → final, final is locked) and secret-ballot votes (one ballot per active member, changeable until closed; results hidden until the vote closes; the audit log records that someone voted, never what).

## Loan application form

Members can print a loan application form from **Portal → Overview → Print application form** (uses the estimator's amount and term) or from a pending/approved loan card. Officers get it from **Members → member → Loan form** and from a loan's drawer. It is pre-filled with the member's details, savings, loan balance, maximum loanable and repayment estimate, with an applicant certification, a "For council use" section, and signature lines for the **Chairman, Record-keeper and Treasurer**. Signatory names are optional and remembered on that device only. Use **Print / save as PDF**.

## Transparency alerts (migration 0016)

Run `supabase/migrations/0016_transparency.sql` in the Supabase SQL editor (after 0015). Then, as an administrator, open **Settings → Transparency alerts** and switch it on. Every signed-in member then sees each posted contribution, loan payment and released loan (member name, amount, time) in the bell, and gets a device notice if they turned on **Device alerts** on that device. Members cannot read other people's records directly; they only get this narrow feed from `rpc_transparency_feed`. Reversed transactions, withdrawals and social-fund entries are not announced. Alerts arrive while the app is open or installed and running; waking a fully closed app needs a server-side push service, which this app does not have. Changing the switch is audited.

## Push to closed apps (migration 0017) and the year-end report

**Push.** Run `supabase/migrations/0017_push.sql` after 0016. Then set up the sender once (the same steps are in Settings → Transparency alerts → "How to set it up"): generate VAPID keys with `npx web-push generate-vapid-keys`; `supabase secrets set VAPID_PUBLIC_KEY=… VAPID_PRIVATE_KEY=… VAPID_SUBJECT=mailto:you@example.com PUSH_SECRET=<long random text>`; `supabase functions deploy push-notify --no-verify-jwt`; add a Supabase Cron job (every minute, type "Supabase Edge Function", `push-notify`, header `x-push-secret` = PUSH_SECRET); paste the public key in Settings. Members then turn on **Device alerts** once from the bell. The private key and the service-role key never reach the browser or the database. Test the queue logic with `node tests/push.mjs` (from `supabase/`).

**Year-end report.** Reports → **Year-end report** opens a printable annual report for the selected cycle (or the latest closed one): highlights, income and expenses, savings and loans, share-out with each member's dividend, Social Fund, a books-integrity statement, and signature lines for the Treasurer, Record-keeper and Chairman.

## Emergency loan (migration 0018)

Run `supabase/migrations/0018_emergency_loan.sql` after 0017. Every member may take **one emergency loan per cycle**, up to the **Emergency loan limit** set in **Settings → Policy** (default ₱30,000; enter 0 to switch it off). It may be more than the member's usual ×-savings limit but never more than the emergency limit. It is otherwise an ordinary loan (council approval, release, schedule, interest). A rejected request does not use up the privilege. Changing the limit goes through the normal two-administrator policy approval. Members tick "This is an emergency" when requesting; officers get the same option on **New loan request**; the printed application form shows Regular / Emergency.

Approving an emergency loan skips the "member's savings no longer cover this loan" check (migration `0019_emergency_approval.sql`, run after 0018). It is held to the emergency limit that applied when it was requested instead. Regular loans are checked as before.
