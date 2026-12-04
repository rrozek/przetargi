#!/usr/bin/env bash
# Export the committed tree (HEAD) as a fresh git repo with one commit, for sharing.
# The history of this checkout is not copied: older commits hold the owner's personal profile.
# Fails closed (tools/privacy_scan.py): needs a denylist, default private/denylist.txt, and stops on any hit.
# Usage: tools/export.sh DEST [DENYLIST]
set -euo pipefail
dest="${1:?usage: tools/export.sh DEST [DENYLIST]}"
repo="$(cd "$(dirname "$0")/.." && pwd)"
deny="${2:-$repo/private/denylist.txt}"

[[ -s "$deny" ]] || { echo "refusing: no denylist at $deny (one word or phrase per line that must not leave this machine)" >&2; exit 2; }
[[ ! -e "$dest" || -z "$(ls -A "$dest")" ]] || { echo "refusing: $dest exists and is not empty" >&2; exit 2; }
[[ -z "$(git -C "$repo" status --porcelain --untracked-files=no)" ]] || { echo "refusing: uncommitted changes (export takes HEAD)" >&2; exit 2; }

mkdir -p "$dest"
trap 'rm -rf "$dest"' ERR
git -C "$repo" archive HEAD | tar -x -C "$dest"

# exit 0 = clean, 3 = private data, anything else = cannot check (refuse)
set +e
python3 -I "$repo/tools/privacy_scan.py" "$deny" "$dest"
rc=$?
set -e
if (( rc != 0 )); then rm -rf "$dest"; exit $(( rc == 3 ? 3 : 2 )); fi

git -C "$dest" init -q -b main
git -C "$dest" add -A
git -C "$dest" -c user.name="przetargi" -c user.email="przetargi@localhost" commit -q -m "przetargi: initial import"
echo "exported $(git -C "$dest" ls-files | wc -l | tr -d ' ') files to $dest"
