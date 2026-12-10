"""platformazakupowa.pl: the search prefix, the title scores, the choice among a buyer's search results, the
identity check on the transaction page, and markup that lacks its skeleton."""

import datetime as dt

import httpx
import pytest

from przetargi.platforms import Tender, Unsupported
from przetargi.platforms import platformazakupowa as pz

ORIGIN = ("https", "platformazakupowa.pl")


@pytest.fixture(autouse=True)
def clock(monkeypatch):
    """Today is 2026-12-10: DUE is in the future unless a test moves the clock."""
    monkeypatch.setattr(pz, "now", lambda: dt.datetime(2026, 12, 10, 12, tzinfo=dt.UTC))


@pytest.mark.parametrize("title, q", [
    ("Modernizacja nawierzchni chodnika w ciągu ulicy Wołodyjowskiego w Ostrołęce", "Modernizacja nawierzchni chodnika w"),
    ("„Dostawa paliw płynnych dla potrzeb Urzędu Miasta i Gminy w Staszowie”", "Dostawa paliw płynnych dla"),
    ("Dowozy szkolne w 2027 roku - dowóz dzieci do Zespołu Szkół", "Dowozy szkolne w 2027"),
    ("Budowa  zbiorników:  etap II", "Budowa zbiorników"),
    ("„”", ""),
])
def test_query_is_a_short_prefix_cut_at_punctuation(title, q):
    assert pz.query(title) == q


def test_overlap_admits_a_truncated_title_and_score_ranks_it_below_an_exact_name():
    title = "Zimowe utrzymanie dróg gminnych"
    wider = "Zimowe utrzymanie dróg gminnych – rejon Północ"
    assert pz.overlap(title, wider) == 1.0
    assert pz.score(title, wider) == 0.8
    assert pz.score("Dostawa – część 1", "Dostawa – część 2") < 1.0  # digits are words
    assert pz.score("Usługi pocztowe", "Dostawa oleju napędowego") == 0.0


class Site:
    """A buyer search answering per status and transaction pages by id; the searches it got, in order."""

    def __init__(self, pages=None, **by_status):
        self.pages, self.by_status, self.asked = pages or {}, by_status, []

    def get(self, url, params=None):
        request = httpx.Request("GET", url)
        if "/transakcja/" in url:
            tid = int(url.rsplit("/", 1)[1])
            return httpx.Response(200 if tid in self.pages else 404, text=self.pages.get(tid, ""), request=request)
        self.asked.append(params["status"] if params["page"] == 1 else f"{params['status']}/{params['page']}")
        pages = self.by_status.get(params["status"], [])
        pages = pages if pages and isinstance(pages[0], list) else [pages]  # a list of auctions is one page
        return httpx.Response(200, json={"auctions": pages[params["page"] - 1], "page": {"last": len(pages)}},
                              request=request)


TITLE = "Dowozy szkolne w 2027 roku dla Gminy"
DUE = dt.datetime(2026, 12, 14, 12, 55, tzinfo=dt.UTC)  # 13:55 in Warsaw
PUBLISHED = dt.datetime(2026, 12, 1, 8, tzinfo=dt.UTC)


def tender(title=TITLE, deadline=DUE, url="https://platformazakupowa.pl/pn/gmina"):
    return Tender("ocds-148610-x", "2026/BZP 00000001", url, title, "Gmina", PUBLISHED, deadline)


def auction(i, ends_at, name=TITLE):
    return {"id": i, "name": name, "ends_at": ends_at}


def search(http, t=None):
    return pz.search(t or tender(), "gmina", http, ORIGIN)[0]


def not_found(f, *args):
    with pytest.raises(Unsupported) as e:
        f(*args)
    assert e.value.reason == "not_found"


def page(tid, due="2026-12-14 13:55", name=TITLE, published=("2026-12-01",), buyer='<a href="/pn/gmina">Gmina</a>'):
    rows = "".join(f'<tr><td>Plik {i}.pdf</td><td>pdf</td><td>1</td><td>{day} 09:00:00</td><td>Postępowanie</td>'
                   f'<td><a class="proceeding-file-download" href="//platformazakupowa.pl/file/get_new/{tid}{i}.pdf">'
                   f'</a></td></tr>' for i, day in enumerate(published))
    day, time = due.split()
    return (f'<h1><div>Postępowanie <span class="info-box">ID: {tid}</span> :\n ZP.271.1.2026 {name}</div></h1>'
            f'<!-- OFFERS SUBMITTING DEADLINE --><li><span class="proceeding-info-date">{day}</span>'
            f'<span class="proceeding-info-time">{time}:00</span></li>{buyer}'
            f'<table id="allAttachmentsTable"><thead><tr><th>Nazwa</th></tr></thead><tbody>{rows}</tbody></table>')


# --- search -------------------------------------------------------------------------------------------------------

def test_same_title_is_told_apart_by_the_deadline_and_stops_at_the_first_status():
    http = Site(active=[auction(3, "2026-12-20 10:00"), auction(2, "2026-12-14 13:55"), auction(1, "2025-12-14 13:55")])
    assert search(http) == 2
    assert http.asked == ["active"]


def test_the_closer_name_wins_a_shared_deadline_and_an_equal_score_is_not_found():
    lots = [auction(102, "2026-12-14 13:55", "Dostawa artykułów spożywczych – część 2"),
            auction(101, "2026-12-14 13:55", "Dostawa artykułów spożywczych – część 1")]
    assert search(Site(active=lots), tender("Dostawa artykułów spożywczych – część 1")) == 101
    regions = [auction(201, "2026-12-14 13:55", "Zimowe utrzymanie dróg gminnych – rejon Północ"),
               auction(202, "2026-12-14 13:55", "Zimowe utrzymanie dróg gminnych – rejon Południe")]
    not_found(search, Site(active=regions), tender("Zimowe utrzymanie dróg gminnych"))


