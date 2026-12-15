"""Tender documents (ADR 0002): which tenders get them (`matches`, D1), fetching them through the platform adapters
(`fetch`), paying for their extraction once (`extract`, D10 and the budget), and what the brief shows (`for_tender`).
The only writer of schema `doc`; the files live under ROOT/<tender_id>/<set_sha>/ (in/ until converted, then
pages.jsonl.gz and files.json from convert.py)."""

import datetime as dt
import gzip
import hashlib
import json
import os
import re
import shutil
import time
from collections import Counter
from decimal import Decimal
from pathlib import Path

from psycopg.types.json import Jsonb

from przetargi import cards, config, platforms, store
from przetargi.platforms import Tender, Unsupported
from przetargi.platforms.http import GAP_S, Deferred, Disallowed, Http, OffDomain, TooLarge, Transient

ROOT = Path(__file__).resolve().parents[2] / "data/docs"  # repo-anchored, like fetch.ROOT
# the daily unit's steps share its 6 h (deploy/przetargi-daily.service): docs-fetch 2 h, convert 1.5 h, extract 1 h
RUN_S = 2 * 3600  # one docs-fetch run; what does not fit is deferred to the next run
EXTRACT_S = 3600  # one docs-extract run; a tender not started by then waits for the next run
MAX_ATTEMPTS = 3  # runs ending `failed` or `error` for one tender before it stays so
FINAL = ("fetched", "listed", "unsupported", "other_platform")  # never requested again in this stage
RETRIED = ("failed", "error")  # requested again on later runs, up to MAX_ATTEMPTS; `deferred` is not an attempt
LOCK = 0x646F6373  # advisory lock key of the extract step ("docs")


class Stopped(Exception):
    """The extract step ends: nothing more is sent this run."""


class BudgetReached(Stopped):
    pass


def matches(conn, now):
    """D1: bzp numbers of the tenders on some stored profile's cards (cards.select, the same selection the card set
    serves), newest first."""
    seen = {}
    for _, p in store.effective_profiles(conn).values():
        for _, n in cards.select(conn, p, now)[0]:
            seen.setdefault(n["tender_id"], (n["published_at"], n["bzp_number"]))
    return [b for _, b in sorted(seen.values(), reverse=True)]


def _tender(conn, bzp_number, now):
    r = conn.execute("SELECT tender_id, platform_url, title, published_at, deadline_utc FROM bzp.notice "
                     "WHERE bzp_number = %s", (bzp_number,)).fetchone()
    if r is None:
        return None
    # the tender's current deadline (I1, as cards serves it): the one platforms show; a closed tender (only the
    # owner's --bzp reaches one) keeps its notice's own
    cns = cards.open_cns(conn, now, r[0])
    deadline = cns[0]["deadline_utc"] if cns else r[4]
    return r[1], Tender(r[0], bzp_number, platforms.normalise(r[1]) or "", " ".join((r[2] or "").split()), r[3],
                        deadline)


def _save(conn, t, status, reason=None, platform=None, found=None, docs=None, set_sha=None):
    """One row per tender. Only a success writes page_url/docs/set_sha: a later failure keeps them (D3)."""
    ok = status in ("fetched", "listed")
    conn.execute("""
        INSERT INTO doc.tender AS d (tender_id, bzp_number, platform, status, reason, page_url, docs, set_sha,
                                     attempts, checked_at)
        VALUES (%(tid)s, %(bzp)s, %(platform)s, %(status)s, %(reason)s, %(page)s, %(docs)s, %(sha)s, %(att)s, now())
        ON CONFLICT (tender_id) DO UPDATE SET status = EXCLUDED.status, reason = EXCLUDED.reason,
          platform = COALESCE(EXCLUDED.platform, d.platform), checked_at = EXCLUDED.checked_at,
          attempts = d.attempts + EXCLUDED.attempts,
          page_url = CASE WHEN %(ok)s THEN EXCLUDED.page_url ELSE d.page_url END,
          docs = CASE WHEN %(ok)s THEN EXCLUDED.docs ELSE d.docs END,
          set_sha = CASE WHEN %(ok)s THEN EXCLUDED.set_sha ELSE d.set_sha END""",
                 {"tid": t.tender_id, "bzp": t.bzp_number, "platform": platform, "status": status, "reason": reason,
                  "page": found and found.page_url, "docs": Jsonb(docs) if docs is not None else None,
                  "sha": set_sha, "att": 0 if status == "deferred" else 1, "ok": ok})


