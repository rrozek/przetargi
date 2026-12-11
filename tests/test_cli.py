"""cli.py wiring of the docs steps (ADR 0002): which tenders docs-fetch takes, that it prunes first, and the budget
docs-extract gets. The steps themselves are test_docs's."""

import datetime as dt
from collections import Counter

from conftest import example
from przetargi import cli, db, docs, store
from test_cards import CORE, EXPLORE, cn

FUTURE = {"submittingOffersDate": "2099-01-02T10:00:00Z"}  # open whenever the suite runs: the CLI reads the clock


def test_docs_fetch_prunes_first_then_fetches_the_matches(conn, monkeypatch):
    wanted = cn(conn, EXPLORE, 1, **FUTURE)
    cn(conn, CORE, 2, orderObject="Postępowanie zamknięte, poza kartami")  # closed: never fetched
    store.UserStore(conn, "u1").save_profile({k: v for k, v in example().items() if k != "feedback"})
    calls = []
    monkeypatch.setattr(db, "connect", lambda *a, **k: conn)
    monkeypatch.setattr(docs, "prune", lambda c, now, root=None: calls.append("prune") or 0)
    monkeypatch.setattr(docs, "fetch", lambda c, todo, force=False, now=None, requested=False, **kw:
                        calls.append(("fetch", todo, requested)) or Counter())
    cli.main(["docs-fetch"])
    assert calls == ["prune", ("fetch", [wanted], False)]
    # --requested: the fetch_documents queue instead of the matches, closed after the run
    asked = cn(conn, EXPLORE, 3, **FUTURE)
    conn.execute("INSERT INTO doc.request (tender_id, bzp_number, requested_at) SELECT tender_id, bzp_number, now() "
                 "FROM bzp.notice WHERE bzp_number = %s ON CONFLICT DO NOTHING", (asked,))
    cli.main(["docs-fetch", "--requested"])
    assert calls[-1] == ("fetch", [asked], True) and docs.requested(conn, dt.datetime.now(dt.UTC)) == []


def test_docs_extract_gets_the_budget_and_model_from_the_environment(monkeypatch):
    got = {}
    monkeypatch.setenv("PRZETARGI_EXTRACT_BUDGET_USD", "0.25")
    monkeypatch.setenv("PRZETARGI_EXTRACT_MODEL", "claude-sonnet-5-5")
    monkeypatch.setattr(db, "connect", lambda *a, **k: None)
    monkeypatch.setattr(docs, "extract", lambda c, model, budget, bzp_numbers=None: got.update(m=model, b=budget) or {})
    cli.main(["docs-extract"])
    assert got == {"m": "claude-sonnet-5-5", "b": 0.25}
