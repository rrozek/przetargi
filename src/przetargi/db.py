"""Postgres schema `bzp`, derived from the raw BZP store (rebuildable): `ingest(raw_root)`, materialised view
`result_lot`, one writer lock, `--rebuild` into `bzp_next` then a swap (docs/architecture.md, ADR 0001)."""

import contextlib
import datetime as dt
import gzip
import hashlib
import json
import os
import zlib
from pathlib import Path

import psycopg
from psycopg import sql
from psycopg.types.numeric import FloatLoader
from psycopg_pool import ConnectionPool

from przetargi import bzp

SCHEMA = Path(__file__).with_name("schema.sql")
APP = Path(__file__).with_name("app.sql")  # per-user schema `app`: never rebuilt, so not in the fingerprint
DOCS = Path(__file__).with_name("docs.sql")  # schema `doc` (ADR 0002): never rebuilt either
LOCK = 0x70727a74  # pg_advisory_lock key of the one bzp writer (schema apply, ingest, refresh, rebuild swap)
NEXT = "bzp_next"  # a rebuild is written here; only a finished one replaces `bzp` (I6)
OLD = "bzp_old"  # the replaced index until it is dropped

NOTICE = ["bzp_number", "notice_type", "tender_id", "object_id", "published_at", "deadline_utc", "order_type",
          "main_cpv", "cpvs", "buyer_name", "buyer_id", "province", "title", "parsed",
          "platform_url", "description", "conditions_text", "conditions_status", "wadium_required", "wadium_text",
          "wadium_pln", "duration_days", "cn_number", "non_pln", "page_path"]
LOT = ["bzp_number", "part_no", "estimate_pln", "price_weight", "weight_mode", "outcome", "cancel_reason",
       "offers", "lowest_pln", "winning_pln", "winner_name", "winner_id", "contract_pln"]
CRITERION = ["bzp_number", "part_no", "idx", "name", "weight", "is_price"]
UPSERT = (f"INSERT INTO notice({','.join(NOTICE)}) VALUES ({','.join(['%s'] * len(NOTICE))}) "
          f"ON CONFLICT (bzp_number) DO UPDATE SET ({','.join(NOTICE[1:])}) = "
          f"({','.join('EXCLUDED.' + k for k in NOTICE[1:])}) "
          "WHERE notice.published_at <= EXCLUDED.published_at RETURNING bzp_number")


OPTIONS = {"autocommit": True, "options": "-c search_path=bzp -c timezone=UTC"}


def _dsn(dsn):
    dsn = dsn or os.environ.get("PRZETARGI_DSN")
    if not dsn:
        raise SystemExit("przetargi: PRZETARGI_DSN is not set; run `uv run --env-file .env przetargi …` "
                         "(copy .env.example to .env, then `docker compose up -d db`)")
    return dsn


def _loaders(conn):
    conn.adapters.register_loader("numeric", FloatLoader)


def connect(dsn=None):
    """A connection to the index (`PRZETARGI_DSN`, no default), autocommit: every write sits in `conn.transaction()`.
    Money (numeric) loads as float, so the Python arithmetic is today's; storage stays exact."""
    conn = psycopg.connect(_dsn(dsn), **OPTIONS)
    _loaders(conn)
    return conn


def pool(size, dsn=None):
    """At most `size` connections set up as `connect` sets one up (the server's); each is checked on checkout, so the
    pool reconnects after a database restart."""
    return ConnectionPool(_dsn(dsn), min_size=1, max_size=size, kwargs=OPTIONS, configure=_loaders,
                          check=ConnectionPool.check_connection, open=True)


def iso(t):
    """A stored timestamp as cards.json prints it: UTC, `Z`, a fraction only when it has one. None stays None."""
    return t and t.astimezone(dt.UTC).isoformat().replace("+00:00", "Z")


@contextlib.contextmanager
def exclusive(conn):
    """The one writer of `bzp` (schema apply, ingest, view refresh, rebuild swap): a second caller waits; released on
    exit or disconnect."""
    conn.execute("SELECT pg_advisory_lock(%s)", (LOCK,))
    try:
        yield
    except BaseException:
        with contextlib.suppress(psycopg.Error):  # a broken connection already dropped the lock: keep the real error
            if not conn.closed:
                conn.execute("SELECT pg_advisory_unlock(%s)", (LOCK,))
        raise
    conn.execute("SELECT pg_advisory_unlock(%s)", (LOCK,))


