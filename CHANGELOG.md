# Changelog

Each release has a version number and tells you **which migrations to run** and **which Edge Functions to redeploy**. Run only the migrations you have not run yet, in order. Take a backup first (`docs/BACKUP-AND-RESTORE.md`). The app shows its version in **Help**.

## 2.1.0 — 2026-12-11
Database: no change (still 0032). Edge Functions: no change.
- New: on the Collections sheet, savings can be entered as a **number of shares**; the peso amount (shares × share value) shows under the box and is what is posted. The most shares per member per meeting follows the maximum contribution. A Shares / Amount switch keeps the old peso entry. Social Fund stays in pesos.

## 2.0.0 — 2026-12-11
Database: run **0031**, **0032** (if you are on 0030). Edge Functions: no change.
- New: one `BRAND` block in `js/config.js` holds the school's names; `node scripts/apply-brand.mjs` updates the page title, link preview and install name.
- New: licence changed to source-available, all rights reserved. Other schools sign `docs/SCHOOL-AGREEMENT.md` first. See `LICENSE` and `THIRD-PARTY-NOTICES.md`.
- New: optional rule that administrators and treasurers must use two-step verification (0031).
- New: weekly encrypted off-site backup, shared backup reminder across devices (0032), daily keep-alive ping.
- New: privacy notice, Help page, statement guide, developer contact card, self-contained app (no outside fonts or scripts).
- Changed: Users & access has a three-dot menu per person and a compact phone layout; simpler sign-in window.
- Fixed: accessibility issues (checked automatically on every pull request).

## 1.0.1
Database: 0001–0030. Earlier work: ledger, savings, loans, Social Fund, Assembly, receipts, alerts, push notifications, security hardening.

## How to publish a release (developer)
1. Update `js/version.js` and add a section here (newest first) naming the migrations and functions.
2. Bump the cache (`node scripts/bump-cache.mjs`), open the pull request, merge.
3. Tag the merged commit: `git switch main`, `git pull`, `git tag -a v2.0.0 -m "CoMSCA 2.0.0"`, `git push origin v2.0.0`, then on GitHub **Releases → Draft a new release** from that tag and paste the section.
