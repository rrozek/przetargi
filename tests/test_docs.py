"""docs.py (ADR 0002) on the compose Postgres: selection (D1), fetch outcomes (D2, D3, D11), paying once (D10) and the
budget, with a stub adapter, a fake Http and a fake extract module. Each test name says the regression it catches."""

import datetime as dt
import gzip
import json
import re
from pathlib import Path
from types import SimpleNamespace

import pytest

from conftest import example
from przetargi import cards, convert, docs, platforms, store
from przetargi import extract as real_ex
from przetargi.platforms import Doc, Found, Unsupported
from przetargi.platforms.http import Deferred, Disallowed, TooLarge, Transient
from test_cards import CORE, EXPLORE, NOW, OPEN, cn, update

URL = "https://buyer.eb2b.com.pl/open-preview-auction.html/1/x"


class FakeHttp:
    def __init__(self, files=None, fail=None):
        self.files, self.fail, self.requests, self.past = files or {}, fail or {}, 0, []

    def gap_of(self, url):
        return 2.0

    def download(self, url, dest, past_robots=False, within=None):
        self.past.append(past_robots)
        assert within == ("eb2b.com.pl",)  # the stub adapter's DOMAINS
        if url in self.fail:
            raise self.fail[url]
        dest.write_bytes(self.files.get(url, b"%PDF " + url.encode()))
        return dest.stat().st_size


class Stub:
    """An adapter on eb2b.com.pl answering from `self.answer` (a Found or an exception), counting its calls."""
    DOMAINS = ("eb2b.com.pl",)
    MODE = "auto"

    def __init__(self, answer, log=None):
        self.answer, self.calls, self.log = answer, 0, log if log is not None else []

    def find(self, t, http):
        self.calls += 1
        self.log.append(self.DOMAINS[0])
        if isinstance(self.answer, Exception):
            raise self.answer
        return self.answer


@pytest.fixture
def tender(conn, monkeypatch):
    """An open CN on the stub's platform; returns (bzp_number, tender_id, install(answer) -> Stub)."""
    b = cn(conn, EXPLORE, 1, **OPEN)
    conn.execute("UPDATE notice SET platform_url = %s WHERE bzp_number = %s", (URL, b))
    tid = conn.execute("SELECT tender_id FROM notice WHERE bzp_number = %s", (b,)).fetchone()[0]

    def install(answer, mode="auto"):
        stub = Stub(answer)
        stub.MODE = mode
        monkeypatch.setattr(platforms, "ADAPTERS", (stub,))
        return stub
    return b, tid, install


FOUND = Found("https://buyer.eb2b.com.pl/p/1", (Doc("SWZ.pdf", "https://buyer.eb2b.com.pl/a/1"),
                                                 Doc("Umowa.docx", "https://buyer.eb2b.com.pl/a/2")))


def row(conn, tid):
    return conn.execute("SELECT status, reason, set_sha, docs, page_url FROM doc.tender WHERE tender_id = %s",
                        (tid,)).fetchone()


def test_only_selected_cards_are_fetched(conn):
    # D1: the fetch set is what cards.select puts on some stored profile's cards: an open in-profile tender of either
    # user; never a closed one, nor one no profile wants
    open_core = cn(conn, CORE, 1, **OPEN)
    cn(conn, CORE, 2, orderObject="Usługi doradcze w zakresie systemów IT, postępowanie zamknięte")  # closed at NOW
    explore = cn(conn, EXPLORE)
    it = example()
    store.UserStore(conn, "u1").save_profile({k: v for k, v in it.items() if k != "feedback"} | {
        "pools": it["pools"] | {"explore": it["pools"]["explore"] | {"cpv": ["99"], "keywords": []}}})
    assert docs.matches(conn, NOW) == [open_core]
    store.UserStore(conn, "u2").save_profile({k: v for k, v in it.items() if k != "feedback"})
    assert set(docs.matches(conn, NOW)) == {open_core, explore}


def test_fetched_documents_and_set_sha(conn, tender, tmp_path):
    b, tid, install = tender
    install(FOUND)
    stats = docs.fetch(conn, [b], root=tmp_path, http=FakeHttp())
    status, _, sha, listed, page = row(conn, tid)
    assert (status, page) == ("fetched", FOUND.page_url) and sum(stats.values()) >= 1
    assert [d["fetched"] for d in listed] == [True, True]
    assert sorted(p.name for p in (tmp_path / tid / sha / "in").iterdir()) == ["00-SWZ.pdf", "01-Umowa.docx"]


