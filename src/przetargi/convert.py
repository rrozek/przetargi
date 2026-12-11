"""Tender documents → page text (ADR 0002 § 2.5), run inside the `convert` container (no network, read-only root, tmpfs
/tmp). Every `<root>/<tender_id>/<set_sha>/in/` without a `pages.jsonl.gz` becomes `files.json` and `pages.jsonl.gz`
(one JSON line per page, streamed), then `in/` is deleted. Kind by magic bytes, never by name; archives are bounded on
their listing before anything is unpacked and walked after (`bounded`, D7), with the 7-Zip handler pinned to the magic;
every external tool runs under `timeout`, its output read up to the text cap.

Failure model: a failed file never fails its set (`failed:<why>` / `limit:<which>` in files.json). Each set runs in its
own worker process (`python -m przetargi.convert --set <dir>`), so a document that runs the container out of memory
kills only its worker: the file it was converting (`.converting`) is recorded in `convert.json` as `failed:killed` and
skipped by the next attempt. A set whose worker fails `MAX_ATTEMPTS` times is given up (`convert.json` `failed`, `in/`
kept until the tender is pruned). A set deadline turns the files it did not reach into `limit:deadline`; a run deadline
leaves the remaining sets for the next run."""

import argparse
import base64
import contextlib
import gzip
import io
import json
import os
import re
import select
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[2] / "data/docs"  # repo-anchored, as fetch.ROOT
TIMEOUT_S = 120  # per tool call
SET_S = 30 * 60  # per set: files not started by then are limit:deadline
RUN_S = 90 * 60  # per run: sets not started by then wait for the next run (docs.RUN_S: the daily unit's share)
MAX_ATTEMPTS = 3  # worker deaths per set before it is given up
MAX_MEMBERS = 500  # per set, every archive level counted
# the tmpfs holds what a set unpacks: MAX_UNPACKED + LibreOffice (~360 MB) + both Pythons stay under compose's mem_limit
MAX_UNPACKED = 250 * 2**20  # per set
MAX_ENTRY = 200 * 2**20
MAX_RATIO = 100
RATIO_FLOOR = 2**20  # a tiny archive of text compresses past 100x without being a bomb
MAX_DEPTH = 3  # archive nesting: a zip in a zip in a zip, no deeper
MAX_FILE_TEXT = 20 * 2**20  # UTF-8 bytes of page text per file
MAX_SET_TEXT = 50 * 2**20  # per set
MAX_XML = 64 * 2**20  # an XML signature's size (an enveloped PDF is base64 inside it)
MAX_XML_ELEMENTS = 100_000
MAX_LISTING = 8 * 2**20  # `7z l -slt` output; MAX_MEMBERS entries need a fraction of it
HEAD = 64 * 2**10  # bytes read for sniffing
ARCHIVE_TYPES = {b"PK\x03\x04": "zip", b"7z\xbc\xaf\x27\x1c": "7z", b"Rar!\x1a\x07\x00": "rar",
                 b"Rar!\x1a\x07\x01\x00": "rar5"}
XLS_STREAM = "Book\0".encode("utf-16-le")  # the OLE directory name of Excel's stream ("Workbook", Excel 5 "Book")
MIN_CHARS = 20  # a page with fewer non-space characters has no text layer (OCR deferred)
OOM_FIRST = 1000  # the worker's oom_score_adj: the kernel's first choice, so an OOM kill never takes the run
CURRENT, STATE = ".converting", "convert.json"  # the worker's file in progress; the parent's attempts and skips


class Failed(Exception):
    """`status` is the file's files.json status (`failed:<why>` or `limit:<which>`)."""

    def __init__(self, status):
        super().__init__(status)
        self.status = status


def sniff(data: bytes, whole=None) -> str:
    """The kind of a file from its first bytes (`whole`: the file, for a zip's directory; default `data`): pdf, office,
    archive, ole (doc/xls), rtf, xml, cms, text or unknown."""
    if data.startswith(b"%PDF"):
        return "pdf"
    if data.startswith(b"PK\x03\x04"):
        return "office" if _office_zip(data if whole is None else whole) else "archive"
    if archive_type(data):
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
    return "text" if _text(data, partial=whole is not None) is not None else "unknown"


