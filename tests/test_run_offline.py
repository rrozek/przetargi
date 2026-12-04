"""`przetargi run --offline` end to end: fixture raw tree → ingest → report → cards in one out/<run_id>/, stub claude.
Each test name says the regression it catches."""

import functools
import json

from przetargi import cli, db, fetch, profile
from test_cards import ANSWER, CORE, EXPLORE, OPEN
from test_db import RESULT, page, rec
from test_llm import ENVELOPE, claude  # noqa: F401 — pytest fixture


def test_run_offline_writes_all_outputs_into_one_run_dir(tmp_path, monkeypatch, claude, capsys):
    claude.respond(json.dumps(json.loads(ENVELOPE) | {"structured_output": ANSWER}))
    raw = tmp_path / "raw"
    page(raw, "ContractNotice", "2026-11-06", [rec(CORE, **OPEN), rec(EXPLORE)])
    page(raw, "TenderResultNotice", "2026-11-06", [rec(RESULT)])  # same tender as CORE: closes it
    monkeypatch.setattr(cli, "OUT", tmp_path / "runs")
    monkeypatch.setattr(db, "connect", functools.partial(db.connect, tmp_path / "t.db"))
    monkeypatch.setattr(profile, "load", functools.partial(profile.load, feedback=tmp_path / "none.jsonl"))
    monkeypatch.setattr(fetch, "fetch", lambda *a, **k: (_ for _ in ()).throw(AssertionError("--offline fetched")))

    cli.main(["run", "--offline", "--root", str(raw), "--now", "2026-11-07T18:00+00:00", "--llm-cap", "5"])

    [out] = (tmp_path / "runs").iterdir()
    assert capsys.readouterr().out.splitlines()[-1] == str(out)
    assert {"report.md", "niches.csv", "cards.json", "cards.md", "changes.md"} <= {p.name for p in out.iterdir()}
    doc = json.loads((out / "cards.json").read_text())
    assert doc["run_id"] == out.name and [c["bzp_number"] for c in doc["cards"]] == [rec(EXPLORE)["bzpNumber"]]
    counters = {"schema", "rank", "part", "calls", "cache_hits", "errors", "cap"}

    def walk(x, key, path):  # I2 on the file `run` wrote
        if isinstance(x, dict):
            if "src" in x:
                assert x["src"] and set(x) == {"value", "unit", "src", "estimate"}, path
                return
            for k, v in x.items():
                walk(v, k, path + [k])
        elif isinstance(x, list):
            for v in x:
                walk(v, key, path)
        elif isinstance(x, (int, float)) and not isinstance(x, bool):
            assert key in counters or path[:1] == ["excluded_counts"], f"bare number at {path}"

    walk(doc, None, [])


def test_run_continues_on_stored_data_when_fetch_fails(tmp_path, monkeypatch, claude, capsys):
    claude.respond(json.dumps(json.loads(ENVELOPE) | {"structured_output": ANSWER}))
    raw = tmp_path / "raw"
    page(raw, "ContractNotice", "2026-11-06", [rec(EXPLORE)])
    monkeypatch.setattr(cli, "OUT", tmp_path / "runs")
    monkeypatch.setattr(db, "connect", functools.partial(db.connect, tmp_path / "t.db"))
    monkeypatch.setattr(profile, "load", functools.partial(profile.load, feedback=tmp_path / "none.jsonl"))
    monkeypatch.setattr(fetch, "fetch", lambda *a, **k: (_ for _ in ()).throw(fetch.FetchError("giving up: BZP down")))

    cli.main(["run", "--root", str(raw), "--now", "2026-11-07T18:00+00:00", "--llm-cap", "5"])

    [out] = (tmp_path / "runs").iterdir()
    printed = capsys.readouterr().out
    assert "WARN: fetch failed (giving up: BZP down); continuing on stored data" in printed
    assert printed.splitlines()[-1] == str(out)
    assert json.loads((out / "cards.json").read_text())["cards"]  # report and cards still written from the store


def test_broken_profile_stops_run_before_fetch(tmp_path, monkeypatch):
    """A newcomer's run fetched for hours and only then died on a missing profile key."""
    bad = tmp_path / "profile.toml"
    bad.write_text("[limits]\nmax_cards = 40\n")
    monkeypatch.setattr(profile, "PROFILE", bad)
    monkeypatch.setattr(fetch, "fetch", lambda *a, **k: (_ for _ in ()).throw(AssertionError("fetched")))
    import pytest

    with pytest.raises(SystemExit, match=r"przetargi run: profile.toml: .*brak sekcji \[company\]"):
        cli.main(["run"])


def test_check_prints_the_pools(capsys):
    """`check` is what the interview runs after writing the profile; it must load and summarise it."""
    cli.main(["check"])
    out = capsys.readouterr().out
    assert out.startswith("profil OK") and "pula core" in out and "CPV 72, 48" in out
