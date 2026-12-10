"""convert.py: the archive bounds and the kind sniffing are pure, `run` over inputs that need no external tool runs
anywhere; the conversions through LibreOffice, pdftotext and 7z run only in the convert image (`-m convert`, CLAUDE.md).
Every input is built here. Each test name says the regression it catches."""

import base64
import gzip
import io
import json
import zipfile

import pytest

from przetargi import convert

MB = 2**20


def listing(*entries, physical=1000):
    """A `7z l -slt` listing: entries are (path, size) or dicts of extra fields."""
    blocks = []
    for e in entries:
        e = {"Path": e[0], "Folder": "-", "Size": str(e[1]), "Attributes": " -rw-r--r--"} if isinstance(e, tuple) else e
        blocks.append("\n".join(f"{k} = {v}" for k, v in e.items()))
    return ("7-Zip 25.01\n\nListing archive: a.zip\n\n--\nPath = a.zip\nType = zip\n"
            f"Physical Size = {physical}\n\n----------\n" + "\n\n".join(blocks) + "\n\n")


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
    assert convert.bounded(listing({"Path": "SWZ", "Folder": "+", "Attributes": "D"}, ("SWZ/Zał 1.pdf", 5 * MB),
                                   physical=4 * MB)) is None


def test_bounded_members_counted_per_set():
    assert convert.bounded(listing(*[(f"{i}.pdf", 10) for i in range(501)])) == "members"
    assert convert.bounded(listing(("a.pdf", 10), ("b.pdf", 10)), members=499) == "members"  # earlier archives count
    assert convert.bounded(listing(("a.pdf", 10)), members=499) is None


def test_bounded_unpacked_size_per_set_and_entry_size():
    assert convert.bounded(listing(*[(f"{i}.pdf", 199 * MB) for i in range(3)], physical=600 * MB)) == "unpacked"
    assert convert.bounded(listing(("a.pdf", 10 * MB), physical=10 * MB), unpacked=495 * MB) == "unpacked"
    assert convert.bounded(listing(("a.pdf", 201 * MB), physical=201 * MB)) == "entry"
    assert convert.bounded(listing({"Path": "a.pdf", "Folder": "-", "Size": ""})) == "size"  # unbounded if unknown


def test_bounded_ratio_over_100_above_one_megabyte():
    assert convert.bounded(listing(("zeros.txt", 20 * MB), physical=20_503)) == "ratio"
    assert convert.bounded(listing(("a.xml", 900_000), physical=2_000)) is None  # small text compresses well


def test_bounded_depth():
    assert convert.bounded(listing(("a.pdf", 10)), depth=3) is None
    assert convert.bounded(listing(("a.pdf", 10)), depth=4) == "depth"


@pytest.mark.parametrize("path", ["../etc/passwd", "a/../../b", "/etc/passwd", "a\\..\\..\\b", "C:\\x.pdf", ""])
def test_bounded_refuses_traversal(path):
    assert convert.bounded(listing((path, 10))) == "path"


def test_bounded_refuses_links():
    assert convert.bounded(listing({"Path": "l", "Folder": "-", "Size": "11", "Attributes": " lrwxr-xr-x"})) == "link"
    assert convert.bounded(listing({"Path": "l", "Folder": "-", "Size": "1", "Symbolic Link": "/etc/passwd"})) == "link"
    assert convert.bounded(listing({"Path": "l", "Folder": "-", "Size": "1", "Attributes": "A -rw-r--r--"})) is None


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


def test_run_skips_converted_sets_and_survives_a_failed_set(tmp_path):
    done = pending(tmp_path, "ocds-1", "a", **{"1-a.txt": b"x"})
    (done / "pages.jsonl.gz").write_bytes(b"")
    broken = pending(tmp_path, "ocds-2", "b", **{"1-b.txt": b"x"})
    (broken / "in").chmod(0)
    ok = pending(tmp_path, "ocds-3", "c", **{"1-c.txt": b"short"})
    try:
        counts = convert.run(tmp_path)
    finally:
        (broken / "in").chmod(0o755)
    assert counts == {"sets": 1, "sets_failed": 1, "text:ok": 1}
    assert (done / "in").exists() and (broken / "in").exists() and not (ok / "in").exists()
    assert outputs(ok)[0]["1-c.txt"]["no_text_pages"] == 1  # under 20 non-space characters


# In the convert image: LibreOffice, pdftotext, 7z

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
    })
    counts = convert.run(root)
    files, pages = outputs(s)
    return counts, files, {(p["file"], p["page"]): p["text"] for p in pages}


@pytest.mark.convert
def test_docx_converted_through_libreoffice(converted):
    _, files, pages = converted
    assert files["1-Zał 2.docx"]["kind"] == "office" and files["1-Zał 2.docx"]["status"] == "ok"
    assert "Formularz ofertowy wykonawcy" in pages[("1-Zał 2.docx", 1)]


@pytest.mark.convert
def test_pdf_pages_split_on_form_feed(converted):
    _, files, pages = converted
    assert files["2-SWZ.pdf"]["pages"] == 2 and files["2-SWZ.pdf"]["no_text_pages"] == 0
    assert "warunki udzialu" in pages[("2-SWZ.pdf", 1)] and "wadium 5000" in pages[("2-SWZ.pdf", 2)]


@pytest.mark.convert
def test_nested_zip_members_named_by_their_path(converted):
    _, files, pages = converted
    member = "3-dokumentacja.zip/inner.zip/Przedmiar/przedmiar.pdf"
    assert files[member]["status"] == "ok" and "koszenie trawnikow" in pages[(member, 1)]
    assert files["3-dokumentacja.zip"]["kind"] == files["3-dokumentacja.zip/inner.zip"]["kind"] == "archive"


@pytest.mark.convert
def test_zip_bomb_fails_only_that_archive(converted):
    counts, files, _ = converted
    assert files["4-bomb.zip"]["status"] == "limit:ratio"
    assert not any(f.startswith("4-bomb.zip/") for f in files)
    assert counts["sets"] == 1 and counts["sets_failed"] == 0


@pytest.mark.convert
def test_xades_wrapped_pdf_converted_under_its_name(converted):
    _, files, pages = converted
    assert files["5-SWZ.pdf.xades"]["kind"] == "pdf" and files["5-SWZ.pdf.xades"]["status"] == "ok"
    assert "Podpisany dokument" in pages[("5-SWZ.pdf.xades", 1)]
