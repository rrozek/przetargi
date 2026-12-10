"""e-Zamówienia adapter: what the replay cases do not reach (the OCDS id from the URL, non-Published states)."""

import datetime as dt

from przetargi.platforms import Tender
from przetargi.platforms.ezamowienia import docs, ocds_id

OCDS = "ocds-148610-f56dd729-c7a8-4f18-99c1-f527654793e5"
BASE = f"https://ezamowienia.gov.pl/mp-client/search/list/{OCDS}"


def tender(tender_id, url):
    return Tender(tender_id, "2026/BZP 00000001", url, "t", "b", dt.datetime(2026, 12, 1, tzinfo=dt.UTC), None)


def test_ocds_id_falls_back_to_the_url():
    assert ocds_id(tender("", BASE + "/")) == OCDS
    assert ocds_id(tender("", "https://ezamowienia.gov.pl/mp-client/")) is None


def test_docs_keeps_published_only():
    items = [{"objectId": f"{OCDS}_2", "tenderDocumentState": "Added", "fileName": "draft.pdf"},
             {"objectId": f"{OCDS}_1", "tenderDocumentState": "Published", "fileName": "SWZ.pdf", "name": "SWZ"}]
    assert [d.name for d in docs(items, OCDS, BASE)] == ["SWZ.pdf"]
