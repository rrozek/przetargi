#!/usr/bin/env bash
# PRZETARGI_S3=s3://<bucket>/bzp deploy/sync_raw.sh up|down [ROOT] [DAYS-glob]: the raw store to or from S3 under the
# fetch lock. Pages first, `.done` last (I6, H7), never `--delete` (the store is append-only).
set -euo pipefail

dir=${1:?usage: sync_raw.sh up|down [ROOT] [DAYS]}
root=${2:-$(cd "$(dirname "$0")/.." && pwd)/data/raw/bzp}
days=${3:-*}
s3=${PRZETARGI_S3:?set PRZETARGI_S3 (s3://<bucket>/<prefix>) in .env}
s3=${s3%/}

case $dir in
  up) src=$root dst=$s3 opts=--no-progress ;;
  down) src=$s3 dst=$root opts="--no-progress --exact-timestamps" ;;  # a page rewritten in S3 is fetched again
  *) echo "sync_raw.sh: up or down, not '$dir'" >&2; exit 2 ;;
esac

mkdir -p "$root"
lock=$(dirname "$root")/fetch.lock
# flock(2) on the open file, as `przetargi fetch` takes it (src/fetch.ts); held until this script exits.
# flock(1): util-linux on Linux, `brew install flock` on macOS
exec 9>"$lock"
flock -x -n 9 || { echo "sync_raw.sh: a fetch is running (holds $lock)" >&2; exit 1; }

for name in 'page-*.json.gz' '.done'; do  # a failed pass stops the script (set -e) before any .done is copied
  aws s3 sync "$src" "$dst" $opts --exclude '*' --include "*/$days/$name"
done
