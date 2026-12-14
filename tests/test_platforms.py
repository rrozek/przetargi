"""Platform adapters (ADR 0002): `normalise`, `adapter_for`, the shared matcher `match.pick` as one table of the hard
cases the reviews built from real platform rows, and one replay runner over every recorded case in
tests/fixtures/platforms/<domain>/<case>/ — tender.json (a Tender), responses.json (every request the adapter sent,
in order, with its answer: robots.txt included), the bodies, expected.json (a Found, {"unsupported": reason}, or
{"leaves_for": url} when the page is not the tender and the list the adapter goes to next was never recorded).
An unrecorded request fails, and so does a recorded answer the adapter never asked for. Adding a case adds no code."""

import datetime as dt
import json
import re
from pathlib import Path

import httpx
import pytest

from przetargi import platforms
from przetargi.platforms import Doc, Found, Tender, Unsupported, match, platformazakupowa
from przetargi.platforms.http import Http
from przetargi.platforms.match import Row

CASES = Path(__file__).parent / "fixtures" / "platforms"
# the platformazakupowa search reads `ended` only for a past deadline: a replay runs at its recording time
RECORDED = dt.datetime(2026, 12, 10, 22, 0, tzinfo=dt.UTC)


def load_tender(case: Path) -> Tender:
    t = json.loads((case / "tender.json").read_text())
    return Tender(**t | {"published_at": dt.datetime.fromisoformat(t["published_at"]),
                         "deadline": t["deadline"] and dt.datetime.fromisoformat(t["deadline"])})


class Replay:
    """An httpx transport answering only the recorded requests, each once, in the recorded order per URL."""

    def __init__(self, case: Path, bodies=None):
        self.case, self.left = case, json.loads((case / "responses.json").read_text())
        self.bodies = bodies or {}  # body file name -> bytes served instead of the file

    def __call__(self, request):
        url = str(request.url)
        i = next((i for i, x in enumerate(self.left) if x["url"] == url), None)
        if i is None:
            raise AssertionError(f"unrecorded request {url} in {self.case.name}")
        x = self.left.pop(i)
        body = self.bodies.get(x.get("body")) or ((self.case / x["body"]).read_bytes() if x.get("body") else b"")
        return httpx.Response(x["status"], headers=x.get("headers", {}), content=body)


def replay_http(case: Path, bodies=None):
    """An Http over the case's recorded answers, with a clock that only moves when it sleeps."""
    now = [0.0]
    replay = Replay(case, bodies)
    http = Http(platforms.DOMAINS, transport=httpx.MockTransport(replay), clock=lambda: now[0],
                sleep=lambda s: now.__setitem__(0, now[0] + s))
    return http, replay


def found_dict(f: Found):
    return {"page_url": f.page_url, "docs": [{"name": d.name, "url": d.url} for d in f.docs]}


def all_cases():
    return sorted(p.parent for p in CASES.glob("*/*/expected.json"))


@pytest.mark.parametrize("case", all_cases(), ids=lambda p: f"{p.parent.name}/{p.name}")
def test_case(case, monkeypatch):
    monkeypatch.setattr(platformazakupowa, "now", lambda: RECORDED)
    t = load_tender(case)
    expected = json.loads((case / "expected.json").read_text())
    adapter = platforms.adapter_for(t.url)
    assert adapter is not None, t.url
    http, replay = replay_http(case)
    if "leaves_for" in expected:
        with pytest.raises(AssertionError, match=f"unrecorded request {re.escape(expected['leaves_for'])}"):
            adapter.find(t, http)
    elif "unsupported" in expected:
        with pytest.raises(Unsupported) as e:
            adapter.find(t, http)
        assert e.value.reason == expected["unsupported"]
    else:
        assert found_dict(adapter.find(t, http)) == expected
    assert replay.left == [], f"recorded but never requested: {[x['url'] for x in replay.left]}"


# A direct link whose page shows the tender's deadline but the title of another real tender of the same buyer: the
# page is a copy of the recorded one with only its title edited. The adapter must not take it: it goes to the buyer's
# list (not recorded here, so the replay names the request), or answers not_found when the page links no list.
UEK = "Przygotowanie i przeprowadzenie szkoleń z tematyki „Emisja głosu” oraz „Wystąpienia publiczne” dla nauczycieli "
ZOOTECHNIKA = "dla Instytutu Zootechniki – Państwowego Instytutu Badawczego (wew. nr post. KR-01/1"


