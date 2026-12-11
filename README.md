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

## Set-up (about 30 minutes)

### 1. Create the Supabase project
1. Sign up at supabase.com → **New project** (choose a region near the Philippines, e.g. Singapore). Save the database password.
2. **Authentication → Sign In / Providers → Email**: keep *Enable email provider* on; turn **Confirm email OFF** (usernames are not real emails).
3. Set the **minimum password length to 10** (same page, or Authentication → Policies).
4. **Authentication → Multi-Factor**: keep TOTP enabled (it is by default).

### 2. Create the database
Open **SQL Editor** and run every file in `supabase/migrations/`, **one at a time, in numeric order** (`0001` … `0032`). Each file is safe to read first; the first line says what it does.

| Files | What they add |
|---|---|
| 0001–0005 | Tables, double-entry ledger, audit chain, savings, loans, cycles, row-level security, reversals, expenses |
| 0006–0013 | Flat-rate interest, interest methods, password audit, borrowing limit, cycle editing, Social Fund, early payoff |
| 0014–0015 | Two-step verification gate; Assembly (announcements, minutes, secret ballots) |
| 0016–0021 | Transparency alerts, push to closed apps, emergency loan, payment reminders, loan extension |
| 0022–0028 | Officer signatures on large loans, member clean-up and merge, group-chat updates, remembered devices, receipts |
| 0029–0030 | Security hardening (push endpoint allow-list, audit-log limits) |
| 0031 | Optional rule: administrators and treasurers must use two-step verification |
| 0032 | Remembers the last backup in the database so every device shows the same reminder |

When you update an existing installation, run only the files you have not run yet. `CHANGELOG.md` says which ones each release needs; `docs/UPDATING.md` has the steps.

