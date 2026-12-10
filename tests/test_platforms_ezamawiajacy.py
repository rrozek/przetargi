"""ezamawiajacy.pl matching on real list rows (recorded 2026-12-10): among every row read, the tender is the one with
its deadline (Warsaw minute) whose title clearly beats every other row with that deadline; and the page parser's
folder and markup rules."""

import datetime as dt

import pytest

from przetargi.platforms import ezamawiajacy as e

UTC = dt.UTC
DPS = "dla Domu Pomocy Społecznej dla Osób Przewlekle Somatycznie Chorych w Myśliborzu na rok 2027"
SCHOOL = "Zespołu Szkół i Placówek Oświatowych im. kpt. hm. Andrzeja Romockiego „Morro” w Barlinku"
MOPS = "Sprzątanie pomieszczeń w budynkach należących do Miejskiego Ośrodka Pomocy Społecznej w Bielsku-Białej"


def row(id_, name, published, deadline):
    return {"id": id_, "name": name, "publicationDate": published, "stageEndDate": deadline}


CUW = [  # cuwmysliborz, list "during": siblings sharing a deadline minute
    row("238329", "Sukcesywne dostawy produktów żywnościowych do Domu Pomocy Społecznej dla Osób Przewlekle "
        "Somatycznie Chorych w Myśliborzu na rok 2027", "2026-10-14 10:08", "2026-11-16 10:00"),
    row("241861", f"Świadczenie usług pralniczych {DPS}", "2026-11-03 14:50", "2026-11-16 10:00"),
    row("198329", f"Zakup i dostawa wyposażenia pracowni mechanicznej {SCHOOL}", "2025-12-22 15:58",
        "2026-01-05 10:00"),
    row("198331", f"Zakup i dostawa wyposażenia pracowni hotelarsko-usługowej {SCHOOL}", "2025-12-22 15:58",
        "2026-01-05 10:00"),
    row("198346", f"Zakup i dostawa mebli stanowiących wyposażenie pracowni szkolnych {SCHOOL}", "2025-12-22 20:46",
        "2026-01-05 10:00"),
]
MOPS_ROWS = [  # mops-bielsko-biala: cancelled and re-published 1.5 h later under a wider title
    row("150423", MOPS, "2024-11-29 10:06", "2024-12-09 09:30"),
    row("150454", MOPS + " - 3 części", "2024-11-29 11:36", "2024-12-09 10:00"),
]
NOV16 = dt.datetime(2026, 11, 16, 9, 0, tzinfo=UTC)  # 10:00 in Warsaw
JAN5 = dt.datetime(2026, 1, 5, 9, 0, tzinfo=UTC)


def test_siblings_with_one_deadline_go_to_the_clearly_best_title():
    assert e.choose(CUW, CUW[1]["name"], NOV16)[0] == "241861"  # laundry, not the food tender (0.82)
    assert e.choose(CUW, CUW[0]["name"], NOV16)[0] == "238329"
    assert e.choose(CUW, CUW[4]["name"], JAN5)[0] == "198346"  # furniture, siblings at 0.85 / 0.87
    assert e.choose(CUW, CUW[2]["name"], JAN5)[0] == "198329"  # the hotel sibling scores 0.91
    # a title close to two siblings is ambiguous, never a guess
    notice, why = e.choose(CUW, f"Zakup i dostawa wyposażenia pracowni {SCHOOL}", JAN5)
    assert notice is None and why.startswith("ambiguous")


def test_the_deadline_must_be_equal_to_the_minute_in_warsaw_time():
    assert e.choose(CUW, CUW[1]["name"], NOV16 + dt.timedelta(hours=1))[0] is None  # 11:00 in Warsaw
    assert e.choose(CUW, CUW[1]["name"], None) == (None, "the notice has no offer deadline")
    # the cancelled original and the re-run differ by deadline: each finds itself, a sibling never stands in
    assert e.choose(MOPS_ROWS, MOPS, dt.datetime(2024, 12, 9, 8, 30, tzinfo=UTC))[0] == "150423"
    assert e.choose(MOPS_ROWS[1:], MOPS, dt.datetime(2024, 12, 9, 8, 30, tzinfo=UTC))[0] is None
    assert e.choose(MOPS_ROWS, MOPS + " - 3 części", dt.datetime(2024, 12, 9, 9, 0, tzinfo=UTC))[0] == "150454"


def test_truncated_and_abbreviated_bzp_titles_match():
    platform = ("Świadczenie usługi kompleksowej obsługi prawnej w sprawach związanych  z zakresem działalności "
                "Politechniki Krakowskiej, z wyłączeniem kwestii danin publiczno-prawnych")
    assert e.similarity("Świadczenie usługi kompleksowej obsługi prawnej w sprawach związanych z zakresem "
                        "działalności Politechniki Krakowskiej", platform) == e.PREFIX_SCORE
    assert e.similarity("Opracowanie proj. budowlanego i proj. wykonawczych dla stacji metra Centrum",
                        "Opracowanie projektu budowlanego i projektów wykonawczych dla stacji metra Centrum") > 0.9
    # with one deadline, the only equal title beats a wider sibling (0.96); without it the sibling is not taken
    same = [MOPS_ROWS[0], MOPS_ROWS[1] | {"stageEndDate": "2024-12-09 09:30"}]
    assert e.choose(same, MOPS, dt.datetime(2024, 12, 9, 8, 30, tzinfo=UTC))[0] == "150423"
    cut = MOPS[:-len(" w Bielsku-Białej")]  # a BZP title cut short: a prefix of both
    notice, why = e.choose(same, cut, dt.datetime(2024, 12, 9, 8, 30, tzinfo=UTC))
    assert notice is None and why.startswith("ambiguous")


def file_row(id_, name, data):
    return (f'<tr class="fileDataRow" id="{id_}"><td class="text long"> {name} </td>'
            f'<script>$("#x").data({{ {data} }});</script></tr>')


PAGE = "<h2>Dokumenty zamówienia </h2>" + file_row("_-2", "Dane kontaktowe", "downloadUrl: '/pn/c/x/preview'") + \
    file_row("_1", "SWZ.pdf", "downloadPostUrl: '/repository/download/123abc',") + \
    "<h2>Dokumenty udostępnione </h2>" + \
    file_row("a1", "Wyniki badań geotechnicznych",
             "enterFolderUrl: '/pn/c/d/notice/public/7/details?folder=20e9&'") + \
    file_row("a2", "Informacje o wynikach", "enterFolderUrl: '/pn/c/d/notice/public/7/details?folder=0002&'") + \
    file_row("a3", "Publiczna Sesja Otwarcia Ofert - X", "enterFolderUrl: '/pn/c/d/notice/public/7/details?folder=a&'")


def test_folders_skipped_only_by_the_platforms_own_names():
    docs, folders = e.parse_page(PAGE, "https://c.ezamawiajacy.pl/pn/c/demand/notice/public/7/details")
    assert [d.url for d in docs] == ["https://c.ezamawiajacy.pl/repository/download/123abc?openInBrowser=true"]
    assert folders == ["https://c.ezamawiajacy.pl/pn/c/d/notice/public/7/details?folder=20e9"]


def test_unexpected_markup_is_an_error_not_a_final_reason():
    with pytest.raises(ValueError):
        e.parse_page(PAGE + file_row("_9", "Nowy plik.pdf", "fileUrl: '/x'"), "https://c.ezamawiajacy.pl/p")
    with pytest.raises(ValueError):
        e.parse_list("<table><tr class='dataRow' id='1'><td>x</td></tr></table>")
    assert e.parse_list('<div class="no_content_info">Brak wyników</div>') == []