def test_error_page_instead_of_file_is_not_a_document(conn, tender, tmp_path):
    # a platform answering 200 with an HTML error page (expired session token) must not become a "document"
    b, tid, install = tender
    install(FOUND)
    page = b"<!DOCTYPE html><html><body>Podany plik nie zosta\xc5\x82 znaleziony</body></html>"
    limit = b'{"success":false,"msg":"Przekroczono dozwolony limit pobierania plik\\u00f3w"}'
    docs.fetch(conn, [b], root=tmp_path, http=FakeHttp(files={FOUND.docs[0].url: page, FOUND.docs[1].url: limit}))
    assert [d["fetched"] for d in row(conn, tid)[3]] == [False, False]


def test_login_recorded_and_not_retried(conn, tender, tmp_path):
    # D2: a wall ends the tender; the next run sends nothing to that platform for it
    b, tid, install = tender
    stub = install(Unsupported("login", "x"))
    docs.fetch(conn, [b], root=tmp_path, http=FakeHttp())
    docs.fetch(conn, [b], root=tmp_path, http=FakeHttp())
    assert row(conn, tid)[:2] == ("unsupported", "login: x") and stub.calls == 1


ALL_DOCS = [d.url for d in FOUND.docs]


@pytest.mark.parametrize("answer, fail, status, attempts, calls", [
    (FOUND, {}, "fetched", 1, 1),
    (FOUND, {u: Disallowed(u) for u in ALL_DOCS}, "listed", 1, 1),  # D11: robots.txt forbids every file
    (Unsupported("login", "x"), {}, "unsupported", 1, 1),  # D2: a wall is final
    (Disallowed("listing"), {}, "unsupported", 1, 1),  # the listing page itself is disallowed
    (ValueError("layout"), {}, "error", docs.MAX_ATTEMPTS, docs.MAX_ATTEMPTS),  # a page the adapter cannot parse
    (Transient("503"), {}, "failed", docs.MAX_ATTEMPTS, docs.MAX_ATTEMPTS),
    (FOUND, {u: Transient("503") for u in ALL_DOCS}, "failed", docs.MAX_ATTEMPTS, docs.MAX_ATTEMPTS),  # no file came
    (Deferred("eb2b.com.pl"), {}, "deferred", 0, docs.MAX_ATTEMPTS + 1),  # nothing sent: never counts, never final
])
def test_outcome_table(conn, tender, tmp_path, answer, fail, status, attempts, calls):
    # which outcome is final and which is requested again on the next run, and how many runs that takes
    b, tid, install = tender
    stub = install(answer)
    for _ in range(docs.MAX_ATTEMPTS + 1):
        docs.fetch(conn, [b], root=tmp_path, http=FakeHttp(fail=fail))
    got = conn.execute("SELECT status, attempts FROM doc.tender WHERE tender_id = %s", (tid,)).fetchone()
    assert (*got, stub.calls) == (status, attempts, calls)


class BadRobots(FakeHttp):
    def gap_of(self, url):
        if "eb2b" in url:
            raise TooLarge(url)
        return 2.0


class SlowRobots(FakeHttp):
    def gap_of(self, url):
        return 900.0 if "eb2b" in url else 2.0  # platformazakupowa's real Crawl-delay


@pytest.mark.parametrize("http", [BadRobots(), SlowRobots()], ids=["bad_robots", "crawl_delay"])
def test_slow_and_bad_robots_domains_go_last(conn, tender, tmp_path, monkeypatch, http):
    # a robots.txt that cannot be read (over MAX_PAGE) never ends the run, and neither it nor a long Crawl-delay
    # starves the rest: that domain's tenders go after every other domain's, whatever the input order
    b = tender[0]
    order = []
    eb2b = Stub(FOUND, order)
    other = Stub(Found("https://x.logintrade.net/p/1", (Doc("SWZ.pdf", "https://x.logintrade.net/a/1"),)), order)
    other.DOMAINS = ("logintrade.net",)
    monkeypatch.setattr(platforms, "ADAPTERS", (eb2b, other))
    b2 = cn(conn, EXPLORE, 2, **OPEN)
    conn.execute("UPDATE notice SET platform_url = 'https://x.logintrade.net/zapytania' WHERE bzp_number = %s", (b2,))
    docs.fetch(conn, [b, b2], root=tmp_path, http=http)
    assert order == ["logintrade.net", "eb2b.com.pl"]


