"""logintrade.net adapter: row matching on title + deadline, the search before a wider title is taken, layout changes
as errors, and the platform's own login wall."""

import datetime as dt
from pathlib import Path

import pytest

from przetargi.platforms import Tender, Unsupported
from przetargi.platforms import logintrade as lt

UTC = dt.UTC
HOST = "https://buyer.logintrade.net"
UR_EDU_PAGE_1 = Path(__file__).parent / "fixtures/platforms/logintrade.net/search/01.html"  # real list, 30 rows


def tender(title, deadline=dt.datetime(2026, 12, 7, 9, 0, tzinfo=UTC), host=HOST):
    return Tender("ocds-148610-x", "2026/BZP 00000001", host + "/rejestracja/ustawowe.html", title, "Buyer",
                  dt.datetime(2026, 11, 27, 11, 0, tzinfo=UTC), deadline)


def row(n, title, deadline="2026-12-07 10:00", created="2026-11-27 12:40", znak=""):
    return {"url": f"{HOST}/zapytania_email,{n},{n:032x}.html", "title": title, "znak": znak,
            "created": created, "deadline": deadline}


def table(*rows):
    return '<table class="przetargi"><tbody>' + "".join(
        f'<tr><td class="lp">1.</td><td class="przetarg"><a href="{r["url"]}">{r["title"]}</a></td>'
        f'<td class="przetarg_znak">{r["znak"]}</td><td class="data">{r["created"]}</td>'
        f'<td class="data">{r["deadline"]}</td></tr>' for r in rows) + "</tbody></table>"


def test_same_deadline_needs_similar_title():
    # one buyer had six tenders with one deadline: the deadline alone picks none of the others
    rows = [row(1, "Dostawa odczynników chemicznych"),
            row(2, "Sprzedaż wraz z dostarczeniem sprzętu laboratoryjnego"),
            row(3, "DZP.UR.261.539.2026 Sprzedaż wraz z dostarczeniem sprzętu sportowego do pływania",
                znak="DZP.UR.261.539.2026")]
    assert lt.match(rows, tender("Sprzedaż wraz z dostarczeniem sprzętu sportowego do pływania")) is rows[2]
    assert lt.match(rows[:2], tender("Sprzedaż wraz z dostarczeniem sprzętu sportowego do pływania")) is None


def test_bzp_title_shorter_than_the_platforms_still_matches():
    # real pair (mops-pulawy): BZP drops a middle clause the platform keeps
    t = tender("Świadczenie usługi cateringowej dla uczestników Dziennego Domu Pomocy dla Osób Starszych w okresie "
               "4.01.2027 r. – 31.12.2027 r.")
    r = row(1, "„Świadczenie usługi cateringowej w formie przygotowania i dostarczania obiadów, podwieczorków i "
               "artykułów suchych dla uczestników Dziennego Domu Pomocy dla Osób Starszych w okresie 4.01.2027 r. "
               "– 31.12.2027 r.”")
    assert lt.match([r], t) is r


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
    wider = lt.rank(lt.parse_list(page1), t)
    assert "drobnego" in wider[3]["title"] and wider[1] < lt.SIM_SURE
    own = row(247777, "DZP.UR.261.547.2026 Sprzedaż wraz z dostarczeniem sprzętu laboratoryjnego",
              deadline="2026-12-10 10:00", created="2026-12-02 14:00", znak="DZP.UR.261.547.2026")
    lst = host + lt.LIST_PATH
    http = FakeHttp({lst: page1, f"{lst}?szukaj={lt.search_query(t.title)}": table(own)})
    assert lt.resolve(t, "ur-edu.logintrade.net", http) == own["url"].replace(HOST, host)
    assert len(http.asked) == 2


def test_title_alone_only_for_a_tender_created_around_publication():
    t = tender("Sprzedaż i dostawa napojów do sklepów stacji paliw")
    moved = row(1, "Sprzedaż i dostawa napojów do sklepów stacji paliw", deadline="2026-12-07 08:00")
    old = row(2, "Sprzedaż i dostawa napojów do sklepów stacji paliw", deadline="2026-06-01 10:00",
              created="2026-05-20 09:00")
    assert lt.match([moved], t) is moved
    assert lt.match([old], t) is None


def test_two_equal_rows_are_ambiguous():
    t = tender("Dostawa pieczywa dla szpitala w Kole")
    assert lt.match([row(1, "Dostawa pieczywa dla szpitala w Kole"), row(2, "Dostawa pieczywa dla szpitala w Kole")],
                    t) is None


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
