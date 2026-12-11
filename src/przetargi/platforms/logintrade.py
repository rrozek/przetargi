"""logintrade.net (ADR 0002): one subdomain per buyer (a broker subdomain may host several). A tender's public page is
`/zapytania_email,<id>,<hash32>.html`; BZP's `platform_url` is that page, or the buyer's root or a list page. The
buyer's statutory proceedings are on `/rejestracja/ustawowe.html` (newest first, `?szukaj=` searches title and case
mark); `/rejestracja/przetargi.html` lists non-statutory ones and is never where a BZP tender is. Few pages
carry the BZP number, so identity is `match.pick` on deadline and title, on list rows or on the tender page itself (one
buyer had six tenders with one deadline and titles that contain each other). Documents are the `#attachmentList` and
`#attachmentListQuestion` entries, downloaded through `DocumentService,getAttachmentUnlogged,<token>.html`; a link
without `Unlogged` or an access pre-check (`data-sprawdz-dostep`) is a login wall. A wrong id or hash redirects to the
buyer's root. A page whose known skeleton is there but yields nothing raises ValueError (a layout change, recorded as
an error), never a final not_found."""

import re
from dataclasses import dataclass
from html.parser import HTMLParser
from urllib.parse import urljoin, urlsplit, urlunsplit

from przetargi.platforms import Doc, Found, Tender, Unsupported, match

DOMAINS = ("logintrade.net",)
MODE = "on_demand"  # robots.txt disallows /DocumentService; no term forbids it (ADR 0002 D11)

DETAIL = re.compile(r"zapytania_email,(\d+),([0-9a-f]{32})")
LIST_PATH = "/rejestracja/ustawowe.html"
SECTIONS = ("attachmentList", "attachmentListQuestion")
UNLOGGED = "DocumentService,getAttachmentUnlogged,"
SEARCH_WORDS = 4


def find(t: Tender, http) -> Found:
    host = urlsplit(t.url).hostname or ""
    if host.count(".") < 2 or host.startswith("www."):
        raise Unsupported("bad_url", t.url)  # no buyer subdomain
    match.need_deadline(t)
    m = DETAIL.search(t.url)
    direct = d = None
    if m:  # a direct link counts only if its page is this tender; else (bad hash, another tender) the buyer's list
        direct = detail_url(host, m.group(1), m.group(2))
        d = fetch_detail(http, direct)
        if d is not None and match.pick(t, [d.row(direct)]):
            return d.found(direct)
    page = resolve(t, host, http)
    # the list row that names `page` passed `pick` on its own title and deadline: when that is the direct link whose
    # header did not, the list decides and the page already fetched is used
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
    """The detail URL of `t` on the buyer's statutory list: `match.pick` over page 1 and, unless page 1 holds a row
    with an equal title and the notice's deadline, the search by title words (page 1 holds only the 30 newest rows,
    and a wider title of another tender may be among them)."""
    lst = urlunsplit(("https", host, LIST_PATH, "", ""))
    r = http.get(lst)
    if r.status_code != 200:
        raise Unsupported("not_found", f"{lst} answered {r.status_code}")
    rows = [row(x) for x in parse_list(r.text)]
    query = search_query(t.title)
    found = match.pick(t, rows)
    if not (found and match.score(t.title, found.title).equal) and len(query.split()) >= 2:
        r = http.get(lst, params={"szukaj": query})
        if r.status_code == 200:
            found = match.pick(t, rows + [row(x) for x in parse_list(r.text)])
    if found is None:
        raise Unsupported("not_found", f"no single row on {lst} matches title and deadline")
    m = DETAIL.search(found.key)
    return detail_url(host, m.group(1), m.group(2))


def row(x) -> match.Row:
    """A list row or a tender page as a row for `match.pick`: the title without the buyer's case mark in front."""
    title = x["title"]
    if x["znak"] and title.startswith(x["znak"]):
        title = title[len(x["znak"]):]
    return match.Row(x["url"], title, x["deadline"])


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
    """[{url, title, znak, deadline}] for every tender row; the deadline as on the page (Warsaw, minutes).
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
                     "deadline": by["data"][1][0]})
    if tender_rows and not rows:
        raise ValueError(f"{tender_rows} list rows, none parsed")
    return rows


# --- search ---

def search_query(title):
    """Words 2–5 of the title, quotes removed, words with abbreviation or list punctuation skipped."""
    words = [w for w in re.sub(r"[„”\"'«»“]", " ", title).split() if not re.search(r"[.:;()/]", w)]
    return " ".join(words[1:1 + SEARCH_WORDS] if len(words) > SEARCH_WORDS + 1 else words)


# --- detail page ---

@dataclass
class Detail:
    title: str
    znak: str
    deadline: str
    docs: tuple
    wall: str  # why a document needs a logged-in user, or ""

    def row(self, page):
        return row({"url": page, "title": self.title, "znak": self.znak, "deadline": self.deadline})

    def found(self, page):
        if self.wall:
            raise Unsupported("login", f"{self.wall} on {page}")
        return Found(page, self.docs)


class _DetailParser(HTMLParser):
    """The header (title, labelled values) and the attachment entries: per entry its section, name
    text and document hrefs; and whether any element asks for an access pre-check."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack = []  # open divs: (section or None, is_entry)
        self.sections, self.entries, self.check = set(), [], False
        self.in_name = 0
        self.last, self.header, self.title, self.label, self.labels = None, False, "", None, {}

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
    return Detail(p.title, p.labels.get("Znak sprawy", ""), deadline, tuple(docs), wall)
