"""Postgres schema `bzp`, derived from the raw BZP store (rebuildable): `ingest(raw_root)`, materialised view
`result_lot`, one writer lock (docs/architecture.md, ADR 0001)."""

import contextlib
import datetime as dt
import gzip
import json
import os
import zlib
from pathlib import Path

import psycopg
from psycopg.types.numeric import FloatLoader

from przetargi import bzp

SCHEMA = Path(__file__).with_name("schema.sql")
LOCK = 0x70727a74  # pg_advisory_lock key of the one bzp writer (schema apply, ingest, refresh)

NOTICE = ["bzp_number", "notice_type", "tender_id", "object_id", "published_at", "deadline_utc", "order_type",
          "main_cpv", "cpvs", "buyer_name", "buyer_id", "province", "title", "parsed",
          "platform_url", "description", "conditions_text", "conditions_status", "wadium_required", "wadium_text",
          "wadium_pln", "duration_days", "cn_number", "non_pln", "page_path"]
LOT = ["bzp_number", "part_no", "estimate_pln", "price_weight", "weight_mode", "outcome", "cancel_reason",
       "offers", "lowest_pln", "winning_pln", "winner_name", "winner_id", "contract_pln"]
CRITERION = ["bzp_number", "part_no", "idx", "name", "weight", "is_price"]
DATA = ("ingested", "notice", "lot", "criterion", "cpv")  # llm_cache belongs to llm.py and survives --rebuild
UPSERT = (f"INSERT INTO notice({','.join(NOTICE)}) VALUES ({','.join(['%s'] * len(NOTICE))}) "
          f"ON CONFLICT (bzp_number) DO UPDATE SET ({','.join(NOTICE[1:])}) = "
          f"({','.join('EXCLUDED.' + k for k in NOTICE[1:])}) "
          "WHERE notice.published_at <= EXCLUDED.published_at RETURNING bzp_number")


def connect(dsn=None):
    """A connection to the index (`PRZETARGI_DSN`, no default), autocommit: every write sits in `conn.transaction()`.
    Money (numeric) loads as float, so the Python arithmetic is today's; storage stays exact."""
    dsn = dsn or os.environ.get("PRZETARGI_DSN")
    if not dsn:
        raise SystemExit("przetargi: PRZETARGI_DSN is not set; run `uv run --env-file .env przetargi …` "
                         "(copy .env.example to .env, then `docker compose up -d db`)")
    conn = psycopg.connect(dsn, autocommit=True, options="-c search_path=bzp -c timezone=UTC")
    conn.adapters.register_loader("numeric", FloatLoader)
    return conn


def iso(t):
    """A stored timestamp as cards.json prints it: UTC, `Z`, a fraction only when it has one. None stays None."""
    return t and t.astimezone(dt.UTC).isoformat().replace("+00:00", "Z")


@contextlib.contextmanager
def exclusive(conn):
    """The one writer of `bzp` (schema apply, ingest, view refresh): a second caller waits; released on exit or
    disconnect."""
    conn.execute("SELECT pg_advisory_lock(%s)", (LOCK,))
    try:
        yield
    except BaseException:
        with contextlib.suppress(psycopg.Error):  # a broken connection already dropped the lock: keep the real error
            if not conn.closed:
                conn.execute("SELECT pg_advisory_unlock(%s)", (LOCK,))
        raise
    conn.execute("SELECT pg_advisory_unlock(%s)", (LOCK,))


def apply_schema(conn):
    with conn.transaction():
        conn.execute(SCHEMA.read_text())


def _populated(conn):
    return conn.execute("SELECT relispopulated FROM pg_class WHERE oid = 'result_lot'::regclass").fetchone()[0]


def refresh(conn):
    """Recompute `result_lot`: CONCURRENTLY (readers keep the old rows) once populated, plain before. Returns the mode."""
    populated = _populated(conn)
    conn.execute(f"REFRESH MATERIALIZED VIEW {'CONCURRENTLY ' if populated else ''}result_lot")
    return "concurrent" if populated else "plain"


def rebuild(conn):
    conn.execute(f"TRUNCATE {', '.join(DATA)}")


