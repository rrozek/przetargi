"""Tender documents → page text (ADR 0002 § 2.5), run inside the `convert` container (no network, read-only root, tmpfs
/tmp). Every `<root>/<tender_id>/<set_sha>/in/` without a `pages.jsonl.gz` becomes `files.json` and `pages.jsonl.gz`
(one JSON line per page), then `in/` is deleted. Kind by magic bytes, never by name; archives are bounded on their
listing before anything is unpacked (`bounded`, D7); every external tool runs under `timeout`. A failed file never
fails its set, a failed set never fails the run (its `in/` stays for the next run)."""

import base64
import gzip
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[2] / "data/docs"  # repo-anchored, as fetch.ROOT
TIMEOUT_S = 120
MAX_MEMBERS = 500  # per set, every archive level counted
MAX_UNPACKED = 500 * 2**20  # per set
MAX_ENTRY = 200 * 2**20
MAX_RATIO = 100
RATIO_FLOOR = 2**20  # a tiny archive of text compresses past 100x without being a bomb
MAX_DEPTH = 3  # archive nesting: a zip in a zip in a zip, no deeper
XLS_STREAM = "Book\0".encode("utf-16-le")  # the OLE directory name of Excel's stream ("Workbook", Excel 5 "Book")
MIN_CHARS = 20  # a page with fewer non-space characters has no text layer (OCR deferred)


class Failed(Exception):
    """`status` is the file's files.json status (`failed:<why>` or `limit:<which>`)."""

    def __init__(self, status):
        super().__init__(status)
        self.status = status


def sniff(data: bytes) -> str:
    """The kind of a file from its first bytes: pdf, office, archive, ole (doc/xls), rtf, xml, cms, text or unknown."""
    if data.startswith(b"%PDF"):
        return "pdf"
    if data.startswith(b"PK\x03\x04"):
        return "office" if _office_zip(data) else "archive"
    if data.startswith((b"7z\xbc\xaf\x27\x1c", b"Rar!\x1a\x07")):
        return "archive"
    if data.startswith(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"):
        return "ole"
    if data.startswith(b"{\\rtf"):
        return "rtf"
    head = data[:512].lstrip(b"\xef\xbb\xbf \t\r\n")
    if head.startswith(b"<"):
        return "xml"
    # DER SEQUENCE whose first element is the CMS signedData OID 1.2.840.113549.1.7.2 (.p7s, .sig, .p7m)
    if data[:1] == b"\x30" and b"\x06\x09\x2a\x86\x48\x86\xf7\x0d\x01\x07\x02" in data[:32]:
        return "cms"
    return "text" if _text(data) is not None else "unknown"


def _office_zip(data):
    try:
        names = set(zipfile.ZipFile(io.BytesIO(data)).namelist())
    except (zipfile.BadZipFile, ValueError):
        return False
    return "[Content_Types].xml" in names or "mimetype" in names  # OOXML or ODF


def _text(data):
    """The text of a plain-text file (UTF-8, else CP1250 without control bytes), else None."""
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        pass
    if re.search(rb"[\x00-\x08\x0b\x0e-\x1f]", data):
        return None
    return data.decode("cp1250", errors="replace")


def xades_payload(data: bytes) -> bytes | None:
    """The document inside an enveloping XML signature (base64 text of a ds:Object), None for an XML signature without
    one (detached), raises ValueError when it is not an XML signature at all."""
    try:
        root = ET.fromstring(data)  # expat: no external entities; its amplification limit stops entity bombs
    except ET.ParseError as e:
        raise ValueError("not xml") from e
    local = lambda el: el.tag.rsplit("}", 1)[-1]
    if not any(local(el) == "Signature" for el in root.iter()):
        raise ValueError("no signature")
    for el in root.iter():
        text = "".join((el.text or "").split())
        if local(el) == "Object" and text:
            try:
                return base64.b64decode(text, validate=True)
            except ValueError:
                continue
    return None


def parse_listing(listing: str):
    """`7z l -slt` output → (archive header fields, [entry fields]), each a dict of `key = value` lines."""
    head, _, body = listing.partition("\n----------\n")
    fields = lambda block: dict(line.split(" = ", 1) for line in block.splitlines() if " = " in line)
    header = fields(head.rpartition("\n--\n")[2])
    return header, [fields(b) for b in re.split(r"\n\s*\n", body) if " = " in b]


def bounded(listing: str, depth: int = 1, members: int = 0, unpacked: int = 0) -> str | None:
    """The first limit the archive listed by `7z l -slt` breaks, else None. `depth` is this archive's nesting level
    (1 = a document of the set); `members` and `unpacked` are what earlier archives of the same set already unpacked."""
    if depth > MAX_DEPTH:
        return "depth"
    header, entries = parse_listing(listing)
    files = [e for e in entries if e.get("Folder") != "+"]
    if members + len(files) > MAX_MEMBERS:
        return "members"
    total = 0
    for e in entries:
        path = e.get("Path", "").replace("\\", "/")
        if not path or path.startswith("/") or re.match(r"^[A-Za-z]:", path) or ".." in path.split("/"):
            return "path"
        attrs = e.get("Attributes", "")
        if e.get("Symbolic Link") or e.get("Hard Link") or re.search(r"(^|\s)l[rwx-]{9}", attrs):
            return "link"
        if e.get("Folder") == "+":
            continue
        if not e.get("Size", "").isdigit():
            return "size"
        size = int(e["Size"])
        if size > MAX_ENTRY:
            return "entry"
        total += size
    if unpacked + total > MAX_UNPACKED:
        return "unpacked"
    physical = header.get("Physical Size", "")
    if total > RATIO_FLOOR and (not physical.isdigit() or total > MAX_RATIO * max(int(physical), 1)):
        return "ratio"
    return None


def tool(argv, tmp):
    """Run an external tool under `timeout`, its HOME in this file's tmp dir; a timeout or a non-zero exit is Failed."""
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(tmp), "LANG": "C.UTF-8"}
    try:
        r = subprocess.run(["timeout", "-k", "5", str(TIMEOUT_S), *argv], cwd=tmp, env=env, stdin=subprocess.DEVNULL,
                           capture_output=True, timeout=TIMEOUT_S + 15)
    except subprocess.TimeoutExpired:
        raise Failed("failed:timeout")
    if r.returncode in (124, 137):
        raise Failed("failed:timeout")
    if r.returncode != 0:
        raise Failed(f"failed:{Path(argv[0]).name}")
    return r.stdout.decode("utf-8", errors="replace")


