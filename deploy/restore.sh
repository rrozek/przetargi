#!/usr/bin/env bash
# Restores schemas `app`, `auth` and `doc` (ADR 0002) from a backup made by deploy/backup.sh (deploy/README.md, Kopie zapasowe).
#   deploy/restore.sh <s3://…/przetargi.dump.age | local file> <age identity file> [S3 version id]
#   deploy/restore.sh --replay     only the tombstone replay and the start (after a failed replay)
# Replaces those schemas as they are now (users, invites, profiles, feedback, sessions made since the backup are lost),
# then merges again every two accounts merged since, or deletes the merged one when that cannot be done (deploy/tombstones.sh,
# ADR 0008 § 5; the count and the ids are the last line), and deletes again every
# account deleted since (the tombstones deploy/delete-user.sh writes). The index (`bzp`) is
# not touched. The stack is stopped while the schemas are replaced, and started again after.
set -euo pipefail
cd "$(dirname "$0")/.."
. deploy/env.sh
usage="usage: deploy/restore.sh <s3://…/przetargi.dump.age | file> <age identity file> [S3 version id] | --replay"
dest=$(env_key PRZETARGI_S3_BACKUP)
: "${dest:?set PRZETARGI_S3_BACKUP (s3://<bucket>/backup) in .env: the tombstones are there}"

# where account $1 went when it was merged on later (`<when>/$1/<into>` among the keys $2), and on from there
# (deploy/README.md, Odtworzenie); nothing when it was not
follow() {
  local at=$1 next seen=" $1 "
  while next=$(sed -n "s|.*merged/[0-9]*/$at/||p" <<< "$2" | head -1) && [ -n "$next" ]; do
    case $seen in *" $next "*) break ;; esac  # never a loop: a merged account is tombstoned for good
    seen="$seen$next "
    at=$next
  done
  [ "$at" = "$1" ] || echo "$at"
}

replay() {  # the auth service must run: delete-user deletes the account through its internal listener
  docker compose --profile auth up -d --wait auth
  local ids gone merges out rc now
  # the accounts deleted since (deleted/): never named in the summary, as B or as where A went on (the privacy policy)
  ids=$(aws s3api list-objects-v2 $(s3_args "${dest%/}/deleted/" --prefix) --query 'Contents[].Key' --output text)
  gone=" $(tr '\t' '\n' <<< "$ids" | sed 's|.*/||' | tr '\n' ' ')"
  # merges first, oldest first (the keys start with the time): a merged account deleted later is then deleted too.
  # merge-replay merges again, or deletes the merged account when it cannot (`merge-replay: NOT REPLAYED …`):
  # it never comes back from the backup; those are summed up at the end (deploy/README.md, Odtworzenie)
  merges=$(aws s3api list-objects-v2 $(s3_args "${dest%/}/merged/" --prefix) --query 'Contents[].Key' --output text)
  merges=$(tr '\t' '\n' <<< "$merges" | sort)
  for key in $merges; do
    [ "$key" = None ] && continue
    IFS=/ read -r -a part <<< "${key#*merged/}"  # <when>/<merged>/<into>
    # a replay that fails after its NOT REPLAYED line (B's account deleted, its rows not): the line and the name still
    # reach the terminal and the summary, then the script stops
    rc=0
    out=$(docker compose run --rm -T job przetargi merge-replay "${part[1]}" "${part[2]}") || rc=$?
    [ -z "$out" ] || printf '%s\n' "$out"
    if grep -q '^merge-replay: NOT REPLAYED' <<< "$out" && [[ $gone != *" ${part[1]} "* ]]; then
      now=$(follow "${part[2]}" "$merges")
      [[ -z $now || $gone != *" $now "* ]] || now=""
      not_replayed="$not_replayed ${part[1]} (into ${part[2]}${now:+, now $now})"
    fi
    [ "$rc" = 0 ] || exit "$rc"
  done
  for key in $ids; do
    [ "$key" = None ] && continue  # no tombstone yet
    docker compose run --rm -T job przetargi delete-user "${key##*/}"
  done
  echo "restore: replayed $(wc -w <<< "${ids/None/}" | tr -d ' ') tombstone(s)"
}

