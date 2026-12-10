"""eb2b.com.pl (ADR 0002): one multi-tenant application on `<buyer>.eb2b.com.pl`, auction ids global to all buyers.
The platform keeps no BZP number, so an auction is the notice's only when both its offer deadline equals the notice's
current one (Europe/Warsaw, to the minute) and its name is near-identical to the title (ADR 0002 §9 risk 2). A
`/…-preview-auction.html/<id>` link names a candidate, checked on its public preview page; without one, or when it
does not match, the buyer's auction list is searched by a title fragment and exactly one row must match, else
`not_found`. The documents are the auction's anonymous attachment list. An answer of any other shape raises
ValueError: a changed platform shows as an error, not as a miss. [recon 2026-12-10]"""

import difflib
import json
import re
import unicodedata
from urllib.parse import urlsplit, urlunsplit
from zoneinfo import ZoneInfo

from przetargi.platforms import Doc, Found, Unsupported, host_in

# downloads answer 302 to a presigned S3 URL valid for 20 minutes on this exact host (its own politeness key)
DOMAINS = ("eb2b.com.pl", "eb2b-platforma.s3.eu-central-1.amazonaws.com")

WARSAW = ZoneInfo("Europe/Warsaw")  # the platform's dates are naive Warsaw time
AGGREGATOR = "platforma"  # serves every buyer's auctions; also used for a missing subdomain
NOT_BUYER = ("platforma", "www")
PAGE = 50
MIN_SIMILARITY = 0.93  # the lowest true match measured [recon]
AUCTION_ID = re.compile(r"/(?:open|bidder|organizer|admin)-preview-auction\.html/(\d+)")
PREVIEW = re.compile(r'App\.initController\("AuctionPreviewOpen",\s*')  # the preview page's embedded auction JSON
NOT_FOUND = "Nie odnaleziono postępowania"  # the page any route answers for an unknown auction id [recon]
SPLIT = re.compile(r"[\",;:()„”–\-.]+")


def find(t, http):
    if t.deadline is None:
        raise Unsupported("not_found", f"{t.bzp_number}: no offer deadline to match on")
    host = buyer_host(t.url)
    m = AUCTION_ID.search(urlsplit(t.url).path)
    auction = int(m.group(1)) if m and matches(t, preview(host, int(m.group(1)), http)) else search(t, host, http)
    rows = answer(http.get(url(host, "/auction/auction/list-attachment"), params={"id": auction, "deleted": 0}))
    if rows is None:
        raise Unsupported("not_found", f"auction {auction}: no attachment list")
    return Found(url(host, f"/open-preview-auction.html/{auction}"), docs(host, rows))  # none: no_documents


def url(host, path):
    return urlunsplit(("https", host, path, "", ""))


def buyer_host(u: str) -> str:
    """The buyer's subdomain in `u`, or the aggregator for www, the bare domain or a host not under eb2b.com.pl."""
    host = urlsplit(u).hostname or ""
    # 'www.amwsinevia.eb2b.com.pl' -> 'amwsinevia'
    label = host.removesuffix(DOMAINS[0]).rstrip(".").rsplit(".", 1)[-1] if host_in(host, DOMAINS[:1]) else ""
    return f"{label if label and label not in NOT_BUYER else AGGREGATOR}.{DOMAINS[0]}"


def answer(r):
    """The `data` rows of a JSON answer {"success": true, "data": [...]}, or None for the "no such auction" page."""
    if r.status_code == 200 and "html" in r.headers.get("content-type", "") and NOT_FOUND in r.text:
        return None
    try:
        d = r.json() if r.status_code == 200 and "json" in r.headers.get("content-type", "") else None
    except ValueError:
        d = None
    if not (isinstance(d, dict) and d.get("success") is True and isinstance(d.get("data"), list)):
        raise ValueError(f"unexpected answer from {r.request.url}: HTTP {r.status_code} {r.text[:100]!r}")
    return d["data"]


