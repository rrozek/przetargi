"""platformazakupowa.pl: the search prefix, the title score and the choice among a buyer's search results."""

import datetime as dt

import httpx
import pytest

from przetargi.platforms import Tender, Unsupported
from przetargi.platforms import platformazakupowa as pz


@pytest.mark.parametrize("title, q", [
    ("Modernizacja nawierzchni chodnika w ciągu ulicy Wołodyjowskiego w Ostrołęce", "Modernizacja nawierzchni chodnika w"),
    ("„Dostawa paliw płynnych dla potrzeb Urzędu Miasta i Gminy w Staszowie”", "Dostawa paliw płynnych dla"),
    ("Dowozy szkolne w 2027 roku - dowóz dzieci do Zespołu Szkół", "Dowozy szkolne w 2027"),
    ("Budowa  zbiorników:  etap II", "Budowa zbiorników"),
    ("„”", ""),
])
def test_query_is_a_short_prefix_cut_at_punctuation(title, q):
    assert pz.query(title) == q


def test_score_takes_the_better_direction():
    title = "Dowozy szkolne w 2027 roku - dowóz dzieci do Zespołu Szkół Specjalnych we Wrześni (II postępowanie)"
    assert pz.score(title, "Dowozy szkolne w 2027 roku: dowóz dzieci do Zespołu Szkół Specjalnych we Wrześni") >= 0.9
    assert pz.score("Usługi pocztowe", "Dostawa oleju napędowego") == 0.0


class Search:
    """A buyer search answering per status; the requests it got, in order."""

    def __init__(self, **by_status):
        self.by_status, self.asked = by_status, []

    def get(self, url, params=None):
        self.asked.append(params["status"] if params["page"] == 1 else f"{params['status']}/{params['page']}")
        pages = self.by_status.get(params["status"], [])
        pages = pages if pages and isinstance(pages[0], list) else [pages]  # a list of auctions is one page
        return httpx.Response(200, json={"auctions": pages[params["page"] - 1], "page": {"last": len(pages)}},
                              request=httpx.Request("GET", url))


def tender(title, deadline):
    return Tender("ocds-148610-x", "2026/BZP 00000001", "https://platformazakupowa.pl/pn/gmina", title, "Gmina",
                  dt.datetime(2026, 12, 1, tzinfo=dt.UTC), deadline)


TITLE = "Dowozy szkolne w 2027 roku dla Gminy"
DUE = dt.datetime(2026, 12, 14, 12, 55, tzinfo=dt.UTC)  # 13:55 in Warsaw


def auction(i, ends_at, name=TITLE):
    return {"id": i, "name": name, "ends_at": ends_at}


def test_same_title_is_told_apart_by_the_deadline_and_stops_at_the_first_status():
    http = Search(active=[auction(3, "2026-12-20 10:00"), auction(2, "2026-12-14 13:55"), auction(1, "2025-12-14 13:55")])
    assert pz.search(tender(TITLE, DUE), "gmina", http) == 2
    assert http.asked == ["active"]


def test_an_ended_tender_with_the_deadline_is_found_after_an_empty_active_list():
    http = Search(ended=[auction(5, "2026-12-07 10:55"), auction(4, "2026-12-14 13:55")])
    assert pz.search(tender(TITLE, DUE), "gmina", http) == 4
    assert http.asked == ["active", "ended"]


def test_a_deadline_moved_later_on_the_platform_is_accepted_only_when_unique():
    later = auction(7, "2026-12-18 10:00")
    assert pz.search(tender(TITLE, DUE), "gmina", Search(active=[later], ended=[auction(6, "2026-11-18 09:00")])) == 7
    with pytest.raises(Unsupported) as e:
        pz.search(tender(TITLE, DUE), "gmina", Search(active=[later, auction(8, "2026-12-19 10:00")]))
    assert e.value.reason == "not_found"


def test_a_title_match_with_an_earlier_deadline_or_another_title_is_not_found():
    http = Search(ended=[auction(1, "2025-12-14 13:55"), auction(2, "2026-12-14 13:55", "Zimowe utrzymanie dróg")])
    with pytest.raises(Unsupported) as e:
        pz.search(tender(TITLE, DUE), "gmina", http)
    assert e.value.reason == "not_found"
    assert http.asked == ["active", "ended"]  # closed/canceled only when nothing at all came back


def test_closed_and_canceled_are_searched_only_when_nothing_came_back():
    http = Search(canceled=[auction(9, "2026-12-14 13:55")])
    assert pz.search(tender(TITLE, DUE), "gmina", http) == 9
    assert http.asked == ["active", "ended", "closed", "canceled"]


def test_later_pages_are_read_until_the_deadline_matches():
    http = Search(active=[[auction(9, "2026-12-20 10:00")], [auction(8, "2026-12-14 13:55")], [auction(7, "x")]])
    assert pz.search(tender(TITLE, DUE), "gmina", http) == 8
    assert http.asked == ["active", "active/2"]


def test_attachments_skip_rows_without_a_link_and_resolve_protocol_relative_hrefs():
    html = """<table id="allAttachmentsTable"><thead><tr><th>Nazwa</th></tr></thead><tbody>
      <tr><td><i class="fa fa-file-pdf-o"></i> SWZ.pdf</td><td>pdf</td>
          <td><a class="on-btn proceeding-file-download" href="//platformazakupowa.pl/file/get_new/ab.pdf">x</a></td></tr>
      <tr><td><i class="fa fa-file-o"></i> Wycofany.pdf</td><td>pdf</td><td></td></tr>
      <tr><td>Obcy.pdf</td><td><a class="proceeding-file-download" href="//example.com/f.pdf">x</a></td></tr>
      <tr><td>SWZ kopia.pdf</td><td><a class="proceeding-file-download" href="//platformazakupowa.pl/file/get_new/ab.pdf">
      </a></td></tr></tbody></table>"""
    docs = pz.attachments(html, "https://platformazakupowa.pl/transakcja/1")
    assert [(d.name, d.url) for d in docs] == [("SWZ.pdf", "https://platformazakupowa.pl/file/get_new/ab.pdf")]
