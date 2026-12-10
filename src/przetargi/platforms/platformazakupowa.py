"""platformazakupowa.pl (Open Nexus) adapter (ADR 0002). A notice links either a transaction page,
`/transakcja/<id>`, or a buyer's profile, `/pn/<slug>[/proceedings]`, resolved through the buyer's JSON search by
title and deadline. The transaction page shows the offer deadline and lists every public file in
`table#allAttachmentsTable`; a first visit without a session cookie passes an anonymous OAuth `prompt=none` bounce
through accounts.opennexus.com, which `Http` follows with its cookie jar [recon].

A page is this tender only on an unambiguous match: its deadline equals the notice's, with no other candidate as close
by title (ADR 0002 risk 2: title and deadline). A later deadline with a strong title match and original documents
published by the day after the notice is taken as one extended on the platform, not a re-run created later [recon:
Lubaczów]; this relaxes risk 2 and is an unapproved proposal until the ADR records it. Markup or JSON without the expected skeleton raises
`ValueError` (recorded as an error and retried), never a final `Unsupported`."""

import datetime as dt
import re
from html.parser import HTMLParser
from urllib.parse import urljoin, urlsplit, urlunsplit
from zoneinfo import ZoneInfo

from przetargi.platforms import Doc, Found, Unsupported, host_in

DOMAINS = ("platformazakupowa.pl", "opennexus.com")  # the anonymous SSO bounce on a first visit [recon]

WARSAW = ZoneInfo("Europe/Warsaw")
TRANSACTION = re.compile(r"/transakcja/(\d+)/?")  # full match
BUYER = re.compile(r"/pn/([^/?#]+)")
BUYER_LINK = re.compile(r'href="/pn/([^"/?#]+)"')  # the buyer's profile, linked from every transaction page
PAGE_ID = re.compile(r'class="info-box">ID:\s*(\d+)\s*</span>\s*:?([^<]*)')  # the h1: id, then reference and name
DUE = re.compile(r'<!-- OFFERS SUBMITTING DEADLINE -->.{0,1500}?proceeding-info-date">\s*(\d{4}-\d{2}-\d{2})\s*<'
                 r'.{0,300}?proceeding-info-time">\s*(\d{2}:\d{2})', re.DOTALL)
DAY = re.compile(r"\d{4}-\d{2}-\d{2}")
ENDS_AT = re.compile(r"\d{4}-\d{2}-\d{2} \d{2}:\d{2}")
YEAR = re.compile(r"(?<!\d)20\d\d(?!\d)")
ORIGINAL = "Postępowanie"  # the source column of the documents published with the proceeding itself
LATE_STATUSES = ("closed", "canceled")  # searched only when nothing at all came back
QUERY_WORDS = 4  # the search is a literal substring match: a short prefix survives small title differences
CUT = re.compile(r"[:\-–—„”\"()]")
MAX_PAGES = 3  # 20 results each; one request per page costs the platform's Crawl-delay
ACCEPT = 0.75  # title overlap for a candidate
STRONG = 0.9  # title score for a candidate accepted with a later deadline
EXACT = 0.95  # title score for a candidate accepted when the notice has no deadline
WORD = re.compile(r"\w+")


def now():
    return dt.datetime.now(dt.UTC)


def find(t, http):
    parts = urlsplit(t.url)
    origin = (parts.scheme, parts.netloc)
    if m := TRANSACTION.fullmatch(parts.path):
        tid = int(m[1])
        page, html = transaction(http, origin, tid)
        if fits(t, html, page_name(html, t.title)):
            return Found(page, attachments(html, page))
        if not (b := BUYER_LINK.search(html)):
            raise Unsupported("not_found", f"{page} is not this tender and names no buyer profile")
        slug = b[1]  # a wrong link on the notice: look the tender up on its buyer's profile
    elif m := BUYER.match(parts.path):
        tid, html, slug = None, None, m[1]
    else:
        raise Unsupported("bad_url", t.url)
    found, name = search(t, slug, http, origin)
    if found != tid:
        page, html = transaction(http, origin, found)
    if not fits(t, html, name):
        raise Unsupported("not_found", f"{page} does not confirm the deadline {warsaw(t.deadline)} and title")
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


def page_name(html, title):
    """The h1's proceeding name without the buyer's leading reference number (words sharing nothing with the title)."""
    words = PAGE_ID.search(html)[2].split()
    while words and not tokens(words[0]) & tokens(title):
        words.pop(0)
    return " ".join(words)


def due(html) -> str:
    """The offer deadline the page shows, 'YYYY-MM-DD HH:MM' in Europe/Warsaw."""
    if not (m := DUE.search(html)):
        raise ValueError("no offer deadline on the transaction page")
    return f"{m[1]} {m[2]}"


