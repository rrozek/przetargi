"""ezamawiajacy.pl (Marketplanet eZam), one subdomain per buyer. A tender's public page,
/pn/<client>/demand/notice/public/<notice>/details, is server-rendered and lists its files. BZP's platform_url is
either a direct demand link (/pn/<client>/demand/<demand>/notice/public/details, a redirect to the notice page) or
only the buyer's root, HomeServlet or /app/login. A direct link is taken when its page shows the tender's offer
deadline and a plausible title (buyers copy last year's link into this year's notice); else, and for a root, the
buyer's public lists of PZP proceedings (open, in progress, archive) are all read and the tender is the one row with
its deadline (the tender's current one, to the Warsaw minute) whose title is the only equal one or clearly beats
every other row with that deadline. Neither the pages nor the lists carry the BZP number. Unexpected markup raises
ValueError, never a final reason. Download tokens are bound to the session that rendered the page: the URLs are only
valid in the same Http run."""

import difflib
import html
import re
import unicodedata
from datetime import datetime, timedelta
from urllib.parse import urljoin, urlsplit
from zoneinfo import ZoneInfo

from przetargi.platforms import Doc, Found, Unsupported

DOMAINS = ("ezamawiajacy.pl",)

WARSAW = ZoneInfo("Europe/Warsaw")
PAGE_SIZE = 100
LISTS = ("current", "during", "expired")  # open, in progress (W toku), archive (cancelled ones go there at once)
PAGES = 3  # per list; the archive (newest publication first) is read only back to about the notice
ARCHIVE_REACH = timedelta(days=30)  # archive pages are read until their rows are this much older than the notice
TITLE_MIN = 0.6  # the best title with the tender's deadline must score this…
TITLE_MARGIN = 0.1  # …and beat the runner-up with the same deadline by this (siblings share a deadline) [review]
PREFIX_SCORE = 0.85  # a BZP title cut short is a prefix of the platform's title [review]
PREFIX_TOKENS = 4
SHARED = "Dokumenty udostępnione"  # folders: some hold the design documents [recon]
NOT_TENDER_FOLDERS = ("Informacja z otwarcia ofert", "Informacje o wynikach",
                      "Kwota przeznaczona na sfinansowanie zamówienia")
NOT_TENDER_FOLDER_PREFIX = "Publiczna Sesja Otwarcia Ofert"  # "… - <bidder>"
UP = "W górę"  # the row leading out of a folder

DEMAND = re.compile(r"/pn/[^/]+/demand/(?:\d+/notice/public|notice/public/\d+)/details")
NOTICE = re.compile(r"/pn/[^/]+/demand/notice/public/\d+/details$")
CLIENT_PATH = re.compile(r"/pn/([^/]+)/")
CLIENT_LINK = re.compile(r"/pn/([^/\"'?]+)/demand/notice/publicpzp/current/list")
HEADER = re.compile(r'<th data-mpgrid-id="(\w+)"')
EMPTY = '<div class="no_content_info">Brak wyników</div>'
ROW = re.compile(r'<tr class="dataRow" id="(\d+)">(.*?)</tr>', re.S)
CELL = re.compile(r"<td[^>]*>(.*?)</td>", re.S)
TITLE = re.compile(r'<div class="box-header">\s*<h2>(.*?)</h2>', re.S)
DEADLINE = re.compile(r"Data składania ofert[^<]*</span>\s*<section>\s*(\d{4}-\d\d-\d\d \d\d:\d\d)")
PART = re.compile(r"<h2>(.*?)</h2>|<tr class=\"fileDataRow\" id=\"[^\"]*\">(.*?)</tr>", re.S)
NAME = re.compile(r'<td class="text long">(.*?)</td>', re.S)
FILE_URL = re.compile(r"downloadPostUrl:\s*'(/repository/download/[A-Za-z0-9]+)'")
FOLDER_URL = re.compile(r"enterFolderUrl:\s*'(/pn/[^']*\?folder=[0-9a-fA-F]+)&?'")
GENERATED = re.compile(r"downloadUrl:\s*'/pn/")  # contact data / notice print-out, not a file
TAG = re.compile(r"<[^>]+>")


