"""ezamawiajacy.pl list matching: a row is the tender only when its offer deadline (Warsaw local minute) is equal
and its title is near-equal, and only when exactly one row is."""

import datetime as dt

from przetargi.platforms import ezamawiajacy as e

LIST = """
<th data-mpgrid-id="number"></th><th data-mpgrid-id="name"></th><th data-mpgrid-id="publicationDate"></th>
<th data-mpgrid-id="stageEndDate"></th>
<tr class="dataRow" id="101"><td>ZP.1</td><td>Dostawa sprz&#281;tu komputerowego.</td><td>2026-12-01 10:00</td>
<td>2026-12-15 10:00</td></tr>
<tr class="dataRow" id="102"><td>ZP.2</td><td>Dostawa sprzętu komputerowego</td><td>2026-12-02 10:00</td>
<td>2026-12-16 10:00</td></tr>
<tr class="dataRow" id="103"><td>ZP.3</td><td>Remont drogi gminnej</td><td>2026-12-02 10:00</td>
<td>2026-12-15 10:00</td></tr>
"""
UTC = dt.timezone.utc


def test_list_rows_are_keyed_by_grid_columns():
    rows = e.parse_list(LIST)
    assert [r["id"] for r in rows] == ["101", "102", "103"]
    assert rows[0] == {"id": "101", "number": "ZP.1", "name": "Dostawa sprzętu komputerowego.",
                       "publicationDate": "2026-12-01 10:00", "stageEndDate": "2026-12-15 10:00"}


def test_match_needs_title_and_deadline_in_warsaw_time():
    rows = e.parse_list(LIST)
    title = "Dostawa sprzętu komputerowego"
    assert e.match(rows, title, dt.datetime(2026, 12, 15, 9, 0, tzinfo=UTC)) == "101"  # 10:00 CET
    assert e.match(rows, title, dt.datetime(2026, 12, 16, 9, 0, tzinfo=UTC)) == "102"
    assert e.match(rows, title, dt.datetime(2026, 12, 15, 10, 0, tzinfo=UTC)) is None  # 11:00 CET: no row
    assert e.match(rows, "Remont drogi powiatowej nr 1", dt.datetime(2026, 12, 15, 9, 0, tzinfo=UTC)) is None
    assert e.match(rows, title, None) is None


def test_match_refuses_two_equal_rows():
    rows = e.parse_list(LIST)
    twin = rows + [rows[0] | {"id": "104"}]
    assert e.match(twin, "Dostawa sprzętu komputerowego", dt.datetime(2026, 12, 15, 9, 0, tzinfo=UTC)) is None


def test_match_extended_deadline_needs_equal_title_and_near_publication():
    rows = e.parse_list(LIST)
    pub = dt.datetime(2026, 12, 1, 9, 0, tzinfo=UTC)
    bzp_deadline = dt.datetime(2026, 12, 10, 9, 0, tzinfo=UTC)  # extended on the platform to the 15th
    assert e.match(rows, "Remont drogi gminnej", bzp_deadline, pub) == "103"
    assert e.match(rows, "Remont drogi gminnej", bzp_deadline, pub + dt.timedelta(days=30)) is None
    assert e.match(rows, "Remont drogi gminnej", dt.datetime(2026, 12, 20, 9, 0, tzinfo=UTC), pub) is None
    assert e.match(rows, "Remont drogi gminnej nr 7", bzp_deadline, pub) is None


PAGE = """<h2>Dokumenty zamówienia </h2>
<tr class="fileDataRow" id="_-2"><td></td><td class="icon"></td><td class="text long"> Dane kontaktowe </td>
<script>$("#_-2").data({ downloadUrl: '/pn/c/demand/notice/public/7/preview?iRfxRound=-1', });</script></tr>
<tr class="fileDataRow" id="_1"><td class="text long"> SWZ.pdf </td>
<script>$("#_1").data({ downloadPostUrl: '/repository/download/123abc', });</script></tr>
<h2>Dokumenty udostępnione </h2>
<tr class="fileDataRow" id="a_1"><td class="text long">Projekt budowlany</td>
<script>$("#a_1").data({ enterFolderUrl: '/pn/c/demand/notice/public/7/details?folder=20e9&', });</script></tr>
<tr class="fileDataRow" id="a_2"><td class="text long">Informacja z otwarcia ofert</td>
<script>$("#a_2").data({ enterFolderUrl: '/pn/c/demand/notice/public/7/details?folder=0003&', });</script></tr>
"""


def test_page_lists_files_and_tender_folders_only():
    docs, folders = e.parse_page(PAGE, "https://c.ezamawiajacy.pl/pn/c/demand/notice/public/7/details")
    assert [(d.name, d.url) for d in docs] == [
        ("SWZ.pdf", "https://c.ezamawiajacy.pl/repository/download/123abc?openInBrowser=true")]
    assert folders == ["https://c.ezamawiajacy.pl/pn/c/demand/notice/public/7/details?folder=20e9"]
    assert e.parse_page(PAGE, "https://c.ezamawiajacy.pl/x", ("Dokumenty udostępnione",))[0] == []
