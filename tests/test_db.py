"""db.ingest over a tmp raw tree built from verbatim fixtures (gzipped pages). Each test name says the regression it catches."""

import gzip
import json
import zlib
from pathlib import Path

import pytest

from przetargi import bzp, db

FIX = Path(__file__).resolve().parents[1] / "fixtures" / "bzp"
KEEP_ALL = {"pools": {"core": {"cpv": [""], "keywords": []}, "explore": {"cpv": [], "keywords": []}}}
KEEP_NONE = {"pools": {"core": {"cpv": [], "keywords": []}, "explore": {"cpv": [], "keywords": []}}}
CN = "contract_notice_it72_criteria_2026-BZP-00388815"
RESULT = "tender_result_notice_it72_2026-BZP-00514730"
MULTI_RESULT = "tender_result_notice_multipart_mixed_2026-BZP-00516446"
SINGLE_CN = "contract_notice_value_wadium_2026-BZP-00515030"


def rec(name, **over):
    return json.loads((FIX / f"{name}.json").read_text())[0] | over


def page(root, ntype, day, recs, done=True, no=0):
    d = root / ntype / day
    d.mkdir(parents=True, exist_ok=True)
    (d / f"page-{no:03d}.json.gz").write_bytes(gzip.compress(json.dumps(recs).encode()))
    if done:
        (d / ".done").write_text(str(len(recs)))
    return d


@pytest.fixture
def conn(tmp_path):
    return db.connect(tmp_path / "t.db")


def rows(conn, sql, *a):
    return conn.execute(sql, a).fetchall()


def test_result_joins_cn_by_tender_id(tmp_path, conn):
    page(tmp_path, "ContractNotice", "2026-08-12", [rec(CN)])
    page(tmp_path, "TenderResultNotice", "2026-11-02", [rec(RESULT)])
    db.ingest(conn, tmp_path, KEEP_ALL)
    assert rows(conn, "SELECT bzp_number, cn_bzp_number, cn_number, price_weight, winning_pln FROM result_lot") == [
        ("2026/BZP 00514730", "2026/BZP 00388815", "2026/BZP 00388815", 45.0, 449519.49)]


def test_multipart_prices_stay_in_part(tmp_path, conn):
    tid = rec(MULTI_RESULT)["tenderId"]
    page(tmp_path, "ContractNotice", "2026-03-01", [rec("contract_notice_part_estimate_2026-BZP-00239044", tenderId=tid)])
    page(tmp_path, "TenderResultNotice", "2026-11-03", [rec(MULTI_RESULT)])
    db.ingest(conn, tmp_path, KEEP_ALL)
    q = "SELECT part_no, outcome, offers, winning_pln, estimate_pln, estimate_src FROM result_lot ORDER BY part_no"
    assert rows(conn, q) == [(1, "cancelled", None, None, 40000.0, "cn"), (2, "award", 2, 82542.78, 25000.0, "cn")]
    # a single-part CN (estimate 184700.05): its criteria apply to every result part, its estimate (a price) to none;
    # each part keeps the result's own 4.5.5 value
    single = rec(SINGLE_CN, tenderId=tid, publicationDate="2026-09-01T00:00:00Z")
    page(tmp_path, "ContractNotice", "2026-09-01", [single])
    db.ingest(conn, tmp_path, KEEP_ALL)
    assert rows(conn, "SELECT part_no, price_weight, estimate_pln, estimate_src FROM result_lot ORDER BY part_no") == [
        (1, 60.0, 53003.6, "result"), (2, 60.0, 80325.0, "result")]


def test_single_part_cn_estimate_not_onto_result_part_3(tmp_path, conn):
    r = rec("tender_result_notice_section_v_subset_2026-BZP-00520918")  # one lot, part 3
    page(tmp_path, "ContractNotice", "2026-09-01", [rec(SINGLE_CN, tenderId=r["tenderId"])])
    page(tmp_path, "TenderResultNotice", "2026-11-03", [r])
    db.ingest(conn, tmp_path, KEEP_ALL)
    assert rows(conn, "SELECT part_no, estimate_pln, estimate_src FROM result_lot") == [(3, 17564.42, "result")]


def test_only_latest_result_notice_per_tender_part(tmp_path, conn):
    tid = rec(RESULT)["tenderId"]
    early = rec("tender_result_notice_cancelled_2026-BZP-00516880", tenderId=tid, publicationDate="2026-10-01T00:00:00Z")
    page(tmp_path, "TenderResultNotice", "2026-10-01", [early])
    page(tmp_path, "TenderResultNotice", "2026-11-02", [rec(RESULT)])
    db.ingest(conn, tmp_path, KEEP_ALL)
    assert rows(conn, "SELECT bzp_number, outcome FROM result_lot") == [("2026/BZP 00514730", "award")]