def _parse(rec):
    """Every notice is parsed; the type alone picks the parser (ADR 0001 § 2.1)."""
    if rec["noticeType"] == "ContractNotice":
        return bzp.parse_cn(rec)
    if rec["noticeType"] == "NoticeUpdateNotice":
        return bzp.parse_update(rec), [], []
    notice, lots = bzp.parse_result(rec)
    return notice, lots, []


def _store(conn, page):
    """One page of (notice, lots, criteria): latest published_at wins per bzp_number; an older version is ignored, an
    equal one (re-read page, or the same number twice in one page) replaces."""
    last = {}
    for item in page:
        b = item[0]["bzp_number"]
        if b not in last or last[b][0]["published_at"] <= item[0]["published_at"]:
            last[b] = item
    with conn.cursor() as cur:
        cur.executemany(UPSERT, [[n.get(k, 0 if k in ("parsed", "non_pln") else None) for k in NOTICE]
                                 for n, _, _ in last.values()], returning=True)
        accepted = [r[0] for _ in cur.results() for r in cur.fetchall()]
    kept = [last[b] for b in accepted]
    conn.execute("DELETE FROM lot WHERE bzp_number = ANY(%s)", (accepted,))
    conn.execute("DELETE FROM criterion WHERE bzp_number = ANY(%s)", (accepted,))
    with conn.cursor() as cur:
        cur.executemany(f"INSERT INTO lot({','.join(LOT)}) VALUES ({','.join(['%s'] * len(LOT))})",
                        [[x.get(k) for k in LOT] for _, lots, _ in kept for x in lots])
        cur.executemany("INSERT INTO cpv VALUES (%s, %s) ON CONFLICT DO NOTHING",
                        [kv for n, _, _ in kept for kv in n.get("cpv_names", {}).items()])
        cur.executemany(f"INSERT INTO criterion VALUES ({','.join(['%s'] * len(CRITERION))})",
                        [[x[k] for k in CRITERION] for _, _, crit in kept for x in crit])


def ingest(conn, raw_root, rebuild_all=False):
    """Walk <raw_root>/<NoticeType>/<day>/page-NNN.json.gz into the DB under the writer lock: schema first, one
    transaction per page, then the `result_lot` refresh. Done-day pages are read once; pages of a non-done day are
    re-read every time (the fetcher may still be writing it). Read-only on the raw store.
    Returns {"files": read, "skipped": undecodable non-done pages, "rows": {type: records read},
    "refresh": refresh mode}."""
    stats = {"files": 0, "skipped": 0,
             "rows": {t: 0 for t in ("ContractNotice", "TenderResultNotice", "NoticeUpdateNotice")}}
    with exclusive(conn):
        apply_schema(conn)
        conn.execute("SET synchronous_commit = off")  # derived data: a crash loses only the last pages, re-read next run
        if rebuild_all:
            with conn.transaction():
                rebuild(conn)
        done_paths = {p for (p,) in conn.execute("SELECT path FROM ingested WHERE day_done = 1")}
        root = Path(raw_root)
        for day in sorted(root.glob("*/*/")):
            done = (day / ".done").exists()  # checked before listing: a done day's page set is final
            for page in sorted(day.glob("page-*.json.gz")):
                rel = page.relative_to(root).as_posix()
                if rel in done_paths:
                    continue
                try:
                    recs = json.loads(gzip.decompress(page.read_bytes()))
                except (OSError, EOFError, zlib.error, ValueError):
                    if done:
                        raise
                    stats["skipped"] += 1  # a non-done day: counted, retried on the next ingest
                    continue
                parsed = []
                for rec in recs:
                    notice, lots, criteria = _parse(rec)
                    parsed.append((notice | {"page_path": rel}, lots, criteria))
                    stats["rows"][notice["notice_type"]] += 1
                with conn.transaction():  # one transaction per page: an interrupted ingest resumes at the next page
                    _store(conn, parsed)
                    conn.execute("INSERT INTO ingested VALUES (%s, %s, %s) ON CONFLICT (path) DO UPDATE "
                                 "SET rows = EXCLUDED.rows, day_done = EXCLUDED.day_done", (rel, len(recs), int(done)))
                stats["files"] += 1
        stats["refresh"] = refresh(conn)
    return stats
