"""eb2b.com.pl (ADR 0002): one multi-tenant application on `<buyer>.eb2b.com.pl`, auction ids global to all buyers.
The auction id comes from a `/…-preview-auction.html/<id>` link, else from the buyer's auction list searched by a
title fragment (the platform keeps no BZP number) and matched on title and publication date; its documents are the
anonymous attachment list. [recon 2026-12-10]"""

import difflib
import json
import re
import unicodedata
from datetime import datetime
from urllib.parse import urlsplit, urlunsplit
from zoneinfo import ZoneInfo

from przetargi.platforms import Doc, Found, Unsupported

# downloads answer 302 to a presigned S3 URL valid for 20 minutes on this exact host (its own politeness key)
DOMAINS = ("eb2b.com.pl", "eb2b-platforma.s3.eu-central-1.amazonaws.com")

WARSAW = ZoneInfo("Europe/Warsaw")  # the platform's dates are naive Warsaw time
AGGREGATOR = "platforma"  # serves every buyer's auctions; also used for placeholder or missing subdomains
NOT_BUYER = ("platforma", "xx", "www")
PAGE = 50
MIN_SIMILARITY = 0.8
MAX_DAYS = 45  # buyers repeat yearly tenders under identical titles
AUCTION_ID = re.compile(r"/(?:open|bidder|organizer|admin)-preview-auction\.html/(\d+)")
CASE_NUMBER = re.compile(r"(?<!\S)[A-ZŁŚŻ][^\s:]*[./][^\s:]*\d{4}\b")  # 'OŁO.D-3.2421.70.2026', 'ZP/71/2026'
SPLIT = re.compile(r"[\",;:()„”–\-.]+")


def find(t, http):
    host = buyer_host(t.url)
    m = AUCTION_ID.search(urlsplit(t.url).path)
    auction = int(m.group(1)) if m else search(t, host, http)
    page_url = urlunsplit(("https", host, f"/open-preview-auction.html/{auction}", "", ""))
    r = http.get(urlunsplit(("https", host, "/auction/auction/list-attachment", "", "")),
                 params={"id": auction, "deleted": 0})
    rows = answer(r)
    if rows is None:  # an unknown id answers 200 with an HTML error page
        raise Unsupported("not_found", f"auction {auction}: no attachment list")
    if not rows:  # the open view promises attachments only after joining the procedure
        raise Unsupported("login", f"auction {auction}: attachments only for participants")
    return Found(page_url, docs(host, rows))


def buyer_host(url: str) -> str:
    """The buyer's subdomain in `url`, or the aggregator for a placeholder, www or bare domain."""
    prefix = (urlsplit(url).hostname or "").removesuffix(DOMAINS[0]).rstrip(".")
    label = prefix.rsplit(".", 1)[-1]  # 'www.amwsinevia' -> 'amwsinevia'
    return f"{label if label and label not in NOT_BUYER else AGGREGATOR}.{DOMAINS[0]}"


def answer(r):
    """The `data` rows of a JSON answer, or None when it is not one (an error page, another status)."""
    if r.status_code != 200 or "json" not in r.headers.get("content-type", ""):
        return None
    try:
        d = r.json()
    except ValueError:
        return None
    return d["data"] if isinstance(d, dict) and d.get("success") and isinstance(d.get("data"), list) else None


def docs(host, rows) -> tuple[Doc, ...]:
    """The current, public attachments in listing order, named as the listing shows them."""
    out = {}
    for a in rows:
        if a.get("is_current") is False or a.get("is_active") is False or a.get("is_public") is False:
            continue  # a replaced version or a withdrawn file
        url = urlunsplit(("https", host, f"/auction/auction/download-attachment/id/{a['id']}", "", ""))
        name = f"{a['name']}.{a['extension']}" if a.get("extension") else a["name"]
        out.setdefault(url, Doc(" ".join(name.split()), url))
    return tuple(out.values())


def search(t, host, http) -> int:
    """The auction id of the notice in the buyer's list: title fragments, then case numbers, as list filters."""
    names, numbers = search_terms(t.title)
    for prop, value in [("name", v) for v in names] + [("auction_number", v) for v in numbers]:
        q = {"page": 1, "start": 0, "limit": PAGE,
             "filter": json.dumps([{"property": prop, "value": value}], ensure_ascii=False)}
        rows = answer(http.get(urlunsplit(("https", host, "/auction/auction/list", "", "")), params=q))
        best = pick(t, rows or [])
        if best is not None:
            return best
    raise Unsupported("not_found", f"no auction on {host} matches {t.bzp_number}")


def pick(t, rows) -> int | None:
    """The id of the row most similar to the notice's title among those published within MAX_DAYS of it and before
    its offer deadline (a repeated tender, "(powtórzony)", is a later notice under the same title)."""
    scored = []
    for row in rows:
        try:
            published = datetime.fromisoformat(row["publication_date"]).replace(tzinfo=WARSAW)
        except (KeyError, TypeError, ValueError):
            continue
        days = abs((published - t.published_at).total_seconds()) / 86400
        s = similarity(t.title, row.get("name") or "")
        if s >= MIN_SIMILARITY and days <= MAX_DAYS and (t.deadline is None or published < t.deadline):
            scored.append((-s, days, row["id"]))
    return min(scored)[2] if scored else None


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


def search_terms(title: str) -> tuple[list[str], list[str]]:
    """Name-filter fragments (exact substrings of the title between punctuation, most specific first) and the case
    numbers in the title, for the list's case-insensitive substring filter."""
    pieces = sorted((p.strip() for p in SPLIT.split(clean_title(title)) if p.strip()), key=len, reverse=True)
    names = []
    if pieces:
        words = pieces[0].split()
        names.append(" ".join(words[:5]))
        if len(words) > 6:
            names.append(" ".join(words[-3:]))
    if len(pieces) > 1 and len(pieces[1].split()) >= 2:
        names.append(" ".join(pieces[1].split()[:3]))
    return list(dict.fromkeys(names)), list(dict.fromkeys(CASE_NUMBER.findall(title)))
