#!/usr/bin/env bash
# Deletes an account and all its data, the only way to run `przetargi delete-user` on the host (ADR 0001 risk 37).
#   deploy/delete-user.sh <user id>    (the id is auth."user".id, the access token's `sub`)
# First a tombstone <PRZETARGI_S3_BACKUP>/deleted/<user id> (an empty object, kept outside every backup), then the
# deletion. deploy/restore.sh replays every tombstone after a restore, so a backup taken before the deletion never
# brings the account back. Tombstone first: a deletion that fails half-way is still replayed; running it again is safe.
set -euo pipefail
cd "$(dirname "$0")/.."
. deploy/env.sh

id=${1:?usage: deploy/delete-user.sh <user id>}
[[ $id =~ ^[A-Za-z0-9_-]+$ ]] || { echo "delete-user.sh: not a user id: '$id'" >&2; exit 2; }
dest=$(env_key PRZETARGI_S3_BACKUP)
: "${dest:?set PRZETARGI_S3_BACKUP (s3://<bucket>/backup) in .env}"

aws s3api put-object $(s3_args "${dest%/}/deleted/$id") > /dev/null
docker compose run --rm -T job przetargi delete-user "$id"
