"""db.ingest over a tmp raw tree built from verbatim fixtures (gzipped pages). Each test name says the regression it catches."""

import datetime as dt
import gzip
import json
import os
import subprocess
import sys
import time
import zlib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import psycopg
import pytest

from przetargi import bzp, cli, db, profile

FIX = Path(__file__).resolve().parents[1] / "fixtures" / "bzp"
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


def rows(conn, sql, *a):
    return conn.execute(sql, a).fetchall()


def test_result_joins_cn_by_tender_id(tmp_path, conn):
    page(tmp_path, "ContractNotice", "2026-08-12", [rec(CN)])
    page(tmp_path, "TenderResultNotice", "2026-11-02", [rec(RESULT)])
    db.ingest(conn, tmp_path)
    assert rows(conn, "SELECT bzp_number, cn_bzp_number, cn_number, price_weight, winning_pln FROM result_lot") == [
        ("2026/BZP 00514730", "2026/BZP 00388815", "2026/BZP 00388815", 45.0, 449519.49)]


def test_multipart_prices_stay_in_part(tmp_path, conn):
    tid = rec(MULTI_RESULT)["tenderId"]
    page(tmp_path, "ContractNotice", "2026-03-01", [rec("contract_notice_part_estimate_2026-BZP-00239044", tenderId=tid)])
    page(tmp_path, "TenderResultNotice", "2026-11-03", [rec(MULTI_RESULT)])
    db.ingest(conn, tmp_path)
    q = "SELECT part_no, outcome, offers, winning_pln, estimate_pln, estimate_src FROM result_lot ORDER BY part_no"
    assert rows(conn, q) == [(1, "cancelled", None, None, 40000.0, "cn"), (2, "award", 2, 82542.78, 25000.0, "cn")]
    # a single-part CN (estimate 184700.05): its criteria apply to every result part, its estimate (a price) to none;
    # each part keeps the result's own 4.5.5 value
    single = rec(SINGLE_CN, tenderId=tid, publicationDate="2026-09-01T00:00:00Z")
    page(tmp_path, "ContractNotice", "2026-09-01", [single])
    db.ingest(conn, tmp_path)
    assert rows(conn, "SELECT part_no, price_weight, estimate_pln, estimate_src FROM result_lot ORDER BY part_no") == [
        (1, 60.0, 53003.6, "result"), (2, 60.0, 80325.0, "result")]


def test_single_part_cn_estimate_not_onto_result_part_3(tmp_path, conn):
    r = rec("tender_result_notice_section_v_subset_2026-BZP-00520918")  # one lot, part 3
    page(tmp_path, "ContractNotice", "2026-09-01", [rec(SINGLE_CN, tenderId=r["tenderId"])])
    page(tmp_path, "TenderResultNotice", "2026-11-03", [r])
    db.ingest(conn, tmp_path)
    assert rows(conn, "SELECT part_no, estimate_pln, estimate_src FROM result_lot") == [(3, 17564.42, "result")]


def test_only_latest_result_notice_per_tender_part(tmp_path, conn):
    """Also within one second, for the result notice and the CN version it joins: the fraction decides, not the bzp
    number (the earlier notice has the higher one)."""
    tid = rec(RESULT)["tenderId"]
    cancelled = "tender_result_notice_cancelled_2026-BZP-00516880"
    early = rec(cancelled, tenderId=tid, publicationDate="2026-10-01T00:00:00Z")
    page(tmp_path, "TenderResultNotice", "2026-10-01", [early])
    page(tmp_path, "TenderResultNotice", "2026-11-02", [rec(RESULT)])
    db.ingest(conn, tmp_path)
    assert rows(conn, "SELECT bzp_number, outcome FROM result_lot") == [("2026/BZP 00514730", "award")]
    stamp = "2026-11-05T10:00:00"
    page(tmp_path, "TenderResultNotice", "2026-11-05", [
        rec(cancelled, tenderId=tid, publicationDate=f"{stamp}Z", bzpNumber="2026/BZP 00600002"),
        rec(RESULT, publicationDate=f"{stamp}.5Z", bzpNumber="2026/BZP 00600001")])
    page(tmp_path, "ContractNotice", "2026-11-05", [
        rec(CN, tenderId=tid, publicationDate=f"{stamp}Z", bzpNumber="2026/BZP 00388814"),
        rec(CN, tenderId=tid, publicationDate=f"{stamp}.5Z", bzpNumber="2026/BZP 00388816")])
    db.ingest(conn, tmp_path)
    assert rows(conn, "SELECT bzp_number, outcome, cn_bzp_number FROM result_lot") == [
        ("2026/BZP 00600001", "award", "2026/BZP 00388816")]


