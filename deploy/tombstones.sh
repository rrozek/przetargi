#!/usr/bin/env bash
# Copies every merge (ADR 0008 § 5: an account merged into another, app.deleted_user.merged_into) out of the database
# to <PRZETARGI_S3_BACKUP>/merged/<when>/<merged id>/<id it went into> (empty objects, outside every backup), so that
# deploy/restore.sh merges it again after restoring a backup taken before it. The auth service, which merges, cannot
# reach S3; this runs on the host before every backup (deploy/backup.sh) and before a restore. Idempotent.
#   deploy/tombstones.sh
set -euo pipefail
cd "$(dirname "$0")/.."
. deploy/env.sh

dest=$(env_key PRZETARGI_S3_BACKUP)
: "${dest:?set PRZETARGI_S3_BACKUP (s3://<bucket>/backup) in .env}"
# a failed query stops the script here (set -e): read inside `< <(…)` would see an empty list and report 0 merges
merges=$(docker compose run --rm -T job przetargi merges)
n=0
while read -r at merged into; do
  [ -n "${at:-}" ] || continue
  for id in "$merged" "$into"; do
    [[ $id =~ ^[A-Za-z0-9_-]+$ ]] || { echo "tombstones.sh: not a user id: '$id'" >&2; exit 2; }
  done
  aws s3api put-object $(s3_args "${dest%/}/merged/$at/$merged/$into") > /dev/null
  n=$((n + 1))
done <<< "$merges"
echo "tombstones: $n merge(s) in ${dest%/}/merged/"
