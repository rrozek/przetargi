"""platformazakupowa.pl (Open Nexus) adapter (ADR 0002). A notice links either a transaction page,
`/transakcja/<id>`, or a buyer's profile, `/pn/<slug>[/proceedings]`, resolved through the buyer's JSON search by
title and deadline. The transaction page shows the offer deadline and lists every public file in
`table#allAttachmentsTable`; a first visit without a session cookie passes an anonymous OAuth `prompt=none` bounce
through accounts.opennexus.com, which `Http` follows with its cookie jar.

A page is this tender only when `match.pick` takes it (deadline equal, title unambiguous); a later platform deadline
is never taken: an extension not in BZP is `not_found` until a BZP update notice moves the tender's deadline. Markup
or JSON without the expected skeleton raises `ValueError` (recorded as an error and retried), never a final
`Unsupported`."""

import datetime as dt
import re
from html.parser import HTMLParser
from urllib.parse import urljoin, urlsplit, urlunsplit

from przetargi.platforms import Doc, Found, Unsupported, host_in, match

DOMAINS = ("platformazakupowa.pl", "opennexus.com")  # the anonymous SSO bounce on a first visit
MODE = "list"  # its terms forbid automated download, TDM and AI agents (ADR 0002 D11)

TRANSACTION = re.compile(r"/transakcja/(\d+)/?")  # full match
BUYER = re.compile(r"/pn/([^/?#]+)")
BUYER_LINK = re.compile(r'href="/pn/([^"/?#]+)"')  # the buyer's profile, linked from every transaction page
PAGE_ID = re.compile(r'class="info-box">ID:\s*(\d+)\s*</span>\s*:?([^<]*)')  # the h1: id, then reference and name
DUE = re.compile(r'<!-- OFFERS SUBMITTING DEADLINE -->.{0,1500}?proceeding-info-date">\s*(\d{4}-\d{2}-\d{2})\s*<'
                 r'.{0,300}?proceeding-info-time">\s*(\d{2}:\d{2})', re.DOTALL)
ENDS_AT = re.compile(r"\d{4}-\d{2}-\d{2} \d{2}:\d{2}")
LATE_STATUSES = ("closed", "canceled")  # searched only when nothing at all came back
QUERY_WORDS = 4  # the search is a literal substring match: a short prefix survives small title differences
CUT = re.compile(r"[:\-–—„”\"()]")
MAX_PAGES = 3  # 20 results each; one request per page costs the platform's Crawl-delay


def now():
    return dt.datetime.now(dt.UTC)


def find(t, http):
    want = match.need_deadline(t)
    parts = urlsplit(t.url)
    origin = (parts.scheme, parts.netloc)
    if m := TRANSACTION.fullmatch(parts.path):
        tid = int(m[1])
        page, html = transaction(http, origin, tid)
        if match.pick(t, [page_row(tid, html)]):
            return Found(page, attachments(html, page))
        if not (b := BUYER_LINK.search(html)):
            raise Unsupported("not_found", f"{page} is not this tender and names no buyer profile")
        slug = b[1]  # a wrong link on the notice: look the tender up on its buyer's profile
    elif m := BUYER.match(parts.path):
        tid, html, slug = None, None, m[1]
    else:
        raise Unsupported("bad_url", t.url)
    found = search(t, slug, http, origin)
    if found != tid:
        page, html = transaction(http, origin, found)
    if found == tid or not match.pick(t, [page_row(found, html)]):
        raise Unsupported("not_found", f"{page} does not confirm the deadline {want} and title")
    return Found(page, attachments(html, page))


def url(origin, path, query=""):
    return urlunsplit((*origin, path, query, ""))


def transaction(http, origin, tid):
    page = url(origin, f"/transakcja/{tid}")
    r = http.get(page)
    if r.status_code != 200 or not TRANSACTION.fullmatch(r.url.path):
        raise Unsupported("not_found", f"HTTP {r.status_code} for {page} (final {r.url})")
    m = PAGE_ID.search(r.text)
    if not m:
        raise ValueError(f"no 'ID:' marker on {page}")
    if int(m[1]) != tid:
        raise Unsupported("not_found", f"{page} shows ID {m[1]}")
    return page, r.text


def page_row(tid, html) -> match.Row:
    """The transaction page as a row for `match.pick`: the h1's proceeding name and the offer deadline it shows."""
    return match.Row(tid, PAGE_ID.search(html)[2], due(html))


def due(html) -> str:
    """The offer deadline the page shows, 'YYYY-MM-DD HH:MM' in Europe/Warsaw."""
    if not (m := DUE.search(html)):
        raise ValueError("no offer deadline on the transaction page")
    return f"{m[1]} {m[2]}"


# --- buyer search -------------------------------------------------------------------------------------------------

