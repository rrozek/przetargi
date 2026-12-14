"""convert.py: the archive bounds and the kind sniffing are pure, `run` over inputs that need no external tool runs
anywhere; the conversions through LibreOffice, pdftotext and 7z run only in the convert image (`-m convert`, CLAUDE.md).
Every input is built here. Each test name says the regression it catches."""

import base64
import gzip
import io
import json
import sys
import tarfile
import time
import zipfile
from pathlib import Path

import pytest

from przetargi import convert

MB = 2**20


def listing(*entries, header=""):
    """A `7z l -slt` listing: entries are (path, size) or dicts of extra fields; `header` goes where 7-Zip prints a
    zip's comment."""
    blocks = []
    for e in entries:
        e = {"Path": e[0], "Folder": "-", "Size": str(e[1]), "Attributes": " -rw-r--r--"} if isinstance(e, tuple) else e
        blocks.append("\n".join(f"{k} = {v}" for k, v in e.items()))
    return ("7-Zip 25.01\n\nListing archive: a.zip\n\n--\nPath = a.zip\nType = zip\n"
            f"Physical Size = 1000\n{header}\n----------\n" + "\n\n".join(blocks) + "\n\n")


def zipped(**members):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for name, data in members.items():
            z.writestr(name, data)
    return buf.getvalue()


def pdf(*pages):
    """A minimal valid PDF, one Helvetica text line per page."""
    objs = [b"<< /Type /Catalog /Pages 2 0 R >>",
            b"<< /Type /Pages /Kids [" + b" ".join(b"%d 0 R" % (4 + 2 * i) for i in range(len(pages)))
            + b"] /Count %d >>" % len(pages),
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
    for i, text in enumerate(pages):
        stream = b"BT /F1 12 Tf 72 720 Td (" + text.encode() + b") Tj ET"
        objs.append(b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> "
                    b"/Contents %d 0 R >>" % (5 + 2 * i))
        objs.append(b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream")
    out, offsets = bytearray(b"%PDF-1.4\n"), []
    for n, body in enumerate(objs, 1):
        offsets.append(len(out))
        out += b"%d 0 obj\n" % n + body + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1) + b"".join(b"%010d 00000 n \n" % o for o in offsets)
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, xref)
    return bytes(out)


def docx(text):
    return zipped(**{
        "[Content_Types].xml": '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/'
        'content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships'
        '+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
        "_rels/.rels": '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/'
        'relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/'
        'relationships/officeDocument" Target="word/document.xml"/></Relationships>',
        "word/document.xml": '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/'
        f'wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:body></w:document>'})


DS = "http://www.w3.org/2000/09/xmldsig#"


def xades(payload=None):
    """An XML signature: enveloping (the payload base64 in a ds:Object, beside the XAdES properties) or detached."""
    obj = f'<ds:Object Id="o1">{base64.b64encode(payload).decode()}</ds:Object>' if payload else ""
    return (f'<?xml version="1.0" encoding="UTF-8"?><ds:Signature xmlns:ds="{DS}"><ds:SignedInfo/>'
            f'<ds:SignatureValue>AAAA</ds:SignatureValue>{obj}<ds:Object><QualifyingProperties><DigestValue>AAAA'
            '</DigestValue></QualifyingProperties></ds:Object></ds:Signature>').encode()


# convert.bounded (D7)

def test_bounded_accepts_an_ordinary_archive():
    assert convert.bounded(listing({"Path": "SWZ", "Folder": "+", "Attributes": "D"}, ("SWZ/Zał 1.pdf", 5 * MB)),
                           4 * MB) is None


def test_bounded_members_counted_per_set():
    assert convert.bounded(listing(*[(f"{i}.pdf", 10) for i in range(501)]), 1000) == "members"
    assert convert.bounded(listing(("a.pdf", 10), ("b.pdf", 10)), 1000, members=499) == "members"  # earlier ones count
    assert convert.bounded(listing(("a.pdf", 10)), 1000, members=499) is None


def test_bounded_unpacked_size_per_set_and_entry_size():
    assert convert.bounded(listing(("a.pdf", 199 * MB), ("b.pdf", 52 * MB)), 251 * MB) == "unpacked"
    assert convert.bounded(listing(("a.pdf", 10 * MB)), 10 * MB, unpacked=245 * MB) == "unpacked"
    assert convert.bounded(listing(("a.pdf", 10 * MB)), 10 * MB, unpacked=240 * MB) is None
    assert convert.bounded(listing(("a.pdf", 201 * MB)), 201 * MB) == "entry"
    assert convert.bounded(listing({"Path": "a.pdf", "Folder": "-", "Size": ""}), 1000) == "size"  # unknown: unbounded


