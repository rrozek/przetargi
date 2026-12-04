"""fetch.py on a curl stub; pages are the verbatim fixtures. Each test name says the regression it catches."""

import datetime as dt
import gzip
import json
import subprocess
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import pytest

from przetargi import fetch

FIX = Path(__file__).resolve().parents[1] / "fixtures" / "bzp"
PAGE1 = (FIX / "list_contract_notice_2026-11-02_pagesize2_page1.json").read_bytes()
PAGE2 = (FIX / "list_contract_notice_2026-11-02_pagesize2_page2_searchafter.json").read_bytes()
EMPTY = (FIX / "list_empty_bad_searchafter.json").read_bytes()
PAST = dt.date(2026, 11, 2)
CN = "ContractNotice"


class Curl:
    """Stub for subprocess.run: answers are (http_code, body) or an exception; records each request's query."""

    def __init__(self, *answers):
        self.answers, self.calls = list(answers), []

    def __call__(self, argv, capture_output):
        self.calls.append({k: v[0] for k, v in parse_qs(urlsplit(argv[-1]).query).items()})
        a = self.answers.pop(0)
        if isinstance(a, Exception):
            raise a
        code, body, *rc = a  # optional 3rd item: curl exit code (28 = timeout)
        return subprocess.CompletedProcess(argv, rc[0] if rc else 0, body + fetch.MARK + f"{code} ".encode(), b"")


@pytest.fixture
def curl(monkeypatch):
    def install(*answers):
        stub = Curl(*answers)
        monkeypatch.setattr(fetch.subprocess, "run", stub)
        return stub

    monkeypatch.setattr(fetch.time, "sleep", lambda s: None)
    return install


def day_dir(root, day=PAST):
    return root / CN / day.isoformat()


def test_done_day_makes_no_request(tmp_path, curl):
    day_dir(tmp_path).mkdir(parents=True)
    (day_dir(tmp_path) / ".done").write_text("4")
    stub = curl(AssertionError("re-download of a done day"))
    assert fetch.fetch_day(PAST, CN, tmp_path, page_size=2) == 0
    assert stub.calls == []


def test_search_after_is_last_object_id_and_short_page_ends_day(tmp_path, curl):
    short = json.dumps(json.loads(PAGE2)[:1]).encode()
    stub = curl((200, PAGE1), (200, short), AssertionError("request after a short page"))
    assert fetch.fetch_day(PAST, CN, tmp_path, page_size=2) == 3
    assert len(stub.calls) == 2  # short page ends the day: no third request
    assert "SearchAfter" not in stub.calls[0]
    assert stub.calls[1]["SearchAfter"] == json.loads(PAGE1)[-1]["objectId"]
    d = day_dir(tmp_path)
    assert gzip.decompress((d / "page-000.json.gz").read_bytes()) == PAGE1  # verbatim, backfill layout
    assert gzip.decompress((d / "page-001.json.gz").read_bytes()) == short
    assert (d / ".done").read_text() == "3"


def test_empty_page_ends_day(tmp_path, curl):
    stub = curl((200, PAGE1), (200, PAGE2), (200, EMPTY))
    assert fetch.fetch_day(PAST, CN, tmp_path, page_size=2) == 4
    assert len(stub.calls) == 3
    assert (day_dir(tmp_path) / ".done").read_text() == "4"


def test_today_never_done(tmp_path, curl):
    today = dt.datetime.now(dt.timezone.utc).date()
    curl((200, EMPTY))
    fetch.fetch_day(today, CN, tmp_path, page_size=2)
    assert (day_dir(tmp_path, today) / "page-000.json.gz").exists()
    assert not (day_dir(tmp_path, today) / ".done").exists()


@pytest.mark.parametrize("code", [400, 401, 404])
def test_400_and_other_4xx_not_retried(tmp_path, curl, code):
    stub = curl((code, (FIX / "error_400_pagesize_over_500.json").read_bytes()), (200, EMPTY))
    with pytest.raises(fetch.FetchError, match=f"HTTP {code}"):
        fetch.fetch_day(PAST, CN, tmp_path, page_size=2)
    assert len(stub.calls) == 1


