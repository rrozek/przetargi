"""The platform network boundary (ADR 0002): GET only, no credentials, one anonymous cookie jar per run.
Every request and redirect hop is https on a host under `domains` (R7); robots.txt is read per host before the first
request to it and a disallowed URL is never requested (D11); one request at a time, at least GAP_S (or the host's
Crawl-delay) between request starts per politeness domain (D8); 429/5xx/timeouts retried with backoff, every other
status returned to the adapter; a wait past the run's deadline, or a Retry-After over RETRY_AFTER_CAP_S, raises Deferred
instead of waiting."""

import os
import re
import time
from pathlib import Path
from urllib.parse import urljoin, urlsplit, urlunsplit

import httpx

from przetargi import fetch
from przetargi.platforms import Unsupported, host_in

GAP_S = 2.0
ATTEMPTS = 4
RETRY_AFTER_CAP_S = 120
TIMEOUT_S = 60
MAX_PAGE = 8 * 2**20  # bytes of a listing page or JSON answer
MAX_FILE = 200 * 2**20  # bytes of one downloaded document
MAX_HOPS = 5
UA = "przetargi/0.1 (dokumenty publicznych przetargow; " + os.environ.get("BASE_URL", "bez adresu") + ")"
LOGIN_PATH = re.compile(r"/(login|logowanie|signin|sign-in)\b", re.I)
CAPTCHA = (b"h-captcha", b"cf-turnstile", b"cf-challenge")
# a visible reCAPTCHA widget; an invisible one (data-size="invisible") guards a form, not the page
RECAPTCHA = re.compile(rb"<[^>]*\bclass=[\"'][^\"']*\bg-recaptcha\b[^>]*>", re.I)
AGENT = "przetargi"  # our product token in robots.txt groups


def robots(text):
    """RFC 9309: the rules [(allow, pattern)] and Crawl-delay of the group naming our product token, else of `*`."""
    groups, agents, in_rules = [], [], False
    for line in text.splitlines():
        key, _, value = line.split("#", 1)[0].partition(":")
        key, value = key.strip().lower(), value.strip()
        if key == "user-agent":
            if in_rules or not groups:
                groups.append(([], [], [0.0]))
                in_rules = False
            groups[-1][0].append(value.lower())
        elif key in ("allow", "disallow") and groups:
            in_rules = True
            if value:  # an empty Disallow allows everything
                groups[-1][1].append((key == "allow", value))
        elif key == "crawl-delay" and groups:
            in_rules = True
            try:
                groups[-1][2][0] = float(value)
            except ValueError:
                pass
    for token in (AGENT, "*"):
        mine = [g for g in groups if token in g[0]]
        if mine:
            return [r for g in mine for r in g[1]], max(g[2][0] for g in mine)
    return [], 0.0


def allowed(rules, path):
    """The longest matching rule wins, Allow on a tie; `*` matches any run, a final `$` the end (RFC 9309 2.2.2)."""
    best = None
    for allow, pattern in rules:
        rx = "".join(".*" if c == "*" else re.escape(c) for c in pattern.rstrip("$")) + ("$" if pattern.endswith("$") else "")
        if re.match(rx, path) and (best is None or (len(pattern), allow) > best):
            best = (len(pattern), allow)
    return best is None or best[1]


class Transient(Exception):
    """Retries exhausted (429, 5xx, timeout, connection): try the tender again on a later run."""


class Deferred(Exception):
    """The run's deadline would pass before the domain's next request slot, or the platform asked for a wait over
    RETRY_AFTER_CAP_S: the tender waits for a later run."""


class Disallowed(Exception):
    """robots.txt disallows the URL for our user agent: nothing was sent."""


class TooLarge(Exception):
    """A page or document over its byte limit: the rest is not read."""


class OffDomain(Exception):
    """A URL or redirect hop outside the allowed domains, or not https (R7)."""