def test_older_version_of_a_notice_ignored(tmp_path, conn):
    """Also within one second: BZP sends 0–7 fraction digits, and as text `…:00Z` sorted after `…:00.2371758Z`."""
    page(tmp_path, "ContractNotice", "2026-08-12", [rec(CN, orderObject="new")])
    page(tmp_path, "ContractNotice", "2026-08-13", [rec(CN, orderObject="old", publicationDate="2026-01-01T00:00:00Z")])
    db.ingest(conn, tmp_path)
    assert rows(conn, "SELECT title FROM notice") == [("new",)]
    page(tmp_path, "ContractNotice", "2026-09-01", [rec(CN, orderObject="later", publicationDate="2026-09-01T10:00:00.2371758Z")])
    page(tmp_path, "ContractNotice", "2026-09-02", [rec(CN, orderObject="same second", publicationDate="2026-09-01T10:00:00Z")])
    db.ingest(conn, tmp_path)
    assert rows(conn, "SELECT title FROM notice") == [("later",)]


def test_result_without_cn_stays_in_result_lot(tmp_path, conn):
    page(tmp_path, "TenderResultNotice", "2026-11-02", [rec(RESULT)])
    db.ingest(conn, tmp_path)
    assert rows(conn, "SELECT main_cpv, offers, cn_bzp_number, price_weight FROM result_lot") == [
        ("72000000-5", 6, None, None)]


def test_second_ingest_of_done_day_reads_nothing_and_counts_unchanged(tmp_path, conn):
    page(tmp_path, "ContractNotice", "2026-08-12", [rec(CN)])
    page(tmp_path, "TenderResultNotice", "2026-11-02", [rec(RESULT)])
    assert db.ingest(conn, tmp_path)["files"] == 2
    counts = [rows(conn, f"SELECT count(*) FROM {t}") for t in ("notice", "lot", "criterion")]
    assert db.ingest(conn, tmp_path)["files"] == 0
    assert [rows(conn, f"SELECT count(*) FROM {t}") for t in ("notice", "lot", "criterion")] == counts


def test_every_notice_parsed(tmp_path, conn):
    """No profile decides what is parsed: a filter would starve other users' pools (ADR 0001 T6)."""
    page(tmp_path, "ContractNotice", "2026-08-12", [rec(CN), rec("contract_notice_cpv73_2026-BZP-00517340")])
    page(tmp_path, "TenderResultNotice", "2026-11-02", [rec(RESULT)])
    page(tmp_path, "NoticeUpdateNotice", "2026-10-29", [rec("notice_update_notice_deadline_2026-BZP-00514628"),
                                                        rec("notice_update_notice_wadium_2026-BZP-00148398")])
    db.ingest(conn, tmp_path)
    assert rows(conn, "SELECT notice_type, count(*), sum(parsed) FROM notice GROUP BY 1 ORDER BY 1") == [
        ("ContractNotice", 2, 2), ("NoticeUpdateNotice", 2, 2), ("TenderResultNotice", 1, 1)]
    assert rows(conn, "SELECT count(DISTINCT bzp_number) FROM lot") == [(3,)]


def test_ingest_cli_runs_without_profile_toml(tmp_path, monkeypatch, capsys, conn):
    """B2: ingest must not need a profile (ADR 0001 T25)."""
    page(tmp_path / "raw", "ContractNotice", "2026-08-12", [rec(CN)])
    monkeypatch.setattr(profile, "PROFILE", tmp_path / "missing.toml")
    monkeypatch.setattr(db, "connect", lambda: conn)
    with pytest.raises(SystemExit):
        cli.main(["check"])  # the profile really is unreadable here
    cli.main(["ingest", "--root", str(tmp_path / "raw")])
    assert "ContractNotice: 1 notices, 1 parsed" in capsys.readouterr().out


