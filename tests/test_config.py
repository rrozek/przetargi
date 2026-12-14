"""config.py: the extraction settings `job` and `app` both read (ADR 0002)."""

import pytest

from przetargi import config, extract


def test_default_model_is_priced():
    # the budget guard prices every call: a default without a price would stop the first extraction
    assert config.EXTRACT_MODEL in extract.PRICES


@pytest.mark.parametrize("raw", ["abc", "-1", "nan"])
def test_bad_budget_is_a_clear_error(monkeypatch, raw):
    monkeypatch.setenv("PRZETARGI_EXTRACT_BUDGET_USD", raw)
    with pytest.raises(SystemExit, match="PRZETARGI_EXTRACT_BUDGET_USD must be a number"):
        config.extract_budget_usd()


def test_budget_and_model_from_env_else_defaults(monkeypatch):
    monkeypatch.delenv("PRZETARGI_EXTRACT_BUDGET_USD", raising=False)
    monkeypatch.delenv("PRZETARGI_EXTRACT_MODEL", raising=False)
    assert (config.extract_budget_usd(), config.extract_model()) == (50.0, config.EXTRACT_MODEL)
    monkeypatch.setenv("PRZETARGI_EXTRACT_BUDGET_USD", "12.5")
    monkeypatch.setenv("PRZETARGI_EXTRACT_MODEL", extract.SONNET)
    assert (config.extract_budget_usd(), config.extract_model()) == (12.5, extract.SONNET)