def preview(host, auction, http):
    """The auction embedded in its public preview page, or None for an unknown id."""
    r = http.get(url(host, f"/open-preview-auction.html/{auction}"))
    m = PREVIEW.search(r.text) if r.status_code == 200 else None
    if m is None:
        if r.status_code == 200 and NOT_FOUND in r.text:
            return None
        raise ValueError(f"unexpected preview of auction {auction}: HTTP {r.status_code}")
    return json.JSONDecoder().raw_decode(r.text, m.end())[0]["auction"]


def docs(host, rows) -> tuple[Doc, ...]:
    """The current, public attachments in listing order, named as the listing shows them."""
    out = {}
    for a in rows:
        if a.get("is_current") is False or a.get("is_active") is False or a.get("is_public") is False:
            continue  # a replaced version or a withdrawn file
        u = url(host, f"/auction/auction/download-attachment/id/{a['id']}")
        name = f"{a['name']}.{a['extension']}" if a.get("extension") else a["name"]
        out.setdefault(u, Doc(" ".join(name.split()), u))
    return tuple(out.values())


def search(t, host, http) -> int:
    """The id of the one auction in the buyer's list, filtered by title fragments, that matches the notice."""
    for term in search_terms(t.title):
        q = {"page": 1, "start": 0, "limit": PAGE,
             "filter": json.dumps([{"property": "name", "value": term}], ensure_ascii=False)}
        rows = answer(http.get(url(host, "/auction/auction/list"), params=q))
        if rows is None:
            raise ValueError(f"no auction list on {host}")
        found = pick(t, rows)
        if found is not None:
            return found
    raise Unsupported("not_found", f"no single auction on {host} matches {t.bzp_number}")


def pick(t, rows) -> int | None:
    """The id of the one row that matches the notice, else None (none, or several)."""
    ids = {row["id"] for row in rows if matches(t, row)}
    return ids.pop() if len(ids) == 1 else None


def matches(t, auction) -> bool:
    """Both keys hold: an offer deadline of the auction (a list row's `stage`, a preview's `Stages`, or the
    participation-requests deadline when there is no stage) equals the notice's, and the name is near-identical."""
    if not auction or t.deadline is None:
        return False
    stages = [auction.get("stage") or {}] + [s for s in auction.get("Stages") or [] if not s.get("is_deleted")]
    ends = {str(d)[:16] for d in [s.get("end_date") for s in stages] + [auction.get("participation_requests_deadline")]
            if d}
    return (t.deadline.astimezone(WARSAW).strftime("%Y-%m-%d %H:%M") in ends
            and similarity(t.title, auction.get("name") or "") >= MIN_SIMILARITY)


def similarity(title: str, name: str) -> float:
    a, b = fold(clean_title(title)), fold(name)
    s = difflib.SequenceMatcher(None, a, b).ratio()
    return max(s, 0.95) if a and b and (a in b or b in a) else s


def fold(s: str) -> str:
    """Lower case, no diacritics, alphanumeric words separated by one space."""
    s = unicodedata.normalize("NFKD", s.lower().replace("ł", "l"))
    s = "".join(c for c in s if not unicodedata.combining(c))
    return " ".join(re.sub(r"[^a-z0-9]+", " ", s).split())


def clean_title(title: str) -> str:
    """The title without a leading 'Numer postępowania: X:' or case number, quotes or extra whitespace."""
    t = " ".join(title.split())
    t = re.sub(r"^numer post[eę]powania\s*:\s*\S+\s*:?", "", t, flags=re.I)
    t = re.sub(r"^\S*[./]\S*\d{4}\S*\s*:?\s+", "", t.strip())
    return t.strip(" \"„”,'’`")


def search_terms(title: str) -> list[str]:
    """Name-filter fragments for the list's case-insensitive substring filter: the first five words of the longest
    piece of the title between punctuation, then its last three words when it is longer than six."""
    pieces = sorted((p.strip() for p in SPLIT.split(clean_title(title)) if p.strip()), key=len, reverse=True)
    if not pieces:
        return []
    words = pieces[0].split()
    return list(dict.fromkeys([" ".join(words[:5])] + ([" ".join(words[-3:])] if len(words) > 6 else [])))