def _safe(name):
    """A file name from the platform's listing (untrusted) that stays one plain path component."""
    s = re.sub(r"[^\w.()+ -]", "_", name.replace("/", "_").replace("\\", "_")).strip(" .")
    return s[:120] or "plik"


def _not_a_file(path, name):
    """Why the downloaded bytes are a platform's message rather than the listed document, else None."""
    with open(path, "rb") as f:
        head = f.read(512).lstrip()
    ext = name.lower().rsplit(".", 1)[-1]
    if head.lower().startswith((b"<!doctype html", b"<html")) and ext not in ("htm", "html"):
        return "HTML page instead of the file"
    if head.startswith(b"{") and ext != "json":
        return "JSON message instead of the file: " + head[:150].decode("utf-8", "replace")
    return None


def _download(http, t, found, root, past_robots=False, within=None):
    """Downloads every listed document into a fresh directory; returns (docs rows, set_sha or None)."""
    tmp = Path(root) / t.tender_id / f".tmp-{os.getpid()}"
    shutil.rmtree(tmp, ignore_errors=True)
    (tmp / "in").mkdir(parents=True)
    rows, digests = [], []
    try:
        for i, d in enumerate(found.docs):
            row = {"name": d.name, "url": d.url, "fetched": False, "error": None}
            dest = tmp / "in" / f"{i:02d}-{_safe(d.name)}"
            try:
                http.download(d.url, dest, past_robots=past_robots, within=within)
                why = _not_a_file(dest, d.name)
                if why:  # an error page or message served as 200 (expired token, eb2b's download limit)
                    dest.unlink()
                    raise Unsupported("not_found", why)
                row["fetched"] = True
                digests.append((d.name, hashlib.sha256(dest.read_bytes()).hexdigest()))
            except Disallowed:
                row["error"] = "robots"
            except (Unsupported, TooLarge, OffDomain, Transient) as e:
                row["error"] = f"{type(e).__name__}: {e}"[:200]
            rows.append(row)
        if not digests:
            return rows, None
        set_sha = hashlib.sha256(json.dumps(sorted(digests)).encode()).hexdigest()
        final = Path(root) / t.tender_id / set_sha
        if final.exists():  # the same set again: keep what is there (maybe already converted)
            return rows, set_sha
        os.replace(tmp, final)
        return rows, set_sha
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def fetch(conn, bzp_numbers, root=ROOT, http=None, run_s=RUN_S, force=False, now=None, requested=False):
    """Lists and downloads the documents of each tender once (FINAL rows are skipped unless `force`, the owner's
    explicit request). The adapter's MODE decides what is read (D11): `list` platforms and, unless `requested` (users'
    fetch_documents), `on_demand` ones are only listed; a requested tender is read again unless already fetched. Tenders are taken per politeness domain, the slowest domains last, so a Crawl-delay never
    starves the rest; what does not fit in `run_s` is `deferred`. Returns Counter of statuses (and reasons)."""
    http = http or Http(platforms.DOMAINS, deadline=time.monotonic() + run_s)
    now = now or dt.datetime.now(dt.UTC)
    stats, todo = Counter(), []
    for b in bzp_numbers:
        got = _tender(conn, b, now)
        if got is None:
            stats["unknown bzp number"] += 1
            continue
        raw, t = got
        row = conn.execute("SELECT status, attempts FROM doc.tender WHERE tender_id = %s", (t.tender_id,)).fetchone()
        again = force or (requested and row and row[0] != "fetched")
        if row and not again and (row[0] in FINAL or (row[0] in RETRIED and row[1] >= MAX_ATTEMPTS)):
            stats["skipped (done before)"] += 1
            continue
        adapter = platforms.adapter_for(t.url)
        if adapter is None:
            _save(conn, t, "other_platform", (raw or "")[:200] or "brak adresu platformy")
            stats["other_platform"] += 1
            continue
        todo.append((adapter, t))
    gaps = {}
    for adapter, t in todo:  # robots.txt first (one request per host): its Crawl-delay orders the work
        key = adapter.DOMAINS[0]
        try:
            gaps[key] = max(gaps.get(key, GAP_S), http.gap_of(t.url))
        except Exception as e:  # whatever robots.txt answered, it never ends the run: that domain goes last
            gaps.setdefault(key, float("inf"))
            print(f"docs-fetch: robots.txt for {t.bzp_number} {key}: {type(e).__name__}: {e}"[:300], flush=True)
    for adapter, t in sorted(todo, key=lambda x: gaps.get(x[0].DOMAINS[0], GAP_S)):
        name = adapter.DOMAINS[0]
        try:
            found = adapter.find(t, http)
            mode = adapter.MODE
            if mode == "list" or (mode == "on_demand" and not requested):
                docs = [{"name": d.name, "url": d.url, "fetched": False, "error": None} for d in found.docs]
                _save(conn, t, "listed", mode, name, found, docs)
                stats[f"{name} listed {mode}"] += 1
                print(f"docs-fetch: {t.bzp_number} {name} listed {mode}", flush=True)
                continue
            docs, set_sha = _download(http, t, found, root, past_robots=mode == "on_demand", within=adapter.DOMAINS)
            if set_sha:
                status, reason = "fetched", None
            elif any(d["error"] == "robots" for d in docs):
                status, reason = "listed", "robots"
            else:
                status, reason = "failed", "; ".join(sorted({d["error"] for d in docs}))[:200]
            _save(conn, t, status, reason, name, found, docs, set_sha)
        except Unsupported as e:
            status, reason = "unsupported", e.reason
            _save(conn, t, status, f"{e.reason}: {e.detail}"[:200], name)
        except Disallowed:  # the listing page itself
            status, reason = "unsupported", "robots"
            _save(conn, t, status, reason, name)
        except Deferred:
            status, reason = "deferred", None
            _save(conn, t, status, None, name)
        except Transient as e:
            status, reason = "failed", "transient"
            _save(conn, t, status, str(e)[:200], name)
        except Exception as e:  # a page the adapter cannot parse (layout change, maintenance page): retried
            status, reason = "error", type(e).__name__
            _save(conn, t, status, f"{type(e).__name__}: {e}"[:200], name)
        stats[f"{name} {status}{' ' + reason if reason else ''}"] += 1
        print(f"docs-fetch: {t.bzp_number} {name} {status} {reason or ''}", flush=True)
    stats["requests"] = http.requests
    return stats


