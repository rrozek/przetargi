"""logintrade.net (ADR 0002): one subdomain per buyer (a broker subdomain may host several). A tender's public page is
`/zapytania_email,<id>,<hash32>.html`; BZP's `platform_url` is that page, or the buyer's root or a list page. The
buyer's statutory proceedings are on `/rejestracja/ustawowe.html` (newest first, `?szukaj=` searches title and case
mark); `/rejestracja/przetargi.html` lists non-statutory ones and is never where a BZP tender is [recon]. Few pages
carry the BZP number, so a row is matched on title and deadline (one buyer had six tenders with one deadline).
Documents are the `#attachmentList` and `#attachmentListQuestion` entries, downloaded through
`DocumentService,getAttachmentUnlogged,<token>.html`; a link without `Unlogged` or an access pre-check
(`data-sprawdz-dostep`) is a login wall. A wrong id or hash redirects to the buyer's root."""

import re
import unicodedata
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
CREATED_BEFORE = timedelta(days=30)  # a title-only match must be created on the platform around BZP publication,
CREATED_AFTER = timedelta(days=2)  # so an older tender with the same title (re-announced) is not taken
MIN_TOKENS = 4  # notice titles shorter than this are compared as a whole, not by shared words
SEARCH_WORDS = 4


def find(t: Tender, http) -> Found:
    host = urlsplit(t.url).hostname or ""
    if host.count(".") < 2 or host.startswith("www."):
        raise Unsupported("bad_url", t.url)  # no buyer subdomain
    m = DETAIL.search(t.url)
    page = detail_url(host, m.group(1), m.group(2)) if m else resolve(t, host, http)
    r = http.get(page)
    if r.status_code != 200 or str(r.url) != page:
        raise Unsupported("not_found", f"{page} answered {r.status_code} at {r.url}")
    docs = parse_detail(r.text, page)
    if docs is None:
        raise Unsupported("not_found", f"no attachment list on {page}")
    return Found(page, docs)


def detail_url(host, id_, hash_):
    return urlunsplit(("https", host, f"/zapytania_email,{id_},{hash_}.html", "", ""))


def resolve(t: Tender, host, http):
    """The detail URL of `t` on the buyer's statutory list: page 1, then a search by title words."""
    lst = urlunsplit(("https", host, LIST_PATH, "", ""))
    for params in (None, {"szukaj": search_query(t.title)}):
        r = http.get(lst, params=params)
        if r.status_code != 200:
            raise Unsupported("not_found", f"{r.url} answered {r.status_code}")
        row = match(parse_list(r.text), t)
        if row is not None:
            m = DETAIL.search(row["url"])
            return detail_url(host, m.group(1), m.group(2))
    raise Unsupported("not_found", f"no row on {lst} matches title and deadline")


# --- list page ---

