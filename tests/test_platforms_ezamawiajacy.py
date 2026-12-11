"""ezamawiajacy.pl: the page parser's folder and markup rules (matching on real list rows is
`test_platforms::test_pick`)."""

import pytest

from przetargi.platforms import ezamawiajacy as e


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
