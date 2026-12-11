# Updating a school's copy

1. Read `CHANGELOG.md` from the version you have (see **Help** in the app) up to the newest.
2. **Back up first** (`BACKUP-AND-RESTORE.md`).
3. In the Supabase **SQL Editor**, run only the migration files listed that you have not run yet, in order.
4. If the changelog lists Edge Functions: `supabase functions deploy <name>`.
5. Bring the new code into the school's repository (merge the developer's release; keep your own `js/config.js`, the logos in `icons/`, and re-run `node scripts/apply-brand.mjs`).
6. Raise the cache number (`node scripts/bump-cache.mjs`) if you changed any app file, merge, and restart the app.

Never skip a migration. Support is optional: see the contact card in **Help**.