MAX_REQUESTS_DAY = 30  # fetch_documents requests over all users in 24 h: the platforms see a person's pace


def request(conn, bzp_number, now):
    """A user's fetch_documents (D11) for one open tender: queued for the next `docs-fetch --requested` run, or why
    not: 'queued', 'already' (its files are fetched), 'list' (its platform forbids downloads), 'other' (no adapter),
    'limit' (MAX_REQUESTS_DAY reached). Holds no user id: the queue is per tender."""
    got = _tender(conn, bzp_number, now)
    adapter = platforms.adapter_for(got[1].url) if got else None
    if adapter is None:
        return "other"
    if adapter.MODE == "list":
        return "list"
    row = conn.execute("SELECT status FROM doc.tender WHERE tender_id = %s", (got[1].tender_id,)).fetchone()
    if row and row[0] == "fetched":
        return "already"
    if conn.execute("SELECT 1 FROM doc.request WHERE tender_id = %s AND done_at IS NULL", (got[1].tender_id,)).fetchone():
        return "queued"
    n = conn.execute("SELECT count(*) FROM doc.request WHERE requested_at > %s", (now - dt.timedelta(days=1),))
    if n.fetchone()[0] >= MAX_REQUESTS_DAY:
        return "limit"
    conn.execute("""INSERT INTO doc.request (tender_id, bzp_number, requested_at) VALUES (%s, %s, %s)
                    ON CONFLICT (tender_id) DO UPDATE SET requested_at = EXCLUDED.requested_at, done_at = NULL""",
                 (got[1].tender_id, bzp_number, now))
    return "queued"


