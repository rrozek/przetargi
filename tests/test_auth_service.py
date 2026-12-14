"""Against the running compose `auth` service (marker `auth`: `docker compose -f compose.yaml -f compose.test.yaml
--profile auth up -d auth`, then `uv run --env-file .env pytest -m auth`; deploy/README.md). Selected without its
settings it fails, never skips. The database the service uses (`przetargi` on the test server) has app.sql applied
(the compose `ingest`); invites go into its app.invite, and each test removes its own rows. Every request names its
own client address (X-Real-IP, as the proxy sets it), so the tests never share a rate-limit bucket."""

import asyncio
import hashlib
import secrets

import httpx
import psycopg
import pytest
from psycopg.conninfo import make_conninfo

from conftest import server_dsn, setting
from przetargi import auth, config, db, store

pytestmark = pytest.mark.auth


@pytest.fixture
def owner():
    conn = psycopg.connect(make_conninfo(server_dsn(), dbname="przetargi"), autocommit=True)
    if conn.execute("SELECT to_regclass('app.invite')").fetchone()[0] is None:
        raise RuntimeError("app.invite is missing: app.sql was never applied (the compose `ingest` applies it)")
    emails = []
    yield conn, emails
    for email in emails:
        conn.execute('DELETE FROM auth."user" WHERE lower(email) = %s', (email,))
        conn.execute("DELETE FROM app.invite WHERE lower(email) = %s", (email,))
    conn.close()


@pytest.fixture
def settings(monkeypatch):
    for key in config.KEYS:
        monkeypatch.setenv(key, setting(key, "the auth settings in .env (-m auth was selected)"))
    config.settings.cache_clear()
    yield
    config.settings.cache_clear()


def public_url():
    return setting("PRZETARGI_TEST_AUTH_URL", "the auth service's URL in .env (-m auth was selected)").rstrip("/")


def client():
    """A fresh client address, as the proxy's X-Real-IP header carries it."""
    return {"x-real-ip": "10." + ".".join(str(secrets.randbelow(256)) for _ in range(3))}


def sign_up(email, code=None):
    url = public_url()
    body = {"email": email, "password": "correct-horse-battery", "name": email} | ({"inviteCode": code} if code else {})
    return httpx.post(f"{url}/api/auth/sign-up/email", json=body, headers={"origin": url} | client())


def cookie_of(res):
    return "; ".join(c.split(";")[0] for c in res.headers.get_list("set-cookie"))


def users(conn, email):
    return conn.execute('SELECT count(*) FROM auth."user" WHERE lower(email) = %s', (email,)).fetchone()[0]


def test_signup_requires_an_unused_code_under_any_email(owner):
    conn, emails = owner
    invited, a, b = (f"t22-{secrets.token_hex(4)}@example.test" for _ in range(3))
    emails += [invited, a, b]
    code = store.invite(conn, invited)

    assert sign_up(a).status_code == 403  # no code
    assert users(conn, a) == 0
    assert sign_up(a.upper(), code).status_code == 200  # another address than the invited one
    assert users(conn, a) == 1
    # the row now holds the account's email, as deletion finds it, and not the invited address
    row = conn.execute("SELECT email, used_at IS NOT NULL FROM app.invite WHERE code_hash = %s",
                       (hashlib.sha256(code.encode()).hexdigest(),)).fetchone()
    assert row == (a, True)

    assert sign_up(b, code).status_code == 403  # a used code never opens a second account
    assert users(conn, b) == 0


def test_session_user_and_delete_user_through_the_internal_listener(owner, settings):
    conn, emails = owner
    a, invited = (f"del-{secrets.token_hex(4)}@example.test" for _ in range(2))
    emails += [a, invited]
    res = sign_up(a, store.invite(conn, invited))  # signed up under another address than the invited one
    assert res.status_code == 200
    cookie = cookie_of(res)
    user_id = conn.execute('SELECT id FROM auth."user" WHERE email = %s', (a,)).fetchone()[0]
    internal = config.settings()["AUTH_INTERNAL_URL"]

    for headers in ({}, {"authorization": "Bearer wrong"}):  # whoever reaches the listener without the token
        assert httpx.delete(f"{internal}/internal/users/{user_id}", headers=headers).status_code == 401
        assert httpx.get(f"{internal}/api/auth/get-session", headers=headers | {"cookie": cookie}).status_code == 401
    assert users(conn, a) == 1
    assert asyncio.run(auth.session_user(cookie)) == user_id
    assert asyncio.run(auth.session_user(cookie.replace("=", "=x", 1))) is None  # a forged cookie is signed out
    assert auth.delete_user(user_id) is True
    assert users(conn, a) == 0
    assert conn.execute("SELECT count(*) FROM app.invite WHERE email IN (%s, %s)", (a, invited)).fetchone()[0] == 0  # RODO
    assert conn.execute('SELECT count(*) FROM auth.session WHERE "userId" = %s', (user_id,)).fetchone()[0] == 0
    assert asyncio.run(auth.session_user(cookie)) is None
    assert auth.delete_user(user_id) is False


