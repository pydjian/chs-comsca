# Backups and restore

The Supabase free plan keeps **no automatic backups**. CoMSCA protects you in two ways:

| | What | Who does it | How often |
|---|---|---|---|
| **Download** | Settings → Records & export → *Download backup* (a file you keep) | An administrator | At least monthly (the dashboard reminds after 30 days) |
| **Automatic encrypted copy** | `.github/workflows/backup.yml` dumps the whole database, encrypts it, and keeps it as a private download for 90 days | GitHub, on its own | Every Monday 03:41 (Philippine time) |

The automatic copy is encrypted with a **public key**. Only the person holding the matching **private key** can open it, so it is safe even though the repository is public. Treat the private key like the cash box key.

## One-time setup (about 15 minutes)

### 1. Make your key pair (on your own computer, once)
On Windows open **Git Bash** (it includes GPG). On Mac/Linux use a terminal.
```bash
gpg --quick-generate-key "CoMSCA Backup <you@example.com>" rsa3072 encr never
```
Choose a strong passphrase when asked. Then export the public key:
```bash
gpg --armor --export you@example.com > comsca-backup-public.asc
```
and the private key, for safe-keeping:
```bash
gpg --armor --export-secret-keys you@example.com > comsca-backup-PRIVATE.asc
```
Store `comsca-backup-PRIVATE.asc` **and the passphrase** in two separate safe places (for example a USB stick kept at school and another with a second administrator). **If you lose them, the backups cannot be opened by anyone.** Never put the private key in the repository.

### 2. Give GitHub the two secrets
In the repository: **Settings → Secrets and variables → Actions → New repository secret**.

| Name | Value |
|---|---|
| `BACKUP_PUBLIC_KEY` | the whole contents of `comsca-backup-public.asc` (including the BEGIN/END lines) |
| `SUPABASE_DB_URL` | the **Session pooler** connection string: Supabase → **Connect** → *Session pooler*, with `[YOUR-PASSWORD]` replaced by your database password |

Use the *Session pooler* string (not "Direct connection"): GitHub's servers cannot reach Supabase over IPv6. If you forgot the database password, reset it in Supabase → Project Settings → Database.

### 3. Try it
**Actions → Encrypted backup → Run workflow.** When it turns green, open the run and download the file under *Artifacts*. It ends in `.tar.gz.gpg`. A red run explains itself in its log (usually a wrong connection string).

### 4. Prove you can open it (do this once, today)
```bash
gpg --decrypt comsca-2026-12-14.tar.gz.gpg > backup.tar.gz     # asks for your passphrase
tar -xzf backup.tar.gz                                          # gives public.sql, auth.sql, README.txt
```
If you see those three files, the backup works. Delete them afterwards: they hold everyone's records.

## Restoring after a disaster
You need: the private key and passphrase, the backup file, and a **new, empty** Supabase project (Free plan is fine).

1. Decrypt and unpack as in step 4 above.
2. Get the new project's **Session pooler** connection string (Supabase → Connect) and, with `psql` installed, run:
   ```bash
   psql "NEW-CONNECTION-STRING" -f public.sql
   psql "NEW-CONNECTION-STRING" -f auth.sql
   ```
   `public.sql` rebuilds the tables, rules, functions and every record; `auth.sql` restores the sign-in accounts (passwords stay encrypted). Messages about objects that "already exist" are normal.
3. Set up the project the way README.md steps 1, 3 and 5–7 describe: sign-in settings, the Edge Functions (`supabase functions deploy admin-users` and `push-notify`), and the new Project URL and key in `js/config.js`.
4. Sign in as an administrator and run **Audit → Verify integrity**. A pass confirms the restored books match the original, entry by entry.

Practise this once on a scratch project before you ever need it. A backup that has never been restored is only a hope.

## What is not in the backup
* Code and settings in this repository (they are already safe in GitHub).
* Edge Function secrets (VAPID keys, `PUSH_SECRET`): keep a copy in your password manager.
* Phone-alert subscriptions are in the backup but members may need to turn alerts on again on a new project.
