"""SQLite derived from the raw BZP store (rebuildable): schema, `ingest(raw_root, profile)`, view `result_lot` (docs/architecture.md)."""

import gzip
import hashlib
import json
import sqlite3
import zlib
from pathlib import Path

from przetargi import bzp, profile as prof

DB = Path(__file__).resolve().parents[2] / "data" / "przetargi.db"

NOTICE = ["bzp_number", "notice_type", "tender_id", "object_id", "published_at", "deadline_utc", "order_type",
          "main_cpv", "cpvs", "buyer_name", "buyer_id", "province", "title", "parsed",
          "platform_url", "description", "conditions_text", "conditions_status", "wadium_required", "wadium_text",
          "wadium_pln", "duration_days", "cn_number", "non_pln", "page_path"]
LOT = ["bzp_number", "part_no", "estimate_pln", "price_weight", "weight_mode", "outcome", "cancel_reason",
       "offers", "lowest_pln", "winning_pln", "winner_name", "winner_id", "contract_pln"]
CRITERION = ["bzp_number", "part_no", "idx", "name", "weight", "is_price"]
DATA = ("ingested", "meta", "notice", "lot", "criterion", "cpv")  # llm_cache belongs to llm.py and survives --rebuild

SCHEMA = """
CREATE TABLE IF NOT EXISTS ingested(path TEXT PRIMARY KEY, rows INT, day_done INT);
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS notice(bzp_number TEXT PRIMARY KEY,
  notice_type TEXT NOT NULL CHECK(notice_type IN ('ContractNotice','TenderResultNotice','NoticeUpdateNotice')),
  tender_id TEXT NOT NULL, object_id TEXT NOT NULL, published_at TEXT NOT NULL, deadline_utc TEXT,
  order_type TEXT, main_cpv TEXT, cpvs TEXT, buyer_name TEXT, buyer_id TEXT, province TEXT, title TEXT,
  parsed INT NOT NULL DEFAULT 0, platform_url TEXT, description TEXT, conditions_text TEXT,
  conditions_status TEXT CHECK(conditions_status IN ('stated','pointer_only','none')),
  wadium_required INT, wadium_text TEXT, wadium_pln REAL,
  duration_days INT,              -- CN 4.2.10 contract duration (bzp.duration_days)
  cn_number TEXT,                 -- result 2.14: the CN it names; only for the report's join check
  non_pln INT NOT NULL DEFAULT 0, -- money fields in another currency (stored as NULL)
  page_path TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS notice_tender ON notice(tender_id, notice_type);
CREATE TABLE IF NOT EXISTS lot(bzp_number TEXT, part_no INT, estimate_pln REAL, price_weight REAL, weight_mode TEXT,
  outcome TEXT CHECK(outcome IN ('award','cancelled','unresolved')), cancel_reason TEXT,
  offers INT, lowest_pln REAL, winning_pln REAL, winner_name TEXT, winner_id TEXT, contract_pln REAL, PRIMARY KEY(bzp_number, part_no));
CREATE TABLE IF NOT EXISTS cpv(code TEXT PRIMARY KEY, name TEXT);  -- names as BZP's cpvCode spells them
CREATE TABLE IF NOT EXISTS criterion(bzp_number TEXT, part_no INT, idx INT, name TEXT, weight REAL, is_price INT,
  PRIMARY KEY(bzp_number, part_no, idx));
-- the only result↔CN join (I9): latest CN of the tender; criteria from the same part, or from a single-part CN;
-- CN estimate only from the same part, never from a single-part CN onto a multi-part result; else the result's own
-- estimate (estimate_src); one row per (tender_id, part_no): the latest result notice (an early one is often unresolved)
DROP VIEW IF EXISTS result_lot;
CREATE VIEW result_lot AS
SELECT r.bzp_number, r.tender_id, r.published_at, r.main_cpv, r.cpvs, r.buyer_name, r.buyer_id, r.province, r.title,
  r.order_type, r.cn_number, l.part_no, l.outcome, l.cancel_reason, l.offers, l.lowest_pln,
  l.winning_pln, l.winner_name, l.winner_id, l.contract_pln,
  r.cn AS cn_bzp_number, c.part_no AS cn_part_no, c.price_weight, c.weight_mode,
  COALESCE(ce.estimate_pln, l.estimate_pln) AS estimate_pln,
  CASE WHEN ce.estimate_pln IS NOT NULL THEN 'cn' WHEN l.estimate_pln IS NOT NULL THEN 'result' END AS estimate_src
FROM (SELECT n.*,
        (SELECT bzp_number FROM notice x WHERE x.tender_id = n.tender_id AND x.notice_type = 'ContractNotice'
         ORDER BY x.published_at DESC LIMIT 1) AS cn,
        (SELECT count(*) FROM lot WHERE lot.bzp_number = n.bzp_number) AS r_parts,
        (SELECT count(*) FROM lot WHERE lot.bzp_number =
           (SELECT bzp_number FROM notice x WHERE x.tender_id = n.tender_id AND x.notice_type = 'ContractNotice'
            ORDER BY x.published_at DESC LIMIT 1)) AS cn_parts
      FROM notice n WHERE n.notice_type = 'TenderResultNotice') r
JOIN lot l ON l.bzp_number = r.bzp_number
LEFT JOIN lot c ON c.bzp_number = r.cn AND (c.part_no = l.part_no OR r.cn_parts = 1)
LEFT JOIN lot ce ON ce.bzp_number = r.cn AND ce.part_no = l.part_no AND (r.cn_parts > 1 OR r.r_parts = 1)
WHERE NOT EXISTS (SELECT 1 FROM notice n2 JOIN lot l2 ON l2.bzp_number = n2.bzp_number
  WHERE n2.tender_id = r.tender_id AND n2.notice_type = 'TenderResultNotice' AND l2.part_no = l.part_no
    AND (n2.published_at, n2.bzp_number) > (r.published_at, r.bzp_number));
"""