def test_a_later_deadline_is_a_candidate_only_when_unique():
    later = auction(7, "2026-12-18 10:00")
    assert search(Site(active=[later, auction(6, "2026-11-18 09:00")])) == 7
    not_found(search, Site(active=[later, auction(8, "2026-12-19 10:00")]))


def test_ended_is_searched_only_for_a_deadline_in_the_past(monkeypatch):
    http = Site(ended=[auction(4, "2026-12-14 13:55")])
    not_found(search, http)
    assert http.asked == ["active", "closed", "canceled"]
    monkeypatch.setattr(pz, "now", lambda: dt.datetime(2026, 12, 15, tzinfo=dt.UTC))
    http = Site(ended=[auction(5, "2026-12-07 10:55"), auction(4, "2026-12-14 13:55")])
    assert search(http) == 4
    assert http.asked == ["active", "ended"]


def test_closed_and_canceled_are_searched_only_when_nothing_came_back():
    not_found(search, http := Site(active=[auction(2, "2026-12-14 13:55", "Zimowe utrzymanie dróg")],
                                   canceled=[auction(9, "2026-12-14 13:55")]))
    assert http.asked == ["active"]
    assert search(http := Site(canceled=[auction(9, "2026-12-14 13:55")])) == 9
    assert http.asked == ["active", "closed", "canceled"]


def test_every_page_of_a_status_is_read_before_choosing():
    http = Site(active=[[auction(9, "2026-12-20 10:00")], [auction(8, "2026-12-14 13:55")], [auction(7, "x")]])
    with pytest.raises(ValueError):  # page 3's malformed ends_at is read too
        search(http)
    http = Site(active=[[auction(9, "2026-12-20 10:00")], [auction(8, "2026-12-14 13:55")]])
    assert search(http) == 8
    assert http.asked == ["active", "active/2"]


def test_without_a_deadline_only_a_near_identical_title_of_the_same_year_is_taken():
    title = "Dostawa oleju opałowego do budynków użyteczności publicznej na terenie gminy Cedynia w roku 2027"
    last_year = auction(1236799, "2025-12-22 10:00", title.replace("2027", "2026"))
    not_found(search, Site(ended=[last_year]), tender(title, None))
    assert search(Site(active=[auction(1423000, "2026-12-22 10:00", title)]), tender(title, None)) == 1423000


@pytest.mark.parametrize("answer", [
    httpx.Response(200, json={"items": []}),
    httpx.Response(200, json={"auctions": [{"id": 1, "name": TITLE, "ends_at": "14.12.2026 13:55"}]}),
    httpx.Response(200, text="<html>Przerwa techniczna</html>", headers={"content-type": "text/html"}),
])
def test_a_search_answer_without_its_skeleton_is_an_error_not_not_found(answer):
    class Http:
        def get(self, url, params=None):
            answer.request = httpx.Request("GET", url)
            return answer
    with pytest.raises(ValueError):
        search(Http())


# --- the transaction page -------------------------------------------------------------------------------------------

def test_a_direct_link_is_taken_when_the_page_shows_the_deadline():
    f = pz.find(tender(url="https://platformazakupowa.pl/transakcja/11"), Site({11: page(11)}))
    assert f.page_url == "https://platformazakupowa.pl/transakcja/11"
    assert [d.url for d in f.docs] == ["https://platformazakupowa.pl/file/get_new/110.pdf"]


def test_a_direct_link_to_another_tender_falls_back_to_the_buyer_search():
    http = Site({10: page(10, "2025-12-15 13:55"), 11: page(11)}, active=[auction(11, "2026-12-14 13:55")])
    assert pz.find(tender(url="https://platformazakupowa.pl/transakcja/10"), http).page_url.endswith("/transakcja/11")
    assert http.asked == ["active"]
    not_found(pz.find, tender(url="https://platformazakupowa.pl/transakcja/10"),
              Site({10: page(10, "2025-12-15 13:55", buyer="")}))


def test_a_later_deadline_is_an_extension_only_with_documents_from_the_notice_s_days():
    extended = Site({7: page(7, "2026-12-18 10:00", published=("2026-12-02", "2026-12-09"))},
                    active=[auction(7, "2026-12-18 10:00")])
    assert pz.find(tender(), extended).page_url.endswith("/transakcja/7")
    rerun = Site({7: page(7, "2026-12-18 10:00", published=("2026-12-03",))}, active=[auction(7, "2026-12-18 10:00")])
    not_found(pz.find, tender(), rerun)
    weaker = Site({7: page(7, "2026-12-18 10:00", name=TITLE + " (II postępowanie) etap 2")})
    not_found(pz.find, tender(url="https://platformazakupowa.pl/transakcja/7"), weaker)


@pytest.mark.parametrize("html", [
    page(11).replace("allAttachmentsTable", "attachments"),
    page(11).replace("proceeding-file-download", "file-download"),
    page(11).replace("OFFERS SUBMITTING DEADLINE", "DEADLINE"),
    page(11).replace("ID: 11", "ID:&nbsp;11"),
])
def test_a_page_without_its_skeleton_is_an_error_not_a_final_answer(html):
    with pytest.raises(ValueError):
        pz.find(tender(url="https://platformazakupowa.pl/transakcja/11"), Site({11: html}))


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