def test_bounded_ratio_over_100_above_one_megabyte():
    assert convert.bounded(listing(("zeros.txt", 20 * MB)), 20_503) == "ratio"
    assert convert.bounded(listing(("a.xml", 900_000)), 2_000) is None  # small text compresses well


def test_bounded_ratio_ignores_a_physical_size_forged_in_the_comment():
    forged = listing(("zeros.txt", 20 * MB), header="Comment = \n{\nx\nPhysical Size = 999999999\n}\n")
    assert convert.parse_listing(forged)[0]["Physical Size"] == "999999999"  # what 7-Zip prints for such a zip
    assert convert.bounded(forged, 20_503) == "ratio"


def test_bounded_depth():
    assert convert.bounded(listing(("a.pdf", 10)), 1000, depth=3) is None
    assert convert.bounded(listing(("a.pdf", 10)), 1000, depth=4) == "depth"


@pytest.mark.parametrize("path", ["../etc/passwd", "a/../../b", "/etc/passwd", "a\\..\\..\\b", "C:\\x.pdf", ""])
def test_bounded_refuses_traversal(path):
    assert convert.bounded(listing((path, 10)), 1000) == "path"


def test_bounded_refuses_links():
    link = lambda **e: convert.bounded(listing({"Path": "l", "Folder": "-", "Size": "1", **e}), 1000)
    assert link(Attributes=" lrwxr-xr-x") == "link"
    assert link(**{"Symbolic Link": "/etc/passwd"}) == "link"
    assert link(Attributes="A -rw-r--r--") is None  # an MS-DOS-host link looks like this: the walk after 7z x stops it


# convert.sniff: magic bytes, never the name

