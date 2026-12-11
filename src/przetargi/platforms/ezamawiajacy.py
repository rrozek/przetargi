"""ezamawiajacy.pl (Marketplanet eZam), one subdomain per buyer. A tender's public page,
/pn/<client>/demand/notice/public/<notice>/details, is server-rendered and lists its files. BZP's platform_url is
either a direct demand link (/pn/<client>/demand/<demand>/notice/public/details, a redirect to the notice page) or
only the buyer's root, HomeServlet or /app/login. Neither the pages nor the lists carry the BZP number, so identity is
`match.pick` on deadline and title. A direct link is taken when its page passes it (buyers copy last year's link into
this year's notice); else, and for a root, the buyer's public lists of PZP proceedings (open, in progress, archive) are
all read and `match.pick` chooses among every row read. Unexpected markup raises
ValueError, never a final reason. Download tokens are bound to the session that rendered the page: the URLs are only
valid in the same Http run."""

import html
import re
from datetime import datetime, timedelta
from urllib.parse import urljoin, urlsplit

from przetargi.platforms import Doc, Found, Unsupported, match

DOMAINS = ("ezamawiajacy.pl",)
MODE = "auto"

PAGE_SIZE = 100
LISTS = ("current", "during", "expired")  # open, in progress (W toku), archive (cancelled ones go there at once)
PAGES = 3  # per list; the archive (newest publication first) is read only back to about the notice
ARCHIVE_REACH = timedelta(days=30)  # archive pages are read until their rows are this much older than the notice
SHARED = "Dokumenty udostępnione"  # folders: some hold the design documents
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


def parse_warsaw(s: str) -> datetime | None:
    try:
        return datetime.strptime(s, "%Y-%m-%d %H:%M").replace(tzinfo=match.WARSAW)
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


def page_row(r) -> match.Row:
    """A notice page as a row for `match.pick`: its title and its offer deadline."""
    m = DEADLINE.search(r.text)
    if not m:
        raise ValueError(f"notice page without the offer deadline: {r.url}")
    return match.Row(str(r.url), text(TITLE.search(r.text).group(1)), m.group(1))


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
    want = match.need_deadline(t)
    if DEMAND.search(urlsplit(t.url).path):
        r = notice_page(http, t.url)
        if match.pick(t, [page_row(r)]):
            return documents(http, r)
    client = client_name(http, t)
    row = match.pick(t, [match.Row(x["id"], x.get("name", ""), x.get("stageEndDate")) for x in listed(http, t, client)])
    if row is None:
        raise Unsupported("not_found", f"{client}: no single listed proceeding with the deadline {want} and this title")
    return documents(http, notice_page(http, urljoin(t.url, f"/pn/{client}/demand/notice/public/{row.key}/details")))
