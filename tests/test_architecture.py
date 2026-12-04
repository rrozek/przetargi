"""Architectural rules R1–R6 of docs/architecture.md. Each checker returns a list of violations; each has a self-test on a
planted violation so a vacuous checker fails. Rules on modules that do not exist yet pass vacuously."""

import ast
import importlib
import re
from pathlib import Path


SRC = Path(__file__).resolve().parents[1] / "src" / "przetargi"
BZP_URL = "https://ezamowienia.gov.pl/mo-board/api/v1/notice"  # R2; fetch.URL must equal it


def sources():
    """Every .py under src/przetargi, keyed by module name ("fetch", "sub/x") so R5 still maps top-level names."""
    return {p.relative_to(SRC).with_suffix("").as_posix(): p.read_text() for p in sorted(SRC.rglob("*.py"))}


def imports(src):
    """Dotted names of every non-przetargi import, plus przetargi modules imported (absolute or relative)."""
    ext, own = set(), set()
    for node in ast.walk(ast.parse(src)):
        if isinstance(node, ast.Import):
            for a in node.names:
                ext.add(a.name)
                if a.name.startswith("przetargi."):
                    own.add(a.name.split(".")[1])
        elif isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            if node.level == 0 and mod != "przetargi" and not mod.startswith("przetargi."):
                ext.add(mod)
                ext.update(f"{mod}.{a.name}" for a in node.names)  # catches `from urllib import request`
                continue
            parts = mod.split(".") if mod else []
            if node.level == 0:
                parts = parts[1:]
            if parts:
                own.add(parts[0])
            else:  # from przetargi import x / from . import x
                own.update(a.name for a in node.names)
    return ext, own


def literals(src):
    return [n.value for n in ast.walk(ast.parse(src)) if isinstance(n, ast.Constant) and isinstance(n.value, str)]


# R1 — no network/mail libraries; subprocess only in fetch and llm
BANNED = {"smtplib", "socket", "http.client", "urllib.request", "requests", "httpx", "boto3", "webbrowser", "ftplib"}
SUBPROCESS_OK = {"fetch", "llm"}
SHELL_RE = re.compile(r"^(os\.(system|popen|exec\w*|spawn\w*|posix_spawn\w*)|asyncio\.create_subprocess_\w+)$")


def attrs(src):
    """`a.b` for every attribute access on a bare name (os.system, asyncio.create_subprocess_exec)."""
    return {f"{n.value.id}.{n.attr}" for n in ast.walk(ast.parse(src))
            if isinstance(n, ast.Attribute) and isinstance(n.value, ast.Name)}


def check_r1(srcs):
    out = []
    for name, src in srcs.items():
        ext, _ = imports(src)
        for mod in ext:
            if any(mod == b or mod.startswith(b + ".") for b in BANNED):
                out.append(f"{name}: imports {mod}")
        if any(m.split(".")[0] == "subprocess" for m in ext) and name not in SUBPROCESS_OK:
            out.append(f"{name}: imports subprocess")
        if name not in SUBPROCESS_OK:  # other ways to shell out; ext covers `from os import system`
            out += [f"{name}: uses {m}" for m in sorted(ext | attrs(src)) if SHELL_RE.match(m)]
    return out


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


# R4 — claude --dangerously-skip-permissions -p with tools, MCP and the person's global
# config (--safe-mode) disabled, never --bare. `--tools ""` exactly once is the guard: with no tools the skip flag is inert.
CMD_FLAGS = ["--dangerously-skip-permissions", "-p", "--strict-mcp-config", "--no-session-persistence",
             "--disable-slash-commands", "--safe-mode"]
CMD_PAIRS = [("--output-format", "json"), ("--tools", ""), ("--mcp-config", '{"mcpServers":{}}')]
CMD_BANNED = {"--bare", "--allowedTools", "--allowed-tools", "--permission-mode",
              "--add-dir"}


def check_r4(cmd):
    out = [f"missing {f}" for f in CMD_FLAGS if f not in cmd]
    pairs = set(zip(cmd, cmd[1:]))
    out += [f"missing {k} {v!r}" for k, v in CMD_PAIRS if (k, v) not in pairs]
    out += [f"{k} given {n} times" for k, _ in CMD_PAIRS if (n := sum(a.split("=")[0] == k for a in cmd)) != 1]
    out += [f"{a} forbidden" for a in cmd if a.split("=")[0] in CMD_BANNED]
    return out


# R5 — import graph
ALLOWED = {"fetch": set(), "bzp": set(), "profile": set(), "llm": set(), "db": {"bzp", "profile"},
           "report": {"db", "profile"}, "cards": {"db", "profile", "report", "llm"}}
GZIP_OK = {"fetch", "db"}