def test_5xx_and_403_retried_then_ok(tmp_path, curl):
    stub = curl((503, b"busy"), (403, b"<html>"), (200, EMPTY))
    assert fetch.fetch_day(PAST, CN, tmp_path, page_size=2) == 0
    assert len(stub.calls) == 3
    assert (day_dir(tmp_path) / ".done").read_text() == "0"


def test_gives_up_after_attempts(curl):
    curl(*[(502, b"")] * fetch.ATTEMPTS)
    with pytest.raises(fetch.FetchError, match="giving up"):
        fetch.get({"NoticeType": CN, "PageSize": 2})


def test_failure_mid_day_leaves_no_done(tmp_path, curl):
    curl((200, PAGE1), (400, b'{"error":"x"}'))
    with pytest.raises(fetch.FetchError):
        fetch.fetch_day(PAST, CN, tmp_path, page_size=2)
    d = day_dir(tmp_path)
    assert not (d / ".done").exists()
    assert sorted(p.name for p in d.iterdir()) == ["page-000.json.gz"]  # no .tmp, no page-001


def test_page_write_is_atomic_no_partial_page_on_failure(tmp_path, curl, monkeypatch):
    """Test audit 9 (I6): writing page-NNN.json.gz directly left a truncated page after a kill mid-write."""
    curl((200, PAGE1))

    def killed(src, dst):
        raise OSError("killed mid-write")

    monkeypatch.setattr(fetch.os, "replace", killed)
    with pytest.raises(OSError):
        fetch.fetch_day(PAST, CN, tmp_path, page_size=2)
    assert list(day_dir(tmp_path).iterdir()) == []  # neither the page nor its .tmp


def test_backoff_is_full_jitter_capped(curl, monkeypatch):
    """Test audit 16: a fixed wait (no jitter) or an uncapped exponential backoff went unnoticed."""
    slept = []
    monkeypatch.setattr(fetch, "ATTEMPTS", 8)  # 5 * 2**7 = 640 s > CAP_S
    monkeypatch.setattr(fetch.random, "uniform", lambda lo, hi: lo + (hi - lo) / 2)
    curl(*[(502, b"")] * 8)
    monkeypatch.setattr(fetch.time, "sleep", slept.append)
    with pytest.raises(fetch.FetchError, match="giving up"):
        fetch.get({"NoticeType": CN, "PageSize": 2})
    assert slept[1::2] == [min(fetch.CAP_S, fetch.BASE_S * 2 ** a) / 2 for a in range(7)]

def test_non_list_body_writes_nothing(tmp_path, curl):
    curl((200, b'{"not": "a list"}'))
    with pytest.raises(fetch.FetchError):
        fetch.fetch_day(PAST, CN, tmp_path, page_size=2)
    assert list(day_dir(tmp_path).iterdir()) == []


def test_retry_after_honoured(curl, monkeypatch):
    slept = []
    curl(("429 77", b""), (200, EMPTY))
    monkeypatch.setattr(fetch.time, "sleep", slept.append)
    assert fetch.get({"NoticeType": CN, "PageSize": 2}) == EMPTY
    assert 77 in slept  # server-requested wait beats the jitter (≤ 5 s on attempt 0)


def test_curl_timeout_retried_then_ok(curl):
    stub = curl(("000", b"", 28), (200, EMPTY))  # curl prints http_code 000 on timeout/network failure
    assert fetch.get({"NoticeType": CN, "PageSize": 2}) == EMPTY
    assert len(stub.calls) == 2


def test_non_json_200_retried_then_ok(curl):
    stub = curl((200, b"<html>maintenance</html>"), (200, EMPTY))
    assert fetch.get({"NoticeType": CN, "PageSize": 2}) == EMPTY
    assert len(stub.calls) == 2