def connect(path=DB):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path, timeout=30)  # wait for a concurrent writer instead of "database is locked"
    conn.executescript(SCHEMA)
    if "duration_days" not in {r[1] for r in conn.execute("PRAGMA table_info(notice)")}:  # a DB from before the column;
        conn.execute("ALTER TABLE notice ADD COLUMN duration_days INT")             # filled by `ingest --rebuild`
    return conn


def keep_hash(profile):
    """Hash of what `profile.keeps` reads: every pool key but `share` (cpv, keywords, main_cpv_only)."""
    keep = {p: {k: v for k, v in profile["pools"][p].items() if k != "share"} for p in prof.POOLS}
    return hashlib.sha256(json.dumps(keep, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def rebuild(conn):
    for t in DATA:
        conn.execute(f"DELETE FROM {t}")


def _parse(rec, profile):
    meta = bzp.metadata(rec)
    if not prof.keeps(meta, profile) or meta["notice_type"] == "NoticeUpdateNotice":
        return meta, [], []
    if meta["notice_type"] == "ContractNotice":
        return bzp.parse_cn(rec)
    notice, lots = bzp.parse_result(rec)
    return notice, lots, []


def _store(conn, notice, lots, criteria):
    """Latest published_at wins per bzp_number; an older version is ignored, an equal one (re-read page) replaces."""
    old = conn.execute("SELECT published_at FROM notice WHERE bzp_number = ?", (notice["bzp_number"],)).fetchone()
    if old and old[0] > notice["published_at"]:
        return
    conn.execute("DELETE FROM lot WHERE bzp_number = ?", (notice["bzp_number"],))
    conn.execute("DELETE FROM criterion WHERE bzp_number = ?", (notice["bzp_number"],))
    conn.execute(f"INSERT OR REPLACE INTO notice({','.join(NOTICE)}) VALUES ({','.join('?' * len(NOTICE))})",
                 [notice.get(k, 0 if k in ("parsed", "non_pln") else None) for k in NOTICE])
    conn.executemany(f"INSERT INTO lot({','.join(LOT)}) VALUES ({','.join('?' * len(LOT))})",
                     [[x.get(k) for k in LOT] for x in lots])
    conn.executemany("INSERT OR IGNORE INTO cpv VALUES (?, ?)", notice.get("cpv_names", {}).items())
    conn.executemany(f"INSERT INTO criterion VALUES ({','.join('?' * len(CRITERION))})",
                     [[x[k] for k in CRITERION] for x in criteria])


def ingest(conn, raw_root, profile, rebuild_all=False):
    """Walk <raw_root>/<NoticeType>/<day>/page-NNN.json.gz into the DB. Done-day pages are read once; pages of a non-done
    day are re-read every time (the fetcher may still be writing it). Read-only on the raw store.
    Returns {"files": read, "skipped": undecodable non-done pages, "rows": {type: records read}}."""
    h = keep_hash(profile)
    row = conn.execute("SELECT value FROM meta WHERE key = 'keep_hash'").fetchone()
    if rebuild_all or not row or row[0] != h:  # changed keep-set → every page re-parsed
        rebuild(conn)
        conn.execute("INSERT INTO meta VALUES ('keep_hash', ?)", (h,))
        conn.commit()
    done_paths = {p for (p,) in conn.execute("SELECT path FROM ingested WHERE day_done = 1")}
    stats = {"files": 0, "skipped": 0, "rows": {t: 0 for t in ("ContractNotice", "TenderResultNotice", "NoticeUpdateNotice")}}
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
            for rec in recs:
                notice, lots, criteria = _parse(rec, profile)
                _store(conn, notice | {"page_path": rel}, lots, criteria)
                stats["rows"][notice["notice_type"]] += 1
            conn.execute("INSERT OR REPLACE INTO ingested VALUES (?, ?, ?)", (rel, len(recs), int(done)))
            conn.commit()  # one transaction per page: an interrupted ingest resumes at the next page
            stats["files"] += 1
    return stats
