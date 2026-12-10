"""eb2b.com.pl adapter: host choice, title search terms, the match rule and the attachment-list outcomes."""

import datetime as dt

import httpx
import pytest

from przetargi.platforms import Tender, Unsupported, eb2b

UTC = dt.timezone.utc


def tender(url="https://kowr.eb2b.com.pl/", title="Dostawa paliwa", published="2026-11-25T14:10:00",
           deadline="2026-12-03T09:00:00"):
    return Tender("ocds-148610-x", "2026/BZP 00000001", url, title, "Zamawiający",
                  dt.datetime.fromisoformat(published).replace(tzinfo=UTC),
                  deadline and dt.datetime.fromisoformat(deadline).replace(tzinfo=UTC))


@pytest.mark.parametrize("url, host", [
    ("https://gddkia.eb2b.com.pl/", "gddkia.eb2b.com.pl"),
    ("https://www.amwsinevia.eb2b.com.pl/", "amwsinevia.eb2b.com.pl"),
    ("https://platforma.eb2b.com.pl/", "platforma.eb2b.com.pl"),
    ("https://www.eb2b.com.pl/", "platforma.eb2b.com.pl"),
    ("https://eb2b.com.pl/", "platforma.eb2b.com.pl"),
])
def test_buyer_host(url, host):
    assert eb2b.buyer_host(url) == host


def test_search_terms_are_title_substrings_then_case_numbers():
    names, numbers = eb2b.search_terms("OŁO.D-3.2421.70.2026 „Pełnienie nadzoru inwestorskiego nad projektowaniem "
                                       "i realizacją Robót” – część 2")
    assert names == ["Pełnienie nadzoru inwestorskiego nad projektowaniem", "i realizacją Robót", "część 2"]
    assert numbers == ["OŁO.D-3.2421.70.2026"]


def row(i, name, published):
    return {"id": i, "name": name, "publication_date": published}


def test_pick_needs_title_date_window_and_publication_before_deadline():
    t = tender(title="Kompleksowa obsługa ratownicza na Pływalni „Pingwin” w roku 2027")
    rows = [row(1, "Kompleksowa obsługa ratownicza na Pływalni „Pingwin” w roku 2027 (powtórzony)",
                "2026-12-08 16:00:00"),  # a later notice: published after the deadline
            row(2, "Kompleksowa obsługa ratownicza na Pływalni „Pingwin” w roku 2026", "2025-11-25 16:00:00"),
            row(3, "Dostawa paliwa", "2026-11-25 16:00:00")]
    assert eb2b.pick(t, rows) is None
    rows.append(row(4, "Kompleksowa obsługa ratownicza na Pływalni \n„Pingwin” w roku 2027", "2026-11-25 15:30:00"))
    assert eb2b.pick(t, rows) == 4


class Answers:
    def __init__(self, response):
        self.response = response

    def get(self, url, params=None):
        return self.response


def test_empty_attachment_list_is_a_participants_only_wall():
    t = tender(url="https://kowr.eb2b.com.pl/open-preview-auction.html/540939")
    with pytest.raises(Unsupported) as e:
        eb2b.find(t, Answers(httpx.Response(200, json={"success": True, "data": []})))
    assert e.value.reason == "login"


def test_replaced_and_inactive_attachments_are_skipped():
    rows = [{"id": 1, "name": "SWZ", "extension": "pdf", "is_current": True, "is_active": True, "is_public": True},
            {"id": 2, "name": "SWZ stara", "extension": "pdf", "is_current": False},
            {"id": 3, "name": "Usunięty", "extension": "pdf", "is_active": False}]
    assert [(d.name, d.url) for d in eb2b.docs("kowr.eb2b.com.pl", rows)] == [
        ("SWZ.pdf", "https://kowr.eb2b.com.pl/auction/auction/download-attachment/id/1")]
