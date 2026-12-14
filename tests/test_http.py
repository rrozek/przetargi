"""platforms.http.Http (ADR 0002 D8, D11, R7, D2 walls): on a scripted transport and a clock that moves only when the
client sleeps, so every gap is exact."""

import httpx
import pytest

from przetargi.platforms import Unsupported
from przetargi.platforms.http import (GAP_S, MAX_PAGE, Deferred, Disallowed, Http, OffDomain, TooLarge, Transient,
                                      allowed, robots)

DOMAINS = ("logintrade.net", "eb2b.com.pl", "opennexus.com")


def client(answer, deadline=float("inf")):
    """Http whose transport answers `answer(request)`; returns (http, log of (time, url))."""
    now, log = [0.0], []

    def handler(request):
        log.append((now[0], str(request.url)))
        return answer(request)
    http = Http(DOMAINS, deadline=deadline, transport=httpx.MockTransport(handler), clock=lambda: now[0],
                sleep=lambda s: now.__setitem__(0, now[0] + s))
    return http, log


def no_robots(request, then=lambda r: httpx.Response(200, text="ok")):
    return httpx.Response(404) if request.url.path == "/robots.txt" else then(request)


def test_subdomains_share_gap_and_retry_after():
    # D8: two buyer subdomains of one platform share one clock; a 429's Retry-After pushes the next request back
    hits = []

    def answer(r):
        if r.url.path == "/robots.txt":
            return httpx.Response(404)
        hits.append(r.url.path)
        return httpx.Response(429, headers={"retry-after": "30"}) if hits == ["/a"] else httpx.Response(200)
    http, log = client(answer)
    http.get("https://a.logintrade.net/a")
    http.get("https://b.logintrade.net/b")
    times = [t for t, _ in log]
    assert all(b - a >= GAP_S for a, b in zip(times, times[1:]))
    retry = [t for t, u in log if u.endswith("/a")]
    assert retry[1] - retry[0] >= 30


def test_robots_disallow_raises_before_request_and_crawl_delay_sets_gap():
    # D11: a disallowed URL is never requested; Crawl-delay widens the domain's gap
    def answer(r):
        if r.url.path == "/robots.txt":
            return httpx.Response(200, text="User-agent: *\nCrawl-delay: 900\nDisallow: /DocumentService\n")
        return httpx.Response(200)
    http, log = client(answer)
    with pytest.raises(Disallowed):
        http.get("https://x.logintrade.net/DocumentService,getAttachmentUnlogged,abc.html")
    assert [u for _, u in log] == ["https://x.logintrade.net/robots.txt"]
    http.get("https://x.logintrade.net/rejestracja/ustawowe.html")
    assert log[-1][0] - log[0][0] >= 900


def test_a_requested_download_passes_a_disallow_but_keeps_the_gap(tmp_path):
    # D11 on_demand: a user's request reads a file robots.txt disallows; its Crawl-delay still spaces the requests
    def answer(r):
        if r.url.path == "/robots.txt":
            return httpx.Response(200, text="User-agent: *\nCrawl-delay: 60\nDisallow: /DocumentService\n")
        return httpx.Response(200, content=b"%PDF-1.7")
    http, log = client(answer)
    url = "https://x.logintrade.net/DocumentService,getAttachmentUnlogged,abc.html"
    with pytest.raises(Disallowed):
        http.download(url, tmp_path / "a.pdf")
    http.download(url, tmp_path / "a.pdf", past_robots=True)
    http.download(url, tmp_path / "b.pdf", past_robots=True)
    assert (tmp_path / "a.pdf").read_bytes() == b"%PDF-1.7"
    files = [t for t, u in log if "DocumentService" in u]
    assert len(files) == 2 and files[1] - files[0] >= 60


def test_a_file_with_a_polish_name_in_its_headers_downloads(tmp_path):
    # logintrade sends Content-Disposition with the raw UTF-8 name ("Ogłoszenie…"): rebuilding the response must not
    # encode it back as ASCII
    name = "attachment; filename=\"Ogłoszenie o zamówieniu.pdf\"".encode()
    http, _ = client(lambda r: no_robots(r, lambda r: httpx.Response(
        200, headers=[(b"content-disposition", name)], content=b"%PDF-1.7")))
    assert http.download("https://x.logintrade.net/a.pdf", tmp_path / "a.pdf") == 8


def test_a_download_never_leaves_its_tenders_platform(tmp_path):
    # D11: a logintrade file redirecting to platformazakupowa (a `list` platform) is refused, also past robots.txt
    http, log = client(lambda r: no_robots(r, lambda r: httpx.Response(
        302, headers={"location": "https://platformazakupowa.pl/file/get_new/abc"})))
    with pytest.raises(OffDomain):
        http.download("https://x.logintrade.net/DocumentService,a.html", tmp_path / "a", past_robots=True,
                      within=("logintrade.net",))
    assert not any("platformazakupowa" in u for _, u in log)