def test_disallowed_downloads_make_tender_listed(conn, tender, tmp_path):
    # D11: robots.txt forbids the files; the tender keeps its list and link, nothing is downloaded
    b, tid, install = tender
    install(FOUND)
    docs.fetch(conn, [b], root=tmp_path, http=FakeHttp(fail={d.url: Disallowed(d.url) for d in FOUND.docs}))
    status, reason, sha, listed, page = row(conn, tid)
    assert (status, reason, sha, page) == ("listed", "robots", None, FOUND.page_url)
    assert [d["error"] for d in listed] == ["robots", "robots"]
    assert not (tmp_path / tid).exists() or not any((tmp_path / tid).iterdir())


def test_failed_refetch_and_failed_extract_keep_fields(conn, tender, tmp_path):
    # D3: a later transient failure keeps the documents and the extraction already known
    b, tid, install = tender
    install(FOUND)
    docs.fetch(conn, [b], root=tmp_path, http=FakeHttp())
    _, _, sha, listed, page = row(conn, tid)
    pages(tmp_path, tid, sha)
    docs.extract(conn, "m", root=tmp_path, ex=FakeEx())
    install(Transient("503"))
    docs.fetch(conn, [b], root=tmp_path, http=FakeHttp(), force=True)
    status, _, sha2, listed2, page2 = row(conn, tid)
    assert status == "failed" and (sha2, listed2, page2) == (sha, listed, page)
    docs.extract(conn, "m", root=tmp_path, ex=FakeEx(status="invalid"))  # nothing new to extract: no call, no change
    assert docs.for_tender(conn, tid, "m")["fields"] == FakeEx.FIELDS


class FakeEx:
    """The extract module's surface, counting paid calls."""
    SCHEMA_ID = "s1"
    ApiError, KeyRefused = real_ex.ApiError, real_ex.KeyRefused
    FIELDS = {"wadium": [{"tekst": "5 000 zł", "cytat": "wadium 5 000 zł", "plik": "SWZ.pdf", "strona": 1}]}

    def __init__(self, status="ok", usd=0.01, raises=None):
        self.status, self.usd, self.raises, self.calls = status, usd, raises, 0

    def pack(self, pages):
        return [pages], 0

    def worst_case(self, model, chunk):
        return 0.5

    def extract(self, pages, model, client=None):
        self.calls += 1
        if self.raises:
            raise self.raises
        return {"status": self.status, "fields": self.FIELDS if self.status == "ok" else None, "dropped": 0,
                "calls": 1, "input_tokens": 1000, "output_tokens": 100, "usd": self.usd, "truncated_pages": 0}


def pages(root, tid, sha, text="Wadium: wadium 5 000 zł wnosi się przed upływem terminu"):
    with gzip.open(root / tid / sha / "pages.jsonl.gz", "wt", encoding="utf-8") as f:
        f.write(json.dumps({"file": "SWZ.pdf", "page": 1, "text": text}) + "\n")


def fetched(conn, tender, tmp_path):
    b, tid, install = tender
    install(FOUND)
    docs.fetch(conn, [b], root=tmp_path, http=FakeHttp())
    sha = row(conn, tid)[2]
    pages(tmp_path, tid, sha)
    return tid, sha


def test_unconverted_set_waits_for_its_text(conn, tender, tmp_path):
    # D10: a set the converter has not reached yet is not stored as no_text (that row would be final)
    b, tid, install = tender
    install(FOUND)
    docs.fetch(conn, [b], root=tmp_path, http=FakeHttp())
    ex = FakeEx()
    assert docs.extract(conn, "m", root=tmp_path, ex=ex)["not converted yet"] == 1
    assert conn.execute("SELECT count(*) FROM doc.extraction").fetchone()[0] == 0
    pages(tmp_path, tid, row(conn, tid)[2])
    docs.extract(conn, "m", root=tmp_path, ex=ex)
    assert ex.calls == 1 and docs.for_tender(conn, tid, "m")["fields"] == FakeEx.FIELDS