def test_no_sleep_after_final_attempt(curl, monkeypatch):
    slept = []
    curl(*[(502, b"")] * fetch.ATTEMPTS)
    monkeypatch.setattr(fetch.time, "sleep", slept.append)
    with pytest.raises(fetch.FetchError, match="giving up"):
        fetch.get({"NoticeType": CN, "PageSize": 2})
    assert len(slept) == 2 * fetch.ATTEMPTS - 1  # a gap per attempt, a backoff between attempts only


def test_fetch_crossing_midnight_does_not_seal_today(tmp_path, curl, monkeypatch):
    day = dt.date(2026, 11, 6)
    clock = [dt.datetime(2026, 11, 6, 23, 59, 59, tzinfo=dt.timezone.utc)]

    class Clock(dt.datetime):
        @classmethod
        def now(cls, tz=None):
            return clock[0]

    monkeypatch.setattr(fetch.dt, "datetime", Clock)
    stub = curl((200, EMPTY))

    def run_then_midnight(argv, capture_output):
        out = stub(argv, capture_output)
        clock[0] = dt.datetime(2026, 11, 7, 0, 0, 1, tzinfo=dt.timezone.utc)
        return out

    monkeypatch.setattr(fetch.subprocess, "run", run_then_midnight)
    fetch.fetch_day(day, CN, tmp_path, page_size=2)
    assert not (day_dir(tmp_path, day) / ".done").exists()


def test_default_root_is_repo_anchored_not_cwd():
    assert fetch.ROOT == Path(__file__).resolve().parents[1] / "data" / "raw" / "bzp"


def test_lock_derived_from_root_so_two_checkouts_share_it(tmp_path, curl):
    root = tmp_path / "raw" / "bzp"  # any checkout passing --root here locks the same file
    root.mkdir(parents=True)
    with open(tmp_path / "raw" / "fetch.lock", "w") as held:
        fetch.fcntl.flock(held, fetch.fcntl.LOCK_EX | fetch.fcntl.LOCK_NB)
        with pytest.raises(fetch.FetchError, match="another fetch"):
            fetch.fetch(PAST, root)
    fetch.fetch(PAST + fetch.dt.timedelta(days=36500), root)  # released: next fetch runs (empty range)


@pytest.fixture
def oldest(monkeypatch):
    """Replaces fetch_day; returns the list of oldest days each fetch reached."""
    reached = []
    monkeypatch.setattr(fetch, "fetch_day", lambda day, t, root, page_size: reached.append(day) and 0)
    return lambda: min(reached[-3:])


def test_explicit_since_is_remembered_so_run_does_not_walk_back_to_2021(tmp_path, oldest):
    """Onboarding fetches two years with --since; the daily `run` (no --since) then fetched back to 2021 (hours, GBs)."""
    from przetargi import cli

    root = tmp_path / "raw" / "bzp"
    since = dt.date.today() - dt.timedelta(days=5)
    cli.main(["fetch", "--root", str(root), "--since", since.isoformat()])
    cli.main(["fetch", "--root", str(root)])
    assert oldest() == since


def test_copied_store_without_since_file_starts_at_its_oldest_day(tmp_path, oldest):
    """A store copied from someone else has no fetch.since; the first run fetched back to 2021."""
    root = tmp_path / "raw" / "bzp"
    first = dt.date.today() - dt.timedelta(days=4)
    (root / CN / first.isoformat()).mkdir(parents=True)
    fetch.fetch(root=root)
    assert oldest() == first


def test_refused_fetch_does_not_change_the_remembered_since(tmp_path, oldest):
    """--since was written before the lock, so a refused (or mistyped and aborted) fetch moved the range for good."""
    import fcntl

    root = tmp_path / "raw" / "bzp"
    root.parent.mkdir(parents=True)
    with open(root.parent / "fetch.lock", "w") as held:
        fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with pytest.raises(fetch.FetchError):
            fetch.fetch(dt.date(2015, 1, 1), root)
    assert not (root.parent / "fetch.since").exists()