def test_corrupt_page_skipped_in_non_done_day_raises_in_done_day(tmp_path, conn):
    d = page(tmp_path, "ContractNotice", "2026-11-07", [rec(CN)], done=False)
    (d / "page-001.json.gz").write_bytes(b"\x1f\x8bnot gzip")
    stats = db.ingest(conn, tmp_path)
    assert stats["skipped"] == 1 and stats["rows"]["ContractNotice"] == 1
    assert db.ingest(conn, tmp_path)["files"] == 1  # non-done pages are re-read every ingest
    (d / ".done").write_text("1")
    with pytest.raises((OSError, EOFError, zlib.error, ValueError)):
        db.ingest(conn, tmp_path)


def test_failed_rebuild_keeps_index(tmp_path, database):
    """ADR 0001 T24, on committed state: a rebuild that clears or swaps `bzp` before every page is read leaves a partial
    index when a done-day page turns out corrupt; a DROP of the old index inside the swap leaves every new reader
    waiting behind one long reader; a rebuild needs an existing `bzp`; a rebuild touches schema `app` (user data)."""
    page(tmp_path, "ContractNotice", "2026-08-12", [rec(CN)])
    page(tmp_path, "TenderResultNotice", "2026-11-02", [rec(RESULT)])
    dsn = database("_t24")
    index = "SELECT (SELECT count(*) FROM ingested), (SELECT count(*) FROM notice), (SELECT count(*) FROM lot), " \
            "(SELECT count(*) FROM result_lot)"
    schemas = "SELECT nspname FROM pg_namespace WHERE nspname LIKE %s ORDER BY 1"
    dropping = "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' " \
               "AND query LIKE 'DROP SCHEMA%%'"
    with db.connect(dsn) as writer, db.connect(dsn) as reader:
        db.ingest(writer, tmp_path, rebuild_all=True)  # the first index of a fresh database
        writer.execute("INSERT INTO app.report VALUES ('u', 1, 'raport', now())")
        before = rows(reader, index)
        assert before == [(2, 2, 2, 1)]
        bad = page(tmp_path, "NoticeUpdateNotice", "2026-11-03", [])  # read after the CN page, before the result page
        (bad / "page-000.json.gz").write_bytes(b"\x1f\x8bnot gzip")
        with pytest.raises((OSError, EOFError, zlib.error, ValueError)):
            db.ingest(writer, tmp_path, rebuild_all=True)
        assert rows(reader, index) == before and rows(writer, "SHOW search_path") == [("bzp",)]
        page(tmp_path, "NoticeUpdateNotice", "2026-11-03", [rec("notice_update_notice_deadline_2026-BZP-00514628")])
        with ThreadPoolExecutor(1) as pool:
            with reader.transaction():  # a long reader holds the old index through the swap
                assert rows(reader, "SELECT count(*) FROM lot") == [(2,)]
                rebuild = pool.submit(db.ingest, writer, tmp_path, rebuild_all=True)
                with db.connect(dsn) as probe:
                    deadline = time.monotonic() + 30
                    while not rows(probe, dropping)[0][0] and time.monotonic() < deadline and not rebuild.done():
                        time.sleep(0.05)
                    assert rows(probe, dropping) == [(1,)]  # the writer waits on the reader's old tables
                    probe.execute("SET statement_timeout = '2s'")
                    assert rows(probe, index) == [(3, 3, 2, 1)]  # a new reader does not queue behind the DROP
                assert not rebuild.done()
            assert rebuild.result(timeout=30)["files"] == 3
        assert rows(writer, schemas, "bzp%") == [("bzp",)]
        assert rows(writer, "SELECT md FROM app.report") == [("raport",)]