def test_second_extract_run_pays_nothing(conn, tender, tmp_path):
    # D10: one paid extraction per (tender, set, model); another model is one more call
    tid, sha = fetched(conn, tender, tmp_path)
    ex = FakeEx()
    docs.extract(conn, "m", root=tmp_path, ex=ex)
    docs.extract(conn, "m", root=tmp_path, ex=ex)
    assert ex.calls == 1
    docs.extract(conn, "other", root=tmp_path, ex=ex)
    assert ex.calls == 2
    failed = FakeEx(status="invalid")  # a billed failure is stored and not paid again either
    conn.execute("DELETE FROM doc.extraction")
    docs.extract(conn, "m", root=tmp_path, ex=failed)
    docs.extract(conn, "m", root=tmp_path, ex=failed)
    assert failed.calls == 1 and docs.for_tender(conn, tid, "m")["fields"] is None


def test_api_error_row_keeps_its_spend_and_is_retried(conn, tender, tmp_path):
    # B1: a set cut short by an API error after a billed call counts in the month and is paid for again next run
    tid, sha = fetched(conn, tender, tmp_path)
    now = dt.datetime.now(dt.UTC)
    docs.extract(conn, "m", root=tmp_path, ex=FakeEx(status="api_error", usd=0.02))
    assert docs.month_usd(conn, now) == pytest.approx(0.02) and docs.for_tender(conn, tid, "m")["fields"] is None
    retry = FakeEx()
    docs.extract(conn, "m", root=tmp_path, ex=retry)
    assert retry.calls == 1 and docs.month_usd(conn, now) == pytest.approx(0.03)
    assert docs.for_tender(conn, tid, "m")["fields"] == FakeEx.FIELDS


def test_brief_serves_the_configured_model(conn, tender, tmp_path, monkeypatch):
    # one setting for the extracted and the served model: the brief shows what docs-extract paid for
    tid, _ = fetched(conn, tender, tmp_path)
    monkeypatch.setenv("PRZETARGI_EXTRACT_MODEL", "claude-sonnet-5-5")
    docs.extract(conn, root=tmp_path, ex=FakeEx())
    assert docs.for_tender(conn, tid)["fields"] == FakeEx.FIELDS
    monkeypatch.delenv("PRZETARGI_EXTRACT_MODEL")
    assert docs.for_tender(conn, tid)["fields"] is None


def test_brief_says_why_a_fetched_set_has_no_extract(conn, tender, tmp_path):
    # a scanned set (no text layer) will never get fields: the agent is told so, not "not ready yet"
    tid, sha = fetched(conn, tender, tmp_path)
    assert "jeszcze nie gotowy" in cards.documents_text(docs.for_tender(conn, tid, "m"))
    pages(tmp_path, tid, sha, text=" ")
    docs.extract(conn, "m", root=tmp_path, ex=FakeEx())
    d = docs.for_tender(conn, tid, "m")
    assert d["extraction"] == "no_text" and "skany" in cards.documents_text(d)
    # an api_error row keeps the partial fields of its billed calls: they are never served
    conn.execute("UPDATE doc.extraction SET status = 'api_error', fields = %s", (json.dumps(FakeEx.FIELDS),))
    d = docs.for_tender(conn, tid, "m")
    assert d["fields"] is None and "ponowiony" in cards.documents_text(d)


def test_unbilled_errors_write_nothing_and_a_refused_key_stops(conn, tender, tmp_path):
    # S5: only the SDK's API errors are transient; a refused key ends the step; a programming error propagates
    fetched(conn, tender, tmp_path)
    stats = docs.extract(conn, "m", root=tmp_path, ex=FakeEx(raises=real_ex.ApiError("OverloadedError status=529")))
    assert stats["api error OverloadedError"] == 1
    assert conn.execute("SELECT count(*) FROM doc.extraction").fetchone()[0] == 0
    with pytest.raises(docs.Stopped, match="refused the key"):
        docs.extract(conn, "m", root=tmp_path, ex=FakeEx(raises=real_ex.KeyRefused("AuthenticationError status=401")))
    with pytest.raises(KeyError):
        docs.extract(conn, "m", root=tmp_path, ex=FakeEx(raises=KeyError("tekst")))
    assert conn.execute("SELECT count(*) FROM doc.extraction").fetchone()[0] == 0


