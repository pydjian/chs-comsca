# How to change CoMSCA safely

CoMSCA handles real savings and loans, so changes go through a short routine. It takes five minutes more than editing `main` directly and prevents most mistakes.

## The routine (for every change)
1. **Start a branch** from an up-to-date `main`:
   ```bash
   git switch main && git pull
   git switch -c short-name-of-change        # e.g. fix-receipt-print, add-sms-reminder
   ```
2. **Make the change.** If you touched anything in `css/`, `js/`, `fonts/`, `img/`, `icons/`, `vendor/`, `index.html` or `manifest.webmanifest`, raise the cache number so phones update:
   ```bash
   node scripts/bump-cache.mjs
   ```
3. **Run the checks** on your computer (optional but quick): `cd supabase && npm ci && node tests/run.mjs`.
4. **Commit and push the branch**, then open a **Pull Request** on GitHub into `main`. Fill in the checklist.
5. **Wait for the green ticks** (Tests workflow: database rules, cache name, interface in a real browser).
6. **Database changes first.** If the PR adds a file to `supabase/migrations/`, run it in the Supabase SQL editor *before* merging (the app code expects the new tables/functions).
7. **Merge** (use *Squash and merge* so `main` stays readable). GitHub Pages publishes within a minute or two.
8. **Edge Functions changed?** Run `supabase functions deploy admin-users` (or `push-notify`).
9. **Open the live site on your phone** and check the change; reopen the app once so it picks up the update.

## Protect `main` (one-time, 2 minutes)
GitHub → **Settings → Branches → Add branch ruleset** (or *Add classic rule*) for `main`:
* Require a pull request before merging
* Require status checks to pass: **Database rules**, **Cache name raised**, **Interface in a real browser**
* Block force pushes

With only one developer you can still merge your own PRs; the rule just guarantees nobody (including tired you) skips the checks.

## Rules that must never be broken
* Money entries are never edited or deleted; mistakes get a correcting entry (the database enforces this).
* Never commit the Supabase **service-role key**, a database password, a backup file, or a private key. `.gitignore` blocks the usual files, but check `git status` before committing.
* Every migration is a **new, numbered** file. Never edit one that has already been run.
* The app loads nothing from other websites. New libraries go in `vendor/`, new fonts in `fonts/`.

## Releases and rollback
* A release is just the merge. To undo a bad one: on GitHub open the merged PR → **Revert**, merge that, and raise the cache number again (the revert PR will remind you).
* Migrations are not undone by a revert. Write a new migration that fixes forward.

## Who to ask
Wilfred John C. Ortinero (developer), pydjian@gmail.com.