@pytest.mark.parametrize("case, body, title, other, leaves_for", [
    ("eb2b.com.pl/deep", "01.html", "Świadczenie w roku 2027 usług pogotowia technicznego (awaryjnego) w "
     "nieruchomościach zarządzanych przez Bytomskie Mieszkania",
     "Wykonywanie konserwacji, napraw bieżących i głównych w branży dekarsko-blacharskiej w nieruchomościach "
     "zarządzanych przez Bytomskie Mieszkania w 2027 r.", "https://bm-bytom.eb2b.com.pl/auction/auction/list?"),
    ("ezamawiajacy.pl/deep", "02.html", "Oświetlenie fragmentu DW 905 odcinek Kalina - Olszyna",
     "Modernizacja zapleczy szatniowo-sanitarnych przy kompleksach sportowych w Hadrze i Olszynie",
     "https://gminaherby.ezamawiajacy.pl/pn/HERBY/demand/notice/publicpzp/current/list?"),
    ("logintrade.net/deep", "01.html", UEK + "akademickich oraz doktorantów Uniwersytetu Ekonomicznego w Krakowie wraz "
     "z walidacją efektów uczenia się uczestników w ramach projektu „UEK dla przyszłości – innowacyjność i jakość "
     "nauczania” - 2 części.", "Dostawa sprzętu komputerowego dla Uniwersytetu Ekonomicznego w Krakowie – 2 części.",
     "https://uek-krakow.logintrade.net/rejestracja/ustawowe.html"),
    ("platformazakupowa.pl/deep", "transakcja.html",
     f"2026/BZP 00580205/01 Sukcesywna dostawa podstawowych odczynników chemicznych {ZOOTECHNIKA}6/26)",
     f"2026/BZP 00580470/01 Sukcesywna dostawa drobnego sprzętu laboratoryjnego podstawowego {ZOOTECHNIKA}7/26)",
     None),  # the recorded page is trimmed to the parts the adapter reads: no buyer profile link
], ids=["eb2b", "ezamawiajacy", "logintrade", "platformazakupowa"])
def test_direct_link_with_another_title_is_not_taken(monkeypatch, case, body, title, other, leaves_for):
    monkeypatch.setattr(platformazakupowa, "now", lambda: RECORDED)
    case = CASES / case
    page = (case / body).read_text()
    if title not in page:  # eb2b: the title inside the page's embedded JSON
        title, other = json.dumps(title)[1:-1], json.dumps(other)[1:-1]
    assert title in page
    http, _ = replay_http(case, {body: page.replace(title, other).encode()})
    t = load_tender(case)
    if leaves_for is None:
        with pytest.raises(Unsupported) as e:
            platforms.adapter_for(t.url).find(t, http)
        assert e.value.reason == "not_found"
    else:
        with pytest.raises(AssertionError, match=f"unrecorded request {re.escape(leaves_for)}"):
            platforms.adapter_for(t.url).find(t, http)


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


DPS = "dla Domu Pomocy Społecznej dla Osób Przewlekle Somatycznie Chorych w Myśliborzu na rok 2027"
SCHOOL = "Zespołu Szkół i Placówek Oświatowych im. kpt. hm. Andrzeja Romockiego „Morro” w Barlinku"
MOPS = "Sprzątanie pomieszczeń w budynkach należących do Miejskiego Ośrodka Pomocy Społecznej w Bielsku-Białej"
CUW = [Row("238329", f"Sukcesywne dostawy produktów żywnościowych do {DPS[4:]}", "2026-11-16 10:00"),
       Row("241861", f"Świadczenie usług pralniczych {DPS}", "2026-11-16 10:00")]  # cuwmysliborz: one deadline
BARLINEK = [Row("198329", f"Zakup i dostawa wyposażenia pracowni mechanicznej {SCHOOL}", "2026-01-05 10:00"),
            Row("198331", f"Zakup i dostawa wyposażenia pracowni hotelarsko-usługowej {SCHOOL}", "2026-01-05 10:00"),
            Row("198346", f"Zakup i dostawa mebli stanowiących wyposażenie pracowni szkolnych {SCHOOL}",
                "2026-01-05 10:00")]
