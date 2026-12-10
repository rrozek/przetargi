"""logintrade.net (ADR 0002): one subdomain per buyer (a broker subdomain may host several). A tender's public page is
`/zapytania_email,<id>,<hash32>.html`; BZP's `platform_url` is that page, or the buyer's root or a list page. The
buyer's statutory proceedings are on `/rejestracja/ustawowe.html` (newest first, `?szukaj=` searches title and case
mark); `/rejestracja/przetargi.html` lists non-statutory ones and is never where a BZP tender is [recon]. Few pages
carry the BZP number, so identity is title and deadline, on a list row or on the tender page itself (one buyer had six
tenders with one deadline and titles that contain each other). Documents are the `#attachmentList` and
`#attachmentListQuestion` entries, downloaded through `DocumentService,getAttachmentUnlogged,<token>.html`; a link
without `Unlogged` or an access pre-check (`data-sprawdz-dostep`) is a login wall. A wrong id or hash redirects to the
buyer's root. A page whose known skeleton is there but yields nothing raises ValueError (a layout change, recorded as
an error), never a final not_found."""

import re
import unicodedata
from dataclasses import dataclass
from datetime import datetime, timedelta
from difflib import SequenceMatcher
from html.parser import HTMLParser
from urllib.parse import urljoin, urlsplit, urlunsplit
from zoneinfo import ZoneInfo

from przetargi.platforms import Doc, Found, Tender, Unsupported

DOMAINS = ("logintrade.net",)

WARSAW = ZoneInfo("Europe/Warsaw")
DETAIL = re.compile(r"zapytania_email,(\d+),([0-9a-f]{32})")
LIST_PATH = "/rejestracja/ustawowe.html"
SECTIONS = ("attachmentList", "attachmentListQuestion")
UNLOGGED = "DocumentService,getAttachmentUnlogged,"
SIM_WITH_DEADLINE = 0.8  # title similarity enough when the deadline matches to the minute [recon]
SIM_ALONE = 0.92  # title similarity enough on its own (one buyer's platform deadline differed from BZP's) [recon]
SIM_SURE = 0.98  # a page-1 match below this is checked against the search too (a wider title may be another tender)
CREATED_BEFORE = timedelta(days=30)  # a title-only match must be created on the platform around BZP publication,
CREATED_AFTER = timedelta(days=2)  # so an older tender with the same title (re-announced) is not taken
MIN_TOKENS = 4  # notice titles shorter than this are compared as a whole, not by shared words
SEARCH_WORDS = 4


def find(t: Tender, http) -> Found:
    host = urlsplit(t.url).hostname or ""
    if host.count(".") < 2 or host.startswith("www."):
        raise Unsupported("bad_url", t.url)  # no buyer subdomain
    m = DETAIL.search(t.url)
    direct = d = None
    if m:  # a direct link counts only if its page is this tender; else (bad hash, another tender) the buyer's list
        direct = detail_url(host, m.group(1), m.group(2))
        d = fetch_detail(http, direct)
        if d is not None and match([d.row(direct)], t) is not None:
            return d.found(direct)
    page = resolve(t, host, http)
    if page != direct:
        d = fetch_detail(http, page)
    if d is None:
        raise Unsupported("not_found", f"{page} is not a tender page")
    return d.found(page)


def detail_url(host, id_, hash_):
    return urlunsplit(("https", host, f"/zapytania_email,{id_},{hash_}.html", "", ""))


def fetch_detail(http, page):
    """The parsed tender page, or None when the URL does not answer with it (a bad id or hash redirects to root)."""
    r = http.get(page)
    if r.status_code != 200 or str(r.url) != page:
        return None
    return parse_detail(r.text, page)


def resolve(t: Tender, host, http):
    """The detail URL of `t` on the buyer's statutory list: page 1, and the search by title words unless page 1
    holds a near-exact title with the notice's deadline; the best row over both."""
    lst = urlunsplit(("https", host, LIST_PATH, "", ""))
    r = http.get(lst)
    if r.status_code != 200:
        raise Unsupported("not_found", f"{lst} answered {r.status_code}")
    rows = parse_list(r.text)
    best = rank(rows, t)
    query = search_query(t.title)
    if not (best and best[0] == 2 and best[1] >= SIM_SURE) and len(query.split()) >= 2:
        r = http.get(lst, params={"szukaj": query})
        if r.status_code == 200:
            rows += parse_list(r.text)
    row = match(rows, t)
    if row is None:
        raise Unsupported("not_found", f"no single row on {lst} matches title and deadline")
    m = DETAIL.search(row["url"])
    return detail_url(host, m.group(1), m.group(2))


