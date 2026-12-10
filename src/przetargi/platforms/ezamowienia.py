"""Adapter stub (ADR 0002): replaced by the platform's adapter."""

from przetargi.platforms import Unsupported

DOMAINS = ("ezamowienia.gov.pl",)


def find(t, http):
    raise Unsupported("not_implemented")