def archive_type(data: bytes) -> str | None:
    """The 7-Zip handler (`-t`) for an archive's magic bytes; every other handler stays unreachable."""
    return next((t for magic, t in ARCHIVE_TYPES.items() if data.startswith(magic)), None)


def _office_zip(src):
    try:
        names = set(zipfile.ZipFile(io.BytesIO(src) if isinstance(src, bytes) else src).namelist())
    except (zipfile.BadZipFile, ValueError, OSError):
        return False
    return "[Content_Types].xml" in names or "mimetype" in names  # OOXML or ODF


def _text(data, partial=False):
    """The text of a plain-text file (UTF-8, else CP1250 without control bytes), else None. `partial`: `data` is a
    file's head, so a UTF-8 sequence cut at its end still counts as UTF-8."""
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError as e:
        if partial and e.reason == "unexpected end of data":
            return data[:e.start].decode("utf-8", errors="replace")
    if re.search(rb"[\x00-\x08\x0b\x0e-\x1f]", data):
        return None
    return data.decode("cp1250", errors="replace")


def _label(name: str) -> str:
    """A name as files.json, logs and the extraction prompt see it: no control characters."""
    return re.sub(r"[\x00-\x1f\x7f-\x9f]", "", name)


class _Counted(ET.TreeBuilder):
    def __init__(self):
        super().__init__()
        self.n = 0

    def start(self, tag, attrs):
        self.n += 1
        if self.n > MAX_XML_ELEMENTS:
            raise ValueError("too many elements")
        return super().start(tag, attrs)


def xades_payload(src) -> bytes | None:
    """The document inside an enveloping XML signature (base64 text of a ds:Object), None for an XML signature without
    one (detached), raises ValueError when it is not an XML signature at all. `src`: bytes or a path."""
    parser = ET.XMLParser(target=_Counted())  # expat: no external entities, its amplification limit stops entity bombs
    try:
        with open(src, "rb") if isinstance(src, Path) else io.BytesIO(src) as f:
            while chunk := f.read(2**20):
                parser.feed(chunk)
        root = parser.close()
    except ET.ParseError as e:
        raise ValueError("not xml") from e
    local = lambda el: el.tag.rsplit("}", 1)[-1]
    if not any(local(el) == "Signature" for el in root.iter()):
        raise ValueError("no signature")
    for el in root.iter():
        text = re.sub(r"\s+", "", el.text or "")
        if local(el) == "Object" and text:
            try:
                return base64.b64decode(text, validate=True)
            except ValueError:
                continue
    return None


def parse_listing(listing: str):
    """`7z l -slt` output → (archive header fields, [entry fields]), each a dict of `key = value` lines. The header can
    be forged through the archive comment: `bounded` reads nothing from it."""
    head, _, body = listing.partition("\n----------\n")
    fields = lambda block: dict(line.split(" = ", 1) for line in block.splitlines() if " = " in line)
    header = fields(head.rpartition("\n--\n")[2])
    return header, [fields(b) for b in re.split(r"\n\s*\n", body) if " = " in b]


def bounded(listing: str, physical: int, depth: int = 1, members: int = 0, unpacked: int = 0) -> str | None:
    """The first limit the archive listed by `7z l -slt` breaks, else None. `physical` is the archive file's size from
    stat (never the listing's), `depth` its nesting level (1 = a document of the set); `members` and `unpacked` are what
    earlier archives of the same set already unpacked."""
    if depth > MAX_DEPTH:
        return "depth"
    _, entries = parse_listing(listing)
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
    if total > RATIO_FLOOR and total > MAX_RATIO * max(physical, 1):
        return "ratio"
    return None


