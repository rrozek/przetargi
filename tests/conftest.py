"""Every test reads the tracked profile.example.toml and no feedback, never the person's own profile.toml or\ndata/feedback.jsonl (both private, and they would change rules and ranks)."""

import pytest

from przetargi import profile


@pytest.fixture(autouse=True)
def example_profile(monkeypatch, tmp_path):
    monkeypatch.setattr(profile, "PROFILE", profile.EXAMPLE)
    monkeypatch.setattr(profile, "FEEDBACK", tmp_path / "no-feedback.jsonl")
