"""logintrade.net adapter: the search before a wider title on page 1 is taken, layout changes as errors, and the
platform's own login wall (the title + deadline rule itself is `test_platforms::test_pick`)."""

import datetime as dt
from pathlib import Path

import pytest

from przetargi.platforms import Tender, Unsupported, match
from przetargi.platforms import logintrade as lt

UTC = dt.UTC
HOST = "https://buyer.logintrade.net"
UR_EDU_PAGE_1 = Path(__file__).parent / "fixtures/platforms/logintrade.net/search/01.html"  # real list, 30 rows


def tender(title, deadline=dt.datetime(2026, 12, 7, 9, 0, tzinfo=UTC), host=HOST):
    return Tender("ocds-148610-x", "2026/BZP 00000001", host + "/rejestracja/ustawowe.html", title,
                  dt.datetime(2026, 11, 27, 11, 0, tzinfo=UTC), deadline)


def row(n, title, deadline="2026-12-07 10:00", znak=""):
    return {"url": f"{HOST}/zapytania_email,{n},{n:032x}.html", "title": title, "znak": znak, "deadline": deadline}


def table(*rows):
    return '<table class="przetargi"><tbody>' + "".join(
        f'<tr><td class="lp">1.</td><td class="przetarg"><a href="{r["url"]}">{r["title"]}</a></td>'
        f'<td class="przetarg_znak">{r["znak"]}</td><td class="data">2026-11-27 12:40</td>'
        f'<td class="data">{r["deadline"]}</td></tr>' for r in rows) + "</tbody></table>"


class FakeHttp:
    def __init__(self, pages):
        self.pages, self.asked = pages, []

    def get(self, url, params=None):
        key = url + ("?" + "&".join(f"{k}={v}" for k, v in params.items()) if params else "")
        self.asked.append(key)
        return type("R", (), {"status_code": 200, "text": self.pages[key], "url": key})()


def test_wider_title_of_another_tender_on_page_1_does_not_win_over_the_search():
    # real ur-edu page 1: "… dostarczeniem drobnego sprzętu laboratoryjnego" has the notice's deadline and every word
    # of its title; the notice's own row is only found by the search
    host = "https://ur-edu.logintrade.net"
    t = tender("Sprzedaż wraz z dostarczeniem sprzętu laboratoryjnego", dt.datetime(2026, 12, 10, 9, 0, tzinfo=UTC),
               host)
    page1 = UR_EDU_PAGE_1.read_text()
    wider = match.pick(t, [lt.row(x) for x in lt.parse_list(page1)])
    assert "drobnego" in wider.title and not match.score(t.title, wider.title).equal
    own = row(247777, "DZP.UR.261.547.2026 Sprzedaż wraz z dostarczeniem sprzętu laboratoryjnego",
              deadline="2026-12-10 10:00", znak="DZP.UR.261.547.2026")
    lst = host + lt.LIST_PATH
    http = FakeHttp({lst: page1, f"{lst}?szukaj={lt.search_query(t.title)}": table(own)})
    assert lt.resolve(t, "ur-edu.logintrade.net", http) == own["url"].replace(HOST, host)
    assert len(http.asked) == 2


def test_search_query_skips_first_word_quotes_and_abbreviations():
    assert lt.search_query("Dostawa aktualizacji oprogram. oraz „przedłużenie” gwarancji sys. MLS") == \
        "aktualizacji oraz przedłużenie gwarancji"


def test_no_search_for_a_degenerate_query():
    lst = HOST + lt.LIST_PATH
    http = FakeHttp({lst: table(row(1, "Dostawa mebli"))})
    with pytest.raises(Unsupported) as e:
        lt.resolve(tender("Dost. szt.: 5 (kpl.)"), "buyer.logintrade.net", http)
    assert e.value.reason == "not_found" and http.asked == [lst]


HEAD = '<div class="content-block content-block-header"><h2 class="mt-0">Dostawa mebli</h2>' \
       '<h4 class="label">Termin składania</h4><div class="value">2026-12-07 10:00</div></div>'
ENTRY = '<div class="attachment"><span class="attachment-name">{}</span>' \
        '<span class="attachment-actions"><a href="{}" class="btn-action">x</a></span></div>'
OK = "DocumentService,getAttachmentUnlogged,abc.html"


@pytest.mark.parametrize("html", [
    HEAD + '<div id="attachmentList">' + ENTRY.format("SWZ.pdf", "DocumentService,getAttachment,abc.html") + "</div>",
    HEAD + '<div data-sprawdz-dostep="sprawdzDostep"><div id="attachmentList">' + ENTRY.format("SWZ.pdf", OK)
    + "</div></div>",
])
def test_login_wall(html):
    d = lt.parse_detail(html, HOST + "/zapytania_email,1,x.html")
    with pytest.raises(Unsupported) as e:
        d.found(HOST + "/zapytania_email,1,x.html")
    assert e.value.reason == "login"


@pytest.mark.parametrize("html", [
    "<p>Zaloguj się</p>",  # no tender skeleton at the tender's URL
    HEAD,  # header but no attachment list
    HEAD + '<div id="attachmentList">' + ENTRY.format("", OK) + "</div>",  # entry without a name
    HEAD + '<div id="attachmentList"><div class="attachment"><span class="attachment-name">SWZ.pdf</span></div></div>',
])
def test_layout_change_on_the_tender_page_is_an_error(html):
    with pytest.raises(ValueError):
        lt.parse_detail(html, HOST + "/zapytania_email,1,x.html")


@pytest.mark.parametrize("html", [
    "<p>Postępowania</p>",  # no list table
    '<table class="przetargi"><tr><td class="przetarg"><a href="/inne,1.html">Dostawa</a></td></tr></table>',
])
def test_layout_change_on_the_list_is_an_error(html):
    with pytest.raises(ValueError):
        lt.parse_list(html)


def test_empty_list_is_no_rows():
    empty = '<table class="przetargi"><tr><td class="lp first last" colspan="6">' \
            "Brak aktualnych przetargów.</td></tr></table>"
    assert lt.parse_list(empty) == []