def test_non_pln_amount_counted_not_dropped(tmp_path, conn):
    r = rec(RESULT)
    r["htmlBody"] = r["htmlBody"].replace("449519,49 PLN", "449519,49 EUR")
    page(tmp_path, "TenderResultNotice", "2026-11-02", [r])
    db.ingest(conn, tmp_path)
    assert rows(conn, "SELECT non_pln FROM notice") == [(3,)]  # highest, winning and contract value carry the EUR amount
    assert rows(conn, "SELECT winning_pln FROM result_lot") == [(None,)]
    assert bzp.non_pln("Zgodnie z pkt 13 SWZ", "art. 255 PZP", "1 000,00 zł") == 0  # not currencies


def test_money_round_trips_exactly(conn):
    """ADR 0001 T7: money in real/float4 turned 449519.49 into 449519.5; numeric(15,2) keeps the grosze."""
    amounts = [449519.49, 9542311706.12, 0.01]
    db._store(conn, [({"bzp_number": "R1", "notice_type": "TenderResultNotice", "tender_id": "t", "object_id": "o",
                       "published_at": "2026-11-02T00:00:00Z", "page_path": "p", "wadium_pln": amounts[0]},
                      [{"bzp_number": "R1", "part_no": i + 1, "outcome": "award", "estimate_pln": a, "lowest_pln": a,
                        "winning_pln": a, "contract_pln": a} for i, a in enumerate(amounts)], [])])
    db.refresh(conn)
    assert rows(conn, "SELECT wadium_pln::text FROM notice") == [("449519.49",)]
    assert rows(conn, "SELECT estimate_pln::text, lowest_pln::text, winning_pln::text, contract_pln::text FROM lot "
                      "ORDER BY part_no") == [(t, t, t, t) for t in ("449519.49", "9542311706.12", "0.01")]
    assert rows(conn, "SELECT winning_pln, estimate_pln FROM result_lot ORDER BY part_no") == [(a, a) for a in amounts]
    db._store(conn, [({"bzp_number": "R2", "notice_type": "TenderResultNotice", "tender_id": "t2", "object_id": "o",
                       "published_at": "2026-11-02T00:00:00Z", "page_path": "p", "wadium_pln": 0.1},
                      [{"bzp_number": "R2", "part_no": i + 1, "estimate_pln": a, "lowest_pln": a, "winning_pln": a,
                        "contract_pln": a} for i, a in enumerate((0.1, 0.2))], [])])
    # double precision sums to 0.30000000000000004 (and float4 rounds 449519.49 above): only numeric(15,2) is exact
    assert rows(conn, "SELECT sum(estimate_pln)::text, sum(lowest_pln)::text, sum(winning_pln)::text, "
                      "sum(contract_pln)::text, sum(estimate_pln + wadium_pln)::text FROM lot "
                      "JOIN notice USING (bzp_number) WHERE bzp_number = 'R2'") == [("0.30",) * 4 + ("0.50",)]


def test_same_number_twice_in_one_page_keeps_the_last(tmp_path, conn):
    """ADR 0001 T8: a page-batched writer inserted both versions of one notice (or failed on the duplicate key)."""
    page(tmp_path, "ContractNotice", "2026-08-12", [rec(CN, orderObject="first"), rec(CN, orderObject="second"),
                                                    rec(CN, orderObject="older", publicationDate="2026-01-01T00:00:00Z")])
    db.ingest(conn, tmp_path)
    assert rows(conn, "SELECT title FROM notice") == [("second",)]
    stamp = "2026-09-01T10:00:00"  # one second: a fraction is later than none
    page(tmp_path, "ContractNotice", "2026-09-01", [rec(CN, orderObject="later", publicationDate=f"{stamp}.2371758Z"),
                                                    rec(CN, orderObject="same second", publicationDate=f"{stamp}Z")])
    db.ingest(conn, tmp_path)
    assert rows(conn, "SELECT title FROM notice") == [("later",)]
    notice, lots, crit = bzp.parse_cn(rec(CN))
    assert rows(conn, "SELECT count(*) FROM lot") == [(len(lots),)]
    assert rows(conn, "SELECT count(*) FROM criterion") == [(len(crit),)]


def _waiting_on_lock(c):
    """Sessions waiting for db.LOCK in this database (pg_locks is cluster-wide)."""
    return c.execute("SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid = %s "
                     "AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
                     (db.LOCK,)).fetchone()[0]


