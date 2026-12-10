"""Architectural rules R2, R3, R6 of docs/architecture.md. Each checker returns a list of violations; each has a self-test on a
planted violation so a vacuous checker fails. Rules on modules that do not exist yet pass vacuously."""

import ast
import importlib
import re
from pathlib import Path


SRC = Path(__file__).resolve().parents[1] / "src" / "przetargi"
BZP_URL = "https://ezamowienia.gov.pl/mo-board/api/v1/notice"  # R2; fetch.URL must equal it


def sources():
    """Every .py under src/przetargi, keyed by module name ("fetch", "sub/x")."""
    return {p.relative_to(SRC).with_suffix("").as_posix(): p.read_text() for p in sorted(SRC.rglob("*.py"))}


def literals(src):
    return [n.value for n in ast.walk(ast.parse(src)) if isinstance(n, ast.Constant) and isinstance(n.value, str)]


# R2 — the only URL literal is the BZP endpoint
def check_r2(srcs):
    return [f"{name}: {s!r}" for name, src in srcs.items() for s in literals(src)
            if s.startswith(("http://", "https://")) and s != BZP_URL]


# R3 — curl argv is GET-only to the BZP endpoint
WRITE_SHORT = set("XdFTK")  # -K/--config reads more options from a file
WRITE_LONG = {"--request", "--data", "--data-raw", "--data-binary", "--data-urlencode", "--data-ascii", "--json", "--form",
              "--upload-file", "--config"}


def check_r3(argv, url):
    # curl joins short flags and values (-XPOST, -sd@f), so any write letter in a single-dash token counts
    out = [f"write flag {a}" for a in argv
           if a.split("=")[0] in WRITE_LONG or (a[:1] == "-" and a[1:2] != "-" and WRITE_SHORT & set(a[1:]))]
    if argv[1:2] != ["-q"]:  # curl reads ~/.curlrc unless -q is the very first argument
        out.append("argv[1] is not -q")
    urls = [a for a in argv if a.startswith(("http://", "https://"))]
    if len(urls) != 1 or not urls[0].startswith(url + "?"):
        out.append(f"url args {urls} not exactly one starting with {url}?")
    return out


# R6 — no CPV-like literal in code
CPV_RE = re.compile(r"^\d{2,8}(-\d)?$")


def check_r6(srcs):
    return [f"{name}: {s!r}" for name, src in srcs.items() for s in literals(src) if CPV_RE.match(s)]


def module(name):
    return importlib.import_module(f"przetargi.{name}")


def test_r2_only_bzp_url_literal():
    assert check_r2(sources()) == []


def test_r2_fetch_url_is_bzp_endpoint():
    assert module("fetch").URL == BZP_URL


def test_r3_curl_argv_get_only():
    fetch = module("fetch")
    assert check_r3(fetch.curl_argv({"NoticeType": "ContractNotice", "PageSize": 2}), fetch.URL) == []


def test_r6_no_cpv_literals():
    assert check_r6(sources()) == []


# Self-tests: every checker reports a planted violation.

def test_r2_catches_planted():
    assert check_r2({"cards": 'X = "https://api.example.com/x"'})
    assert check_r2({"fetch": f'URL = "{BZP_URL}"'}) == []


def test_r3_catches_planted():
    ok = ["curl", "-q", "-sS", BZP_URL + "?NoticeType=ContractNotice"]
    assert check_r3(ok, BZP_URL) == []
    assert check_r3(ok + ["-X", "POST"], BZP_URL)
    assert check_r3(ok + ["--data=x"], BZP_URL)
    assert check_r3(ok + ["-XPOST"], BZP_URL)
    assert check_r3(ok + ["-dfoo"], BZP_URL)
    assert check_r3(ok + ["-sd@body"], BZP_URL)
    assert check_r3(ok + ["--json", "{}"], BZP_URL)
    assert check_r3(ok + ["--data-urlencode", "a=b"], BZP_URL)
    assert check_r3(ok + ["--data-ascii", "a"], BZP_URL)
    assert check_r3(ok + ["-K", "cfg"], BZP_URL)
    assert check_r3(ok + ["--config=cfg"], BZP_URL)
    assert check_r3(["curl", "-sS", "-q", BZP_URL + "?a"], BZP_URL)  # -q not first: ~/.curlrc still read
    assert check_r3(["curl", "-q", "https://evil.example/?a"], BZP_URL)
    assert check_r3(["curl", BZP_URL], BZP_URL)  # no query string


def test_sources_reaches_subpackages(tmp_path, monkeypatch):
    (tmp_path / "sub").mkdir()
    (tmp_path / "sub" / "x.py").write_text('U = "https://evil.example/x"')
    monkeypatch.setitem(globals(), "SRC", tmp_path)
    assert check_r2(sources())


def test_r6_catches_planted():
    assert check_r6({"profile": 'P = "72"'})
    assert check_r6({"cards": 'C = "72000000-5"'})
    assert check_r6({"cards": 'C = "abc72"'}) == []
