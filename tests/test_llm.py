"""llm.py against a stub `claude` on PATH that records how it was invoked; success answers are the verbatim real
envelope. Each test name says the regression it catches."""

import json
import os
import re
import sqlite3
import sys
from pathlib import Path

import pytest

from przetargi import llm
from test_architecture import check_r4

ENVELOPE = (Path(__file__).resolve().parents[1] / "fixtures" / "claude" / "envelope.json").read_text()
SCHEMA = {"type": "object", "properties": {"answer": {"type": "integer"}}, "required": ["answer"]}
STUB = """#!{python}
import json, os, sys
d = {dir!r}
with open(os.path.join(d, "calls.jsonl"), "a") as f:
    f.write(json.dumps({{"argv": sys.argv, "stdin": sys.stdin.read(), "cwd": os.getcwd(), "cwd_files": os.listdir()}}) + "\\n")
sys.stdout.write(open(os.path.join(d, "out")).read())
sys.exit(int(open(os.path.join(d, "rc")).read()))
"""


class Claude:
    def __init__(self, d):
        self.d = d

    def respond(self, out=ENVELOPE, rc=0):
        (self.d / "out").write_text(out)
        (self.d / "rc").write_text(str(rc))

    def calls(self):
        p = self.d / "calls.jsonl"
        return [json.loads(line) for line in p.read_text().splitlines()] if p.exists() else []


@pytest.fixture
def claude(tmp_path, monkeypatch):
    (tmp_path / "bin").mkdir()
    exe = tmp_path / "bin" / "claude"
    exe.write_text(STUB.format(python=sys.executable, dir=str(tmp_path)))
    exe.chmod(0o755)
    monkeypatch.setenv("PATH", f"{tmp_path / 'bin'}{os.pathsep}{os.environ['PATH']}")
    stub = Claude(tmp_path)
    stub.respond()
    return stub


@pytest.fixture
def conn():
    return sqlite3.connect(":memory:")


def test_real_envelope_parsed():
    assert llm.parse(ENVELOPE) == {"answer": 4}


def test_invocation_argv_is_cmd_plus_schema_prompt_on_stdin(claude, conn):
    assert llm.Llm(conn, cap=1).ask("Ile to 2+2?", SCHEMA) == {"answer": 4}
    [c] = claude.calls()
    assert Path(c["argv"][0]).name == "claude"
    assert c["argv"][1:] == llm.CMD[1:] + ["--json-schema", json.dumps(SCHEMA, sort_keys=True)]
    assert check_r4(["claude"] + c["argv"][1:]) == []  # R4 on what actually ran
    assert c["stdin"] == "Ile to 2+2?"
    assert c["cwd_files"] == [] and Path(c["cwd"]).resolve() != Path.cwd().resolve()


def test_cap_raises_after_n_real_calls(claude, conn):
    m = llm.Llm(conn, cap=2)
    m.ask("a", SCHEMA)
    m.ask("b", SCHEMA)
    with pytest.raises(llm.CapReached):
        m.ask("c", SCHEMA)
    assert m.ask("a", SCHEMA) == {"answer": 4}  # cache hits are not counted against the cap
    assert len(claude.calls()) == 2 and (m.calls, m.cache_hits) == (2, 1)


def test_cache_hit_makes_no_call_on_rerun(claude, conn):
    llm.Llm(conn, cap=1).ask("a", SCHEMA)
    rerun = llm.Llm(conn, cap=1)
    assert rerun.ask("a", SCHEMA) == {"answer": 4}
    assert len(claude.calls()) == 1 and (rerun.calls, rerun.cache_hits) == (0, 1)


@pytest.mark.parametrize("out, rc", [
    (ENVELOPE, 1),
    (ENVELOPE.replace('"is_error":false', '"is_error":true'), 0),
    (ENVELOPE.replace('"structured_output":{"answer":4},', ""), 0),
    ("not json", 0),
    (ENVELOPE.replace('"subtype":"success"', '"subtype":"error_max_turns"'), 0),  # is_error false, not a success
], ids=["nonzero_exit", "is_error", "no_structured_output", "not_json", "subtype_not_success"])
def test_failed_call_is_llm_error_and_not_cached(claude, conn, out, rc):
    claude.respond(out, rc)
    m = llm.Llm(conn, cap=5)
    with pytest.raises(llm.LlmError):
        m.ask("a", SCHEMA)
    claude.respond()
    assert m.ask("a", SCHEMA) == {"answer": 4} and len(claude.calls()) == 2 and m.errors == 1


def test_missing_claude_is_llm_error(conn, monkeypatch, tmp_path):
    monkeypatch.setenv("PATH", str(tmp_path))
    with pytest.raises(llm.LlmError):
        llm.Llm(conn, cap=1).ask("a", SCHEMA)