def test_concurrent_ingests_serialise(tmp_path, conn, database):
    """ADR 0001 T18: two ingests at once on committed state (a daily job during the boot ingest) hit a unique violation
    or a deadlock on lot without the lock; a refresh of the populated view blocked every reader (plain, not
    CONCURRENTLY)."""
    raw = tmp_path / "raw"
    page(raw, "ContractNotice", "2026-08-12", [rec(CN)])
    page(raw, "TenderResultNotice", "2026-11-02", [rec(RESULT)], done=False)  # re-read by both, so both refresh
    dsn = database("_t18")
    argv = [sys.executable, "-c", "from przetargi.cli import main; main()", "ingest", "--root", str(raw)]
    with db.connect(dsn) as holder:
        with db.exclusive(holder):  # both start while the lock is held, so they really run at once
            procs = [subprocess.Popen(argv, env=os.environ | {"PRZETARGI_DSN": dsn}, stdout=subprocess.PIPE,
                                      stderr=subprocess.PIPE, text=True) for _ in range(2)]
            deadline = time.monotonic() + 30
            while _waiting_on_lock(holder) < 2 and time.monotonic() < deadline:
                time.sleep(0.05)
            assert _waiting_on_lock(holder) == 2
        outs = [p.communicate(timeout=60) for p in procs]
    assert [p.returncode for p in procs] == [0, 0], outs
    db.ingest(conn, raw)  # one ingest of the same store, in the rolled-back test database
    tables = ("ingested", "notice", "lot", "criterion", "cpv", "result_lot")
    with db.connect(dsn) as both:
        assert [rows(both, f"SELECT count(*) FROM {t}") for t in tables] == [rows(conn, f"SELECT count(*) FROM {t}")
                                                                              for t in tables]
    # the populated view is refreshed while a reader holds it: a plain refresh waits for the reader and times out
    with db.connect(dsn) as reader, db.connect(dsn) as writer, reader.transaction():
        reader.execute("SELECT count(*) FROM result_lot").fetchone()
        writer.execute("SET lock_timeout = '2s'")
        assert db.ingest(writer, raw)["files"] == 1  # the non-done page again, so result_lot is refreshed



def test_fingerprint_read_and_swap_happen_under_the_writer_lock(tmp_path, database, conn):
    """Two ingests started after a schema.sql change (the boot ingest and the daily timer) both read the old
    fingerprint before the lock and both rebuilt the index, ~40 min each (review round 2, A6); a swap outside the
    lock let a plain ingest queued behind the rebuild write into the old index during the DROP (round 2, C7)."""
    page(tmp_path, "ContractNotice", "2026-08-12", [rec(CN)])
    dsn = database("_a6")
    with db.connect(dsn) as holder, db.connect(dsn) as writer, ThreadPoolExecutor(1) as pool:
        db.ingest(holder, tmp_path, rebuild_all=True)
        holder.execute("COMMENT ON SCHEMA bzp IS 'an older schema.sql'")
        with db.exclusive(holder):  # a rebuild runs
            late = pool.submit(db.ingest, writer, tmp_path)
            deadline = time.monotonic() + 30
            while not _waiting_on_lock(holder) and time.monotonic() < deadline:
                time.sleep(0.05)
            assert _waiting_on_lock(holder) == 1
            holder.execute(f"COMMENT ON SCHEMA bzp IS '{db._fingerprint()}'")  # the rebuild is done
        assert late.result(timeout=30)["rebuild"] is False
    with pytest.raises(RuntimeError, match="writer lock"):
        db._swap(conn)