def test_foreign_host_and_redirect_refused():
    # R7: a buyer-written platform_url or a redirect cannot reach a host outside the adapters' domains, nor plain http
    http, log = client(lambda r: no_robots(r, lambda r: httpx.Response(302, headers={"location": "https://169.254.169.254/"})))
    with pytest.raises(OffDomain):
        http.get("https://a.eb2b.com.pl/x")
    with pytest.raises(OffDomain):
        http.get("https://eb2b.com.pl.evil.example/x")
    assert not any("169.254" in u or "evil" in u for _, u in log)
    plain, log = client(no_robots)  # a plain-http URL on our domain, which would be answered 200
    with pytest.raises(OffDomain):
        plain.get("http://a.eb2b.com.pl/x")
    assert not any(u.startswith("http:") for _, u in log)


def test_cookie_kept_across_redirect_hops():
    # the anonymous SSO bounce sets a session cookie the next hop must carry
    def answer(r):
        if r.url.path == "/robots.txt":
            return httpx.Response(404)
        if r.url.path == "/start":
            return httpx.Response(302, headers={"location": "https://accounts.opennexus.com/back",
                                                "set-cookie": "S=1; Path=/; Domain=eb2b.com.pl"})
        if r.url.path == "/back":
            return httpx.Response(302, headers={"location": "https://a.eb2b.com.pl/end"})
        return httpx.Response(200, text=r.headers.get("cookie", ""))
    http, _ = client(answer)
    assert http.get("https://a.eb2b.com.pl/start").text == "S=1"


@pytest.mark.parametrize("final", [
    httpx.Response(401),
    httpx.Response(200, headers={"content-type": "text/html"}, text='<div class="g-recaptcha"></div>'),
    httpx.Response(200, headers={"content-type": "text/html"}, text='<div class="h-captcha" data-sitekey="k"></div>'),
    httpx.Response(200, headers={"content-type": "text/html; charset=utf-8"}, text='<div class="cf-turnstile"></div>'),
])
def test_walls_are_unsupported(final):
    # D2: a login or CAPTCHA on the final answer ends the tender, it is never worked around
    http, _ = client(lambda r: no_robots(r, lambda r: final))
    with pytest.raises(Unsupported) as e:
        http.get("https://a.eb2b.com.pl/x")
    assert e.value.reason in ("login", "captcha")


def test_redirect_to_login_page_is_login():
    http, _ = client(lambda r: no_robots(r, lambda r: httpx.Response(302, headers={"location": "/app/login/"})
                                         if r.url.path == "/x" else httpx.Response(200)))
    with pytest.raises(Unsupported) as e:
        http.get("https://a.eb2b.com.pl/x")
    assert e.value.reason == "login"


def test_deadline_defers_without_request():
    http, log = client(no_robots, deadline=1.0)  # robots.txt at 0 s, the page's slot at 2 s: past the deadline
    with pytest.raises(Deferred):
        http.get("https://a.eb2b.com.pl/x")
    assert [u for _, u in log] == ["https://a.eb2b.com.pl/robots.txt"]


def test_transient_after_attempts_and_4xx_returned():
    http, log = client(lambda r: no_robots(r, lambda r: httpx.Response(503) if r.url.path == "/down"
                                           else httpx.Response(403)))
    assert http.get("https://a.eb2b.com.pl/refused").status_code == 403
    with pytest.raises(Transient):
        http.get("https://a.eb2b.com.pl/down")
    assert sum(u.endswith("/down") for _, u in log) == 4
    assert sum(u.endswith("/refused") for _, u in log) == 1


def test_download_streams_to_file(tmp_path):
    http, _ = client(lambda r: no_robots(r, lambda r: httpx.Response(200, content=b"%PDF-1.7 x")))
    assert http.download("https://a.eb2b.com.pl/f", tmp_path / "f.pdf") == 10
    assert (tmp_path / "f.pdf").read_bytes() == b"%PDF-1.7 x"
    assert list(tmp_path.iterdir()) == [tmp_path / "f.pdf"]


PZ_ROBOTS = "User-agent: *\nCrawl-delay: 900\nAllow: /\nDisallow: /file/get_new/*\n\nUser-agent: AhrefsBot\nDisallow: /\n"


@pytest.mark.parametrize("path, ok", [
    ("/file/get_new/abc.pdf", False),  # longest match wins over the earlier `Allow: /` (urllib's first match did not)
    ("/transakcja/1408541", True),
    ("/DocumentService,getAttachmentUnlogged,x.html", True),
])
def test_robots_longest_match_and_wildcards(path, ok):
    rules, delay = robots(PZ_ROBOTS)
    assert allowed(rules, path) is ok and delay == 900


