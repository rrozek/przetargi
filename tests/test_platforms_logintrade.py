"""logintrade.net adapter: row matching on title + deadline, and the platform's own login wall."""

import datetime as dt

import pytest

from przetargi.platforms import Tender, Unsupported
from przetargi.platforms import logintrade as lt

UTC = dt.UTC
HOST = "https://buyer.logintrade.net"


def tender(title, deadline=dt.datetime(2026, 12, 7, 9, 0, tzinfo=UTC)):
    return Tender("ocds-148610-x", "2026/BZP 00000001", HOST + "/rejestracja/ustawowe.html", title, "Buyer",
                  dt.datetime(2026, 11, 27, 11, 0, tzinfo=UTC), deadline)


def row(n, title, deadline="2026-12-07 10:00", created="2026-11-27 12:40", znak=""):
    return {"url": f"{HOST}/zapytania_email,{n},{n:032x}.html", "title": title, "znak": znak,
            "created": created, "deadline": deadline}


def test_same_deadline_needs_similar_title():
    # one buyer had six tenders with one deadline: the deadline alone picks none of the others
    rows = [row(1, "Dostawa odczynników chemicznych"),
            row(2, "Sprzedaż wraz z dostarczeniem sprzętu laboratoryjnego"),
            row(3, "DZP.UR.261.539.2026 Sprzedaż wraz z dostarczeniem sprzętu sportowego do pływania",
                znak="DZP.UR.261.539.2026")]
    assert lt.match(rows, tender("Sprzedaż wraz z dostarczeniem sprzętu sportowego do pływania")) is rows[2]
    assert lt.match(rows[:2], tender("Sprzedaż wraz z dostarczeniem sprzętu sportowego do pływania")) is None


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


ENTRY = '<div class="attachment"><span class="attachment-name">SWZ.pdf</span>' \
        '<span class="attachment-actions"><a href="{}" class="btn-action">x</a></span></div>'


@pytest.mark.parametrize("html", [
    '<div id="attachmentList">' + ENTRY.format("DocumentService,getAttachment,abc.html") + "</div>",
    '<div data-sprawdz-dostep="sprawdzDostep"><div id="attachmentList">'
    + ENTRY.format("DocumentService,getAttachmentUnlogged,abc.html") + "</div></div>",
])
def test_login_wall(html):
    with pytest.raises(Unsupported) as e:
        lt.parse_detail(html, HOST + "/zapytania_email,1,x.html")
    assert e.value.reason == "login"


def test_listing_resolves_relative_links_and_no_section_is_not_a_tender_page():
    page = HOST + "/zapytania_email,1,x.html"
    html = '<div id="attachmentList">' + ENTRY.format("DocumentService,getAttachmentUnlogged,abc.html") + "</div>"
    (doc,) = lt.parse_detail(html, page)
    assert (doc.name, doc.url) == ("SWZ.pdf", HOST + "/DocumentService,getAttachmentUnlogged,abc.html")
    assert lt.parse_detail("<p>Zaloguj się</p>", page) is None