# --- list page ---

class _ListParser(HTMLParser):
    """Rows of `table.przetargi tbody`: per row the cells as (class, text, first href)."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.depth, self.tables, self.rows, self.cell = 0, 0, [], None  # depth inside table.przetargi

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "table":
            if self.depth or "przetargi" in (a.get("class") or "").split():
                self.tables += not self.depth
                self.depth += 1
        elif not self.depth:
            return
        elif tag == "tr":
            self.rows.append([])
        elif tag == "td" and self.rows:
            self.cell = [(a.get("class") or "").split(), [], None]
            self.rows[-1].append(self.cell)
        elif tag == "a" and self.cell is not None and self.cell[2] is None:
            self.cell[2] = a.get("href")

    def handle_endtag(self, tag):
        if tag == "table" and self.depth:
            self.depth -= 1
        elif tag == "td":
            self.cell = None

    def handle_data(self, data):
        if self.cell is not None:
            self.cell[1].append(data)


def parse_list(html):
    """[{url, title, znak, created, deadline}] for every tender row; dates as on the page (Warsaw, minutes).
    ValueError when the list table is missing, or has tender rows of which none parses (a layout change)."""
    p = _ListParser()
    p.feed(html)
    if not p.tables:
        raise ValueError("no table.przetargi on the list page")
    rows, tender_rows = [], 0
    for cells in p.rows:
        by = {}
        for cls, text, href in cells:
            for c in ("przetarg", "przetarg_znak", "data"):
                if c in cls:
                    by.setdefault(c, []).append((" ".join("".join(text).split()), href))
        if not by.get("przetarg"):
            continue
        tender_rows += 1
        title, href = by["przetarg"][0]
        if not href or not DETAIL.search(href) or len(by.get("data", [])) < 2:
            continue
        rows.append({"url": href, "title": title, "znak": (by.get("przetarg_znak") or [("", None)])[0][0],
                     "created": by["data"][0][0], "deadline": by["data"][1][0]})
    if tender_rows and not rows:
        raise ValueError(f"{tender_rows} list rows, none parsed")
    return rows


# --- matching ---

def norm(s):
    s = unicodedata.normalize("NFKD", s.lower().replace("ł", "l"))
    return " ".join(re.findall(r"[a-z0-9]+", "".join(c for c in s if not unicodedata.combining(c))))


def similarity(row, title):
    """(cover, exact) on normalised titles, the row's leading case mark (some buyers prefix it) dropped. cover =
    max(sequence ratio, share of the notice's words in the row): BZP often shortens the platform's title, so it
    decides acceptance. exact = max(ratio, the smaller of the two shared-word shares): extra words on either side
    lower it, so it ranks a tender's own title above a wider title of another tender."""
    a, z, b = norm(row["title"]), norm(row["znak"]), norm(title)
    if z and a.startswith(z):
        a = a[len(z):].strip()
    ratio = SequenceMatcher(None, a, b).ratio()
    wa, wb = set(a.split()), set(b.split())
    if len(wb) < MIN_TOKENS or not wa:
        return ratio, ratio
    shared = len(wa & wb)
    return max(ratio, shared / len(wb)), max(ratio, min(shared / len(wa), shared / len(wb)))


def local_minute(dt):
    return dt.astimezone(WARSAW).strftime("%Y-%m-%d %H:%M") if dt else None


def parse_local(s):
    for fmt in ("%Y-%m-%d %H:%M", "%Y-%m-%d"):
        try:
            return datetime.strptime(s, fmt).replace(tzinfo=WARSAW)
        except ValueError:
            pass
    return None


def candidates(rows, t: Tender):
    """{url: (kind, exact, cover, row)}: kind 2 = similar title and the same deadline (Warsaw), 1 = near-identical
    title on a tender created around BZP publication."""
    deadline = local_minute(t.deadline)
    out = {}
    for row in rows:
        cover, exact = similarity(row, t.title)
        if deadline and row["deadline"] == deadline and cover >= SIM_WITH_DEADLINE:
            c = (2, exact, cover, row)
        elif cover >= SIM_ALONE:
            created = parse_local(row["created"])
            if not (created and t.published_at - CREATED_BEFORE <= created <= t.published_at + CREATED_AFTER):
                continue
            c = (1, exact, cover, row)
        else:
            continue
        if row["url"] not in out or c[:3] > out[row["url"]][:3]:
            out[row["url"]] = c
    return out


def rank(rows, t: Tender):
    """The best (kind, exact, cover, row), or None."""
    return max(candidates(rows, t).values(), key=lambda c: c[:3], default=None)


def match(rows, t: Tender):
    """The one row that is `t`, by (kind, exact, cover); None when none qualifies or two rows tie."""
    found = sorted(candidates(rows, t).values(), key=lambda c: c[:3], reverse=True)
    if not found or (len(found) > 1 and found[0][:3] == found[1][:3]):
        return None
    return found[0][3]


def search_query(title):
    """Words 2–5 of the title, quotes removed, words with abbreviation or list punctuation skipped [recon]."""
    words = [w for w in re.sub(r"[„”\"'«»“]", " ", title).split() if not re.search(r"[.:;()/]", w)]
    return " ".join(words[1:1 + SEARCH_WORDS] if len(words) > SEARCH_WORDS + 1 else words)


# --- detail page ---

@dataclass
class Detail:
    title: str
    znak: str
    created: str
    deadline: str
    docs: tuple
    wall: str  # why a document needs a logged-in user, or ""

    def row(self, page):
        return {"url": page, "title": self.title, "znak": self.znak, "created": self.created,
                "deadline": self.deadline}

    def found(self, page):
        if self.wall:
            raise Unsupported("login", f"{self.wall} on {page}")
        return Found(page, self.docs)


class _DetailParser(HTMLParser):
    """The header (title, labelled values, creation date) and the attachment entries: per entry its section, name
    text and document hrefs; and whether any element asks for an access pre-check."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack = []  # open divs: (section or None, is_entry)
        self.sections, self.entries, self.check = set(), [], False
        self.in_name = 0
        self.last, self.header, self.title, self.label, self.labels = None, False, "", None, {}
        self.created, self.created_next = None, False

    def section(self):
        return next((s for s, _ in reversed(self.stack) if s), None)

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        cls = (a.get("class") or "").split()
        self.last = (tag, cls)
        if (a.get("data-sprawdz-dostep") or "").strip():
            self.check = True
        if tag == "div":
            self.header = self.header or "content-block-header" in cls
            sid = a.get("id") if a.get("id") in SECTIONS else None
            if sid:
                self.sections.add(sid)
            entry = self.section() is not None and "attachment" in cls
            self.stack.append((sid, entry))
            if entry:
                self.entries.append({"section": self.section(), "name": [], "hrefs": []})
            return
        if not self.entries or not any(e for _, e in self.stack):
            return
        if tag == "span" and "attachment-name" in cls:
            self.in_name = 1
        elif tag == "span" and self.in_name:
            self.in_name += 1
        elif tag == "a" and "DocumentService," in (a.get("href") or ""):
            self.entries[-1]["hrefs"].append(a["href"])

    def handle_endtag(self, tag):
        self.last = None
        if tag == "div" and self.stack:
            self.stack.pop()
        elif tag == "span" and self.in_name:
            self.in_name -= 1

    def handle_data(self, data):
        if self.in_name and self.entries:
            self.entries[-1]["name"].append(data)
        text = " ".join(data.split())
        if not text or self.last is None:
            return
        tag, cls = self.last
        if tag == "h2" and self.header and not self.title:
            self.title = text
        elif tag == "h4" and "label" in cls:
            self.label = text
        elif tag == "div" and "value" in cls and self.label:
            self.labels.setdefault(self.label, text)
            self.label = None
        elif tag == "strong" and self.created_next:
            self.created, self.created_next = text, False
        if "Data założenia postępowania" in text and self.created is None:
            self.created_next = True


def parse_detail(html, page):
    """The tender page: header fields and the documents in page order, de-duplicated by URL. ValueError when the
    header or the attachment list is missing, or an entry has no name or no document link (a layout change)."""
    p = _DetailParser()
    p.feed(html)
    deadline = p.labels.get("Termin składania")
    if not p.title or not deadline or "attachmentList" not in p.sections:
        raise ValueError(f"tender page skeleton missing on {page}")
    wall = "access pre-check" if p.check else ""
    docs, seen = [], set()
    for e in p.entries:
        name = "".join(e["name"]).strip()
        if not e["hrefs"] or not name:
            raise ValueError(f"attachment entry without {'a name' if e['hrefs'] else 'a link'} on {page}")
        if any(UNLOGGED not in h for h in e["hrefs"]):
            wall = wall or "document link without anonymous access"
        url = urljoin(page, e["hrefs"][0])
        if urlsplit(url).scheme != "https":
            raise ValueError(f"document link {url} on {page}")
        if url not in seen:
            seen.add(url)
            docs.append(Doc(name, url))
    return Detail(p.title, p.labels.get("Znak sprawy", ""), p.created or "", deadline, tuple(docs), wall)