class Http:
    def __init__(self, domains, *, deadline=float("inf"), transport=None, clock=time.monotonic, sleep=time.sleep):
        self.domains, self.deadline, self.clock, self.sleep = tuple(domains), deadline, clock, sleep
        self.client = httpx.Client(transport=transport, follow_redirects=False, timeout=TIMEOUT_S,
                                   headers={"User-Agent": UA})
        self.gap, self.last, self.robots = {}, {}, {}  # domain -> s; domain -> last start; host -> parser|None
        self.quiet = {}  # domain -> clock before which it asked (Retry-After over the cap) for no request
        self.requests = 0

    def get(self, url, params=None):
        """The final response after redirects (body read, ≤ MAX_PAGE). Raises Unsupported on a login or CAPTCHA wall."""
        r = self._follow(url, params, None, MAX_PAGE)
        if r.status_code == 401 or "www-authenticate" in r.headers or LOGIN_PATH.search(r.url.path):
            raise Unsupported("login", str(r.url))
        if "html" in r.headers.get("content-type", "") and (
                any(m in r.content for m in CAPTCHA) or
                any(b"invisible" not in m for m in RECAPTCHA.findall(r.content))):
            raise Unsupported("captcha", str(r.url))
        return r

    def download(self, url, dest: Path, past_robots=False, within=None) -> int:
        """Stream the document to `dest` (written .tmp, renamed when complete); bytes written. A non-200 raises.
        `past_robots`: a user's request for an `on_demand` platform's files (ADR 0002 D11): a Disallow does not stop it,
        the host's robots.txt still sets the gap. `within`: the tender's adapter's DOMAINS; a hop outside them (a
        redirect or link to another platform, maybe a `list` one) raises OffDomain."""
        dest = Path(dest)
        tmp = dest.with_name(dest.name + ".tmp")
        try:
            with open(tmp, "wb") as f:
                r = self._follow(url, None, f, MAX_FILE, past_robots, within)
            if r.status_code != 200:  # a 5xx left _send as Transient
                raise Unsupported("not_found", f"HTTP {r.status_code} for {url}")
            os.replace(tmp, dest)
            return dest.stat().st_size
        finally:
            tmp.unlink(missing_ok=True)

    def gap_of(self, url) -> float:
        """Seconds between requests to `url`'s politeness domain, after reading its host's robots.txt (once per host)."""
        try:
            self._allowed(url)
        except Disallowed:
            pass
        return self.gap.get(self._domain(url), GAP_S)

    def _domain(self, url):
        u = urlsplit(url)
        d = host_in(u.hostname or "", self.domains)
        if u.scheme != "https" or d is None:
            raise OffDomain(url)
        return d

    def _allowed(self, url):
        host = urlsplit(url).hostname
        if host not in self.robots:
            r = self._robots_txt(host)  # a 5xx after the retries is Transient there: nothing is crawled
            rules, delay = robots(r.text) if r.status_code == 200 else ([], 0.0)  # 4xx: no rules (RFC 9309 2.3.1.3)
            d = self._domain(url)
            self.gap[d] = max(self.gap.get(d, GAP_S), delay)
            self.robots[host] = rules
        u = urlsplit(url)
        if not allowed(self.robots[host], u.path + ("?" + u.query if u.query else "")):
            raise Disallowed(url)

    def _robots_txt(self, host):
        """The host's robots.txt, redirects followed (RFC 9309 2.3.1.2), every hop https on our domains (R7); the
        rules found apply to `host`. A redirect left unresolved is Transient."""
        url = urlunsplit(("https", host, "/robots.txt", "", ""))
        for _ in range(MAX_HOPS + 1):
            self._domain(url)
            r = self._send(url, None, None, MAX_PAGE)
            if not r.is_redirect:
                return r
            url = urljoin(str(r.url), r.headers["location"])
        raise Transient(f"robots.txt of {host}: more than {MAX_HOPS} redirects")

    def _follow(self, url, params, sink, cap, past_robots=False, within=None):
        for _ in range(MAX_HOPS + 1):
            self._domain(url)
            if within is not None and host_in(urlsplit(url).hostname or "", within) is None:
                raise OffDomain(f"{url}: outside the tender's platform")
            if past_robots:
                self.gap_of(url)
            else:
                self._allowed(url)
            r = self._send(url, params, sink, cap)
            if not r.is_redirect:
                return r
            url, params = urljoin(str(r.url), r.headers["location"]), None
        raise Transient(f"more than {MAX_HOPS} redirects from {url}")

    def _send(self, url, params, sink, cap):
        d = self._domain(url)
        for attempt in range(ATTEMPTS):
            if self.quiet.get(d, -1e18) > self.clock():  # no sleep: the run goes on with other platforms' tenders
                raise Deferred(f"{d}: quiet until its Retry-After")
            wait = max(0.0, self.last.get(d, -1e18) + self.gap.get(d, GAP_S) - self.clock())
            if self.clock() + wait > self.deadline:
                raise Deferred(d)
            self.sleep(wait)
            self.last[d] = self.clock()
            self.requests += 1
            retry_after = ""
            if sink is not None:  # every attempt writes the file from its first byte
                sink.seek(0)
                sink.truncate()
            try:
                r = self._one(url, params, sink, cap)
                if r.status_code != 429 and r.status_code < 500:
                    return r
                retry_after = r.headers.get("retry-after", "")
                code = r.status_code
            except httpx.TransportError as e:  # timeouts, connection errors
                code = type(e).__name__
            ra = int(retry_after) if retry_after.strip().isdigit() else ""
            if ra != "" and ra > RETRY_AFTER_CAP_S:  # the server's hint is kept: no request to it before then
                self.quiet[d] = self.clock() + ra
                raise Deferred(f"{d}: Retry-After {ra} s")
            if attempt == ATTEMPTS - 1:
                raise Transient(f"{code} for {url} after {ATTEMPTS} attempts")
            self.last[d] = self.clock() + fetch.backoff(attempt, str(ra), base=GAP_S, cap=RETRY_AFTER_CAP_S)

    def _one(self, url, params, sink, cap):
        with self.client.stream("GET", url, params=params) as r:
            n, chunks = 0, []
            if r.status_code != 200:  # an error body is read as a page, never kept at a file's size
                cap = min(cap, MAX_PAGE)
            for b in r.iter_bytes():
                n += len(b)
                if n > cap:
                    raise TooLarge(f"over {cap} bytes: {url}")
                if sink is not None and r.status_code == 200:
                    sink.write(b)
                else:
                    chunks.append(b)
        # the body is decoded already: without these headers httpx would decode it a second time. Raw bytes: a
        # Content-Disposition with a Polish file name is not ASCII and cannot be encoded back
        headers = [(k, v) for k, v in r.headers.raw
                   if k.lower() not in (b"content-encoding", b"content-length", b"transfer-encoding")]
        return httpx.Response(r.status_code, headers=headers, content=b"".join(chunks), request=r.request)