@pytest.mark.parametrize("data, kind", [
    (b"%PDF-1.7\n", "pdf"),
    (docx("x"), "office"),
    (zipped(mimetype="application/vnd.oasis.opendocument.text"), "office"),
    (zipped(**{"SWZ.pdf": b"%PDF"}), "archive"),
    (b"7z\xbc\xaf\x27\x1c\x00\x04", "archive"),
    (b"Rar!\x1a\x07\x01\x00", "archive"),
    (b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1\x00", "ole"),
    (b"{\\rtf1\\ansi", "rtf"),
    (b"\xef\xbb\xbf<?xml version='1.0'?><a/>", "xml"),
    (b"\x30\x82\x01\x00\x06\x09\x2a\x86\x48\x86\xf7\x0d\x01\x07\x02\xa0", "cms"),
    ("Zażółć gęślą jaźń".encode(), "text"),
    ("Zażółć gęślą jaźń".encode("cp1250"), "text"),
    (b"\x89PNG\r\n\x1a\n\x00\x00", "unknown"),
])
def test_sniff_by_magic_bytes(data, kind):
    assert convert.sniff(data) == kind


@pytest.mark.parametrize("data, atype", [(b"PK\x03\x04", "zip"), (b"7z\xbc\xaf\x27\x1c\x00", "7z"),
                                         (b"Rar!\x1a\x07\x00", "rar"), (b"Rar!\x1a\x07\x01\x00", "rar5"),
                                         (b"ustar", None)])
def test_archive_handler_pinned_to_the_magic(data, atype):
    assert convert.archive_type(data) == atype


def test_sniff_on_a_head_cut_inside_a_utf8_character():
    assert convert.sniff("zażółć".encode()[:-1], whole=b"") == "text"


def test_xades_enveloping_payload_detached_none_plain_xml_refused():
    assert convert.xades_payload(xades(b"%PDF-1.4 signed")) == b"%PDF-1.4 signed"  # not the properties' digest
    assert convert.xades_payload(xades()) is None
    with pytest.raises(ValueError):
        convert.xades_payload(b"<?xml version='1.0'?><faktura>1</faktura>")


# convert.run without external tools

def pending(root, tender, sha, **files):
    d = root / tender / sha / "in"
    d.mkdir(parents=True)
    for name, data in files.items():
        (d / name).write_bytes(data)
    return d.parent


def outputs(set_dir):
    with gzip.open(set_dir / "pages.jsonl.gz", "rt", encoding="utf-8") as f:
        pages = [json.loads(line) for line in f]
    return json.loads((set_dir / "files.json").read_text()), pages


def test_run_writes_pages_and_files_then_deletes_in(tmp_path):
    s = pending(tmp_path, "ocds-1", "abc", **{"1-opis.txt": "Opis przedmiotu zamówienia: koszenie".encode(),
                                              "2-SWZ.pdf.xades": xades(), "3-x.png": b"\x89PNG\r\n\x1a\n"})
    counts = convert.run(tmp_path)
    files, pages = outputs(s)
    assert not (s / "in").exists() and not list(s.glob("*.tmp"))
    assert pages == [{"file": "1-opis.txt", "page": 1, "text": "Opis przedmiotu zamówienia: koszenie"}]
    assert {k: (v["kind"], v["status"], v["pages"]) for k, v in files.items()} == {
        "1-opis.txt": ("text", "ok", 1), "2-SWZ.pdf.xades": ("signature", "signature", 0),
        "3-x.png": ("unknown", "unknown", 0)}
    assert counts == {"sets": 1, "sets_failed": 0, "text:ok": 1, "signature:signature": 1, "unknown:unknown": 1}


def test_run_skips_converted_sets_and_downloads_in_progress(tmp_path):
    done = pending(tmp_path, "ocds-1", "a", **{"1-a.txt": b"x"})
    (done / "pages.jsonl.gz").write_bytes(b"")
    partial = pending(tmp_path, "ocds-2", ".tmp-123", **{"1-b.txt": b"x"})  # docs._download before its rename
    ok = pending(tmp_path, "ocds-3", "c", **{"1-c.txt": b"short"})
    assert convert.run(tmp_path) == {"sets": 1, "sets_failed": 0, "text:ok": 1}
    assert (done / "in").exists() and (partial / "in").exists() and not (ok / "in").exists()
    assert outputs(ok)[0]["1-c.txt"]["no_text_pages"] == 1  # under 20 non-space characters
    assert not (ok / convert.STATE).exists() and not (ok / convert.CURRENT).exists()


def test_text_over_the_file_cap_is_limit_text_and_the_next_set_converts(tmp_path):
    big = pending(tmp_path, "ocds-1", "a", **{"1-big.txt": "Zażółć ".encode() * (convert.MAX_FILE_TEXT // 10),
                                              "2-nul.txt": b"\0" * (convert.MAX_FILE_TEXT + 1),
                                              "3-ok.txt": b"Opis przedmiotu zamowienia"})
    nxt = pending(tmp_path, "ocds-2", "b", **{"1-c.txt": b"Opis przedmiotu zamowienia"})
    counts = convert.run(tmp_path)
    files, pages = outputs(big)
    assert files["1-big.txt"]["status"] == files["2-nul.txt"]["status"] == "limit:text"
    assert [p["file"] for p in pages] == ["3-ok.txt"]
    assert counts["sets"] == 2 and counts["text:limit:text"] == 2 and outputs(nxt)[0]["1-c.txt"]["status"] == "ok"


def test_text_over_the_set_cap_is_limit_text(tmp_path, monkeypatch):
    monkeypatch.setattr(convert, "MAX_SET_TEXT", 100)
    s = pending(tmp_path, "ocds-1", "a", **{"1-a.txt": b"a" * 60, "2-b.txt": b"b" * 60, "3-c.txt": b"c" * 40})
    files = convert.convert_set(s)
    assert [files[f]["status"] for f in ("1-a.txt", "2-b.txt", "3-c.txt")] == ["ok", "limit:text", "ok"]
    assert [p["file"] for p in outputs(s)[1]] == ["1-a.txt", "3-c.txt"]


def test_control_characters_stripped_from_labels(tmp_path):
    s = pending(tmp_path, "ocds-1", "a", **{"1-b\x1b[31mred.txt": b"Opis przedmiotu zamowienia"})
    convert.run(tmp_path)
    assert list(outputs(s)[0]) == ["1-b[31mred.txt"]


KILLER = """import os, sys
from przetargi import convert
real = convert.Set.convert
def convert_(self, label, path, depth=1):  # a document that runs the worker out of memory
    if label == "1-oom.txt":
        os.kill(os.getpid(), 9)
    return real(self, label, path, depth)
convert.Set.convert = convert_
convert.main()
"""


def test_a_killed_worker_fails_its_file_and_the_run_goes_on(tmp_path):
    (tmp_path / "killer.py").write_text(KILLER)
    s = pending(tmp_path / "docs", "ocds-1", "a", **{"1-oom.txt": b"x", "2-ok.txt": b"Opis przedmiotu zamowienia"})
    nxt = pending(tmp_path / "docs", "ocds-2", "b", **{"1-c.txt": b"Opis przedmiotu zamowienia"})
    counts = convert.run(tmp_path / "docs", worker=[sys.executable, str(tmp_path / "killer.py")])
    assert counts == {"sets": 2, "sets_failed": 0, "unknown:failed:killed": 1, "text:ok": 2}
    files, pages = outputs(s)
    assert files["1-oom.txt"]["status"] == "failed:killed" and [p["file"] for p in pages] == ["2-ok.txt"]
    assert not (s / "in").exists() and not (nxt / "in").exists()


def test_a_set_whose_worker_keeps_failing_is_given_up(tmp_path):
    s = pending(tmp_path, "ocds-1", "a", **{"1-a.txt": b"x"})
    crash = [sys.executable, "-c", "import sys; sys.exit(3)"]
    for _ in range(convert.MAX_ATTEMPTS):
        assert convert.run(tmp_path, worker=crash) == {"sets": 0, "sets_failed": 1}
    assert convert._state(s) == {"attempts": convert.MAX_ATTEMPTS, "failed": "failed:crash"}
    assert convert.run(tmp_path) == {"sets": 0, "sets_failed": 0, "sets_given_up": 1}
    assert (s / "in").exists() and not (s / "pages.jsonl.gz").exists()


def test_run_deadline_defers_the_remaining_sets(tmp_path):
    pending(tmp_path, "ocds-1", "a", **{"1-a.txt": b"x"})
    assert convert.run(tmp_path, run_s=0) == {"sets": 0, "sets_failed": 0, "sets_deferred": 1}


def fake_7z(monkeypatch, sizes):
    """convert.tool as 7-Zip would answer for archives each holding files of `sizes` bytes (no 7z needed)."""
    def tool(argv, tmp, limit=convert.MAX_FILE_TEXT, over="limit:text"):
        if argv[:2] == ["7z", "l"]:
            return listing(*[(f"{i}.txt", n) for i, n in enumerate(sizes)]).encode()
        out = Path(next(a for a in argv if a.startswith("-o"))[2:])
        out.mkdir()
        for i, n in enumerate(sizes):
            (out / f"{i}.txt").write_bytes(b"x" * n)
        return b""
    monkeypatch.setattr(convert, "tool", tool)


@pytest.mark.parametrize("bound, value, limit", [("MAX_MEMBERS", 3, "limit:members"),
                                                 ("MAX_UNPACKED", 300, "limit:unpacked")])
def test_archive_bounds_count_every_archive_of_the_set(tmp_path, monkeypatch, bound, value, limit):
    # D7: two archives of 2 files and 200 bytes each pass one at a time, but not together
    fake_7z(monkeypatch, [100, 100])
    monkeypatch.setattr(convert, bound, value)
    s = pending(tmp_path, "ocds-1", "a", **{"1-a.zip": zipped(a="1"), "2-b.zip": zipped(b="2")})
    files = convert.convert_set(s)
    assert (files["1-a.zip"]["status"], files["2-b.zip"]["status"]) == ("ok", limit)


def test_tool_output_over_its_limit_fails_the_file(tmp_path):
    with pytest.raises(convert.Failed, match="limit:text"):
        convert.tool([sys.executable, "-c", "print('x' * 5000)"], tmp_path, limit=1000)


def test_set_deadline_leaves_the_rest_limit_deadline(tmp_path):
    s = pending(tmp_path, "ocds-1", "a", **{"1-a.txt": b"Opis przedmiotu zamowienia"})
    files = convert.convert_set(s, deadline=time.monotonic() - 1)
    assert files["1-a.txt"]["status"] == "limit:deadline"


# In the convert image: LibreOffice, pdftotext, 7z

def zip_with(entries, comment=b""):
    """A zip of (name, data, create_system, external_attr) entries, as other tools than Python's write them."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for name, data, system, attr in entries:
            zi = zipfile.ZipInfo(name)
            zi.create_system, zi.external_attr, zi.compress_type = system, attr, zipfile.ZIP_DEFLATED
            z.writestr(zi, data)
        z.comment = comment
    return buf.getvalue()


def tar_named_like_a_zip():
    """A tar whose first member's name starts with the zip magic: it sniffs as an archive, 7-Zip must not open it."""
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w", format=tarfile.USTAR_FORMAT) as t:
        data = b"Opis przedmiotu zamowienia w tarze"
        info = tarfile.TarInfo("PK\x03\x04a.txt")
        info.size = len(data)
        t.addfile(info, io.BytesIO(data))
    return buf.getvalue()


NORM = ("norm.txt", b"Opis przedmiotu zamowienia obok linku", 3, 0o100644 << 16)


@pytest.fixture(scope="module")
def converted(tmp_path_factory):
    root = tmp_path_factory.mktemp("docs")
    bomb = zipped(**{"zeros.txt": b"\0" * (20 * MB)})
    s = pending(root, "ocds-1", "abc", **{
        "1-Zał 2.docx": docx("Formularz ofertowy wykonawcy"),
        "2-SWZ.pdf": pdf("Rozdzial I warunki udzialu w postepowaniu", "Rozdzial II wadium 5000 PLN zabezpieczenie"),
        "3-dokumentacja.zip": zipped(**{"inner.zip": zipped(**{"Przedmiar/przedmiar.pdf": pdf(
            "Przedmiar robot koszenie trawnikow 12000 m2")})}),
        "4-bomb.zip": bomb,
        "5-SWZ.pdf.xades": xades(pdf("Podpisany dokument z trescia specyfikacji")),
        # an MS-DOS-host symlink: no `l` in the listing's Attributes, so only 7z's -snl- and the walk stop it
        "6-doslink.zip": zip_with([("passwd", "/etc/passwd", 0, (0o120777 << 16) | 0x20),
                                   ("docs", "../../../../app/data/docs", 0, (0o120777 << 16) | 0x20), NORM]),
        "7-unixlink.zip": zip_with([("passwd", "/etc/passwd", 3, 0o120777 << 16), NORM]),
        "8-traversal.zip": zip_with([("../../escaped.txt", "Opis przedmiotu zamowienia", 3, 0o100644 << 16)]),
        "9-comment.zip": zip_with([("zeros.txt", b"\0" * (20 * MB), 3, 0o100644 << 16)],
                                  comment=b"x\nPhysical Size = 999999999\n"),
        "a-poly.tar": tar_named_like_a_zip(),
    })
    counts = convert.run(root)
    files, pages = outputs(s)
    return counts, files, {(p["file"], p["page"]): p["text"] for p in pages}, root


@pytest.mark.convert
def test_docx_converted_through_libreoffice(converted):
    _, files, pages, _ = converted
    assert files["1-Zał 2.docx"]["kind"] == "office" and files["1-Zał 2.docx"]["status"] == "ok"
    assert "Formularz ofertowy wykonawcy" in pages[("1-Zał 2.docx", 1)]


@pytest.mark.convert
def test_pdf_pages_split_on_form_feed(converted):
    _, files, pages, _ = converted
    assert files["2-SWZ.pdf"]["pages"] == 2 and files["2-SWZ.pdf"]["no_text_pages"] == 0
    assert "warunki udzialu" in pages[("2-SWZ.pdf", 1)] and "wadium 5000" in pages[("2-SWZ.pdf", 2)]


@pytest.mark.convert
def test_nested_zip_members_named_by_their_path(converted):
    _, files, pages, _ = converted
    member = "3-dokumentacja.zip/inner.zip/Przedmiar/przedmiar.pdf"
    assert files[member]["status"] == "ok" and "koszenie trawnikow" in pages[(member, 1)]
    assert files["3-dokumentacja.zip"]["kind"] == files["3-dokumentacja.zip/inner.zip"]["kind"] == "archive"


@pytest.mark.convert
def test_zip_bomb_fails_only_that_archive(converted):
    counts, files, _, _ = converted
    assert files["4-bomb.zip"]["status"] == "limit:ratio"
    assert not any(f.startswith("4-bomb.zip/") for f in files)
    assert counts["sets"] == 1 and counts["sets_failed"] == 0


@pytest.mark.convert
def test_xades_wrapped_pdf_converted_under_its_name(converted):
    _, files, pages, _ = converted
    assert files["5-SWZ.pdf.xades"]["kind"] == "pdf" and files["5-SWZ.pdf.xades"]["status"] == "ok"
    assert "Podpisany dokument" in pages[("5-SWZ.pdf.xades", 1)]


@pytest.mark.convert
def test_real_7z_creates_no_link_whatever_host_wrote_it(converted):
    _, files, _, root = converted
    assert files["6-doslink.zip"]["status"] == "ok"
    assert [f for f in files if f.startswith("6-doslink.zip/")] == ["6-doslink.zip/norm.txt"]
    assert files["7-unixlink.zip"]["status"] == "limit:link"
    assert not any(p.is_symlink() for p in root.rglob("*"))


@pytest.mark.convert
def test_real_7z_listing_traversal_and_forged_comment(converted):
    _, files, _, root = converted
    assert files["8-traversal.zip"]["status"] == "limit:path" and not list(root.parent.rglob("escaped.txt"))
    assert files["9-comment.zip"]["status"] == "limit:ratio"  # the comment's Physical Size is not read


@pytest.mark.convert
def test_7z_handler_pinned_to_the_sniffed_magic(converted):
    _, files, _, _ = converted
    assert files["a-poly.tar"]["kind"] == "archive" and files["a-poly.tar"]["status"] == "failed:7z"
    assert not any(f.startswith("a-poly.tar/") for f in files)
