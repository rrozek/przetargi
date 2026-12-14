"""e-Zamówienia (ezamowienia.gov.pl), the public procurement platform of UZP (ADR 0002).

The tender page `/mp-client/search/list/<ocds id>` is an Angular shell with no data; the SPA reads a public JSON API
under `/mp-readmodels/api` with no login, cookie or token. Every tender is keyed by its OCDS id, which BZP carries as
the notice's `tender_id` and which is the last segment of the tender page URL, so one request lists the documents:

    GET /mp-readmodels/api/Search/GetTenderDocuments?tenderId=<ocds>

answers a JSON array, newest first, of `{objectId, name, url, tenderDocumentState, fileName, publishedDate, ...}`.
Only `Published` items are public documents (the others are Added, Deleted, Archived, DeletedAutomatically,
DeleteCandidate). An amended file is a new item, so the same file name may appear twice with distinct objectIds: both
are kept. A file downloads from `/mp-readmodels/api/Tender/DownloadDocument/<ocds>/<objectId>`; the item's `url` is
an SPA route, not the file. An unknown id answers HTTP 400 with `{"error": ...}`.
"""

import json
import re
from urllib.parse import quote, urljoin, urlsplit

from przetargi.platforms import Doc, Found, Unsupported

DOMAINS = ("ezamowienia.gov.pl",)
MODE = "auto"

OCDS = re.compile(r"ocds-148610-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
API = "/mp-readmodels/api"


def ocds_id(t) -> str | None:
    """The tender's OCDS id: the notice's tender_id, else the last segment of its platform URL."""
    if OCDS.fullmatch(t.tender_id or ""):
        return t.tender_id
    last = urlsplit(t.url).path.rstrip("/").rsplit("/", 1)[-1].lower()
    return last if OCDS.fullmatch(last) else None


def label(x) -> str:
    """The buyer's label plus the file name when they differ ('Załącznik nr 3 – Umowa.pdf'), else the file name."""
    name, file_name = (x.get("name") or "").strip(), x["fileName"].strip()
    return file_name if name in ("", file_name, file_name.rsplit(".", 1)[0]) else f"{name} – {file_name}"


def docs(items, ocds: str, base: str) -> list[Doc]:
    """The published files of a GetTenderDocuments answer, in its order."""
    return [Doc(label(x), urljoin(base, f"{API}/Tender/DownloadDocument/{ocds}/{quote(str(x['objectId']), safe='')}"))
            for x in items if x.get("tenderDocumentState") == "Published" and x.get("fileName")]


def find(t, http) -> Found:
    ocds = ocds_id(t)
    if ocds is None:
        raise Unsupported("not_found", f"no OCDS id in {t.tender_id!r} or {t.url}")
    r = http.get(urljoin(t.url, f"{API}/Search/GetTenderDocuments"), params={"tenderId": ocds})
    body = json.loads(r.content) if r.status_code in (200, 400) else None  # not JSON: ValueError
    if r.status_code == 400 and isinstance(body, dict) and "error" in body:
        raise Unsupported("not_found", f"{ocds}: {body['error']}")
    if r.status_code != 200 or not isinstance(body, list):
        raise ValueError(f"HTTP {r.status_code} listing the documents of {ocds}: {r.text[:200]}")
    return Found(urljoin(t.url, f"/mp-client/search/list/{ocds}"), tuple(docs(body, ocds, t.url)))
