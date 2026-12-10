#!/usr/bin/env bash
# The daily job (ADR 0001 S9): a failed fetch or sync still lets ingest read what is stored; the exit code reports it.
set -euo pipefail
cd "$(dirname "$0")/.."

# an environment value wins over .env
if [ -z "${PRZETARGI_S3:-}" ]; then
  PRZETARGI_S3=$(sed -n 's/^PRZETARGI_S3=//p' .env | tail -n 1 | tr -d '\r')
  PRZETARGI_S3=${PRZETARGI_S3#[\"\']} PRZETARGI_S3=${PRZETARGI_S3%[\"\']}
fi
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
log "done (exit $rc)"
exit "$rc"