def test_refresh_catches_up_after_a_run_that_died_before_it(tmp_path, conn, monkeypatch):
    """Review of ADR 0001 commit 3: a run that committed pages and died before its refresh left result_lot behind the
    tables for good, because the next run read no page and skipped the refresh; and an ingest of an empty store left
    the view unpopulated, so reading it failed."""
    assert db.ingest(conn, tmp_path / "empty")["files"] == 0
    assert rows(conn, "SELECT count(*) FROM result_lot") == [(0,)]
    page(tmp_path, "ContractNotice", "2026-08-12", [rec(CN)])
    db.ingest(conn, tmp_path)
    page(tmp_path, "TenderResultNotice", "2026-11-02", [rec(RESULT)])

    def dies(c):
        raise KeyboardInterrupt

    refresh = db.refresh
    monkeypatch.setattr(db, "refresh", dies)
    with pytest.raises(KeyboardInterrupt):
        db.ingest(conn, tmp_path)  # the page is committed, the refresh never ran
    monkeypatch.setattr(db, "refresh", refresh)
    assert db.ingest(conn, tmp_path)["files"] == 0
    assert rows(conn, "SELECT bzp_number FROM result_lot") == [("2026/BZP 00514730",)]


def test_changed_schema_rebuilds_the_index(tmp_path, conn, monkeypatch):
    """CREATE … IF NOT EXISTS never replaced a changed view, table or CHECK, so a deployed index silently kept the old
    definition (review round 1, X4); an index from before the fingerprint was never rebuilt either."""
    page(tmp_path, "ContractNotice", "2026-08-12", [rec(CN)])
    page(tmp_path, "TenderResultNotice", "2026-11-02", [rec(RESULT)])
    assert db.ingest(conn, tmp_path)["rebuild"] is False
    before = rows(conn, "SELECT * FROM result_lot")
    changed = tmp_path / "schema.sql"
    changed.write_text(db.SCHEMA.read_text().replace("SELECT r.bzp_number, r.tender_id,", "SELECT r.bzp_number, "
                                                     "r.tender_id, 1 AS changed_column,"))
    monkeypatch.setattr(db, "SCHEMA", changed)
    stats = db.ingest(conn, tmp_path)
    assert stats["rebuild"] is True and stats["files"] == 2
    assert "changed_column" in rows(conn, "SELECT pg_get_viewdef('result_lot')")[0][0]
    assert [r[:2] + r[3:] for r in rows(conn, "SELECT * FROM result_lot")] == before
    assert db.ingest(conn, tmp_path)["rebuild"] is False
    conn.execute("COMMENT ON SCHEMA bzp IS NULL")
    assert db.ingest(conn, tmp_path)["rebuild"] is True


def test_session_timezone_is_utc_whatever_the_server_default(database):
    """Reports print and cast dates in the session zone; on a Europe/Warsaw server a 23:30Z notice moved to the next
    day and the comparables window shifted by 1-2 h (review round 2, F4)."""
    dsn = database("_tz")
    with psycopg.connect(dsn, autocommit=True) as admin:
        admin.execute("DO $$ BEGIN EXECUTE format('ALTER DATABASE %I SET timezone = ''Europe/Warsaw''', "
                      "current_database()); END $$")
    with psycopg.connect(dsn) as plain:
        assert plain.execute("SHOW timezone").fetchone()[0] == "Europe/Warsaw"
    with db.connect(dsn) as c:
        assert c.execute("SHOW timezone").fetchone()[0] == "UTC"
        assert c.execute("SELECT '2026-01-01T23:30:00Z'::timestamptz::date").fetchone()[0] == dt.date(2026, 1, 1)


def test_changed_app_sql_is_applied_without_a_rebuild(tmp_path, conn, monkeypatch):
    """The `app` DDL sat in the fingerprinted schema.sql: an additive `app` change cost a ~40 min index rebuild and
    took the service down for it (review commits 7-8, M1)."""
    page(tmp_path, "ContractNotice", "2026-08-12", [rec(CN)])
    assert db.ingest(conn, tmp_path)["rebuild"] is False
    changed = tmp_path / "app.sql"
    changed.write_text(db.APP.read_text() + "ALTER TABLE app.report ADD COLUMN IF NOT EXISTS probe int;\n")
    monkeypatch.setattr(db, "APP", changed)
    assert db.ingest(conn, tmp_path)["rebuild"] is False
    assert rows(conn, "SELECT count(*) FROM information_schema.columns WHERE table_schema = 'app' "
                      "AND table_name = 'report' AND column_name = 'probe'") == [(1,)]