def test_robots_own_group_end_anchor_and_empty_disallow():
    rules, delay = robots("User-agent: przetargi\nDisallow: /*.pdf$\n\nUser-agent: *\nDisallow: /\n")
    assert (allowed(rules, "/a.pdf"), allowed(rules, "/a.pdf?x=1"), allowed(rules, "/b"), delay) == (False, True, True, 0)
    assert allowed(robots("User-agent: *\nDisallow:\n")[0], "/anything")


def test_invisible_recaptcha_is_not_a_wall():
    page = '<div class="g-recaptcha" data-size="invisible" data-sitekey="k"></div><table id="allAttachmentsTable">'
    http, _ = client(lambda r: no_robots(r, lambda r: httpx.Response(200, headers={"content-type": "text/html"}, text=page)))
    assert "allAttachmentsTable" in http.get("https://a.eb2b.com.pl/x").text


def test_gzip_answer_decoded_once():
    # eb2b compresses every answer; the rebuilt response must not decode the body a second time
    import gzip
    body = gzip.compress(b'{"data": []}')
    http, _ = client(lambda r: httpx.Response(200, headers={"content-encoding": "gzip"}, content=body))
    assert http.get("https://a.eb2b.com.pl/x").json() == {"data": []}


class Broken(httpx.SyncByteStream):
    """A body cut by a read timeout after its first bytes."""

    def __iter__(self):
        yield b"PARTIAL-"
        raise httpx.ReadTimeout("cut")


def test_download_retry_after_broken_body_is_byte_identical(tmp_path):
    # D3: a retried download starts the file again; the bytes of a broken attempt never end up in the document
    tries = []

    def answer(r):
        tries.append(r.url.path)
        return httpx.Response(200, stream=Broken()) if len(tries) == 1 else httpx.Response(200, content=b"%PDF-FULL")
    http, _ = client(lambda r: no_robots(r, answer))
    assert http.download("https://a.eb2b.com.pl/f", tmp_path / "f.pdf") == 9
    assert (tmp_path / "f.pdf").read_bytes() == b"%PDF-FULL" and len(tries) == 2


def test_long_retry_after_defers_instead_of_retrying():
    # the server's hint is honoured: a wait over the cap is not shortened into three quick retries, and the domain's
    # next request is deferred, not slept for
    http, log = client(lambda r: no_robots(r, lambda r: httpx.Response(429, headers={"retry-after": "900"})
                                           if r.url.path == "/x" else httpx.Response(200)))
    with pytest.raises(Deferred):
        http.get("https://a.eb2b.com.pl/x")
    assert sum(u.endswith("/x") for _, u in log) == 1
    with pytest.raises(Deferred):  # at once, without sleeping out the 900 s: other platforms' tenders go on
        http.get("https://b.eb2b.com.pl/y")
    assert sum(u.endswith("/y") for _, u in log) == 0 and log[-1][0] < 900


def test_robots_behind_a_redirect_is_honoured():
    # D11: a host that moves robots.txt behind a redirect keeps its rules (RFC 9309 2.3.1.2)
    def answer(r):
        if r.url.host == "a.eb2b.com.pl" and r.url.path == "/robots.txt":
            return httpx.Response(301, headers={"location": "https://www.eb2b.com.pl/robots.txt"})
        if r.url.path == "/robots.txt":
            return httpx.Response(200, text="User-agent: *\nDisallow: /private\n")
        return httpx.Response(200)
    http, log = client(answer)
    with pytest.raises(Disallowed):
        http.get("https://a.eb2b.com.pl/private/x")
    assert not any("/private" in u for _, u in log)


def test_robots_5xx_is_transient_and_nothing_is_crawled():
    # D11: a robots.txt the host cannot serve is not "no rules"
    http, log = client(lambda r: httpx.Response(503) if r.url.path == "/robots.txt" else httpx.Response(200))
    with pytest.raises(Transient):
        http.get("https://a.eb2b.com.pl/x")
    assert all(u.endswith("/robots.txt") for _, u in log)


def test_download_error_status_is_not_a_file(tmp_path):
    http, _ = client(lambda r: no_robots(r, lambda r: httpx.Response(404, text="brak pliku")))
    with pytest.raises(Unsupported) as e:
        http.download("https://a.eb2b.com.pl/f", tmp_path / "f.pdf")
    assert e.value.reason == "not_found" and list(tmp_path.iterdir()) == []


def test_body_over_its_cap_is_too_large(tmp_path):
    http, _ = client(lambda r: no_robots(r, lambda r: httpx.Response(200, content=b"x" * (MAX_PAGE + 1))))
    with pytest.raises(TooLarge):
        http.get("https://a.eb2b.com.pl/page")


def test_every_request_is_a_get():
    # architecture decision 7: the platform boundary only reads
    methods = []
    http, _ = client(lambda r: methods.append(r.method) or no_robots(r))
    http.get("https://a.eb2b.com.pl/x")
    assert methods == ["GET", "GET"]