class _ListParser(HTMLParser):
    """Rows of `table.przetargi tbody`: per row the cells as (class, text, first href)."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.depth, self.rows, self.cell = 0, [], None  # depth inside table.przetargi

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "table":
            if self.depth or "przetargi" in (a.get("class") or "").split():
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
    """[{url, title, znak, created, deadline}] for every tender row; dates as on the page (Warsaw, minutes)."""
    p = _ListParser()
    p.feed(html)
    rows = []
    for cells in p.rows:
        by = {}
        for cls, text, href in cells:
            for c in ("przetarg", "przetarg_znak", "data"):
                if c in cls:
                    by.setdefault(c, []).append((" ".join("".join(text).split()), href))
        if not by.get("przetarg") or not by["przetarg"][0][1] or len(by.get("data", [])) < 2:
            continue
        title, href = by["przetarg"][0]
        if not DETAIL.search(href):
            continue
        rows.append({"url": href, "title": title, "znak": (by.get("przetarg_znak") or [("", None)])[0][0],
                     "created": by["data"][0][0], "deadline": by["data"][1][0]})
    return rows


# --- matching ---

def norm(s):
    s = unicodedata.normalize("NFKD", s.lower().replace("ł", "l"))
    return " ".join(re.findall(r"[a-z0-9]+", "".join(c for c in s if not unicodedata.combining(c))))


def similarity(row, title):
    """max(sequence ratio, share of the notice's words in the row) on normalised titles, the row's leading case
    mark (some buyers prefix it) dropped."""
    a, z, b = norm(row["title"]), norm(row["znak"]), norm(title)
    if z and a.startswith(z):
        a = a[len(z):].strip()
    ratio = SequenceMatcher(None, a, b).ratio()
    words = b.split()
    if len(words) < MIN_TOKENS:
        return ratio
    return max(ratio, len(set(words) & set(a.split())) / len(set(words)))


def local_minute(dt):
    return dt.astimezone(WARSAW).strftime("%Y-%m-%d %H:%M") if dt else None


def parse_local(s):
    try:
        return datetime.strptime(s, "%Y-%m-%d %H:%M").replace(tzinfo=WARSAW)
    except ValueError:
        return None


def match(rows, t: Tender):
    """The one row that is `t`: title similar and the same deadline (Warsaw), else a near-identical title on a
    tender created around BZP publication; None when no row or more than one equally good row qualifies."""
    deadline = local_minute(t.deadline)
    strong, weak = [], []
    for row in rows:
        s = similarity(row, t.title)
        if deadline and row["deadline"] == deadline and s >= SIM_WITH_DEADLINE:
            strong.append((s, row))
        elif s >= SIM_ALONE:
            created = parse_local(row["created"])
            if created and t.published_at - CREATED_BEFORE <= created <= t.published_at + CREATED_AFTER:
                weak.append((s, row))
    for found in (strong, weak):
        if found:
            found.sort(key=lambda x: -x[0])
            if len(found) > 1 and found[0][0] == found[1][0] and found[0][1]["url"] != found[1][1]["url"]:
                return None  # ambiguous
            return found[0][1]
    return None


def search_query(title):
    """Words 2–5 of the title, quotes removed, words with abbreviation or list punctuation skipped [recon]."""
    words = [w for w in re.sub(r"[„”\"'«»“]", " ", title).split() if not re.search(r"[.:;()/]", w)]
    return " ".join(words[1:1 + SEARCH_WORDS] if len(words) > SEARCH_WORDS + 1 else words)


# --- detail page ---

class _DetailParser(HTMLParser):
    """Entries of the attachment sections: per entry its section, name text and document hrefs; and whether any
    element asks for an access pre-check."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack = []  # open divs: (section or None, is_entry)
        self.sections, self.entries, self.check = set(), [], False
        self.in_name = 0

    def section(self):
        return next((s for s, _ in reversed(self.stack) if s), None)

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if (a.get("data-sprawdz-dostep") or "").strip():
            self.check = True
        if tag == "div":
            sid = a.get("id") if a.get("id") in SECTIONS else None
            if sid:
                self.sections.add(sid)
            entry = self.section() is not None and "attachment" in (a.get("class") or "").split()
            self.stack.append((sid, entry))
            if entry:
                self.entries.append({"section": self.section(), "name": [], "hrefs": []})
            return
        if not self.entries or not any(e for _, e in self.stack):
            return
        if tag == "span" and "attachment-name" in (a.get("class") or "").split():
            self.in_name = 1
        elif tag == "span" and self.in_name:
            self.in_name += 1
        elif tag == "a" and "DocumentService," in (a.get("href") or ""):
            self.entries[-1]["hrefs"].append(a["href"])

    def handle_endtag(self, tag):
        if tag == "div" and self.stack:
            self.stack.pop()
        elif tag == "span" and self.in_name:
            self.in_name -= 1

    def handle_data(self, data):
        if self.in_name and self.entries:
            self.entries[-1]["name"].append(data)


def parse_detail(html, page):
    """The tender's documents in page order, de-duplicated by URL; None when the page has no attachment section
    (not a tender page). Raises Unsupported("login") when a document needs a logged-in user."""
    p = _DetailParser()
    p.feed(html)
    if not p.sections:
        return None
    if p.check:
        raise Unsupported("login", f"access pre-check on {page}")
    docs, seen = [], set()
    for e in p.entries:
        if not e["hrefs"]:
            continue
        if any(UNLOGGED not in h for h in e["hrefs"]):
            raise Unsupported("login", f"document link without anonymous access on {page}")
        url = urljoin(page, e["hrefs"][0])
        name = "".join(e["name"]).strip()
        if urlsplit(url).scheme == "https" and name and url not in seen:
            seen.add(url)
            docs.append(Doc(name, url))
    return tuple(docs)