def test_sign_in_is_rate_limited_per_client_address(owner):
    url = public_url()
    attacker, other = client(), client()

    def sign_in(who):  # through the page's form, as a browser behind the proxy posts it
        return httpx.post(f"{url}/sign-in", data={"email": "nobody@example.test", "password": "wrong-password"},
                          headers={"origin": url} | who)

    assert [sign_in(attacker).status_code for _ in range(4)] == [400, 400, 400, 429]  # 3 per 10 s
    assert sign_in(other).status_code == 400  # another client is still served


def test_signed_in_user_cannot_create_oauth_client(owner):
    conn, emails = owner
    a = f"cc-{secrets.token_hex(4)}@example.test"
    emails.append(a)
    url = public_url()
    cookie = cookie_of(sign_up(a, store.invite(conn, a)))
    clients = conn.execute('SELECT count(*) FROM auth."oauthClient"').fetchone()[0]
    res = httpx.post(f"{url}/api/auth/oauth2/create-client", headers={"origin": url, "cookie": cookie} | client(),
                     json={"redirect_uris": ["https://phish.example.test/cb"], "client_name": "claude.ai"})
    assert res.status_code == 401
    assert conn.execute('SELECT count(*) FROM auth."oauthClient"').fetchone()[0] == clients


def test_only_allowlisted_cimd_clients_and_signed_consent_queries(settings):
    url = public_url()
    query = {"response_type": "code", "client_id": "https://claude.ai.phish.example.test/oauth/client-metadata",
             "redirect_uri": "https://claude.ai.phish.example.test/cb", "code_challenge": "x" * 43,
             "code_challenge_method": "S256", "state": "s", "resource": config.settings()["MCP_RESOURCE_URL"]}
    res = httpx.get(f"{url}/api/auth/oauth2/authorize", params=query, headers=client())
    assert res.status_code == 400  # refused before any fetch: the host is not in ALLOWED_CLIENT_HOSTS
    assert "not permitted by the server's fetch policy" in res.text

    forged = httpx.get(f"{url}/consent", params={"client_id": "https://claude.ai/x", "scope": "openid", "sig": "x"})
    assert forged.status_code == 400 and "claude.ai" not in forged.text and "<form" not in forged.text
    assert "frame-ancestors 'none'" in forged.headers["content-security-policy"]


def test_roles_serve_and_auth_reach_only_their_schemas(owner, database, tmp_path):
    """dbinit's roles: `serve` (the app server) reads the index, also after a rebuild swap, and writes `app`, and
    reads nothing of `auth`; `auth` reads nothing of the index or of the users' data."""
    def as_role(role, password_key, dbname):
        password = setting(password_key, "the role passwords in .env (-m auth was selected)")
        return psycopg.connect(make_conninfo(server_dsn(), dbname=dbname, user=role, password=password), autocommit=True)

    dsn = database("_roles")
    with db.connect(dsn) as c:
        db.ingest(c, tmp_path, rebuild_all=True)  # the index is built into bzp_next, then swapped in
    with as_role("serve", "SERVE_DB_PASSWORD", psycopg.conninfo.conninfo_to_dict(dsn)["dbname"]) as serve:
        assert serve.execute("SELECT count(*) FROM bzp.notice").fetchone() == (0,)
        assert serve.execute("SELECT count(*) FROM bzp.result_lot").fetchone() == (0,)
        serve.execute("""INSERT INTO app.feedback(user_id, line, at) VALUES ('u', '{}', now())""")
        # ADR 0003: tables appended after the blanket grant are usable after this one apply (the named grant block)
        serve.execute("""INSERT INTO app.dossier(user_id, doc, at) VALUES ('u', '{}', now())""")
        serve.execute("""INSERT INTO app.bid(user_id, tender_id, line, at) VALUES ('u', 't', '{}', now())""")
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            serve.execute("INSERT INTO bzp.cpv VALUES ('x', 'y')")
        # review 10 M5, M4, H1: no invite (emails, code hashes) for the app, the tombstones read-only, statements bounded
        assert serve.execute("SELECT count(*) FROM app.deleted_user").fetchone() == (0,)
        for statement in ("SELECT 1 FROM app.invite LIMIT 1", "INSERT INTO app.invite(code_hash, email) VALUES ('h', 'e')",
                          "UPDATE app.invite SET used_at = now()", "DELETE FROM app.deleted_user",
                          "INSERT INTO app.deleted_user VALUES ('u', now())"):
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                serve.execute(statement)
        assert serve.execute("SHOW statement_timeout").fetchone() == ("30s",)

    with as_role("serve", "SERVE_DB_PASSWORD", "przetargi") as serve:
        for table in ('auth."user"', "auth.account", "auth.session"):
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                serve.execute(f"SELECT 1 FROM {table} LIMIT 1")
    with as_role("auth", "AUTH_DB_PASSWORD", "przetargi") as role:
        for statement in ("SELECT 1 FROM bzp.notice LIMIT 1", "SELECT 1 FROM app.profile LIMIT 1",
                          "SELECT 1 FROM app.feedback LIMIT 1", "UPDATE app.invite SET code_hash = code_hash",
                          "INSERT INTO app.invite(code_hash, email) VALUES ('h', 'e')"):
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                role.execute(statement)
