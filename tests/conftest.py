"""Profile tests read the tracked profile.example.toml (`example`), folded with the feedback lines a test passes.

DB tests run on the compose Postgres (`PRZETARGI_TEST_DSN`, from the environment or the repo's .env): one database per
session with schema.sql applied, and one connection per test inside a transaction rolled back at teardown."""

import os
import tomllib
from pathlib import Path

import psycopg
import pytest
from psycopg.conninfo import make_conninfo

from przetargi import db, profile

ROOT = Path(__file__).resolve().parents[1]


def example(*rows):
    """The effective profile from profile.example.toml and `rows` (feedback lines, oldest first), as the server folds a
    stored profile with the user's feedback."""
    for r in rows:
        profile.check_feedback(r)
    return profile.fold_feedback(tomllib.loads(profile.EXAMPLE.read_text()), list(rows))


@pytest.fixture(autouse=True)
def no_real_index(monkeypatch):
    monkeypatch.delenv("PRZETARGI_DSN", raising=False)  # a test that reaches db.connect() never writes the real index


def setting(key, hint):
    """A test setting from the environment, else from the repo's .env; missing or empty fails hard."""
    value = os.environ.get(key)
    if not value and (ROOT / ".env").exists():
        env = dict(line.split("=", 1) for line in (ROOT / ".env").read_text().splitlines()
                   if "=" in line and not line.lstrip().startswith("#"))
        value = env.get(key)
    if not value:
        raise RuntimeError(f"{key} is not set: {hint}")
    return value


def server_dsn():
    return setting("PRZETARGI_TEST_DSN", "cp .env.example .env && docker compose up -d db")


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