REQUEST_TTL = dt.timedelta(days=2)  # a request still deferred after this is dropped, not retried every turn
REQUESTED_RUN_S = 20 * 60  # one docs-requests turn: inside its unit's TimeoutStartSec (1 h) with convert and extract


def requested(conn, now):
    """BZP numbers waiting in the fetch_documents queue, oldest first, at most REQUEST_TTL old."""
    return [r[0] for r in conn.execute("SELECT bzp_number FROM doc.request WHERE done_at IS NULL AND requested_at > %s "
                                       "ORDER BY requested_at", (now - REQUEST_TTL,))]


def requests_done(conn, bzp_numbers, now):
    """Closes the requests of a run; a `deferred` tender (a Crawl-delay or Retry-After) stays queued."""
    conn.execute("""UPDATE doc.request r SET done_at = %s WHERE r.bzp_number = ANY(%s) AND r.done_at IS NULL
                    AND NOT EXISTS (SELECT 1 FROM doc.tender t WHERE t.tender_id = r.tender_id
                                    AND t.status = 'deferred')""", (now, list(bzp_numbers)))


def prune(conn, now, root=ROOT):
    """Deletes the files and page text of every tender no longer open (I1: deadline passed or a result published);
    its doc rows (status, document list, fields) stay. Returns the number of tenders pruned."""
    gone = 0
    for d in Path(root).glob("ocds-*"):
        if d.is_dir() and not cards.is_open(conn, {"tender_id": d.name}, now):
            shutil.rmtree(d, ignore_errors=True)
            gone += 1
    return gone


def _pages(root, tender_id, set_sha):
    f = Path(root) / tender_id / set_sha / "pages.jsonl.gz"
    if not f.exists():
        return None
    with gzip.open(f, "rt", encoding="utf-8") as g:
        return [json.loads(line) for line in g]


def month_usd(conn, now):
    """This UTC month's extraction spend (every model, failures included)."""
    start = now.astimezone(dt.UTC).replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    return float(conn.execute("SELECT COALESCE(sum(usd), 0) FROM doc.extraction WHERE at >= %s", (start,)).fetchone()[0])


