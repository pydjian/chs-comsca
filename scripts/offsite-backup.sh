#!/usr/bin/env bash
# Makes an encrypted copy of the CoMSCA database for safe-keeping outside Supabase.
# Run by .github/workflows/backup.yml every week. Needs two secrets:
#   SUPABASE_DB_URL     the "Session pooler" connection string (Supabase → Connect), with the password filled in
#   BACKUP_PUBLIC_KEY   an ASCII-armoured GPG PUBLIC key; only its owner can open the backups
# Output: backup/comsca-YYYY-MM-DD.tar.gz.gpg  (never plain text on disk afterwards)
set -euo pipefail

: "${SUPABASE_DB_URL:?Secret SUPABASE_DB_URL is missing (Repository Settings → Secrets and variables → Actions).}"
: "${BACKUP_PUBLIC_KEY:?Secret BACKUP_PUBLIC_KEY is missing. See docs/BACKUP-AND-RESTORE.md.}"
PG_IMAGE="${PG_IMAGE:-postgres:17}"
STAMP="$(TZ=Asia/Manila date +%F)"
WORK="$(mktemp -d)"; OUT="${OUT_DIR:-backup}"; mkdir -p "$OUT"
cleanup() { rm -rf "$WORK"; }; trap cleanup EXIT

echo "Dumping the public schema (tables, functions, policies and all records)…"
docker run --rm -i "$PG_IMAGE" pg_dump "$SUPABASE_DB_URL" --schema=public --no-owner > "$WORK/public.sql"
echo "Dumping sign-in accounts (encrypted password hashes, never plain passwords)…"
docker run --rm -i "$PG_IMAGE" pg_dump "$SUPABASE_DB_URL" --data-only --no-owner --table=auth.users --table=auth.identities > "$WORK/auth.sql"

# A backup that is empty or truncated is worse than none: refuse it.
grep -q 'CREATE TABLE public.members' "$WORK/public.sql" || { echo "The dump has no members table; refusing to keep it."; exit 1; }
grep -q 'COPY auth.users' "$WORK/auth.sql" || { echo "The dump has no sign-in accounts; refusing to keep it."; exit 1; }
[ "$(wc -c < "$WORK/public.sql")" -gt 20000 ] || { echo "The dump is suspiciously small; refusing to keep it."; exit 1; }

printf 'CoMSCA backup %s (Asia/Manila)\nrestore: see docs/BACKUP-AND-RESTORE.md\n' "$STAMP" > "$WORK/README.txt"
tar -C "$WORK" -czf "$WORK/backup.tar.gz" public.sql auth.sql README.txt

export GNUPGHOME="$WORK/gnupg"; mkdir -m 700 "$GNUPGHOME"
printf '%s\n' "$BACKUP_PUBLIC_KEY" | gpg --batch --quiet --import
FPR="$(gpg --batch --with-colons --list-keys | awk -F: '/^fpr:/ {print $10; exit}')"
[ -n "$FPR" ] || { echo "BACKUP_PUBLIC_KEY is not a valid GPG public key."; exit 1; }
gpg --batch --yes --quiet --trust-model always --recipient "$FPR" --output "$OUT/comsca-$STAMP.tar.gz.gpg" --encrypt "$WORK/backup.tar.gz"
echo "Encrypted backup written: $OUT/comsca-$STAMP.tar.gz.gpg ($(wc -c < "$OUT/comsca-$STAMP.tar.gz.gpg") bytes)"

# Tell the app a backup exists, so its reminder stays quiet. Failure here must not lose the backup.
docker run --rm "$PG_IMAGE" psql "$SUPABASE_DB_URL" -qtc \
  "update public.org_settings set value = to_jsonb(to_char(now() at time zone 'utc','YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')), updated_at = now() where key = 'last_backup_at'" \
  || echo "Could not update the in-app backup date (the backup itself is fine)."