def test_breaker_after_3_consecutive_errors_stops_calling(claude, conn):
    claude.respond(rc=1)
    m = llm.Llm(conn, cap=10)
    for p in "abc":
        with pytest.raises(llm.LlmError):
            m.ask(p, SCHEMA)
    claude.respond()
    with pytest.raises(llm.LlmUnavailable):
        m.ask("d", SCHEMA)
    assert len(claude.calls()) == 3


def test_breaker_counts_only_consecutive_errors(claude, conn):
    m = llm.Llm(conn, cap=10)
    for p, rc in zip("abcde", [1, 1, 0, 1, 1]):
        claude.respond(rc=rc)
        if rc:
            with pytest.raises(llm.LlmError):
                m.ask(p, SCHEMA)
        else:
            m.ask(p, SCHEMA)
    claude.respond()
    assert m.ask("f", SCHEMA) == {"answer": 4} and len(claude.calls()) == 6


def test_cache_key_includes_schema(claude, conn):
    m = llm.Llm(conn, cap=5)
    m.ask("a", SCHEMA)
    m.ask("a", {**SCHEMA, "properties": {**SCHEMA["properties"], "why": {"type": "string"}}})
    assert len(claude.calls()) == 2 and m.cache_hits == 0


def test_hung_claude_times_out_as_llm_error(claude, conn, monkeypatch):
    exe = claude.d / "bin" / "claude"
    real = exe.read_text()
    exe.write_text(f"#!{sys.executable}\nimport time\ntime.sleep(30)\n")
    monkeypatch.setattr(llm, "TIMEOUT_S", 0.5)
    m = llm.Llm(conn, cap=5)
    with pytest.raises(llm.LlmError, match="TimeoutExpired"):
        m.ask("a", SCHEMA)
    assert (m.errors, m.streak) == (1, 1)
    exe.write_text(real)
    assert m.ask("a", SCHEMA) == {"answer": 4}  # the run goes on


def test_off_schema_answer_is_error_and_never_cached(claude, conn):
    m = llm.Llm(conn, cap=5)
    with pytest.raises(llm.LlmError, match="schema miss"):
        m.ask("a", {**SCHEMA, "required": ["answer", "why"]})  # the stub answers {"answer": 4}
    assert m.errors == 1 and conn.execute("SELECT count(*) FROM llm_cache").fetchone()[0] == 0


def test_open_breaker_reported_before_cap(claude, conn):
    """Test audit 16: checked after the cap, a dead LLM labelled the remaining cards skipped:cap, not skipped:breaker."""
    claude.respond(rc=1)
    m = llm.Llm(conn, cap=llm.BREAKER)
    for p in "abc":
        with pytest.raises(llm.LlmError):
            m.ask(p, SCHEMA)
    with pytest.raises(llm.LlmUnavailable):
        m.ask("d", SCHEMA)


NESTED = {"type": "object", "required": ["answer", "ref", "tips"], "properties": {
    "answer": {"type": "integer"},
    "ref": {"type": "object", "required": ["value", "quote"], "properties": {"value": {"type": "string"}}},
    "tips": {"type": "array", "items": {"type": "object", "required": ["how"]}}}}
GOOD = {"answer": 4, "ref": {"value": "tak", "quote": ""}, "tips": [{"how": "x"}]}


@pytest.mark.parametrize("bad, path", [
    (GOOD | {"ref": {"value": "tak"}}, "ref.quote"),
    (GOOD | {"tips": [{"how": "x"}, {}]}, "tips.1.how"),
    (GOOD | {"ref": "tak"}, "ref."),
    (GOOD | {"answer": "4"}, "answer."),
    (GOOD | {"answer": True}, "answer."),
], ids=["nested_key", "key_in_array_item", "object_is_string", "int_is_string", "int_is_bool"])
def test_nested_off_schema_answer_is_error_and_never_cached(claude, conn, bad, path):
    """Review fixrounds m8: only top-level keys were checked, so references_fit without `quote` was cached and every later
    run crashed with KeyError in cards.build."""
    claude.respond(json.dumps(json.loads(ENVELOPE) | {"structured_output": bad}))
    with pytest.raises(llm.LlmError, match=f"schema miss.*{re.escape(path)}"):
        llm.Llm(conn, cap=5).ask("a", NESTED)
    assert conn.execute("SELECT count(*) FROM llm_cache").fetchone()[0] == 0


def test_off_schema_row_cached_by_older_code_is_a_miss(claude, conn):
    """Review fixrounds M4 (llm.py `if row and not _missing`): a bad row in llm_cache was replayed on every run."""
    m = llm.Llm(conn, cap=5)
    claude.respond(json.dumps(json.loads(ENVELOPE) | {"structured_output": GOOD}))
    assert m.ask("a", NESTED) == GOOD
    conn.execute("UPDATE llm_cache SET response = ?", (json.dumps(GOOD | {"ref": {"value": "tak"}}),))
    again = llm.Llm(conn, cap=5)
    assert again.ask("a", NESTED) == GOOD and (again.calls, again.cache_hits) == (1, 0)