### 3. Deploy the Edge Functions
Install the [Supabase CLI](https://supabase.com/docs/guides/cli), then:
```bash
supabase login
supabase link --project-ref YOUR-PROJECT-REF
supabase functions deploy admin-users        # creates logins and resets passwords; holds the service-role key
supabase functions deploy push-notify        # optional: phone alerts when the app is closed (see "Push" below)
```
Optional: `supabase secrets set USERNAME_DOMAIN=comsca.app` (keep it identical to `USERNAME_DOMAIN` in `js/config.js`).

### 4. Choose a one-time setup code
In the SQL Editor run (pick your own long random phrase):
```sql
insert into app_setup(code) values ('your-long-random-phrase');
```
Whoever knows this code and opens the site first becomes the administrator. It is deleted automatically after use.

### 5. Connect the front end
Edit `js/config.js`: paste your **Project URL** and the **anon / publishable key** (Project Settings → API). The anon key is meant to be public.
**The service-role key must never go in this repository.**

### 6. Publish on GitHub Pages
Push the folder to a GitHub repository → **Settings → Pages → Deploy from branch → `main` / root**. Open the site address.
The app is self-contained: it loads no scripts or fonts from other websites, so it keeps working if a third-party service is down.

### 7. First run
Open the site, enter the setup code and create the administrator. Then, **immediately**:
1. **Authentication → Sign In / Providers → turn "Allow new users to sign up" OFF** (every later login is created by an administrator).
2. **Settings → Users & access**: add a **second administrator** (policy changes need two) and the treasurer and auditor.
3. Turn on **two-step verification** for your own account (Account menu), then, in Settings → Users & access, switch on **Required two-step verification** for administrators and treasurers.
4. **Authentication → Rate limits**: check that sign-in attempts are limited (the default is fine).
5. **Backups.** The free plan has no automatic backups, so set up the weekly **encrypted off-site copy** (`docs/BACKUP-AND-RESTORE.md`, about 15 minutes) and also download one from **Settings → Records & export** now and then. The dashboard reminds administrators after 30 days without a backup. Practise a restore once.

### 8. Keep a free project awake
Free Supabase projects pause after a week of no use. `.github/workflows/keepalive.yml` pings the database once a day. After you push, open the repository's **Actions** tab, choose *Keep Supabase awake* and click **Run workflow** once to confirm it works.

## Install on phones
* **Android (Chrome):** menu ⋮ → *Install app*. For a store-style app file, see the separate Android project (a Trusted Web Activity). It must be signed with your own key, the published `assetlinks.json` must list that key's fingerprint, and Google Play currently requires apps to target Android 16 (API 36) from 31 August 2026.
* **iPhone (Safari):** Share → *Add to Home Screen*.
* **Computer (Chrome/Edge):** the install icon in the address bar, or *Install app* in the side menu.

## Using the app
* **Treasurer:** Collections (meeting sheet, entries, expenses, history with **Reverse**), Loans (approve → release → repay), Members.
* **Administrator:** everything above, plus Settings: policy proposals, cycles and share-out, users, security.
* **Auditor:** read-only Reports and Audit, with a one-click integrity check.
* **Member:** My Account: balances, statement, repayment schedule, loan requests.
* **Everyone:** the Account menu has **Help & contact** and the **Privacy notice**; the sign-in screen links to both.

Also included: statements with a verification code, bulk CSV import and payroll export (Collections), risk and collection reports, a printable year-end report, loan application forms, acknowledgement receipts you can verify, the Social Fund, emergency loans (one per member per cycle, up to the limit in Settings → Policy), early payoff, loan extensions, payment reminders, transparency alerts, and Assembly (announcements, minutes, secret-ballot votes).

Closing a cycle needs the end date reached and every loan settled. It posts closing entries, sets aside the share-out pool and splits it by each member's time-weighted savings balance. Payouts are then made from Settings → Cycles.

### Push to closed apps (migrations 0017, 0029)
Generate keys with `npx web-push generate-vapid-keys`, then `supabase secrets set VAPID_PUBLIC_KEY=… VAPID_PRIVATE_KEY=… VAPID_SUBJECT=mailto:you@example.com PUSH_SECRET=<long random text>` and `supabase functions deploy push-notify`. Settings → Alerts shows the remaining steps.

## Privacy and security
* The in-app **Privacy notice** (Data Privacy Act of 2012) and **Help** pages carry the developer's contact details; edit `js/about.js` if the people responsible change.
* `SECURITY-AUDIT.md` records the security review and what was fixed. `UI-UX-AUDIT.md` records the interface review.
* Never put the service-role key in this repository. Restrict who has staff accounts and keep downloaded backups and exports secure.

## Testing
```bash
cd supabase && npm install
node tests/run.mjs   # database tests: money rules, row-level security, immutability, tamper detection (Postgres via PGlite)
node tests/e2e.mjs   # drives the real interface in Chromium against the same migrations (needs Playwright; about 10 minutes)
```

## Maintenance notes
* The service worker (`sw.js`) caches the app. **Raise the cache number every time you publish** (`node scripts/bump-cache.mjs`; the pull-request checks fail if you forget), and add new files to its list; the app shows "A new version is ready" and its build number in Help.
* Third-party code lives in `vendor/` (Supabase client) and `fonts/` (Inter, Lora) so nothing loads from the internet at run time. To update the client, rebuild `vendor/supabase-js.esm.js` as described in `vendor/README.txt`.
* Reversals are blocked once a cycle is closed. A payment can only be reversed if it is the latest on that loan. The app needs an internet connection to save anything.

## Contributing
See `CONTRIBUTING.md`: branch → pull request → green checks → merge. `.github/workflows/test.yml` runs the database tests and the browser tests for you.

## Licence
Source-available, all rights reserved. © 2026 Wilfred John C. Ortinero. See `LICENSE`.
Other schools or organisations need written permission first: sign the one-page `docs/SCHOOL-AGREEMENT.md` (software provided as-is; the developer is the optional support contact). Third-party parts keep their own licences: `THIRD-PARTY-NOTICES.md`.

## Setting up for another school
See `docs/SETUP-FOR-ANOTHER-SCHOOL.md`. In short: one separate copy per school (its own Supabase project and GitHub Pages site); the school's name and logo are set in the `BRAND` block of `js/config.js`, then `node scripts/apply-brand.mjs`.
