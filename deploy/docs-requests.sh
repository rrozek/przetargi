#!/usr/bin/env bash
# Users' fetch_documents requests (ADR 0002 D11), every few minutes: fetch the queued tenders, convert, extract.
# Skips a turn while the daily job's document steps hold the lock; nothing queued costs one short job run.
set -euo pipefail
cd "$(dirname "$0")/.."
. deploy/env.sh
mkdir -p data/docs
exec 9>data/docs/.lock
flock -n 9 || { echo "docs-requests: the daily document steps are running; next turn"; exit 0; }

job() { docker compose run --rm -T job przetargi "$@"; }
out=$(job docs-fetch --requested)
echo "$out"
grep -q '^docs-fetch: 0 tenders$' <<<"$out" && exit 0
docker compose run --rm convert
if [ -n "$(env_key ANTHROPIC_API_KEY)" ]; then
  job docs-extract
fi
