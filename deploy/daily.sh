#!/usr/bin/env bash
# The daily job (ADR 0001 S9): fetch, sync up, ingest, reports. A failed fetch or sync still lets ingest read what is
# stored, and a failed reports still runs the backup check; the exit code reports each.
# Last, the age of the newest backup: a backup that stopped working fails this unit every day (deploy/README.md).
set -euo pipefail
cd "$(dirname "$0")/.."
. deploy/env.sh
mkdir -p data/docs  # before any `job` run: a directory docker creates for a bind mount is root's (PermissionError)

PRZETARGI_S3=$(env_key PRZETARGI_S3)
export PRZETARGI_S3=${PRZETARGI_S3:?set PRZETARGI_S3 (s3://<bucket>/<prefix>) in .env}

log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) daily: $*"; }
job() { docker compose run --rm job przetargi "$@"; }

rc=0
log "fetch"
job fetch || { rc=$?; log "WARN: fetch failed (exit $rc); continuing on the stored pages"; }
log "sync up"
deploy/sync_raw.sh up || { rc=$?; log "WARN: sync to S3 failed (exit $rc); continuing"; }
log "ingest"
job ingest
log "reports"
job reports || { rc=$?; log "ERROR: reports failed (exit $rc)"; }
log "backup check"
deploy/backup.sh check || { rc=$?; log "ERROR: no backup younger than 26 h (deploy/README.md, Kopie zapasowe)"; }
# tender documents of the tenders on users' cards (ADR 0002): last, a Crawl-delay can make the fetch long; each step's
# failure is logged and reported in the exit code, the next one still runs on what is stored
exec 9>data/docs/.lock  # docs-requests.sh skips its turns until the document steps end
flock 9
log "docs-fetch"
job docs-fetch || { rc=$?; log "WARN: docs-fetch failed (exit $rc)"; }
log "docs-convert"
docker compose run --rm convert || { rc=$?; log "WARN: docs-convert failed (exit $rc)"; }
if [ -n "$(env_key ANTHROPIC_API_KEY)" ]; then
  log "docs-extract"
  job docs-extract || { rc=$?; log "ERROR: docs-extract failed or reached the budget (exit $rc)"; }
else
  log "docs-extract skipped: no ANTHROPIC_API_KEY in .env"
fi
log "done (exit $rc)"
exit "$rc"