def pdf_pages(path: Path, tmp: Path) -> list[str]:
    out = tmp / "text.txt"
    tool(["pdftotext", "-layout", "-enc", "UTF-8", str(path), str(out)], tmp)
    pages = out.read_text("utf-8", errors="replace").split("\f")
    return pages[:-1] if pages and not pages[-1].strip() else pages  # pdftotext ends every page with a form feed


def office_pages(path: Path, ext: str, tmp: Path) -> list[str]:
    """Office → PDF through LibreOffice with a fresh profile per file (document macros never run headless), then the
    PDF path. The input is linked under a fixed name: the extension starts LibreOffice's type detection, and the
    output name follows the input's."""
    src = tmp / f"document.{ext}"
    src.symlink_to(path.resolve())
    tool(["soffice", "--headless", "--norestore", "--nologo", "--nolockcheck", "--nodefault",
          f"-env:UserInstallation=file://{tmp}/profile", "--convert-to", "pdf", "--outdir", str(tmp / "out"), str(src)],
         tmp)
    pdf = tmp / "out" / "document.pdf"
    if not pdf.exists():
        raise Failed("failed:soffice")
    return pdf_pages(pdf, tmp)


def office_ext(kind: str, data: bytes) -> str:
    """The extension LibreOffice's type detection starts from."""
    if kind in ("rtf", "ole"):
        return "rtf" if kind == "rtf" else "xls" if XLS_STREAM in data else "doc"
    z = zipfile.ZipFile(io.BytesIO(data))
    names = z.namelist()
    if "mimetype" in names:  # ODF
        mime = z.read("mimetype")
        return "ods" if b"spreadsheet" in mime else "odp" if b"presentation" in mime else "odt"
    return "xlsx" if any(n.startswith("xl/") for n in names) else "pptx" if any(n.startswith("ppt/") for n in names) else "docx"


