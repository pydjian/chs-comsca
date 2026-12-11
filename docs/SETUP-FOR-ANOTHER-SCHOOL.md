# Setting up CoMSCA for another school

Each school gets **its own copy**: its own Supabase project (database) and its own GitHub Pages site. Records are never shared between schools. First sign the one-page agreement (`SCHOOL-AGREEMENT.md`).

1. **Copy the code** into the school's own GitHub repository. Once the agreement is signed, the developer sends an invitation; open the template repository on GitHub, press **Use this template → Create a new repository** (private is fine), and name it. Then delete the developer's workflows you don't need and set up the school's own secrets (step 8). Updates later: see `UPDATING.md`.
2. **Create a Supabase project** (free tier is fine). Run every file in `supabase/migrations/` in order in the SQL editor, then deploy the Edge Functions (`supabase functions deploy <name>`).
3. **Edit `js/config.js`** (the template still contains the original school's Supabase address — replace it, or the app will show the wrong school's sign-in page): `SUPABASE_URL`, `SUPABASE_ANON_KEY` (never the service-role key), and the `BRAND` block (school name, short name, association name, site address).
4. **Replace the logo files** in `icons/` (`logo-128.png`, `logo.png`, `logo-flat.png`, `icon-192.png`, `icon-512.png`, `icon-maskable-512.png`, `icon.svg`, `favicon*`, `apple-touch-icon.png`) with the school's own, keeping the same names and sizes. Keep `img/developer.jpg` (the support contact).
5. **Apply the branding to the static files:** `node scripts/apply-brand.mjs` (updates the page title, link preview and install name).
6. **Bump the cache version:** `node scripts/bump-cache.mjs`.
7. **Turn on GitHub Pages**, open the site and complete the **setup wizard** (association name, rules, first administrator).
8. **Add the school's own protections:** weekly backup workflow and keep-alive (see `BACKUP-AND-RESTORE.md`), branch protection, and the privacy notice reviewed by the school's data protection officer.
9. **Android app (optional):** each school needs its own package name, signing key and `assetlinks.json`. Installing the website as an app (PWA) is simpler.

Colours are not configurable. Do not edit old migrations; the school's name is set in the setup wizard.
