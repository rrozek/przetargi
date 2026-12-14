"""BZP raw fetch (adopted bootstrap backfill): newest day first, verbatim pages gzipped, resumable via per-day .done.
Layout: <root>/<NoticeType>/<YYYY-MM-DD>/page-NNN.json.gz, .done = row count, written only for a past UTC day."""

import datetime as dt
import fcntl
import gzip
import json
import os
import random
import subprocess
import time
from pathlib import Path

URL = "https://ezamowienia.gov.pl/mo-board/api/v1/notice"
TYPES = ["ContractNotice", "TenderResultNotice", "NoticeUpdateNotice"]
ROOT = Path(__file__).resolve().parents[2] / "data/raw/bzp"  # repo-anchored: a cwd-relative root would re-download into an empty store
SINCE = dt.date(2021, 1, 1)
PAGE_SIZE = 500
GAP_S = 1.5  # DS §1: ≤1 req/1.5 s, never rate-limited
ATTEMPTS, BASE_S, CAP_S = 6, 5, 300
TIMEOUT_S = 180
RETRY = {403, 429}  # plus 5xx and curl failures (timeout, network); 403 seen transient in the backfill log
MARK = b"\n#przetargi-http "  # curl -w trailer: status code and Retry-After header


class FetchError(Exception):
    pass


def curl_argv(params):
    q = "&".join(f"{k}={v}" for k, v in params.items())
    return ["curl", "-q", "-sS",  # -q first: ignore ~/.curlrc, which could add write flags
            "--max-time", str(TIMEOUT_S), "-w", MARK.decode() + "%{http_code} %header{retry-after}",
            f"{URL}?{q}"]


def backoff(attempt, retry_after, base=BASE_S, cap=CAP_S):
    """Seconds before retry `attempt` (0-based): full jitter up to base·2^attempt (≤ cap), at least a numeric Retry-After."""
    wait = random.uniform(0, min(cap, base * 2 ** attempt))
    return max(wait, int(retry_after)) if retry_after.strip().isdigit() else wait


def get(params):
    """Body bytes of a 200 answer; 400 and other 4xx raise at once, 403/429/5xx/curl errors retried with jitter."""
    for attempt in range(ATTEMPTS):
        time.sleep(GAP_S)
        r = subprocess.run(curl_argv(params), capture_output=True)
        body, _, tail = r.stdout.rpartition(MARK)
        code, _, retry_after = tail.decode(errors="replace").partition(" ")
        code = int(code) if r.returncode == 0 and code.isdigit() else None
        if code == 200:
            try:
                json.loads(body)
                return body
            except ValueError:  # 200 with a non-JSON body (CDN/proxy HTML page): transient
                code = "200-not-json"
        elif code is not None and code not in RETRY and code < 500:
            raise FetchError(f"HTTP {code} for {params}: {body[:300]!r}")
        if attempt == ATTEMPTS - 1:
            break
        wait = backoff(attempt, retry_after)
        print(f"retry {attempt} in {wait:.0f}s: {params} rc={r.returncode} http={code} {r.stderr[:200]!r}", flush=True)
        time.sleep(wait)
    raise FetchError(f"giving up on {params} after {ATTEMPTS} attempts")


def fetch_day(day, ntype, root=ROOT, page_size=PAGE_SIZE):
    today = dt.datetime.now(dt.timezone.utc).date()  # before the first request: a fetch crossing midnight never seals today
    d = Path(root) / ntype / day.isoformat()
    if (d / ".done").exists():
        return 0
    d.mkdir(parents=True, exist_ok=True)
    after, page, total = None, 0, 0
    while True:
        p = {"NoticeType": ntype, "PublicationDateFrom": day, "PublicationDateTo": day, "PageSize": page_size}
        if after:
            p["SearchAfter"] = after
        body = get(p)
        rows = json.loads(body)
        if not isinstance(rows, list):
            raise FetchError(f"not a JSON list for {p}: {body[:300]!r}")
        out = d / f"page-{page:03d}.json.gz"
        tmp = out.with_name(out.name + ".tmp")
        try:
            tmp.write_bytes(gzip.compress(body))
            os.replace(tmp, out)
        finally:
            tmp.unlink(missing_ok=True)
        total += len(rows)
        page += 1
        if len(rows) < page_size:
            break
        after = rows[-1]["objectId"]
    if day < today:
        (d / ".done").write_text(str(total))
    return total


def remembered_since(root=ROOT):
    """Oldest day a fetch without --since goes back to: the last explicit --since (<root>/../fetch.since), else the oldest
    day already in the store (a copied store keeps its range), else SINCE."""
    f = Path(root).parent / "fetch.since"
    if f.exists():
        return dt.date.fromisoformat(f.read_text().strip())
    days = [d.name for t in TYPES for d in (Path(root) / t).glob("????-??-??")]
    return dt.date.fromisoformat(min(days)) if days else SINCE


def fetch(since=None, root=ROOT, page_size=PAGE_SIZE, lock=None):
    """Newest day first down to `since`; an explicit `since` is remembered for later fetches once the lock is held."""
    # lock next to the store (data/raw/fetch.lock), so every checkout fetching one root shares it.
    # The bootstrap backfill script takes no lock: it ends on its own (prints BACKFILL COMPLETE); fetch only after that.
    lock = Path(lock or Path(root).parent / "fetch.lock")
    lock.parent.mkdir(parents=True, exist_ok=True)
    with open(lock, "w") as f:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)  # released on close or process death
        except BlockingIOError:
            raise FetchError(f"another fetch is running (holds {lock})") from None
        if since:
            (Path(root).parent / "fetch.since").write_text(since.isoformat())
        since = since or remembered_since(root)
        day = dt.datetime.now(dt.timezone.utc).date()
        while day >= since:
            for t in TYPES:
                n = fetch_day(day, t, root, page_size)
                if n:
                    print(day, t, n, flush=True)
            day -= dt.timedelta(days=1)