def fits(t, html, name) -> bool:
    """The page is this tender: the notice's deadline, or a later one (extended) on a strong title match whose
    original documents were published by the day after the notice; with no deadline, a near-identical title."""
    target = warsaw(t.deadline)
    if target is None:
        return score(t.title, name) >= EXACT and same_years(t.title, name)
    shown = due(html)
    if shown == target:
        return True
    first = min((d for d, source in published(html) if source == ORIGINAL), default=None)
    limit = (t.published_at.astimezone(WARSAW) + dt.timedelta(days=1)).date().isoformat()
    return shown > target and score(t.title, name) >= STRONG and first is not None and first <= limit


# --- buyer search -------------------------------------------------------------------------------------------------

def query(title: str) -> str:
    """The search prefix: whitespace collapsed, leading quotes dropped, cut at the first punctuation, first words."""
    text = " ".join(title.split()).lstrip(" :-–—„”\"()")
    return " ".join(CUT.split(text, maxsplit=1)[0].split()[:QUERY_WORDS])


def tokens(text: str) -> set[str]:
    return {w for w in WORD.findall(text.lower()) if len(w) > 1 or w.isdigit()}


def overlap(title: str, name: str) -> float:
    """Token overlap, the larger share of either side's words found in the other: whether a name is a candidate at
    all (a BZP title is often truncated or extended against the platform's name)."""
    a, b = tokens(title), tokens(name)
    return len(a & b) / min(len(a), len(b)) if a and b else 0.0


def score(title: str, name: str) -> float:
    """Token overlap, symmetric (Dice): how close a candidate is. A name holding every title word and more scores
    below 1.0, so two wider names tie instead of both scoring 1.0."""
    a, b = tokens(title), tokens(name)
    return 2 * len(a & b) / (len(a) + len(b)) if a and b else 0.0


def same_years(title: str, name: str) -> bool:
    """A title naming a year (a yearly service) matches only a name naming the same years."""
    years = set(YEAR.findall(title))
    return not years or years == set(YEAR.findall(name))


def warsaw(deadline) -> str | None:
    """The BZP deadline (UTC) as the platform shows `ends_at`: 'YYYY-MM-DD HH:MM' in Europe/Warsaw."""
    return deadline and deadline.astimezone(WARSAW).strftime("%Y-%m-%d %H:%M")


def search(t, slug, http, origin) -> tuple[int, str]:
    """The transaction id and name of the tender on the buyer's profile: the single best title match whose offer
    deadline equals the notice's (status by status, stopping at the first), else the single strong title match
    with a later deadline (to be confirmed on its page); anything else, ties included, is `not_found`. `ended` is
    searched only for a deadline in the past: an ended proceeding's deadline always is."""
    q, target = query(t.title), warsaw(t.deadline)
    if not q:
        raise Unsupported("not_found", f"no search words in {t.title!r}")
    statuses = ("active",) if t.deadline and t.deadline > now() else ("active", "ended")
    candidates, seen = [], False
    for status in statuses + LATE_STATUSES:
        if status in LATE_STATUSES and seen:
            break
        for n in range(1, MAX_PAGES + 1):
            auctions, last = search_page(http, origin, slug, status, n, q)
            seen = seen or bool(auctions)
            candidates += [(score(t.title, a["name"]), a) for a in auctions if overlap(t.title, a["name"]) >= ACCEPT]
            if n >= last:
                break
        exact = [(s, a) for s, a in candidates if a["ends_at"] == target]
        if exact:
            top = max(s for s, _ in exact)
            best = {a["id"]: a for s, a in exact if s == top}
            if len(best) > 1:
                raise Unsupported("not_found", f"ids {sorted(best)} on /pn/{slug} tie on title and deadline")
            a = next(iter(best.values()))
            return a["id"], a["name"]
    if target is None:
        late = {a["id"]: a for s, a in candidates if s >= EXACT and same_years(t.title, a["name"])}
    else:
        late = {a["id"]: a for s, a in candidates if s >= STRONG and a["ends_at"] > target}
    if len(late) == 1:
        a = next(iter(late.values()))
        return a["id"], a["name"]
    raise Unsupported("not_found", f"{len(candidates)} title matches for {q!r} on /pn/{slug}, none due {target}")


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


def published(html: str) -> list[tuple[str, str]]:
    """(publication date 'YYYY-MM-DD', source) of each listed file: columns 4 and 5 [recon]."""
    rows = [(cells[3][:10], cells[4]) for cells, _ in table(html) if len(cells) >= 5]
    if not rows or not all(DAY.fullmatch(d) for d, _ in rows):
        raise ValueError("no publication date in the attachment rows")
    return rows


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
