"""Quick check of pool CPVs and keywords on recent contract notices, without re-ingesting the store.

Usage: uv run python tools/preview_pools.py [--days 90] [--profile profile.toml] [--root data/raw/bzp]
Prints, per pool, how many notices of the last N days it catches, how many each CPV/keyword catches, and sample titles.
Used by the onboarding interview to tune keywords in seconds (a real `ingest` after a pool change re-reads everything).
Pool membership only: exclusions and licence phrases are applied by `przetargi cards`.
"""
import argparse
import collections
import datetime as dt
import gzip
import json
import random
import tomllib
from pathlib import Path

from przetargi import bzp, fetch, profile

a = argparse.ArgumentParser()
a.add_argument("--days", type=int, default=90)
a.add_argument("--profile", type=Path, default=profile.PROFILE)
a.add_argument("--root", type=Path, default=fetch.ROOT)
a.add_argument("--samples", type=int, default=12)
args = a.parse_args()

try:
    prof = tomllib.loads(args.profile.read_text())
    profile.validate(prof, args.profile.name)
except (OSError, ValueError) as e:  # TOMLDecodeError is a ValueError
    raise SystemExit(f"preview_pools: {e} — popraw profil (`uv run przetargi check`)")
since = (dt.date.today() - dt.timedelta(days=args.days)).isoformat()
days = sorted(d for d in (args.root / "ContractNotice").glob("*") if d.name >= since)
hits = {p: [] for p in profile.POOLS}
tags = {p: collections.Counter() for p in profile.POOLS}
total = 0
for d in days:
    for page in sorted(d.glob("page-*.json.gz")):
        for rec in json.loads(gzip.decompress(page.read_bytes())):
            total += 1
            meta = bzp.metadata(rec)
            for p in profile.POOLS:  # core first, as in cards
                m = profile.matches(meta, prof["pools"][p])
                if m:
                    hits[p].append(meta["title"] or "")
                    tags[p].update(m)
                    break

print(f"{total} ogłoszeń o zamówieniu z {len(days)} dni (od {since})")
if not days:
    print(f"brak danych w {args.root}/ContractNotice — najpierw `uv run przetargi fetch --since ...`")
random.seed(0)
for p in profile.POOLS:
    print(f"\n## pula {p}: {len(hits[p])} ogłoszeń")
    keys = [f"cpv:{c}" for c in prof["pools"][p]["cpv"]] + [f"kw:{k}" for k in prof["pools"][p]["keywords"]]
    for t in keys:
        print(f"  {tags[p][t]:5d}  {t}")
    for title in random.sample(hits[p], min(args.samples, len(hits[p]))):
        print(f"  - {' '.join(title.split())[:140]}")