# the tenders first, by themselves: a grants pair that cannot start (its terms, its address) never keeps them down
start_stack() {
  docker compose --profile auth up -d
  [ "$(stack_profiles)" = "--profile auth" ] || docker compose $(stack_profiles) up -d
}

phase=start
not_replayed=""  # the merged accounts deleted because their merge could not be done again (replay), ids only
on_exit() {
  local rc=$?
  rm -rf "${tmp:-}"
  [ "$rc" = 0 ] || case $phase in
    restore)  # pg_restore runs in one transaction: a failure leaves the schemas as they were
      echo "restore: FAILED (exit $rc), app, auth and doc are unchanged; starting the stack again" >&2
      start_stack ;;
    up)  # the schemas are restored and every deletion replayed: what started stays up
      echo "restore: the data is restored, but the stack did not start whole (exit $rc): docker compose ps -a" >&2 ;;
    replay)  # the restored schemas hold accounts deleted after the backup: nothing serves them until the replay ran
      docker compose --profile auth --profile grants stop
      echo "restore: FAILED in the tombstone replay (exit $rc): the stack is stopped, deleted accounts are back in" \
        "the database. Fix the cause, then: deploy/restore.sh --replay" >&2 ;;
  esac
  # the last line, whatever happened after; what to do with it is the owner's call (deploy/README.md, Odtworzenie)
  if [ -n "$not_replayed" ]; then
    echo "restore: $(grep -o "(into" <<< "$not_replayed" | wc -l | tr -d ' ') merge(s) could not be replayed; B deleted:$not_replayed" \
      "(deploy/README.md, Odtworzenie)"
  fi
}
trap on_exit EXIT

if [ "${1:-}" = --replay ]; then
  phase=replay
  replay
  phase=up
  start_stack
  echo "restore: replay done; the stack is starting"
  exit
fi

src=${1:?$usage}
identity=${2:?$usage}
version=${3:-}
tmp=$(mktemp -d)  # holds the plaintext dump (password hashes, the encrypted JWKS) until exit; mode 0700
case $src in
  s3://*) if [ -n "$version" ]; then
            aws s3api get-object $(s3_args "$src") --version-id "$version" "$tmp/in.age" > /dev/null
          else
            aws s3 cp --only-show-errors "$src" "$tmp/in.age"
          fi ;;
  *) cp "$src" "$tmp/in.age" ;;
esac
# a wrong identity or a damaged file stops here, before anything is dropped
age -d -i "$identity" -o "$tmp/in.dump" "$tmp/in.age"
docker compose up -d --wait db
docker compose exec -T db pg_restore -l < "$tmp/in.dump" > /dev/null

# nothing writes app or auth during the replace (no merge either); db comes back alone
docker compose --profile auth --profile grants stop
phase=restore
docker compose up -d --wait db
# the merges done since the last backup are only in the database that is replaced: out to S3 first, with nothing
# running that could merge after the copy
deploy/tombstones.sh
# the comment on schema app says which app.sql is applied (src/db.ts migrate); pg_restore does not restore it, so it would
# claim the current app.sql for an older dump's tables and `migrate` would skip them. Cleared first: if the restore then
# fails, `migrate` only applies the same files again
docker compose exec -T db psql -U przetargi -d przetargi -v ON_ERROR_STOP=1 -q -c "COMMENT ON SCHEMA app IS NULL"
# only app, auth and doc, whatever the archive holds; one transaction: a failure leaves the schemas as they were
docker compose exec -T db pg_restore -U przetargi -d przetargi -n app -n auth -n doc --clean --if-exists \
  --single-transaction --exit-on-error < "$tmp/in.dump"
phase=replay
replay
phase=up
start_stack
echo "restore: app and auth from $src${version:+ (version $version)}; the stack is starting (the one-shot ingest runs first)"
