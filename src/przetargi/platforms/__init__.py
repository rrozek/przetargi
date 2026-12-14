"""Procurement platforms where tender documents live (ADR 0002). One module per platform, each exactly
`DOMAINS: tuple[str, ...]` (registrable domains; the first is its politeness key) and
`find(t: Tender, http: Http) -> Found`, raising `Unsupported(reason)`, and `MODE`, one of MODES: how its documents may be
read (ADR 0002 D11). Adapters only call `http.get` and build URLs
from `t.url`'s origin: no URL literal (architecture rule R2)."""

import re
from dataclasses import dataclass
from datetime import datetime
from urllib.parse import urlsplit, urlunsplit

# auto: the daily job downloads; on_demand: only at a user's request for one tender (fetch_documents), past a
# robots.txt Disallow; list: file names and the tender link only, never a download
MODES = ("auto", "on_demand", "list")
REASONS = ("bad_url", "login", "captcha", "robots", "not_found", "no_documents")


@dataclass(frozen=True)
class Tender:
    tender_id: str  # 'ocds-148610-…'
    bzp_number: str  # '2026/BZP 00574524'
    url: str  # normalise(platform_url): an absolute https URL on one of the adapter's DOMAINS
    title: str
    published_at: datetime
    deadline: datetime | None  # UTC


@dataclass(frozen=True)
class Doc:
    name: str  # as the platform's listing shows it (never from Content-Disposition); untrusted
    url: str  # absolute https URL on one of the adapter's DOMAINS


@dataclass(frozen=True)
class Found:
    page_url: str  # the tender's public page on the platform
    docs: tuple[Doc, ...]  # non-empty, in platform order, de-duplicated by url

    def __post_init__(self):
        if not self.docs:
            raise Unsupported("no_documents", self.page_url)
        urls = [d.url for d in self.docs]
        if len(set(urls)) != len(urls):
            raise ValueError(f"duplicate document urls on {self.page_url}")


class Unsupported(Exception):
    """The tender's documents cannot be read on its platform, for one of REASONS (final for that tender)."""

    def __init__(self, reason: str, detail: str = ""):
        if reason not in REASONS:
            raise ValueError(f"unknown reason {reason!r}")
        super().__init__(f"{reason}: {detail}" if detail else reason)
        self.reason, self.detail = reason, detail


def host_in(host: str, domains) -> str | None:
    """The domain of `domains` that `host` is or is a subdomain of."""
    return next((d for d in domains if host == d or host.endswith("." + d)), None)


# every URL-like token: optional (broken) scheme, a dotted host, an optional path up to a separator (a comma
# followed by a space separates two addresses; logintrade's own paths hold commas)
_URL = re.compile(r"(?:https?:/{1,2}\s*)?((?:[a-z0-9-]+\.)+[a-z]{2,})(/(?:[^\s;,]|,(?=[^\s,]))*)?", re.I)
PLACEHOLDER = ("xx",)  # 'https://xx.eb2b.com.pl' stands for "the buyer's subdomain"


def normalise(platform_url: str | None) -> str | None:
    """The https URL on some adapter's domain in BZP's free-text `platform_url` (scheme missing or broken, several
    addresses, prose around it, all upper case), preferring the longest path; None when there is none."""
    if not platform_url:
        return None
    text = platform_url.lower() if platform_url == platform_url.upper() else platform_url
    found = []
    for m in _URL.finditer(text):
        host, path = m.group(1).lower().rstrip("."), (m.group(2) or "/").rstrip(".")
        if host_in(host, DOMAINS) and host.split(".")[0] not in PLACEHOLDER:
            found.append(urlunsplit(("https", host, path, "", "")))
    return max(found, key=lambda u: len(urlsplit(u).path), default=None)


def adapter_for(url: str | None):
    """The adapter module whose DOMAINS hold `url`'s host, else None."""
    host = urlsplit(url or "").hostname or ""
    return next((a for a in ADAPTERS if host_in(host, a.DOMAINS)), None)


from przetargi.platforms import eb2b, ezamawiajacy, ezamowienia, logintrade, platformazakupowa  # noqa: E402

ADAPTERS = (ezamowienia, platformazakupowa, ezamawiajacy, logintrade, eb2b)
DOMAINS = tuple(d for a in ADAPTERS for d in a.DOMAINS)  # every host Http may reach (R7)