def test_extraction_request_holds_no_user_data(conn, tender, tmp_path):
    # T8 (ADR 0003 inv. 8): the dossier or a forwarded letter of a tracked tender reaches the extraction API
    tid, _ = fetched(conn, tender, tmp_path)
    user = store.UserStore(conn, "u")
    user.save_dossier({"firma": {"nazwa": "TOKEN-teczka", "nip": "5270010985"}})
    user.add_bid_line(tid, {"rodzaj": "pismo", "typ": "inne", "otrzymane": "2026-12-01", "tekst": "TOKEN-pismo"})
    sent = []

    class Recording(FakeEx):
        def extract(self, pages, model, client=None):
            sent.append(json.dumps(pages, ensure_ascii=False, default=str))
            return super().extract(pages, model, client)

    docs.extract(conn, "m", root=tmp_path, ex=Recording())
    assert sent and "Wadium" in sent[0] and not any("TOKEN" in x for x in sent)


def test_extract_stops_at_its_deadline_without_a_call(conn, tender, tmp_path):
    # the daily unit's 6 h: a tender not started before docs-extract's deadline is not sent (a kill could land
    # between a billed call and its row)
    fetched(conn, tender, tmp_path)
    ex = FakeEx()
    assert docs.extract(conn, "m", root=tmp_path, ex=ex, run_s=0)["deferred"] == 1
    assert ex.calls == 0 and conn.execute("SELECT count(*) FROM doc.extraction").fetchone()[0] == 0


def test_the_docs_steps_fit_the_daily_unit():
    # docs-fetch, docs-convert and docs-extract run one after another in the daily unit, after about an hour of fetch,
    # sync, ingest and reports; systemd kills the unit at its TimeoutStartSec (a span such as "6h" or "5h 30min")
    unit = (Path(__file__).parents[1] / "deploy" / "przetargi-daily.service").read_text()
    span = re.search(r"^TimeoutStartSec=(.+)$", unit, re.M)[1]
    assert re.fullmatch(r"(\s*\d+\s*(h|min|s))+\s*", span), span
    seconds = {"h": 3600, "min": 60, "s": 1}
    limit = sum(int(n) * seconds[u] for n, u in re.findall(r"(\d+)\s*(h|min|s)\b", span))
    assert docs.RUN_S + convert.RUN_S + docs.EXTRACT_S + 3600 < limit


def test_budget_reached_makes_no_call(conn, tender, tmp_path):
    # the owner's 50 USD/month: this month's spend + the worst case of the next tender must fit; last month's spend
    # does not count
    tid, sha = fetched(conn, tender, tmp_path)
    now = dt.datetime.now(dt.UTC)
    last_month = now.replace(day=1) - dt.timedelta(days=1)
    for t, usd, at in (("a", 30, last_month), ("b", 49.6, now)):
        conn.execute("INSERT INTO doc.extraction (tender_id, set_sha, model, status, schema_id, usd, at) "
                     "VALUES (%s, 'x', 'm', 'ok', 's1', %s, %s)", (t, usd, at))
    ex = FakeEx()
    with pytest.raises(docs.BudgetReached):
        docs.extract(conn, "m", budget=50, root=tmp_path, ex=ex)
    assert ex.calls == 0
    docs.extract(conn, "m", budget=50.2, root=tmp_path, ex=ex)
    assert ex.calls == 1


def test_other_platform_recorded_without_request(conn, tmp_path, monkeypatch):
    b = cn(conn, EXPLORE, 2, **OPEN)
    conn.execute("UPDATE notice SET platform_url = 'https://bip.example.pl/przetargi' WHERE bzp_number = %s", (b,))
    http = SimpleNamespace(requests=0, gap_of=None, download=None)
    stats = docs.fetch(conn, [b], root=tmp_path, http=http)
    assert stats["other_platform"] == 1 and http.requests == 0


def test_safe_names_stay_one_path_component():
    assert docs._safe("../../etc/passwd") == "_.._etc_passwd"
    assert "/" not in docs._safe("a/b\\c") and docs._safe("...") == "plik"


def test_prune_deletes_files_of_closed_tenders_only(conn, tender, tmp_path):
    # /privacy: document text is kept until the offer deadline; the doc rows stay
    b, tid, install = tender
    install(FOUND)
    docs.fetch(conn, [b], root=tmp_path, http=FakeHttp())
    assert docs.prune(conn, NOW, root=tmp_path) == 0 and (tmp_path / tid).exists()
    later = dt.datetime(2026, 12, 1, tzinfo=dt.UTC)  # past OPEN's 2026-11-20 deadline
    assert docs.prune(conn, later, root=tmp_path) == 1 and not (tmp_path / tid).exists()
    assert row(conn, tid)[0] == "fetched"


