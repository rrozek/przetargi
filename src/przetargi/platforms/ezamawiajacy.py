"""ezamawiajacy.pl (Marketplanet eZam), one subdomain per buyer. A tender's public page,
/pn/<client>/demand/notice/public/<notice>/details, is server-rendered and lists its files. BZP's platform_url is
either a direct demand link (/pn/<client>/demand/<demand>/notice/public/details, a redirect to the notice page) or
only the buyer's root, HomeServlet or /app/login; then the buyer's public lists of PZP proceedings are searched.
Neither the notice page nor the lists carry the BZP number, so a list row is the tender only when its title is
similar and its offer deadline equal, or (deadline extended) its title nearly equal, its deadline later and its
publication near the BZP one. Download tokens are bound to the session that rendered the page: the URLs are only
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
LISTS = ("current", "during", "expired")  # open, in progress (W toku), archive; extended deadlines move
EXPIRED_PAGES = 3  # the archive is sorted by publication, newest first
TITLE_WITH_DEADLINE = 0.8  # buyers edit titles after BZP publication [recon]
TITLE_ALONE = 0.95  # when the buyer extended the deadline
PUBLISHED_WINDOW = timedelta(days=7)
SHARED = "Dokumenty udostępnione"  # folders: some hold the design documents [recon]
NOT_TENDER_FOLDER = re.compile(r"otwarci|wynik|kwot|uniewa|umow[ay] zawart|zawarci", re.I)

DEMAND = re.compile(r"/pn/[^/]+/demand/(?:\d+/notice/public|notice/public/\d+)/details")
NOTICE = re.compile(r"/pn/[^/]+/demand/notice/public/\d+/details$")
CLIENT_PATH = re.compile(r"/pn/([^/]+)/")
CLIENT_LINK = re.compile(r"/pn/([^/\"'?]+)/demand/notice/publicpzp/current/list")
HEADER = re.compile(r'<th data-mpgrid-id="(\w+)"')
ROW = re.compile(r'<tr class="dataRow" id="(\d+)">(.*?)</tr>', re.S)
CELL = re.compile(r"<td[^>]*>(.*?)</td>", re.S)
PART = re.compile(r"<h2>(.*?)</h2>|<tr class=\"fileDataRow\" id=\"[^\"]*\">(.*?)</tr>", re.S)
NAME = re.compile(r'<td class="text long">(.*?)</td>', re.S)
FILE_URL = re.compile(r"downloadPostUrl:\s*'(/repository/download/[A-Za-z0-9]+)'")
FOLDER_URL = re.compile(r"enterFolderUrl:\s*'(/pn/[^']*\?folder=[0-9a-fA-F]+)&?'")
TAG = re.compile(r"<[^>]+>")


def text(fragment: str) -> str:
    return " ".join(html.unescape(TAG.sub(" ", fragment)).split())


def norm_title(s: str) -> str:
    s = unicodedata.normalize("NFKC", html.unescape(s)).lower()
    return " ".join(re.sub(r"[^\w]+", " ", s).split())


def similarity(a: str, b: str) -> float:
    a, b = norm_title(a), norm_title(b)
    return 1.0 if a == b else difflib.SequenceMatcher(None, a, b).ratio()


def local_minute(d: datetime) -> str:
    return d.astimezone(WARSAW).strftime("%Y-%m-%d %H:%M")


def local(s: str) -> datetime | None:
    try:
        return datetime.strptime(s, "%Y-%m-%d %H:%M").replace(tzinfo=WARSAW)
    except ValueError:
        return None


def parse_list(body: str) -> list[dict]:
    """The rows of a public list: {'id', 'number', 'name', 'publicationDate', 'stageEndDate', ...} by grid column."""
    cols = HEADER.findall(body)
    return [{"id": notice} | dict(zip(cols, (text(c) for c in CELL.findall(inner))))
            for notice, inner in ROW.findall(body)]


def match(rows: list[dict], title: str, deadline: datetime | None, published: datetime | None = None) -> str | None:
    """The notice id of the one row that is the tender: a near-equal title with the same offer deadline (Warsaw
    minute); else an equal title with a later deadline (extended) published within a week of the BZP notice."""
    if deadline is None:
        return None
    want = local_minute(deadline)
    same = {r["id"] for r in rows
            if r.get("stageEndDate") == want and similarity(r.get("name", ""), title) >= TITLE_WITH_DEADLINE}
    if same:
        return same.pop() if len(same) == 1 else None
    if published is None:
        return None
    extended = set()
    for r in rows:
        end, pub = local(r.get("stageEndDate", "")), local(r.get("publicationDate", ""))
        if (end and pub and end > deadline and abs(pub - published) <= PUBLISHED_WINDOW
                and similarity(r.get("name", ""), title) >= TITLE_ALONE):
            extended.add(r["id"])
    return extended.pop() if len(extended) == 1 else None


def parse_page(body: str, page_url: str, sections=None) -> tuple[list[Doc], list[str]]:
    """The files with a download link (in page order) and the tender-document folder URLs on a notice page, only
    under the `sections` headings when given. Generated entries (contact data, the notice print-out) have no file."""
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
        elif d and name and section == SHARED and not NOT_TENDER_FOLDER.search(name):
            folders.append(urljoin(page_url, d.group(1)))
    return docs, folders


def details(http, url: str) -> Found:
    r = http.get(url)
    if r.status_code != 200 or not NOTICE.search(r.url.path):
        raise Unsupported("not_found", f"HTTP {r.status_code} for {url}, ended on {r.url.path}")
    page_url = str(r.url)
    docs, folders = parse_page(r.text, page_url)
    for folder in folders:  # one level: a folder's own subfolders are not entered
        f = http.get(folder)
        if f.status_code == 200:
            docs += parse_page(f.text, page_url, (SHARED,))[0]
    unique = {}
    for d in docs:
        unique.setdefault(d.url, d)
    return Found(page_url, tuple(unique.values()))


def client_of(t, http) -> str:
    """The buyer's client name (not always the subdomain), from a /pn/<client>/ path or its HomeServlet links."""
    m = CLIENT_PATH.match(urlsplit(t.url).path)
    if m:
        return m.group(1)
    r = http.get(urljoin(t.url, "/servlet/HomeServlet"))
    m = CLIENT_LINK.search(r.text) if r.status_code == 200 else None
    if not m:
        raise Unsupported("not_found", f"no public list of proceedings on {urlsplit(t.url).hostname}")
    return m.group(1)


def find(t, http) -> Found:
    if DEMAND.search(urlsplit(t.url).path):
        return details(http, t.url)
    client = client_of(t, http)
    for kind in LISTS:
        for page in range(EXPIRED_PAGES if kind == "expired" else 1):
            r = http.get(urljoin(t.url, f"/pn/{client}/demand/notice/publicpzp/{kind}/list"),
                         params={"GD_pagesize": PAGE_SIZE, "GD_pagestart": page * PAGE_SIZE})
            rows = parse_list(r.text) if r.status_code == 200 else []
            notice = match(rows, t.title, t.deadline, t.published_at)
            if notice:
                return details(http, urljoin(t.url, f"/pn/{client}/demand/notice/public/{notice}/details"))
            oldest = min((p for p in (local(x.get("publicationDate", "")) for x in rows) if p), default=None)
            if len(rows) < PAGE_SIZE or oldest is None or oldest < t.published_at - PUBLISHED_WINDOW:
                break
    raise Unsupported("not_found", f"no listed proceeding of {client} with this title and deadline")