def query(title: str) -> str:
    """The search prefix: whitespace collapsed, leading quotes dropped, cut at the first punctuation, first words."""
    text = " ".join(title.split()).lstrip(" :-–—„”\"()")
    return " ".join(CUT.split(text, maxsplit=1)[0].split()[:QUERY_WORDS])


def search(t, slug, http, origin) -> int:
    """The transaction id of the tender on the buyer's profile: `match.pick` over the results, status by status,
    deciding at the first status that lists a result with the notice's deadline; `closed` and `canceled` are read only
    when nothing at all came back, and `ended` only for a deadline in the past (an ended proceeding's always is)."""
    q, want = query(t.title), match.minute(t.deadline)
    if not q:
        raise Unsupported("not_found", f"no search words in {t.title!r}")
    statuses = ("active",) if t.deadline > now() else ("active", "ended")
    rows, seen = [], False
    for status in statuses + LATE_STATUSES:
        if status in LATE_STATUSES and seen:
            break
        for n in range(1, MAX_PAGES + 1):
            auctions, last = search_page(http, origin, slug, status, n, q)
            seen = seen or bool(auctions)
            rows += [match.Row(a["id"], a["name"], a["ends_at"]) for a in auctions]
            if n >= last:
                break
        if any(r.deadline == want for r in rows):
            break
    found = match.pick(t, rows)
    if found is None:
        raise Unsupported("not_found", f"{len(rows)} results for {q!r} on /pn/{slug}: none alone due {want} with "
                                       "this title")
    return found.key


def search_page(http, origin, slug, status, n, q):
    params = {"status": status, "page": n, "query": q, "sort-field": "", "sort-type": ""}
    r = http.get(url(origin, f"/pn/{slug}/proceedings/ajax"), params=params)
    if r.status_code != 200:
        raise Unsupported("not_found", f"HTTP {r.status_code} for the search on /pn/{slug}")
    if "json" not in r.headers.get("content-type", ""):
        raise ValueError(f"the search on /pn/{slug} answered {r.headers.get('content-type')!r}, not JSON")
    data = r.json()
    if not isinstance(data, dict) or not isinstance(data.get("auctions"), list):
        raise ValueError(f"no 'auctions' list in the search answer on /pn/{slug}")
    auctions = [a for a in data["auctions"] if a.get("id") and a.get("name")]
    for a in auctions:
        if not ENDS_AT.fullmatch(a.get("ends_at") or ""):
            raise ValueError(f"ends_at {a.get('ends_at')!r} of {a['id']} on /pn/{slug} is not 'YYYY-MM-DD HH:MM'")
    return auctions, int((data.get("page") or {}).get("last") or 1)


# --- attachment list ----------------------------------------------------------------------------------------------

class _Table(HTMLParser):
    """Rows of table#allAttachmentsTable's tbody: (text of each cell, href of a.proceeding-file-download)."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.depth = 0  # table nesting inside the attachments table; 0 = outside it
        self.seen = False
        self.body = False
        self.row = None  # [cell texts, href]
        self.rows = []

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "table":
            if self.depth or a.get("id") == "allAttachmentsTable":
                self.seen = True
                self.depth += 1
        elif not self.depth:
            return
        elif tag == "tbody" and self.depth == 1:
            self.body = True
        elif tag == "tr" and self.body:
            self.row = [[], None]
        elif tag == "td" and self.row is not None and self.depth == 1:
            self.row[0].append([])
        elif tag == "a" and self.row is not None and "proceeding-file-download" in (a.get("class") or "").split():
            self.row[1] = a.get("href")

    def handle_endtag(self, tag):
        if not self.depth:
            return
        if tag == "table":
            self.depth -= 1
        elif tag == "tbody" and self.depth == 1:
            self.body = False
        elif tag == "tr" and self.row is not None and self.depth == 1:
            self.rows.append(([" ".join("".join(c).split()) for c in self.row[0]], self.row[1]))
            self.row = None

    def handle_data(self, data):
        if self.row is not None and self.row[0]:
            self.row[0][-1].append(data)


def table(html: str) -> list[tuple[list[str], str | None]]:
    p = _Table()
    p.feed(html)
    p.close()
    if not p.seen:
        raise ValueError("no table#allAttachmentsTable on the transaction page")
    if p.rows and not any(href for _, href in p.rows):
        raise ValueError("no a.proceeding-file-download in any attachment row")
    return p.rows


def attachments(html: str, page: str) -> tuple[Doc, ...]:
    """The listed files in platform order, de-duplicated by URL; a row without a download link (withdrawn) is
    skipped, and so is a link off the platform's domains or not https."""
    docs, seen = [], set()
    for cells, href in table(html):
        name = cells[0] if cells else ""
        if not name or not href:
            continue
        u = urljoin(page, href.strip())
        parts = urlsplit(u)
        if parts.scheme != "https" or not host_in(parts.hostname or "", DOMAINS) or u in seen:
            continue
        seen.add(u)
        docs.append(Doc(name, u))
    return tuple(docs)