def test_adapter_gets_the_deadline_after_an_extension(conn, tender, tmp_path):
    # I1: platforms show the current deadline; matching on the CN's original one fails for every extended tender
    b, tid, install = tender
    stub = install(FOUND)
    seen = []
    stub.find = lambda t, http: seen.append(t.deadline) or FOUND
    new = dt.datetime(2026, 11, 27, 10, tzinfo=dt.UTC)
    update(conn, tid, 1, "2026-11-10", new)
    docs.fetch(conn, [b], root=tmp_path, http=FakeHttp(), now=NOW)
    assert seen == [new]


def test_every_adapter_declares_the_owners_access_mode():  # D11, the owner's decision of 2026-12-11
    assert {a.DOMAINS[0]: a.MODE for a in platforms.ADAPTERS} == {
        "ezamowienia.gov.pl": "auto", "ezamawiajacy.pl": "auto", "eb2b.com.pl": "auto",
        "logintrade.net": "on_demand", "platformazakupowa.pl": "list"}


@pytest.mark.parametrize("mode, requested, status, past", [
    ("list", False, "listed", None), ("list", True, "listed", None),  # never a download, even when asked
    ("on_demand", False, "listed", None),  # the nightly run only lists
    ("on_demand", True, "fetched", True),  # a user's request reads past robots.txt
    ("auto", True, "fetched", False),  # an auto platform keeps robots.txt for a requested tender too
])
def test_the_mode_decides_what_is_downloaded(conn, tender, tmp_path, mode, requested, status, past):
    b, tid, install = tender
    install(FOUND, mode)
    http = FakeHttp()
    docs.fetch(conn, [b], root=tmp_path, http=http, requested=requested)
    got = row(conn, tid)
    assert got[0] == status and (got[1] == mode if status == "listed" else got[2] is not None)
    assert http.past == ([] if past is None else [past, past])
    if status == "listed":
        assert [d["fetched"] for d in got[3]] == [False, False] and got[4] == FOUND.page_url


def test_a_request_reads_a_listed_tender_again_and_closes(conn, tender, tmp_path):
    b, tid, install = tender
    install(FOUND, "on_demand")
    docs.fetch(conn, [b], root=tmp_path, http=FakeHttp())
    assert row(conn, tid)[0] == "listed"
    assert docs.request(conn, b, NOW) == "queued" and docs.requested(conn, NOW) == [b]
    docs.fetch(conn, docs.requested(conn, NOW), root=tmp_path, http=FakeHttp(), requested=True)
    docs.requests_done(conn, [b], NOW)
    assert row(conn, tid)[0] == "fetched" and docs.requested(conn, NOW) == []
    assert docs.request(conn, b, NOW) == "already"


def test_a_deferred_request_stays_queued(conn, tender, tmp_path):
    b, tid, install = tender
    install(Deferred("quiet"), "on_demand")
    docs.request(conn, b, NOW)
    docs.fetch(conn, [b], root=tmp_path, http=FakeHttp(), requested=True)
    docs.requests_done(conn, [b], NOW)
    assert docs.requested(conn, NOW) == [b]
    assert docs.requested(conn, NOW + docs.REQUEST_TTL) == []  # not retried forever


def test_requests_refused_for_list_platforms_and_past_the_daily_limit(conn, tender, monkeypatch):
    b, tid, install = tender
    install(FOUND, "list")
    assert docs.request(conn, b, NOW) == "list" and docs.requested(conn, NOW) == []
    install(FOUND, "on_demand")
    monkeypatch.setattr(docs, "MAX_REQUESTS_DAY", 1)
    assert docs.request(conn, b, NOW) == "queued"
    assert docs.request(conn, b, NOW) == "queued"  # asked again while waiting: still queued, not "limit"
    b2 = cn(conn, EXPLORE, 2, **OPEN)
    conn.execute("UPDATE notice SET platform_url = %s WHERE bzp_number = %s", (URL, b2))
    assert docs.request(conn, b2, NOW) == "limit"
    assert docs.request(conn, b2, NOW + dt.timedelta(days=1, minutes=1)) == "queued"
    b3 = cn(conn, EXPLORE, 3, **OPEN)
    assert docs.request(conn, b3, NOW) == "other"
