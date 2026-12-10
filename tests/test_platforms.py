"""Platform adapters (ADR 0002): `normalise`, `adapter_for`, and one replay runner over every recorded case in
tests/fixtures/platforms/<domain>/<case>/ — tender.json (a Tender), responses.json (every request the adapter sent,
in order, with its answer: robots.txt included), the bodies, expected.json (a Found, or {"unsupported": reason}).
An unrecorded request fails, and so does a recorded answer the adapter never asked for. Adding a case adds no code."""

import datetime as dt
import json
from pathlib import Path

import httpx
import pytest

from przetargi import platforms
from przetargi.platforms import Doc, Found, Tender, Unsupported
from przetargi.platforms.http import Http

CASES = Path(__file__).parent / "fixtures" / "platforms"


def load_tender(case: Path) -> Tender:
    t = json.loads((case / "tender.json").read_text())
    return Tender(**t | {"published_at": dt.datetime.fromisoformat(t["published_at"]),
                         "deadline": t["deadline"] and dt.datetime.fromisoformat(t["deadline"])})


class Replay:
    """An httpx transport answering only the recorded requests, each once, in the recorded order per URL."""

    def __init__(self, case: Path):
        self.case, self.left = case, json.loads((case / "responses.json").read_text())

    def __call__(self, request):
        url = str(request.url)
        i = next((i for i, x in enumerate(self.left) if x["url"] == url), None)
        if i is None:
            raise AssertionError(f"unrecorded request {url} in {self.case.name}")
        x = self.left.pop(i)
        body = (self.case / x["body"]).read_bytes() if x.get("body") else b""
        return httpx.Response(x["status"], headers=x.get("headers", {}), content=body)


def replay_http(case: Path):
    """An Http over the case's recorded answers, with a clock that only moves when it sleeps."""
    now = [0.0]
    replay = Replay(case)
    http = Http(platforms.DOMAINS, transport=httpx.MockTransport(replay), clock=lambda: now[0],
                sleep=lambda s: now.__setitem__(0, now[0] + s))
    return http, replay


def found_dict(f: Found):
    return {"page_url": f.page_url, "docs": [{"name": d.name, "url": d.url} for d in f.docs]}


def all_cases():
    return sorted(p.parent for p in CASES.glob("*/*/expected.json"))


@pytest.mark.parametrize("case", all_cases(), ids=lambda p: f"{p.parent.name}/{p.name}")
def test_case(case):
    t = load_tender(case)
    expected = json.loads((case / "expected.json").read_text())
    adapter = platforms.adapter_for(t.url)
    assert adapter is not None, t.url
    http, replay = replay_http(case)
    if "unsupported" in expected:
        with pytest.raises(Unsupported) as e:
            adapter.find(t, http)
        assert e.value.reason == expected["unsupported"]
    else:
        assert found_dict(adapter.find(t, http)) == expected
    assert replay.left == [], f"recorded but never requested: {[x['url'] for x in replay.left]}"


