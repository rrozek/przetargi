"""Fails when a tree about to leave this machine holds private data: a word from the denylist (content or path) or a
private path (private/, data/, out/, .env, a leftover profile.toml). Used by tools/hooks/pre-commit and pre-push.

Usage: python3 -I tools/privacy_scan.py DENYLIST DIR    exit 0 clean, 3 private data found, 2 cannot check (fail closed)
Denylist: one word or phrase per line, '#' comments. A line matches as a word beginning, case-insensitive („Kowalsk”
also catches „Kowalskiego”); a stem that changes under inflection needs its own line.
"""
import os
import re
import sys

PRIVATE = ("profile.toml", "private", "data", "out", ".env")

try:
    deny, root = sys.argv[1], sys.argv[2]
    words = [w.strip() for w in open(deny, encoding="utf-8").read().splitlines()]
except (IndexError, OSError) as e:
    print(f"privacy_scan: cannot read the denylist: {e}", file=sys.stderr)
    sys.exit(2)
words = [w for w in words if w and not w.startswith("#")]
if not words:
    print("privacy_scan: the denylist has no words", file=sys.stderr)
    sys.exit(2)
rx = re.compile(r"(?<![^\W\d_])(" + "|".join(re.escape(w) for w in words) + ")", re.I)
# An escape ends in a letter that hides the word start after it ("\nWord", "%2FWord"); a space in its place restores it.
ESC = re.compile(r"\\(?:u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|x[0-9A-Fa-f]{2}|[abfnrtv0])|%[0-9A-Fa-f]{2}")


def hit(text):
    return rx.search(text) or rx.search(ESC.sub(" ", text))


hits = [f"{p}: private path" for p in PRIVATE if os.path.lexists(os.path.join(root, p))]
for top, dirs, files in os.walk(root):
    dirs[:] = [d for d in dirs if d != ".git"]
    for name in files:
        path = os.path.join(top, name)
        rel = os.path.relpath(path, root)
        if hit(rel):
            hits.append(f"{rel}: (file name)")
        if os.path.islink(path):
            continue
        with open(path, "rb") as f:
            for no, line in enumerate(f.read().decode("utf-8", "replace").splitlines(), 1):
                if hit(line):
                    hits.append(f"{rel}:{no}: {line.strip()[:160]}")
if hits:
    print("privacy_scan: private data:", *hits, sep="\n", file=sys.stderr)
    sys.exit(3)