MOPS_ROWS = [Row("150423", MOPS, "2024-12-09 09:30"),  # cancelled, re-published 1.5 h later under a wider title
             Row("150454", MOPS + " - 3 części", "2024-12-09 09:30")]
UR_EDU = [Row(1, "DZP.UR.261.546.2026 Sprzedaż wraz z dostarczeniem drobnego sprzętu laboratoryjnego",
              "2026-12-10 10:00"),
          Row(2, "DZP.UR.261.547.2026 Sprzedaż wraz z dostarczeniem sprzętu laboratoryjnego", "2026-12-10 10:00")]
WRZESNIA = "Dowozy szkolne w 2027 roku: dowóz dzieci do szkół na terenie Gminy Września"
FOOD = "Dostawa artykułów spożywczych – część"
PCEN = ("dla potrzeb Podkarpackiego Zespołu Placówek Wojewódzkich w Rzeszowie w tym projektów: RaP STEAM oraz "
        "Dziecięca Akademia Rozwoju")
ROADS = "Zimowe utrzymanie dróg gminnych"

PICK_IDS = ["equal_title_platform_seconds", "deadline_an_hour_off_in_warsaw", "tender_without_deadline",
            "same_title_other_deadline", "rerun_later_deadline_alone", "rerun_and_original",
            "same_deadline_other_title", "direct_link_wrong_title", "other_branch_similar_title", "bread_vs_meat",
            "reworded_title", "bzp_title_cut_short", "abbreviations", "bzp_drops_a_clause",
            "wider_sibling_and_own_row_case_mark", "cuw_laundry", "reworded_ahead_by_margin", "reworded_within_margin",
            "barlinek_mechanical", "close_to_two_siblings", "mops_equal_beats_wider_rerun", "mops_cut_title", "part_1",
            "parts_without_number", "two_regions", "two_equal_titles", "auction_stages_once",
            "own_row_absent_wider_taken", "sibling_road_number", "sibling_year",
            "sibling_stays_runner_up"]