@pytest.mark.parametrize("raw, url", [
    ("https://platformazakupowa.pl/transakcja/1408541", "https://platformazakupowa.pl/transakcja/1408541"),
    ("www.platformazakupowa.pl/pn/medicam", "https://www.platformazakupowa.pl/pn/medicam"),
    ("https:// platformazakupowa.pl/pn/zbilk_szczecin", "https://platformazakupowa.pl/pn/zbilk_szczecin"),
    ("https:/platformazakupowa.pl/pn/um_nowaruda", "https://platformazakupowa.pl/pn/um_nowaruda"),
    ("HTTPS://PLATFORMAZAKUPOWA.PL/PN/KZB-LEGIONOWO", "https://platformazakupowa.pl/pn/kzb-legionowo"),
    ("https://platforma.eb2b.com.pl lub https://xx.eb2b. com.pl", "https://platforma.eb2b.com.pl/"),
    ("https://platforma.eb2b.com.pl lub https://xx.eb2b.com.pl", "https://platforma.eb2b.com.pl/"),
    ("www.amwsinevia.eb2B.com.pl", "https://www.amwsinevia.eb2b.com.pl/"),
    ("www.bip.namyslow.eu; https://namyslow.ezamawiajacy.pl/app/login", "https://namyslow.ezamawiajacy.pl/app/login"),
    ("https://platformazakupowa.pl/pn/nowysacz; https://bip.malopolska.pl/nowysacz,m,288947,ogloszenia-ozamowieniach.",
     "https://platformazakupowa.pl/pn/nowysacz"),
    ("Postępowanie prowadzone jest za pośrednictwem platforazakupowa.pl pod adresem platformazakupowa.pl/pn/wasosz",
     "https://platformazakupowa.pl/pn/wasosz"),
    ("https://um-jaslo.logintrade.net/zapytania_email,246911,21ff3e430f64556af3d0cc9a9cc5d806.html",
     "https://um-jaslo.logintrade.net/zapytania_email,246911,21ff3e430f64556af3d0cc9a9cc5d806.html"),
    ("https://platformazakupowa.pl/pn/miastonowydwor/proceedings, https://bip.miastonowydwor.pl/",
     "https://platformazakupowa.pl/pn/miastonowydwor/proceedings"),
    ("konstancinjeziorna.logintrade.net/rejestracja/ustawowe.html",
     "https://konstancinjeziorna.logintrade.net/rejestracja/ustawowe.html"),
    ("https://ezamowienia.gov.pl/mp-client/search/list/ocds-148610-852ccb85-ccea-426d-aab1-c6fd29b3f68a",
     "https://ezamowienia.gov.pl/mp-client/search/list/ocds-148610-852ccb85-ccea-426d-aab1-c6fd29b3f68a"),
    ("https://bip.example.pl/przetargi", None),
    ("", None),
    (None, None),
])
def test_normalise(raw, url):
    assert platforms.normalise(raw) == url


def test_adapter_for_by_host_suffix():
    assert platforms.adapter_for("https://gddkia.eb2b.com.pl/x") is platforms.eb2b
    assert platforms.adapter_for("https://eb2b.com.pl.evil.example/x") is None
    assert platforms.adapter_for("https://noteb2b.com.pl/x") is None
    assert platforms.adapter_for("https://accounts.opennexus.com/x") is platforms.platformazakupowa


def test_found_needs_documents_and_unique_urls():
    with pytest.raises(Unsupported) as e:
        Found("https://ezamowienia.gov.pl/x", ())
    assert e.value.reason == "no_documents"
    with pytest.raises(ValueError):
        Found("p", (Doc("a", "https://x.pl/1"), Doc("b", "https://x.pl/1")))


def test_every_adapter_has_domains_and_find():
    assert len({d for a in platforms.ADAPTERS for d in a.DOMAINS}) == len(platforms.DOMAINS)
    for a in platforms.ADAPTERS:
        assert a.DOMAINS and callable(a.find)


def test_replay_fails_on_unrecorded_and_reports_unused(tmp_path):
    # the runner is not vacuous: a request nobody recorded fails, an answer nobody asked for stays in `left`
    (tmp_path / "page.html").write_text("<p>x</p>")
    (tmp_path / "responses.json").write_text(json.dumps([
        {"url": "https://a.eb2b.com.pl/robots.txt", "status": 404},
        {"url": "https://a.eb2b.com.pl/x", "status": 200, "body": "page.html"},
        {"url": "https://a.eb2b.com.pl/never", "status": 200}]))
    http, replay = replay_http(tmp_path)
    assert http.get("https://a.eb2b.com.pl/x").text == "<p>x</p>"
    with pytest.raises(AssertionError, match="unrecorded"):
        http.get("https://a.eb2b.com.pl/other")
    assert [x["url"] for x in replay.left] == ["https://a.eb2b.com.pl/never"]
