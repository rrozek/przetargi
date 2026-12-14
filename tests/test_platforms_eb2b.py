"""eb2b.com.pl adapter: host choice, title search terms, the checked direct link and the answers that must raise rather
than read as a miss (the title + deadline rule itself is `test_platforms::test_pick`)."""

import dataclasses
import datetime as dt
from pathlib import Path
from urllib.parse import urlsplit

import httpx
import pytest

from przetargi.platforms import Tender, Unsupported, eb2b
from test_platforms import load_tender

UTC = dt.timezone.utc
CASES = Path(__file__).parent / "fixtures" / "platforms" / "eb2b.com.pl"


def tender(url="https://kowr.eb2b.com.pl/", title="Dostawa paliwa", deadline="2026-12-03T09:00:00"):
    return Tender("ocds-148610-x", "2026/BZP 00000001", url, title,
                  dt.datetime(2026, 11, 25, 14, 10, tzinfo=UTC),
                  deadline and dt.datetime.fromisoformat(deadline).replace(tzinfo=UTC))


@pytest.mark.parametrize("url, host", [
    ("https://gddkia.eb2b.com.pl/", "gddkia.eb2b.com.pl"),
    ("https://www.amwsinevia.eb2b.com.pl/", "amwsinevia.eb2b.com.pl"),
    ("https://platforma.eb2b.com.pl/", "platforma.eb2b.com.pl"),
    ("https://www.eb2b.com.pl/", "platforma.eb2b.com.pl"),
    ("https://eb2b.com.pl/", "platforma.eb2b.com.pl"),
    ("https://eb2b-platforma.s3.eu-central-1.amazonaws.com/x", "platforma.eb2b.com.pl"),
])
def test_buyer_host(url, host):
    assert eb2b.buyer_host(url) == host


def test_search_terms_are_title_substrings():
    title = ("OŁO.D-3.2421.70.2026 „Pełnienie nadzoru inwestorskiego nad projektowaniem i realizacją Robót” "
             "– część 2")
    assert eb2b.search_terms(title) == ["Pełnienie nadzoru inwestorskiego nad projektowaniem", "i realizacją Robót"]
    assert eb2b.search_terms("„”") == []


class Answers:
    """An Http answering by path; every requested path is kept."""

    def __init__(self, by_path):
        self.by_path, self.paths = by_path, []

    def get(self, url, params=None):
        path = urlsplit(url).path
        self.paths.append(path)
        r = self.by_path[path]
        return httpx.Response(r.status_code, headers=r.headers, content=r.content, request=httpx.Request("GET", url))


DEEP = "https://bm-bytom.eb2b.com.pl/open-preview-auction.html/539041"
PREVIEW = httpx.Response(200, headers={"content-type": "text/html; charset=UTF-8"},
                         content=(CASES / "deep" / "01.html").read_bytes())
ERROR_PAGE = httpx.Response(200, headers={"content-type": "text/html; charset=UTF-8"},
                            content=(CASES / "not_found" / "01.html").read_bytes())
LIST, ATTACHMENTS = "/auction/auction/list", "/auction/auction/list-attachment"


def json_answer(data):
    return httpx.Response(200, json={"success": True, "data": data})


def test_a_direct_link_to_another_auction_falls_back_to_search():
    t = dataclasses.replace(load_tender(CASES / "deep"), deadline=dt.datetime(2026, 12, 5, 10, tzinfo=UTC))
    http = Answers({"/open-preview-auction.html/539041": PREVIEW, LIST: json_answer([])})
    with pytest.raises(Unsupported) as e:
        eb2b.find(t, http)
    assert e.value.reason == "not_found"
    assert http.paths == ["/open-preview-auction.html/539041", LIST]


@pytest.mark.parametrize("bad", [
    httpx.Response(200, headers={"content-type": "text/html"}, content=b"<p>Przerwa techniczna</p>"),
    httpx.Response(200, json={"success": False, "message": "x"}),
    httpx.Response(200, json={"success": True, "data": None}),
    httpx.Response(404, headers={"content-type": "text/html"}, content=b"<p>404</p>"),
])
def test_an_unexpected_list_answer_raises(bad):
    with pytest.raises(ValueError):
        eb2b.find(tender(), Answers({LIST: bad}))


def test_an_unexpected_preview_raises():
    bad = httpx.Response(200, headers={"content-type": "text/html"}, content=b"<p>Nowa strona</p>")
    with pytest.raises(ValueError):
        eb2b.find(tender(url=DEEP), Answers({"/open-preview-auction.html/539041": bad}))


@pytest.mark.parametrize("attachments, reason", [(ERROR_PAGE, "not_found"), (json_answer([]), "no_documents")])
def test_attachment_list_outcomes(attachments, reason):
    http = Answers({"/open-preview-auction.html/539041": PREVIEW, ATTACHMENTS: attachments})
    with pytest.raises(Unsupported) as e:
        eb2b.find(load_tender(CASES / "deep"), http)
    assert e.value.reason == reason


def test_replaced_and_inactive_attachments_are_skipped():
    # synthetic rows: is_current false was never observed, the filter guards against it
    rows = [{"id": 1, "name": "SWZ", "extension": "pdf", "is_current": True, "is_active": True, "is_public": True},
            {"id": 2, "name": "SWZ stara", "extension": "pdf", "is_current": False},
            {"id": 3, "name": "Usunięty", "extension": "pdf", "is_active": False}]
    assert [(d.name, d.url) for d in eb2b.docs("kowr.eb2b.com.pl", rows)] == [
        ("SWZ.pdf", "https://kowr.eb2b.com.pl/auction/auction/download-attachment/id/1")]
