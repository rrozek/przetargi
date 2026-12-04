#!/usr/bin/env bash
# Export the committed tree (HEAD) as a fresh git repo with one commit, for sharing.
# The history of this checkout is not copied: older commits hold the owner's personal profile.
# Fails closed: needs a denylist (default private/denylist.txt: one word or phrase per line, '#' comments), and stops
# on any hit in a file's content or path. A line matches as a word beginning, case-insensitive: „Kowalsk” also catches
# „Kowalskiego”; list a changed stem separately („Nowak” vs „Nowaka” is fine, „Kozioł” and „Kozł” are two lines).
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

for p in profile.toml private data out; do
  [[ ! -e "$dest/$p" ]] || { echo "refusing: $p is tracked; untrack it first" >&2; rm -rf "$dest"; exit 3; }
done

# exit 0 = clean, 3 = hits, anything else (unreadable file, empty list) = refuse
set +e
python3 -I - "$deny" "$dest" <<'PY'
import os, re, sys
words = [w.strip() for w in open(sys.argv[1], encoding="utf-8").read().splitlines()]
words = [w for w in words if w and not w.startswith("#")]
if not words:
    sys.exit("refusing: the denylist has no words")
rx = re.compile(r"(?<![^\W\d_])(" + "|".join(re.escape(w) for w in words) + ")", re.I)
hits = []
for top, dirs, files in os.walk(sys.argv[2]):
    dirs[:] = [d for d in dirs if d != ".git"]
    for name in files:
        path = os.path.join(top, name)
        rel = os.path.relpath(path, sys.argv[2])
        if rx.search(rel):
            hits.append(f"{rel}: (file name)")
        if os.path.islink(path):
            continue
        with open(path, "rb") as f:
            for no, line in enumerate(f.read().decode("utf-8", "replace").splitlines(), 1):
                if rx.search(line):
                    hits.append(f"{rel}:{no}: {line.strip()[:160]}")
if hits:
    print("refusing: denylisted words in the export:", *hits, sep="\n", file=sys.stderr)
    sys.exit(3)
PY
rc=$?
set -e
if (( rc != 0 )); then rm -rf "$dest"; exit $(( rc == 3 ? 3 : 2 )); fi

git -C "$dest" init -q -b main
git -C "$dest" add -A
git -C "$dest" -c user.name="przetargi" -c user.email="przetargi@localhost" commit -q -m "przetargi: initial import"
echo "exported $(git -C "$dest" ls-files | wc -l | tr -d ' ') files to $dest"
