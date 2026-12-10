#!/usr/bin/env bash
# The daily job (ADR 0001 S9): fetch, sync up, ingest, reports. A failed fetch or sync still lets ingest read what is
# stored, and a failed reports still runs the backup check; the exit code reports each.
# Last, the age of the newest backup: a backup that stopped working fails this unit every day (deploy/README.md).
set -euo pipefail
cd "$(dirname "$0")/.."
. deploy/env.sh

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
log "done (exit $rc)"
exit "$rc"