def check_r5(srcs):
    out = []
    for name, src in srcs.items():
        ext, own = imports(src)
        own.discard(name)
        if name in ALLOWED and own - ALLOWED[name]:
            out.append(f"{name}: imports {sorted(own - ALLOWED[name])}")
        if "fetch" in own and name != "cli":
            out.append(f"{name}: imports fetch")
        if "gzip" in ext and name not in GZIP_OK:
            out.append(f"{name}: imports gzip")
    return out


# R6 — no CPV-like literal in code
CPV_RE = re.compile(r"^\d{2,8}(-\d)?$")


def check_r6(srcs):
    return [f"{name}: {s!r}" for name, src in srcs.items() for s in literals(src) if CPV_RE.match(s)]


def module(name):
    return importlib.import_module(f"przetargi.{name}")


def test_r1_no_network_libs_subprocess_only_fetch_llm():
    assert check_r1(sources()) == []


def test_r2_only_bzp_url_literal():
    assert check_r2(sources()) == []


def test_r2_fetch_url_is_bzp_endpoint():
    assert module("fetch").URL == BZP_URL


def test_r3_curl_argv_get_only():
    fetch = module("fetch")
    assert check_r3(fetch.curl_argv({"NoticeType": "ContractNotice", "PageSize": 2}), fetch.URL) == []


def test_r4_llm_cmd_disables_tools():
    assert check_r4(module("llm").CMD) == []


def test_r5_import_graph():
    assert check_r5(sources()) == []


def test_r6_no_cpv_literals():
    assert check_r6(sources()) == []


# Self-tests: every checker reports a planted violation.

def test_r1_catches_planted():
    assert check_r1({"bzp": "import subprocess"})
    assert check_r1({"llm": "import socket"})
    assert check_r1({"db": "from urllib.request import urlopen"})
    assert check_r1({"db": "from urllib import request"})
    assert check_r1({"db": "from http import client"})
    assert check_r1({"cards": "import requests.adapters"})
    assert check_r1({"llm": "import subprocess"}) == []
    assert check_r1({"report": "import os\nos.system('curl -X POST x')"})
    assert check_r1({"report": "import os\nos.popen('x')"})
    assert check_r1({"report": "import os\nos.execvp('curl', [])"})
    assert check_r1({"report": "import os\nos.spawnlp(0, 'curl')"})
    assert check_r1({"report": "from os import system"})
    assert check_r1({"report": "import asyncio\nasyncio.create_subprocess_exec('curl')"})
    assert check_r1({"report": "import os\nos.path.join('a')"}) == []
    assert check_r1({"fetch": "import os\nos.system('x')"}) == []


def test_r2_catches_planted():
    assert check_r2({"llm": 'X = "https://api.example.com/x"'})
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


def test_r4_catches_planted():
    ok = ["claude", "--dangerously-skip-permissions", "-p", "--output-format", "json", "--model", "sonnet", "--tools", "", "--strict-mcp-config",
          "--mcp-config", '{"mcpServers":{}}', "--no-session-persistence", "--disable-slash-commands", "--safe-mode"]
    assert check_r4(ok) == []
    assert check_r4([a for a in ok if a != "--safe-mode"])
    assert check_r4(ok + ["--bare"])
    assert check_r4([a for a in ok if a != "--strict-mcp-config"])
    assert check_r4([a if a != "" else "Bash" for a in ok])
    assert check_r4(ok + ["--tools", "Bash"])
    assert check_r4(ok + ["--mcp-config", "srv.json"])
    assert check_r4(ok + ["--output-format=text"])
    for flag in ["--allowedTools", "--allowed-tools", "--permission-mode", "--add-dir"]:
        assert check_r4(ok + [flag, "x"]), flag


def test_sources_reaches_subpackages(tmp_path, monkeypatch):
    (tmp_path / "sub").mkdir()
    (tmp_path / "sub" / "x.py").write_text('U = "https://evil.example/x"')
    monkeypatch.setitem(globals(), "SRC", tmp_path)
    assert check_r2(sources())


def test_r5_catches_planted():
    assert check_r5({"bzp": "from przetargi import db"})
    assert check_r5({"report": "from . import llm"})
    assert check_r5({"db": "from .cards import x"})
    assert check_r5({"cards": "import przetargi.fetch"})
    assert check_r5({"report": "import gzip"})
    assert check_r5({"cards": "from . import db, report, llm, profile"}) == []
    assert check_r5({"cli": "from przetargi import fetch, cards"}) == []


def test_r6_catches_planted():
    assert check_r6({"profile": 'P = "72"'})
    assert check_r6({"cards": 'C = "72000000-5"'})
    assert check_r6({"cards": 'C = "abc72"'}) == []