def _fingerprint():
    return hashlib.sha256(SCHEMA.read_bytes()).hexdigest()


def apply_schema(conn, schema="bzp"):
    """schema.sql, with its fingerprint as the schema's comment (`ingest` rebuilds an index built from another), then
    app.sql and docs.sql (forward-only, idempotent; changing them never rebuilds the index)."""
    with conn.transaction():
        conn.execute(sql.SQL("CREATE SCHEMA IF NOT EXISTS {0}; SET LOCAL search_path TO {0}").format(
            sql.Identifier(schema)))
        conn.execute(SCHEMA.read_text())
        conn.execute(APP.read_text())
        conn.execute(DOCS.read_text())
        conn.execute(sql.SQL("COMMENT ON SCHEMA {} IS {}").format(sql.Identifier(schema), sql.Literal(_fingerprint())))


def _populated(conn):
    return conn.execute("SELECT relispopulated FROM pg_class WHERE oid = 'result_lot'::regclass").fetchone()[0]


def refresh(conn):
    """Recompute `result_lot`: CONCURRENTLY (readers keep the old rows) once populated, plain before. Returns the mode."""
    populated = _populated(conn)
    conn.execute(f"REFRESH MATERIALIZED VIEW {'CONCURRENTLY ' if populated else ''}result_lot")
    return "concurrent" if populated else "plain"


def _swap(conn):
    """The finished rebuild replaces `bzp` in one committed rename; the DROP runs after it, so only this writer waits for
    readers still holding the old tables. Only the writer lock's holder swaps: a plain ingest let in during the DROP
    would write into `bzp_old` and lose its pages."""
    held = conn.execute("SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND granted AND classid = 0 "
                        "AND objid::bigint = %s AND objsubid = 1 AND pid = pg_backend_pid()", (LOCK,)).fetchone()[0]
    if not held:
        raise RuntimeError("_swap outside the writer lock (db.exclusive)")
    with conn.transaction():
        conn.execute(f"ALTER SCHEMA bzp RENAME TO {OLD}")
        conn.execute(f"ALTER SCHEMA {NEXT} RENAME TO bzp")
    conn.execute(f"DROP SCHEMA {OLD} CASCADE")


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
    """Raw pages not yet read → `bzp` under the writer lock, then the `result_lot` refresh; a rebuild (asked, or
    `bzp` built from another schema.sql) fills `bzp_next` and swaps it in only on success (I6)."""
    with exclusive(conn):
        stored = conn.execute("SELECT obj_description(oid, 'pg_namespace') FROM pg_namespace "
                              "WHERE nspname = 'bzp'").fetchone()
        rebuild_all = rebuild_all or (stored is not None and stored[0] != _fingerprint())
        if not rebuild_all:
            apply_schema(conn)
            return _ingest(conn, Path(raw_root)) | {"rebuild": False}
        # the old index only has to exist for the swap; a changed schema.sql may not apply to it
        conn.execute("CREATE SCHEMA IF NOT EXISTS bzp")
        conn.execute(f"DROP SCHEMA IF EXISTS {NEXT}, {OLD} CASCADE")  # left by a failed rebuild or a crash before DROP
        apply_schema(conn, NEXT)
        try:
            conn.execute(f"SET search_path TO {NEXT}")
            stats = _ingest(conn, Path(raw_root)) | {"rebuild": True}
        finally:
            with contextlib.suppress(psycopg.Error):  # a broken connection: keep the real error
                if not conn.closed:
                    conn.execute("SET search_path TO bzp")
        _swap(conn)
    return stats


def _ingest(conn, root):
    """Every page not yet read into the schema on the search_path, then its refresh."""
    stats = {"files": 0, "skipped": 0,
             "rows": {t: 0 for t in ("ContractNotice", "TenderResultNotice", "NoticeUpdateNotice")}}
    conn.execute("SET synchronous_commit = off")  # derived data: a crash loses only the last pages, re-read next run
    done_paths = {p for (p,) in conn.execute("SELECT path FROM ingested WHERE day_done = 1")}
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
