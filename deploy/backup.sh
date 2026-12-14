#!/usr/bin/env bash
# Nightly backup of the user data (ADR 0001 § 9, I4): schemas `app`, `auth` and `doc` (paid document extractions, ADR 0002) only; the index (`bzp`) is rebuilt from
# the raw store. pg_dump runs in the db container (the server's own client version). age encrypts on the host to a
# public key, so neither the host nor S3 holds anything that decrypts a backup; the identity stays with the owner
# (deploy/README.md, Kopie zapasowe).
#   deploy/backup.sh         one backup, as a new version of the one object <PRZETARGI_S3_BACKUP>/przetargi.dump.age
#   deploy/backup.sh check   fails unless that object is younger than 26 h (deploy/daily.sh runs it every day)
# Retention is the versioned bucket's lifecycle rule: older versions expire 30 days after a newer one replaced them,
# and the current version never expires, so a backup that stops working never empties the bucket (deploy/README.md).
set -euo pipefail
cd "$(dirname "$0")/.."
. deploy/env.sh

MAX_AGE_H=26  # the 03:15 backup, checked by the 06:30 daily job: one missed night fails the check
dest=$(env_key PRZETARGI_S3_BACKUP)
: "${dest:?set PRZETARGI_S3_BACKUP (s3://<bucket>/backup) in .env}"
obj="${dest%/}/przetargi.dump.age"

if [ "${1:-}" = check ]; then
  # no object, no credentials, no network: head-object fails, and so does the check
  modified=$(aws s3api head-object $(s3_args "$obj") --query LastModified --output text)
  python3 - "$modified" "$MAX_AGE_H" "$obj" <<'PY'
import datetime as dt, sys
age = dt.datetime.now(dt.timezone.utc) - dt.datetime.fromisoformat(sys.argv[1])
hours = age.total_seconds() / 3600
if hours > float(sys.argv[2]):
    sys.exit(f"backup check: FAIL, the newest backup {sys.argv[3]} is {hours:.1f} h old (limit {sys.argv[2]} h)")
print(f"backup check: ok, the newest backup is {hours:.1f} h old")
PY
  exit
fi

recipient=$(env_key PRZETARGI_BACKUP_RECIPIENT)
: "${recipient:?set PRZETARGI_BACKUP_RECIPIENT (the age public key, age1…) in .env}"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# one snapshot of the three schemas; pipefail stops a failed or partial dump before anything is uploaded
docker compose exec -T db pg_dump -U przetargi -d przetargi -Fc -n app -n auth -n doc | age -r "$recipient" -o "$tmp/dump.age"
aws s3 cp --only-show-errors "$tmp/dump.age" "$obj"
echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) backup: $obj ($(wc -c < "$tmp/dump.age" | tr -d ' ') bytes)"