@pytest.mark.parametrize("title, deadline, rows, key", [
    # rule 1: the deadline equals the tender's current one, in Warsaw time, to the minute
    ("Dostawa paliwa", "2026-12-03 10:00", [Row(1, "Dostawa\npaliwa", "2026-12-03 10:00:00")], 1),  # eb2b: seconds
    ("Dostawa paliwa", "2026-12-03 11:00", [Row(1, "Dostawa paliwa", "2026-12-03 10:00")], None),
    ("Dostawa paliwa", None, [Row(1, "Dostawa paliwa", "2026-12-03 10:00")], None),
    # a near-identical title with another deadline is another tender: no title-only path (logintrade kind 1, l10)
    ("Sprzedaż i dostawa napojów do sklepów stacji paliw", "2026-12-07 10:00",
     [Row(1, "Sprzedaż i dostawa napojów do sklepów stacji paliw", "2026-12-07 09:00")], None),
    # a re-run with a later deadline is never taken, and the original at its own deadline still is (pz S2)
    (WRZESNIA, "2026-12-07 10:55", [Row(1423714, WRZESNIA + " (II postępowanie)", "2026-12-14 13:55")], None),
    (WRZESNIA, "2026-12-07 10:55", [Row(1423714, WRZESNIA + " (II postępowanie)", "2026-12-14 13:55"),
                                    Row(1419155, WRZESNIA, "2026-12-07 10:55")], 1419155),
    # rule 2: among the rows with that deadline, the best title passes MIN...
    ("Pełnienie nadzoru inwestorskiego nad budową drogi", "2026-12-04 12:00",  # b02: same deadline, other title
     [Row(1, "Pełnienie nadzoru inwestorskiego nad projektowaniem i realizacją Robót oraz zarządzanie Kontraktem",
          "2026-12-04 12:00")], None),
    ("Sukcesywna dostawa testów diagnostycznych", "2026-12-18 09:00",  # z06: a direct link's page, wrong title
     [Row(1, "Dostawa odczynników chemicznych do laboratorium", "2026-12-18 09:00")], None),
    ("Budowa drogi dla pieszych w ciągu DK43 w m. Pątnów", "2026-12-15 10:00",  # eb2b: another GDDKiA branch
     [Row(1, "Budowa drogi dla pieszych w ciągu DK25 w m. Jaksice", "2026-12-15 10:00")], None),
    (f"Sukcesywna dostawa pieczywa {PCEN}, zamówienie z podziałem na 3 części", "2026-12-17 09:00",  # logintrade: the
     [Row(1, f"Sukcesywna dostawa mięsa i wyrobów mięsnych {PCEN}", "2026-12-17 09:00")], None),  # closest real other
    ("Budowę budynku usługowego wraz z przyległym skwerem i infrastrukturą na działkach nr 74/5 i nr 74/6 obręb 20 "
     "miasta Międzyzdroje", "2026-12-22 09:00",  # ezamawiajacy: the buyer reworded its title, the lowest true match
     [Row(1, "Budowa budynku usługowego wraz z przyległym placem, niezbędną infrastrukturą techniczną na działkach nr "
             "74/5 i 74/6, w obrębie 0020 miasta Międzyzdroje", "2026-12-22 09:00")], 1),
    # ...when the BZP title is cut short, abbreviated, drops a clause, or the platform prefixes a case mark
    ("Świadczenie usługi kompleksowej obsługi prawnej w sprawach związanych z zakresem działalności Politechniki "
     "Krakowskiej", "2026-12-10 10:00",
     [Row(1, "Świadczenie usługi kompleksowej obsługi prawnej w sprawach związanych  z zakresem działalności "
             "Politechniki Krakowskiej, z wyłączeniem kwestii danin publiczno-prawnych", "2026-12-10 10:00")], 1),
    ("Dostawa aktualizacji oprogram. oraz przedłużenie gwarancji Mobilnego sys. skanującego MLS w ramach projektu "
     "Transformacja cyfr. adm. publ. szczebla wojew. poprzez zwiększenie cyfr. zas. oraz e-usług", "2026-12-11 09:00",
     [Row(1, "Dostawa aktualizacji oprogramowania oraz przedłużenie gwarancji Mobilnego systemu skanującego MLS w "
             "ramach projektu Transformacja cyfrowa administracji publicznej szczebla wojewódzkiego poprzez "
             "zwiększenie cyfrowych zasobów oraz e-usług", "2026-12-11 09:00")], 1),  # logintrade dbgitr
    ("Świadczenie usługi cateringowej dla uczestników Dziennego Domu Pomocy dla Osób Starszych w okresie 4.01.2027 r. "
     "– 31.12.2027 r.", "2026-12-07 10:00",  # logintrade mops-pulawy: BZP drops a middle clause
     [Row(1, "„Świadczenie usługi cateringowej w formie przygotowania i dostarczania obiadów, podwieczorków i "
             "artykułów suchych dla uczestników Dziennego Domu Pomocy dla Osób Starszych w okresie 4.01.2027 r. – "
             "31.12.2027 r.”",
          "2026-12-07 10:00")], 1),
    # ...and is unambiguous: the only equal title, or ahead of the runner-up by MARGIN
    ("Sprzedaż wraz z dostarczeniem sprzętu laboratoryjnego", "2026-12-10 10:00", UR_EDU, 2),  # logintrade B1
    (CUW[1].title, "2026-11-16 10:00", CUW, "241861"),  # siblings share a deadline: laundry, not food
    # a reworded title (the buyer's own later BZP title for its furniture, 2026/BZP 00205786, "Zakup i" dropped) is
    # not equal to any row but leads the runner-up by 0.142 >= MARGIN: taken
    (f"Dostawa mebli stanowiących wyposażenie pracowni szkolnych {SCHOOL}", "2026-01-05 10:00", BARLINEK, "198346"),
    # ur-edu's own reworded title (2021/BZP 00006691) is close to both siblings: the "drobnego" row leads by only
    # 0.088 < MARGIN, so neither is taken
    ("Sprzedaż i dostarczenie drobnego sprzętu laboratoryjnego", "2026-12-10 10:00", UR_EDU, None),
    (BARLINEK[0].title, "2026-01-05 10:00", BARLINEK, "198329"),  # the hotel sibling is within MARGIN, not equal
    (f"Zakup i dostawa wyposażenia pracowni {SCHOOL}", "2026-01-05 10:00", BARLINEK, None),  # close to two
    (MOPS, "2024-12-09 09:30", MOPS_ROWS, "150423"),  # the only equal title beats a wider re-run
    (MOPS[:-len(" w Bielsku-Białej")], "2024-12-09 09:30", MOPS_ROWS, None),  # a cut title is a prefix of both
    (f"{FOOD} 1", "2026-12-14 13:55", [Row(102, f"{FOOD} 2", "2026-12-14 13:55"),
                                       Row(101, f"{FOOD} 1", "2026-12-14 13:55")], 101),  # pz S1: parts
    (FOOD[:-len(" – część")], "2026-12-14 13:55", [Row(102, f"{FOOD} 2", "2026-12-14 13:55"),
                                                   Row(101, f"{FOOD} 1", "2026-12-14 13:55")], None),
    (ROADS, "2026-12-14 13:55", [Row(201, f"{ROADS} – rejon Północ", "2026-12-14 13:55"),  # pz S1: regions
                                 Row(202, f"{ROADS} – rejon Południe", "2026-12-14 13:55")], None),
    ("Dostawa pieczywa dla szpitala w Kole", "2026-12-07 10:00",  # z02: two equal titles tie
     [Row(1, "Dostawa pieczywa dla szpitala w Kole", "2026-12-07 10:00"),
      Row(2, "Dostawa pieczywa dla szpitala w Kole", "2026-12-07 10:00")], None),
    # an auction with several stages is one candidate, not a tie with itself
    ("Dostawa paliwa", "2026-12-03 10:00", [Row(7, "Dostawa paliwa", "2026-12-03 10:00"),
                                            Row(7, "Dostawa paliwa", "2026-12-03 10:00:00"),
                                            Row(7, "Dostawa paliwa", "2026-11-30 12:00")], 7),
    # open risk (ADR 0002 §9 risk 2): the tender's own row absent, one wider title with its deadline is taken
    ("Sprzedaż wraz z dostarczeniem sprzętu laboratoryjnego", "2026-12-10 10:00", UR_EDU[:1], 1),
    # a direct link has one row, so MARGIN cannot help: a sibling numbered differently is never this tender
    ("Remont drogi wojewódzkiej nr 1234N w m. Pątnów", "2026-12-10 10:00",
     [Row(1, "Remont drogi wojewódzkiej nr 1235N w m. Pątnów", "2026-12-10 10:00")], None),
    ("Zimowe utrzymanie dróg gminnych w 2027 r.", "2026-12-10 10:00",
     [Row(1, "Zimowe utrzymanie dróg gminnych w 2026 r.", "2026-12-10 10:00")], None),
    # the own row writes the season '26/27', so the number veto hits it; it still ranks as the runner-up, and the
    # sibling ('i gazu', same numbers as BZP) is too close to it to be taken
    ("Dostawa oleju opałowego w sezonie 2026/2027", "2026-12-10 10:00",
     [Row(1, "Dostawa oleju opałowego w sezonie grzewczym 26/27", "2026-12-10 10:00"),
      Row(2, "Dostawa oleju opałowego i gazu w sezonie 2026/2027", "2026-12-10 10:00")], None),
], ids=PICK_IDS)
def test_pick(title, deadline, rows, key):
    warsaw = deadline and dt.datetime.fromisoformat(deadline).replace(tzinfo=match.WARSAW)
    t = Tender("ocds-148610-x", "2026/BZP 00000001", "https://x.eb2b.com.pl/", title,
               dt.datetime(2026, 11, 1, tzinfo=dt.UTC), warsaw and warsaw.astimezone(dt.UTC))
    got = match.pick(t, rows)
    assert (got and got.key) == key


@pytest.mark.parametrize("url", ["https://kowr.eb2b.com.pl/", "https://nc.ezamawiajacy.pl/",
                                 "https://buyer.logintrade.net/rejestracja/ustawowe.html",
                                 "https://platformazakupowa.pl/pn/gmina"])
def test_no_deadline_is_not_found_without_a_request(url):
    class NoHttp:
        def get(self, *a, **k):
            raise AssertionError("a request for a tender that cannot be matched")
    t = Tender("ocds-148610-x", "2026/BZP 00000001", url, "Dostawa paliwa", dt.datetime(2026, 11, 1, tzinfo=dt.UTC),
               None)
    with pytest.raises(Unsupported) as e:
        platforms.adapter_for(url).find(t, NoHttp())
    assert e.value.reason == "not_found"
