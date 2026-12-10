"""Every test reads the tracked profile.example.toml and no feedback, never the person's own profile.toml or
data/feedback.jsonl (both private, and they would change rules and ranks).

DB tests run on the compose Postgres (`PRZETARGI_TEST_DSN`, from the environment or the repo's .env): one database per
session with schema.sql applied, and one connection per test inside a transaction rolled back at teardown."""

import os
from pathlib import Path

import psycopg
import pytest
from psycopg.conninfo import make_conninfo

from przetargi import db, profile

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture(autouse=True)
def example_profile(monkeypatch, tmp_path):
    monkeypatch.setattr(profile, "PROFILE", profile.EXAMPLE)
    monkeypatch.setattr(profile, "FEEDBACK", tmp_path / "no-feedback.jsonl")
    monkeypatch.delenv("PRZETARGI_DSN", raising=False)  # a test that reaches db.connect() never writes the real index


def server_dsn():
    dsn = os.environ.get("PRZETARGI_TEST_DSN")
    if not dsn and (ROOT / ".env").exists():
        env = dict(line.split("=", 1) for line in (ROOT / ".env").read_text().splitlines()
                   if "=" in line and not line.lstrip().startswith("#"))
        dsn = env.get("PRZETARGI_TEST_DSN")
    if not dsn:
        raise RuntimeError("PRZETARGI_TEST_DSN is not set: cp .env.example .env && docker compose up -d db")
    return dsn


@pytest.fixture(scope="session")
def database():
    """Creates a fresh database on the test server; yields a function name -> DSN for extra databases (T18)."""
    admin = psycopg.connect(server_dsn(), autocommit=True)
    made = []

    def create(suffix=""):
        name = f"przetargi_test_{os.getpid()}{suffix}"
        admin.execute(f"DROP DATABASE IF EXISTS {name} WITH (FORCE)")
        admin.execute(f"CREATE DATABASE {name}")
        made.append(name)
        return make_conninfo(server_dsn(), dbname=name)

    yield create
    for name in made:
        admin.execute(f"DROP DATABASE IF EXISTS {name} WITH (FORCE)")
    admin.close()


@pytest.fixture(scope="session")
def test_dsn(database):
    dsn = database()
    with db.connect(dsn) as c:
        db.apply_schema(c)
    return dsn


@pytest.fixture
def conn(test_dsn):
    c = db.connect(test_dsn)
    with c.transaction() as tx:
        yield c
        raise psycopg.Rollback(tx)
    c.close()