def text(fragment: str) -> str:
    return " ".join(html.unescape(TAG.sub(" ", fragment)).split())


def tokens(s: str) -> list[str]:
    s = unicodedata.normalize("NFKC", html.unescape(s)).lower()
    return re.sub(r"[^\w]+", " ", s).split()


def expand(bzp: str, platform: list[str]) -> list[str]:
    """The BZP title's tokens, each abbreviation ("proj.") replaced by the platform title's word it starts."""
    out = []
    for raw in html.unescape(bzp).split():
        for tok in tokens(raw):
            long = raw.endswith(".") and len(tok) >= 3 and next((p for p in platform if p.startswith(tok)), None)
            out.append(long or tok)
    return out


def similarity(bzp: str, platform: str) -> float:
    """How well a platform title matches the BZP one: 1 when equal; PREFIX_SCORE when the BZP title (of at least
    PREFIX_TOKENS words) is the start of the platform's, cut short; else the character ratio. Abbreviations in the
    BZP title count as the words they shorten."""
    p = tokens(platform)
    b = expand(bzp, p)
    if b == p:
        return 1.0
    ratio = difflib.SequenceMatcher(None, " ".join(b), " ".join(p)).ratio()
    prefix = len(b) >= PREFIX_TOKENS and p[:len(b)] == b
    return max(ratio, PREFIX_SCORE if prefix else 0.0)


def warsaw_minute(d: datetime) -> str:
    return d.astimezone(WARSAW).strftime("%Y-%m-%d %H:%M")


def parse_warsaw(s: str) -> datetime | None:
    try:
        return datetime.strptime(s, "%Y-%m-%d %H:%M").replace(tzinfo=WARSAW)
    except ValueError:
        return None


def parse_list(body: str) -> list[dict]:
    """The rows of a public list: {'id', 'number', 'name', 'publicationDate', 'stageEndDate', ...} by grid column."""
    cols = HEADER.findall(body)
    if not cols:
        if EMPTY in body:
            return []
        raise ValueError("list page without its grid header or the empty-list note")
    if not {"name", "stageEndDate", "publicationDate"} <= set(cols):
        raise ValueError(f"list columns changed: {cols}")
    return [{"id": notice} | dict(zip(cols, (text(c) for c in CELL.findall(inner))))
            for notice, inner in ROW.findall(body)]


def choose(rows: list[dict], title: str, deadline: datetime | None) -> tuple[str | None, str]:
    """(notice id, why not) for the tender among every row read: the rows with its deadline (Warsaw minute), of
    which the best title must score TITLE_MIN and be the only equal one or beat the runner-up by TITLE_MARGIN."""
    if deadline is None:
        return None, "the notice has no offer deadline"
    want = warsaw_minute(deadline)
    scored = sorted(((similarity(title, r.get("name", "")), r["id"]) for r in rows if r.get("stageEndDate") == want),
                    reverse=True)
    if not scored or scored[0][0] < TITLE_MIN:
        return None, f"no listed proceeding with the deadline {want} and this title"
    exact = scored[0][0] == 1.0 and (len(scored) == 1 or scored[1][0] < 1.0)
    if len(scored) > 1 and not exact and scored[0][0] - scored[1][0] < TITLE_MARGIN:
        return None, f"ambiguous: notices {scored[0][1]} and {scored[1][1]} share the deadline {want} and the title"
    return scored[0][1], ""


def parse_page(body: str, page_url: str, sections=None) -> tuple[list[Doc], list[str]]:
    """The files (in page order) and the tender-document folder URLs on a notice page, only under the `sections`
    headings when given."""
    docs, folders, section = [], [], ""
    for m in PART.finditer(body):
        if m.group(1) is not None:
            section = text(m.group(1))
            continue
        if sections is not None and section not in sections:
            continue
        inner = m.group(2)
        name = NAME.search(inner)
        name = text(name.group(1)) if name else ""
        f, d = FILE_URL.search(inner), FOLDER_URL.search(inner)
        if f and name:
            docs.append(Doc(name, urljoin(page_url, f.group(1) + "?openInBrowser=true")))
        elif d and name:
            if section == SHARED and name not in NOT_TENDER_FOLDERS and not name.startswith(NOT_TENDER_FOLDER_PREFIX):
                folders.append(urljoin(page_url, d.group(1)))
        elif name and name != UP and not GENERATED.search(inner):
            raise ValueError(f"file row {name!r} without a download, folder or preview link on {page_url}")
    return docs, folders