def test_older_version_of_a_notice_ignored(tmp_path, conn):
    page(tmp_path, "ContractNotice", "2026-08-12", [rec(CN, orderObject="new")])
    page(tmp_path, "ContractNotice", "2026-08-13", [rec(CN, orderObject="old", publicationDate="2026-01-01T00:00:00Z")])
    db.ingest(conn, tmp_path, KEEP_ALL)
    assert rows(conn, "SELECT title FROM notice") == [("new",)]


def test_result_without_cn_stays_in_result_lot(tmp_path, conn):
    page(tmp_path, "TenderResultNotice", "2026-11-02", [rec(RESULT)])
    db.ingest(conn, tmp_path, KEEP_ALL)
    assert rows(conn, "SELECT main_cpv, offers, cn_bzp_number, price_weight FROM result_lot") == [
        ("72000000-5", 6, None, None)]


def test_second_ingest_of_done_day_reads_nothing_and_counts_unchanged(tmp_path, conn):
    page(tmp_path, "ContractNotice", "2026-08-12", [rec(CN)])
    page(tmp_path, "TenderResultNotice", "2026-11-02", [rec(RESULT)])
    assert db.ingest(conn, tmp_path, KEEP_ALL)["files"] == 2
    counts = [rows(conn, f"SELECT count(*) FROM {t}") for t in ("notice", "lot", "criterion")]
    assert db.ingest(conn, tmp_path, KEEP_ALL)["files"] == 0
    assert [rows(conn, f"SELECT count(*) FROM {t}") for t in ("notice", "lot", "criterion")] == counts


def test_changed_keep_set_reparses(tmp_path, conn):
    page(tmp_path, "ContractNotice", "2026-08-12", [rec(CN)])
    db.ingest(conn, tmp_path, KEEP_NONE)
    assert rows(conn, "SELECT parsed FROM notice") == [(0,)] and rows(conn, "SELECT count(*) FROM lot") == [(0,)]
    assert db.ingest(conn, tmp_path, KEEP_ALL)["files"] == 1
    assert rows(conn, "SELECT parsed FROM notice") == [(1,)] and rows(conn, "SELECT count(*) FROM lot") == [(1,)]


def test_keep_hash_covers_main_cpv_only_not_share():
    """Review B rubric 6: flipping main_cpv_only kept the hash, so notices it newly keeps stayed unparsed."""
    flip = {"pools": KEEP_ALL["pools"] | {"core": KEEP_ALL["pools"]["core"] | {"main_cpv_only": True}}}
    share = {"pools": KEEP_ALL["pools"] | {"core": KEEP_ALL["pools"]["core"] | {"share": 0.9}}}
    assert db.keep_hash(flip) != db.keep_hash(KEEP_ALL) and db.keep_hash(share) == db.keep_hash(KEEP_ALL)


def test_corrupt_page_skipped_in_non_done_day_raises_in_done_day(tmp_path, conn):
    d = page(tmp_path, "ContractNotice", "2026-11-07", [rec(CN)], done=False)
    (d / "page-001.json.gz").write_bytes(b"\x1f\x8bnot gzip")
    stats = db.ingest(conn, tmp_path, KEEP_ALL)
    assert stats["skipped"] == 1 and stats["rows"]["ContractNotice"] == 1
    assert db.ingest(conn, tmp_path, KEEP_ALL)["files"] == 1  # non-done pages are re-read every ingest
    (d / ".done").write_text("1")
    with pytest.raises((OSError, EOFError, zlib.error, ValueError)):
        db.ingest(conn, tmp_path, KEEP_ALL)


def test_non_pln_amount_counted_not_dropped(tmp_path, conn):
    r = rec(RESULT)
    r["htmlBody"] = r["htmlBody"].replace("449519,49 PLN", "449519,49 EUR")
    page(tmp_path, "TenderResultNotice", "2026-11-02", [r])
    db.ingest(conn, tmp_path, KEEP_ALL)
    assert rows(conn, "SELECT non_pln FROM notice") == [(3,)]  # highest, winning and contract value carry the EUR amount
    assert rows(conn, "SELECT winning_pln FROM result_lot") == [(None,)]
    assert bzp.non_pln("Zgodnie z pkt 13 SWZ", "art. 255 PZP", "1 000,00 zł") == 0  # not currencies