def extract(conn, model=None, budget=None, root=ROOT, bzp_numbers=None, ex=None, client=None, now=None,
            run_s=EXTRACT_S):
    """Extracts every converted document set without a row for `model` and the current extract.SCHEMA_ID, once
    (D10), under one lock; an `api_error` row is not final and is retried, its spend added up. Before each tender:
    this month's spend + its worst case ≤ `budget`, else BudgetReached (nothing sent); past `run_s` the rest waits
    for the next run (`deferred`). An API error before any billed
    call writes nothing (retried next run); a refused key stops the step (Stopped); a billed failure writes its row."""
    if ex is None:
        from przetargi import extract as ex
    model = model or config.extract_model()
    budget = config.extract_budget_usd() if budget is None else budget
    stats, end = Counter(), time.monotonic() + run_s
    conn.execute("SELECT pg_advisory_lock(%s)", (LOCK,))
    try:
        rows = conn.execute("""
            SELECT t.tender_id, t.set_sha FROM doc.tender t
            WHERE t.set_sha IS NOT NULL AND (%(bzp)s::text[] IS NULL OR t.bzp_number = ANY(%(bzp)s))
              AND NOT EXISTS (SELECT 1 FROM doc.extraction e WHERE e.tender_id = t.tender_id AND e.set_sha = t.set_sha
                              AND e.model = %(model)s AND e.schema_id = %(sid)s
                              AND e.status <> 'api_error')
            ORDER BY t.checked_at""", {"bzp": bzp_numbers, "model": model, "sid": ex.SCHEMA_ID}).fetchall()
        for i, (tender_id, set_sha) in enumerate(rows):
            if time.monotonic() >= end:  # the daily unit's limit would kill a billed call before its row
                stats["deferred"] = len(rows) - i
                break
            pages = _pages(root, tender_id, set_sha)
            if pages is None:
                stats["not converted yet"] += 1
                continue
            text = [p for p in pages if len("".join(p["text"].split())) >= 20]
            if not text:
                res = {"status": "no_text", "fields": None, "dropped": 0, "calls": 0, "input_tokens": 0,
                       "output_tokens": 0, "usd": 0, "truncated_pages": 0}
            else:
                chunks, _ = ex.pack(text)
                worst = sum(ex.worst_case(model, c) for c in chunks)
                spent = month_usd(conn, now or dt.datetime.now(dt.UTC))
                if spent + worst > budget:
                    raise BudgetReached(f"{spent:.2f} USD spent this month + {worst:.2f} USD worst case > {budget} USD")
                try:
                    res = ex.extract(text, model=model, client=client)
                except ex.KeyRefused as e:
                    raise Stopped(f"the API refused the key: {e}") from None
                except ex.ApiError as e:  # API down, rate limited after the SDK's retries, before any billed call
                    stats[f"api error {str(e).split()[0]}"] += 1
                    continue
            conn.execute("""
                INSERT INTO doc.extraction (tender_id, set_sha, model, status, schema_id, fields, dropped, pages,
                  truncated_pages, calls, input_tokens, output_tokens, usd, at)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, now())
                ON CONFLICT (tender_id, set_sha, model) DO UPDATE SET status = EXCLUDED.status,
                  schema_id = EXCLUDED.schema_id, fields = EXCLUDED.fields, dropped = EXCLUDED.dropped,
                  pages = EXCLUDED.pages, truncated_pages = EXCLUDED.truncated_pages, calls = EXCLUDED.calls,
                  input_tokens = EXCLUDED.input_tokens, output_tokens = EXCLUDED.output_tokens,
                  usd = doc.extraction.usd + EXCLUDED.usd, at = EXCLUDED.at""",
                         (tender_id, set_sha, model, res["status"], ex.SCHEMA_ID,
                          Jsonb(res["fields"]) if res["fields"] is not None else None, res["dropped"], len(pages),
                          res["truncated_pages"], res["calls"], res["input_tokens"], res["output_tokens"],
                          Decimal(str(res["usd"]))))
            stats[res["status"]] += 1
            stats["usd"] = round(stats["usd"] + float(res["usd"]), 6)
            print(f"docs-extract: {tender_id} {model} {res['status']} {res['usd']:.4f} USD", flush=True)
    finally:
        conn.execute("SELECT pg_advisory_unlock(%s)", (LOCK,))
    return stats


def for_tender(conn, tender_id, model=None):
    """What the brief shows of a tender's documents: status, page link, the listed names, the fields of the newest
    `ok` extraction of the served model with when it was made and whether it read the current file set (audit Q10),
    and the status of that model's extraction of the current set (None: not yet extracted); None when the tender was
    never looked at."""
    row = conn.execute("SELECT status, reason, page_url, docs FROM doc.tender WHERE tender_id = %s",
                       (tender_id,)).fetchone()
    if row is None:
        return None
    model = model or config.extract_model()
    fields = conn.execute("""
        SELECT e.fields, e.at, e.set_sha = t.set_sha FROM doc.extraction e JOIN doc.tender t USING (tender_id)
        WHERE e.tender_id = %s AND e.model = %s AND e.status = 'ok' ORDER BY (e.set_sha = t.set_sha) DESC, e.at DESC
        LIMIT 1""", (tender_id, model)).fetchone()
    current = conn.execute("""
        SELECT e.status FROM doc.extraction e JOIN doc.tender t ON t.tender_id = e.tender_id AND t.set_sha = e.set_sha
        WHERE e.tender_id = %s AND e.model = %s""", (tender_id, model)).fetchone()
    return {"status": row[0], "reason": row[1], "page_url": row[2],
            "docs": [{"name": d["name"], "fetched": d["fetched"]} for d in row[3] or []],
            "fields": fields[0] if fields else None, "extraction": current and current[0],
            "fields_at": fields[1] if fields else None, "fields_current": bool(fields and fields[2])}

