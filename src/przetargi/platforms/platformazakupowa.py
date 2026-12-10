"""platformazakupowa.pl (Open Nexus) adapter (ADR 0002). A notice links either a transaction page,
`/transakcja/<id>`, or a buyer's profile, `/pn/<slug>[/proceedings]`, resolved through the buyer's JSON search by
title and deadline. The transaction page lists every public file in `table#allAttachmentsTable`; a first visit
without a session cookie passes an anonymous OAuth `prompt=none` bounce through accounts.opennexus.com, which `Http`
follows with its cookie jar [recon]."""

import re
from html.parser import HTMLParser
from urllib.parse import urljoin, urlsplit, urlunsplit
from zoneinfo import ZoneInfo

from przetargi.platforms import Doc, Found, Unsupported, host_in

DOMAINS = ("platformazakupowa.pl", "opennexus.com")  # the anonymous SSO bounce on a first visit [recon]

WARSAW = ZoneInfo("Europe/Warsaw")
TRANSACTION = re.compile(r"/transakcja/(\d+)")
BUYER = re.compile(r"/pn/([^/?#]+)")
STATUSES = ("active", "ended")  # searched in this order; closed and canceled only when both return nothing
LATE_STATUSES = ("closed", "canceled")
QUERY_WORDS = 4  # the search is a literal substring match: a short prefix survives small title differences
CUT = re.compile(r"[:\-–—„”\"()]")
MAX_PAGES = 3  # 20 results each; one request per page costs the platform's Crawl-delay
ACCEPT = 0.75  # title score for a candidate
STRONG = 0.9  # title score for a candidate accepted without the exact deadline
WORD = re.compile(r"\w+")


def find(t, http):
    path = urlsplit(t.url).path
    if m := TRANSACTION.match(path):
        tid = int(m[1])
    elif m := BUYER.match(path):
        tid = search(t, m[1], http)
    else:
        raise Unsupported("bad_url", t.url)
    page = url(f"/transakcja/{tid}")
    r = http.get(page)
    if r.status_code != 200 or not TRANSACTION.fullmatch(r.url.path) or f"ID: {tid}<" not in r.text:
        raise Unsupported("not_found", f"HTTP {r.status_code} for {page} (final {r.url})")
    return Found(page, attachments(r.text, page))


def url(path, query=""):
    return urlunsplit(("https", DOMAINS[0], path, query, ""))


# --- buyer search -------------------------------------------------------------------------------------------------

def query(title: str) -> str:
    """The search prefix: whitespace collapsed, leading quotes dropped, cut at the first punctuation, first words."""
    text = " ".join(title.split()).lstrip(" :-–—„”\"()")
    return " ".join(CUT.split(text, maxsplit=1)[0].split()[:QUERY_WORDS])


def tokens(text: str) -> set[str]:
    return {w for w in WORD.findall(text.lower()) if len(w) > 1}


def score(title: str, name: str) -> float:
    """Token overlap both ways: the larger of the shares of each side's words found in the other (a BZP title is
    often truncated or extended against the platform's name)."""
    a, b = tokens(title), tokens(name)
    if not a or not b:
        return 0.0
    common = len(a & b)
    return max(common / len(a), common / len(b))


def warsaw(deadline) -> str | None:
    """The BZP deadline (UTC) as the platform shows `ends_at`: 'YYYY-MM-DD HH:MM' in Europe/Warsaw."""
    return deadline and deadline.astimezone(WARSAW).strftime("%Y-%m-%d %H:%M")


def search(t, slug, http) -> int:
    """The transaction id of the tender on the buyer's profile: a title match whose offer deadline equals the
    notice's (searched status by status, stopping at the first), else the one strong title match whose deadline was
    moved later (extended on the platform); anything else is `not_found`."""
    q, target = query(t.title), warsaw(t.deadline)
    if not q:
        raise Unsupported("not_found", f"no search words in {t.title!r}")
    candidates, seen = [], False
    for status in STATUSES + LATE_STATUSES:
        if status in LATE_STATUSES and seen:
            break
        for n in range(1, MAX_PAGES + 1):
            auctions, last = search_page(http, slug, status, n, q)
            seen = seen or bool(auctions)
            candidates += [(score(t.title, a["name"]), status == "active", a["id"], a) for a in auctions
                           if score(t.title, a["name"]) >= ACCEPT]
            exact = [c for c in candidates if target and c[3].get("ends_at") == target]
            if exact:
                return max(exact, key=lambda c: c[:3])[2]
            if n >= last:
                break
    # Deadline-extension rule (accepted, ADR 0002 risk 2): with no exact deadline, accept the single candidate with a
    # title score >= STRONG whose platform deadline is later than BZP's, i.e. extended on the platform [recon: Lubaczów]
    late = [c for c in candidates if c[0] >= STRONG and (target is None or (c[3].get("ends_at") or "") > target)]
    if len(late) == 1:
        return late[0][2]
    raise Unsupported("not_found", f"{len(candidates)} title matches for {q!r} on /pn/{slug}, none due {target}")


def search_page(http, slug, status, n, q):
    params = {"status": status, "page": n, "query": q, "sort-field": "", "sort-type": ""}
    r = http.get(url(f"/pn/{slug}/proceedings/ajax"), params=params)
    if r.status_code != 200 or "json" not in r.headers.get("content-type", ""):
        raise Unsupported("not_found", f"HTTP {r.status_code} for the search on /pn/{slug}")
    data = r.json()
    auctions = [a for a in data.get("auctions") or [] if a.get("id") and a.get("name")]
    return auctions, int((data.get("page") or {}).get("last") or 1)


# --- attachment list ----------------------------------------------------------------------------------------------

class _Table(HTMLParser):
    """Rows of table#allAttachmentsTable's tbody: (text of the first cell, href of a.proceeding-file-download)."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.depth = 0  # table nesting inside the attachments table; 0 = outside it
        self.body = False
        self.row = None  # [cells seen, name parts, href]
        self.rows = []

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "table":
            if self.depth or a.get("id") == "allAttachmentsTable":
                self.depth += 1
        elif not self.depth:
            return
        elif tag == "tbody" and self.depth == 1:
            self.body = True
        elif tag == "tr" and self.body:
            self.row = [0, [], None]
        elif tag == "td" and self.row is not None:
            self.row[0] += 1
        elif tag == "a" and self.row is not None and "proceeding-file-download" in (a.get("class") or "").split():
            self.row[2] = a.get("href")

    def handle_endtag(self, tag):
        if not self.depth:
            return
        if tag == "table":
            self.depth -= 1
        elif tag == "tbody" and self.depth == 1:
            self.body = False
        elif tag == "tr" and self.row is not None:
            self.rows.append((" ".join("".join(self.row[1]).split()), self.row[2]))
            self.row = None

    def handle_data(self, data):
        if self.row is not None and self.row[0] == 1:
            self.row[1].append(data)


def attachments(html: str, page: str) -> tuple[Doc, ...]:
    """The listed files in platform order, de-duplicated by URL; a row without a download link (withdrawn) is
    skipped, and so is a link off the platform's domains or not https."""
    p = _Table()
    p.feed(html)
    p.close()
    docs, seen = [], set()
    for name, href in p.rows:
        if not name or not href:
            continue
        u = urljoin(page, href.strip())
        parts = urlsplit(u)
        if parts.scheme != "https" or not host_in(parts.hostname or "", DOMAINS) or u in seen:
            continue
        seen.add(u)
        docs.append(Doc(name, u))
    return tuple(docs)
