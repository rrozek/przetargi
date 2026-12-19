#!/usr/bin/env bash
# The grant calls (ADR 0007), daily: the sources' lists and changed calls, then the documents of calls for companies:
# download, convert (no network), load their text into Postgres. A failed step is reported in the exit code and the next one
# still runs on what is stored.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p data/docs

log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) grants: $*"; }
job() { docker compose run --rm -T job przetargi "$@"; }

rc=0
log "fetch"
job grants-fetch || { rc=$?; log "WARN: grants-fetch failed or incomplete (exit $rc)"; }
exec 9>data/docs/.lock  # one converter at a time (daily.sh, docs-requests.sh)
flock 9
log "documents"
job grants-docs || { rc=$?; log "WARN: grants-docs failed (exit $rc)"; }
docker compose run --rm convert || { rc=$?; log "WARN: docs-convert failed (exit $rc)"; }
job grants-docs || { rc=$?; log "WARN: grants-docs failed (exit $rc)"; }
log "done (exit $rc)"
exit "$rc"
