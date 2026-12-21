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
  modified=$(aws s3api head-object $(s3_args "$obj") --query LastModified --output text)  # 2026-12-18T03:15:02+00:00
  # GNU date on the host; BSD date (a macOS test run) reads the UTC seconds part
  then=$(date -u -d "$modified" +%s 2>/dev/null || date -u -j -f %Y-%m-%dT%H:%M:%S "${modified:0:19}" +%s) ||
    { echo "backup check: FAIL, cannot read the backup's time '$modified'" >&2; exit 1; }
  hours=$(awk -v s=$(( $(date -u +%s) - then )) 'BEGIN { printf "%.1f", s / 3600 }')
  if awk -v h="$hours" -v max="$MAX_AGE_H" 'BEGIN { exit !(h > max) }'; then
    echo "backup check: FAIL, the newest backup $obj is $hours h old (limit $MAX_AGE_H h)" >&2
    exit 1
  fi
  echo "backup check: ok, the newest backup is $hours h old"
  exit
fi

recipient=$(env_key PRZETARGI_BACKUP_RECIPIENT)
: "${recipient:?set PRZETARGI_BACKUP_RECIPIENT (the age public key, age1…) in .env}"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# the merges out of the database first, so a restore of any backup merges them again (ADR 0008 § 5)
deploy/tombstones.sh
# one snapshot of the three schemas; pipefail stops a failed or partial dump before anything is uploaded
docker compose exec -T db pg_dump -U przetargi -d przetargi -Fc -n app -n auth -n doc | age -r "$recipient" -o "$tmp/dump.age"
aws s3 cp --only-show-errors "$tmp/dump.age" "$obj"
echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) backup: $obj ($(wc -c < "$tmp/dump.age" | tr -d ' ') bytes)"