class Set:
    """One document set being converted: its archive budget (`bounded`'s members and unpacked), files.json rows and
    pages."""

    def __init__(self):
        self.members, self.unpacked = 0, 0
        self.files, self.pages = {}, []

    def convert(self, label: str, path: Path, depth: int = 1):
        t0, kind, status, pages = time.monotonic(), "unknown", "ok", []
        tmp = Path(tempfile.mkdtemp(prefix="convert-"))
        try:
            data = path.read_bytes()
            kind = sniff(data)
            if kind == "xml":
                try:
                    payload = xades_payload(data)
                except ValueError:
                    kind, pages = "text", [_text(data) or ""]
                else:
                    if payload is None:
                        kind, status = "signature", "signature"
                    elif depth > MAX_DEPTH:
                        status = "limit:depth"
                    else:  # the signed document, under the signature's name
                        del data
                        (tmp / "payload").write_bytes(payload)
                        del payload
                        return self.convert(label, tmp / "payload", depth + 1)
            elif kind == "cms":
                kind, status = "signature", "signature"
            elif kind == "pdf":
                pages = pdf_pages(path, tmp)
            elif kind in ("office", "ole", "rtf"):
                ext = office_ext(kind, data)
                del data
                pages, kind = office_pages(path, ext, tmp), "office"
            elif kind == "archive":
                del data
                self.archive(label, path, depth, tmp)
            elif kind == "text":
                pages = [_text(data)]
            else:
                status = "unknown"
        except Failed as e:
            status, pages = e.status, []
        except Exception as e:  # a parser's surprise on hostile input fails this file only
            status, pages = f"failed:{type(e).__name__}", []
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
        self.files[label] = {"kind": kind, "status": status, "pages": len(pages),
                             "no_text_pages": sum(len("".join(p.split())) < MIN_CHARS for p in pages),
                             "seconds": round(time.monotonic() - t0, 2)}
        self.pages += [{"file": label, "page": n, "text": p} for n, p in enumerate(pages, 1)]

    def archive(self, label: str, path: Path, depth: int, tmp: Path):
        """List, bound, then unpack with 7z; every regular file unpacked is a document of the set, named
        `<label>/<path in the archive>`."""
        listing = tool(["7z", "l", "-slt", "-p", str(path)], tmp)  # -p: an empty password, never a prompt
        limit = bounded(listing, depth, self.members, self.unpacked)
        if limit:
            raise Failed(f"limit:{limit}")
        files = [e for e in parse_listing(listing)[1] if e.get("Folder") != "+"]
        self.members += len(files)
        self.unpacked += sum(int(e["Size"]) for e in files)
        out = tmp / "x"
        tool(["7z", "x", "-y", "-bd", "-p", f"-o{out}", str(path)], tmp)
        for member in sorted(p for p in out.rglob("*") if p.is_file() and not p.is_symlink()):
            self.convert(f"{label}/{PurePosixPath(*member.relative_to(out).parts)}", member, depth + 1)
            member.unlink()  # the tmpfs holds what is left of one archive, not every copy of it


def convert_set(set_dir: Path) -> dict:
    """Convert `set_dir/in/*` into `files.json` and `pages.jsonl.gz` (the done mark, renamed last), then delete `in/`.
    Returns the files.json rows."""
    s = Set()
    for path in sorted((set_dir / "in").iterdir()):
        if path.is_file() and not path.is_symlink():
            s.convert(path.name, path)
    tmp = set_dir / "files.json.tmp"
    tmp.write_text(json.dumps(s.files, ensure_ascii=False, indent=1))
    tmp.replace(set_dir / "files.json")
    tmp = set_dir / "pages.jsonl.gz.tmp"
    with gzip.open(tmp, "wt", encoding="utf-8") as f:
        for p in s.pages:
            f.write(json.dumps(p, ensure_ascii=False) + "\n")
    tmp.replace(set_dir / "pages.jsonl.gz")
    shutil.rmtree(set_dir / "in")
    return s.files


def run(root: Path = ROOT) -> dict:
    """Convert every pending set under `root`; counts per `kind:status`, sets converted and sets failed, also printed
    as one JSON line."""
    counts = {"sets": 0, "sets_failed": 0}
    for in_dir in sorted(root.glob("*/*/in")):
        set_dir = in_dir.parent
        if (set_dir / "pages.jsonl.gz").exists() or not in_dir.is_dir():
            continue
        try:
            files = convert_set(set_dir)
        except Exception as e:  # e.g. a full disk: in/ stays, the next run retries this set
            counts["sets_failed"] += 1
            print(f"docs-convert: {set_dir.relative_to(root)}: {type(e).__name__}: {e}", file=sys.stderr)
            continue
        counts["sets"] += 1
        for f in files.values():
            key = f"{f['kind']}:{f['status']}"
            counts[key] = counts.get(key, 0) + 1
    print(json.dumps(counts, sort_keys=True))
    return counts