def tool(argv, tmp, limit=MAX_FILE_TEXT, over="limit:text") -> bytes:
    """Run an external tool under `timeout` in its own process group, its HOME in this file's tmp dir; returns stdout,
    read up to `limit` bytes (more is Failed(`over`)). A timeout, a kill (an OOM kill too) or a non-zero exit is
    Failed."""
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(tmp), "LANG": "C.UTF-8"}
    t0, out, status = time.monotonic(), bytearray(), None
    p = subprocess.Popen(["timeout", "-k", "5", str(TIMEOUT_S), *argv], cwd=tmp, env=env, stdin=subprocess.DEVNULL,
                         stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
    try:
        fd = p.stdout.fileno()
        while True:
            left = t0 + TIMEOUT_S + 15 - time.monotonic()
            if left <= 0 or not select.select([fd], [], [], left)[0]:
                status = "failed:timeout"  # e.g. a grandchild outside timeout's reach holds the pipe
                break
            chunk = os.read(fd, 2**16)
            if not chunk:
                break
            out += chunk
            if len(out) > limit:
                status = over
                break
    finally:
        if status:
            _kill(p)
        p.stdout.close()
        try:
            rc = p.wait(timeout=max(1.0, t0 + TIMEOUT_S + 15 - time.monotonic()))
        except subprocess.TimeoutExpired:
            _kill(p)
            rc, status = p.wait(), status or "failed:timeout"
    if status:
        raise Failed(status)
    if rc == 124 or (rc == 137 and time.monotonic() - t0 >= TIMEOUT_S):
        raise Failed("failed:timeout")
    if rc == 137 or rc < 0:
        raise Failed("failed:killed")
    if rc != 0:
        raise Failed(f"failed:{Path(argv[0]).name}")
    return bytes(out)


def _kill(p):
    with contextlib.suppress(ProcessLookupError):
        os.killpg(p.pid, signal.SIGKILL)


def pdf_pages(path: Path, tmp: Path, limit: int) -> list[str]:
    text = tool(["pdftotext", "-layout", "-enc", "UTF-8", str(path), "-"], tmp, limit).decode("utf-8", errors="replace")
    pages = text.split("\f")
    return pages[:-1] if pages and not pages[-1].strip() else pages  # pdftotext ends every page with a form feed


def office_pages(path: Path, ext: str, tmp: Path, limit: int) -> list[str]:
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
    return pdf_pages(pdf, tmp, limit)


def office_ext(kind: str, path: Path) -> str:
    """The extension LibreOffice's type detection starts from."""
    if kind in ("rtf", "ole"):
        return "rtf" if kind == "rtf" else "xls" if _contains(path, XLS_STREAM) else "doc"
    z = zipfile.ZipFile(path)
    names = z.namelist()
    if "mimetype" in names:  # ODF
        mime = z.read("mimetype")[:200]
        return "ods" if b"spreadsheet" in mime else "odp" if b"presentation" in mime else "odt"
    return "xlsx" if any(n.startswith("xl/") for n in names) else "pptx" if any(n.startswith("ppt/") for n in names) else "docx"


def _contains(path: Path, needle: bytes) -> bool:
    with open(path, "rb") as f:
        tail = b""
        while chunk := f.read(2**20):
            if needle in tail + chunk:
                return True
            tail = chunk[-len(needle):]
    return False


def _read_text(path: Path, limit: int) -> list[str]:
    with open(path, "rb") as f:
        data = f.read(limit + 1)
    if len(data) > limit:
        raise Failed("limit:text")
    text = _text(data)
    if text is None:
        raise Failed("unknown")
    return [text]


class Set:
    """One document set being converted: its archive budget (`bounded`'s members and unpacked), text budget,
    files.json rows, and the gzip stream its pages go to as each file finishes."""

    def __init__(self, out):
        self.members, self.unpacked, self.text = 0, 0, 0
        self.files, self.out = {}, out

    def convert(self, label: str, path: Path, depth: int = 1):
        t0, kind, status, pages = time.monotonic(), "unknown", "ok", []
        limit = min(MAX_FILE_TEXT, MAX_SET_TEXT - self.text)
        tmp = Path(tempfile.mkdtemp(prefix="convert-"))
        try:
            with open(path, "rb") as f:
                head = f.read(HEAD)
            kind = sniff(head, path)
            if kind == "xml":
                try:
                    if path.stat().st_size > MAX_XML:
                        raise ValueError("too large for a signature")
                    payload = xades_payload(path)
                except ValueError:
                    kind, pages = "text", _read_text(path, limit)
                else:
                    if payload is None:
                        kind, status = "signature", "signature"
                    elif depth > MAX_DEPTH:
                        status = "limit:depth"
                    else:  # the signed document, under the signature's name
                        (tmp / "payload").write_bytes(payload)
                        del payload
                        return self.convert(label, tmp / "payload", depth + 1)
            elif kind == "cms":
                kind, status = "signature", "signature"
            elif kind == "pdf":
                pages = pdf_pages(path, tmp, limit)
            elif kind in ("office", "ole", "rtf"):
                pages, kind = office_pages(path, office_ext(kind, path), tmp, limit), "office"
            elif kind == "archive":
                self.archive(label, path, archive_type(head), depth, tmp)
            elif kind == "text":
                pages = _read_text(path, limit)
            else:
                status = "unknown"
            if sum(len(p.encode("utf-8")) for p in pages) > limit:  # a text file decoded from CP1250 grows
                raise Failed("limit:text")
        except Failed as e:
            status, pages = e.status, []
        except Exception as e:  # a parser's surprise on hostile input fails this file only
            status, pages = f"failed:{type(e).__name__}", []
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
        self.files[label] = {"kind": kind, "status": status, "pages": len(pages),
                             "no_text_pages": sum(len("".join(p.split())) < MIN_CHARS for p in pages),
                             "seconds": round(time.monotonic() - t0, 2)}
        for n, p in enumerate(pages, 1):
            line = (json.dumps({"file": label, "page": n, "text": p}, ensure_ascii=False) + "\n").encode("utf-8")
            self.out.write(line)
            self.text += len(p.encode("utf-8"))

    def archive(self, label: str, path: Path, atype: str, depth: int, tmp: Path):
        """List, bound, then unpack with 7z (handler pinned to the magic, links never created); every regular file
        unpacked is a document of the set, named `<label>/<path in the archive>`."""
        t, nopass = f"-t{atype}", "-p"  # -p: an empty password, never a prompt
        listing = tool(["7z", "l", "-slt", t, nopass, str(path)], tmp, MAX_LISTING, "limit:members").decode(
            "utf-8", errors="replace")
        limit = bounded(listing, path.stat().st_size, depth, self.members, self.unpacked)
        if limit:
            raise Failed(f"limit:{limit}")
        files = [e for e in parse_listing(listing)[1] if e.get("Folder") != "+"]
        self.members += len(files)
        self.unpacked += sum(int(e["Size"]) for e in files)
        out = tmp / "x"
        tool(["7z", "x", "-y", "-bd", "-snl-", t, nopass, f"-o{out}", str(path)], tmp)
        members = []
        for dirpath, dirs, names in os.walk(out):  # the guarantee D7 states: nothing but directories and regular files
            for name in dirs + names:
                p = Path(dirpath) / name
                mode = os.lstat(p).st_mode
                if not (stat.S_ISDIR(mode) or stat.S_ISREG(mode)):
                    raise Failed("limit:link")
                if stat.S_ISREG(mode):
                    members.append(p)
        for member in sorted(members):
            self.convert(_label(f"{label}/{PurePosixPath(*member.relative_to(out).parts)}"), member, depth + 1)
            member.unlink()  # the tmpfs holds what is left of one archive, not every copy of it


def _durable(f):
    f.flush()
    os.fsync(f.fileno())


def _fsync_dir(d: Path):
    fd = os.open(d, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def convert_set(set_dir: Path, skip=None, deadline=None) -> dict:
    """The worker: convert `set_dir/in/*` into `files.json` and `pages.jsonl.gz` (the done mark, renamed last, both
    fsynced), then delete `in/`. `skip`: label → status of files an earlier attempt died on. Returns the rows."""
    skip, deadline = skip or {}, deadline or time.monotonic() + SET_S
    tmp = set_dir / "pages.jsonl.gz.tmp"
    with open(tmp, "wb") as raw:
        with gzip.GzipFile(fileobj=raw, mode="wb") as out:
            s = Set(out)
            for path in sorted((set_dir / "in").iterdir()):
                if not path.is_file() or path.is_symlink():
                    continue
                label = _label(path.name)
                if label in skip or time.monotonic() > deadline:
                    s.files[label] = {"kind": "unknown", "status": skip.get(label, "limit:deadline"), "pages": 0,
                                      "no_text_pages": 0, "seconds": 0}
                    continue
                (set_dir / CURRENT).write_text(label)
                s.convert(label, path)
        _durable(raw)
    with open(set_dir / "files.json.tmp", "w") as f:
        f.write(json.dumps(s.files, ensure_ascii=False, indent=1))
        _durable(f)
    (set_dir / "files.json.tmp").replace(set_dir / "files.json")
    tmp.replace(set_dir / "pages.jsonl.gz")
    _fsync_dir(set_dir)
    shutil.rmtree(set_dir / "in")
    (set_dir / CURRENT).unlink(missing_ok=True)
    return s.files


def _state(set_dir: Path) -> dict:
    with contextlib.suppress(FileNotFoundError, ValueError):
        return json.loads((set_dir / STATE).read_text())
    return {}


def _save_state(set_dir: Path, state: dict):
    with open(set_dir / f"{STATE}.tmp", "w") as f:
        f.write(json.dumps(state, ensure_ascii=False))
        _durable(f)
    (set_dir / f"{STATE}.tmp").replace(set_dir / STATE)


def isolated(set_dir: Path, worker: list[str], run_end: float) -> dict | None:
    """Convert one set in worker processes: a worker killed (OOM) or past its deadline while on a file gets that file
    recorded as failed and the set retried without it; any other worker failure waits for the next run. Returns the
    files.json rows, None when the set is not done (given up after MAX_ATTEMPTS)."""
    state = _state(set_dir)
    while not state.get("failed"):
        state["attempts"] = state.get("attempts", 0) + 1
        _save_state(set_dir, state)
        (set_dir / CURRENT).unlink(missing_ok=True)
        budget = max(1.0, min(SET_S, run_end - time.monotonic()))
        p = subprocess.Popen([*worker, "--set", str(set_dir), "--deadline", str(budget)], stdin=subprocess.DEVNULL,
                             start_new_session=True)
        try:
            rc = p.wait(timeout=budget + TIMEOUT_S + 60)
        except subprocess.TimeoutExpired:
            _kill(p)
            p.wait()
            rc = None
        if rc == 0:
            (set_dir / STATE).unlink(missing_ok=True)
            return json.loads((set_dir / "files.json").read_text())
        why = "failed:deadline" if rc is None else "failed:killed" if rc in (-signal.SIGKILL, 137) else "failed:crash"
        current = (set_dir / CURRENT).read_text() if (set_dir / CURRENT).exists() else None
        print(f"docs-convert: {set_dir.parent.name}/{set_dir.name}: worker {why} (exit {rc}) on {current!r}", file=sys.stderr, flush=True)
        if state["attempts"] >= MAX_ATTEMPTS:
            state["failed"] = why
        elif why != "failed:crash" and current:
            state.setdefault("skip", {})[current] = why
            _save_state(set_dir, state)
            continue
        _save_state(set_dir, state)
        return None
    return None


def run(root: Path = ROOT, worker: list[str] | None = None, run_s: float = RUN_S) -> dict:
    """Convert every pending set under `root`, each in its own worker process; counts per `kind:status`, sets
    converted, failed (this run), given up (earlier) and deferred (past the run deadline), also printed as one JSON
    line."""
    worker = worker or [sys.executable, "-m", "przetargi.convert"]
    end = time.monotonic() + run_s
    counts = {"sets": 0, "sets_failed": 0}
    for in_dir in sorted(root.glob("*/*/in")):
        set_dir = in_dir.parent
        if set_dir.name.startswith(".") or (set_dir / "pages.jsonl.gz").exists() or not in_dir.is_dir():
            continue  # .tmp-<pid>: a download in progress (docs._download)
        if _state(set_dir).get("failed"):
            counts["sets_given_up"] = counts.get("sets_given_up", 0) + 1
            continue
        if time.monotonic() >= end:
            counts["sets_deferred"] = counts.get("sets_deferred", 0) + 1
            continue
        files = isolated(set_dir, worker, end)
        if files is None:
            counts["sets_failed"] += 1
            continue
        counts["sets"] += 1
        for f in files.values():
            key = f"{f['kind']}:{f['status']}"
            counts[key] = counts.get(key, 0) + 1
    print(json.dumps(counts, sort_keys=True), flush=True)
    return counts


def main(argv=None):
    """The worker entry: `python -m przetargi.convert --set <dir> [--deadline <s>]`."""
    a = argparse.ArgumentParser(prog="przetargi.convert")
    a.add_argument("--set", type=Path, required=True)
    a.add_argument("--deadline", type=float, default=SET_S)
    args = a.parse_args(argv)
    with contextlib.suppress(OSError):  # under memory pressure the kernel kills this worker, never the run
        Path("/proc/self/oom_score_adj").write_text(str(OOM_FIRST))
    convert_set(args.set, _state(args.set).get("skip"), time.monotonic() + args.deadline)


if __name__ == "__main__":
    main()
