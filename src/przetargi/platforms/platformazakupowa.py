"""Adapter stub (ADR 0002): replaced by the platform's adapter."""

from przetargi.platforms import Unsupported

DOMAINS = ("platformazakupowa.pl", "opennexus.com")  # the anonymous SSO bounce on a first visit [recon]


def find(t, http):
    raise Unsupported("not_implemented")