def notice_page(http, url: str):
    r = http.get(url)
    if r.status_code != 200 or not NOTICE.search(r.url.path):
        raise Unsupported("not_found", f"HTTP {r.status_code} for {url}, ended on {r.url.path}")
    if not re.search(r"<h2>[^<]*[Dd]okumenty", r.text) or not TITLE.search(r.text):
        raise ValueError(f"notice page without its title or a documents section: {r.url}")
    return r


def documents(http, r) -> Found:
    """The notice page's files, and those of its tender-document folders (one request each)."""
    page_url = str(r.url)
    docs, folders = parse_page(r.text, page_url)
    for folder in folders:
        f = http.get(folder)
        if f.status_code != 200:
            raise ValueError(f"HTTP {f.status_code} for the folder {folder}")
        inside, sub = parse_page(f.text, page_url, (SHARED,))
        if sub:
            raise ValueError(f"a folder inside the folder {folder}")
        docs += inside
    unique = {}
    for d in docs:
        unique.setdefault(d.url, d)
    return Found(page_url, tuple(unique.values()))


def is_tender(r, t) -> bool:
    """A direct link's page is this tender: its offer deadline is the tender's and its title plausible."""
    m = DEADLINE.search(r.text)
    if not m:
        raise ValueError(f"notice page without the offer deadline: {r.url}")
    title = similarity(t.title, text(TITLE.search(r.text).group(1)))
    return t.deadline is not None and m.group(1) == warsaw_minute(t.deadline) and title >= TITLE_MIN


def client_name(http, t) -> str:
    """The buyer's client name (not always the subdomain), from a /pn/<client>/ path or its HomeServlet links."""
    m = CLIENT_PATH.match(urlsplit(t.url).path)
    if m:
        return m.group(1)
    r = http.get(urljoin(t.url, "/servlet/HomeServlet"))
    if r.status_code == 404:
        raise Unsupported("not_found", f"no buyer at {urlsplit(t.url).hostname}")
    m = CLIENT_LINK.search(r.text) if r.status_code == 200 else None
    if not m:
        raise ValueError(f"HTTP {r.status_code}, no link to the PZP list on {r.url}")
    return m.group(1)


def listed(http, t, client: str) -> list[dict]:
    """Every row of the buyer's PZP lists (the archive back to about the notice), de-duplicated by notice id."""
    rows = {}
    for kind in LISTS:
        for page in range(PAGES):
            r = http.get(urljoin(t.url, f"/pn/{client}/demand/notice/publicpzp/{kind}/list"),
                         params={"GD_pagesize": PAGE_SIZE, "GD_pagestart": page * PAGE_SIZE})
            if r.status_code != 200:
                raise ValueError(f"HTTP {r.status_code} for the {kind} list of {client}")
            got = parse_list(r.text)
            for x in got:
                rows.setdefault(x["id"], x)
            oldest = min((p for p in (parse_warsaw(x.get("publicationDate", "")) for x in got) if p), default=None)
            past = oldest is None or oldest < t.published_at - ARCHIVE_REACH
            if len(got) < PAGE_SIZE or kind == "expired" and past:
                break
        else:
            raise ValueError(f"the {kind} list of {client} is longer than {PAGES} pages")
    return list(rows.values())


def find(t, http) -> Found:
    if DEMAND.search(urlsplit(t.url).path):
        r = notice_page(http, t.url)
        if is_tender(r, t):
            return documents(http, r)
    client = client_name(http, t)
    notice, why = choose(listed(http, t, client), t.title, t.deadline)
    if notice is None:
        raise Unsupported("not_found", f"{client}: {why}")
    return documents(http, notice_page(http, urljoin(t.url, f"/pn/{client}/demand/notice/public/{notice}/details")))
