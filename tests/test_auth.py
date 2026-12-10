"""auth.verify_token on tokens signed with a locally generated Ed25519 key (no auth service). Claims follow the S1
capture in tests/fixtures/auth/access-token-claude-ai.json."""

import asyncio
import json
import time
from pathlib import Path

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from przetargi import auth, config

BASE = "https://auth.example.test"
CAPTURE = json.loads((Path(__file__).parent / "fixtures" / "auth" / "access-token-claude-ai.json").read_text())
KEY, OTHER = Ed25519PrivateKey.generate(), Ed25519PrivateKey.generate()


@pytest.fixture(autouse=True)
def settings(monkeypatch):
    monkeypatch.setenv("BASE_URL", BASE)
    monkeypatch.setenv("MCP_RESOURCE_URL", BASE + "/mcp")
    monkeypatch.setenv("AUTH_INTERNAL_URL", "http://auth.invalid:3001")  # never reached: the key is known
    monkeypatch.setenv("AUTH_INTERNAL_TOKEN", "unused")
    monkeypatch.setenv("ALLOWED_CLIENT_HOSTS", "client.example.test")
    config.settings.cache_clear()
    jwk = json.loads(jwt.algorithms.OKPAlgorithm.to_jwk(KEY.public_key())) | {"kid": "k1", "alg": "EdDSA"}
    monkeypatch.setattr(auth, "_jwks", {"keys": {"k1": jwt.PyJWK(jwk)}, "at": time.monotonic()})
    yield
    config.settings.cache_clear()


def token(drop=(), key=KEY, header=None, **claims):
    now = int(time.time())
    body = CAPTURE["claims"] | {"sub": "user-1", "iat": now, "exp": now + 900} | claims
    body = {k: v for k, v in body.items() if k not in drop}
    return jwt.encode(body, key, algorithm="EdDSA", headers={"typ": "at+jwt", "kid": "k1"} | (header or {}))


def verify(t):
    return asyncio.run(auth.verify_token(t))


def test_valid_token_with_audience_list_or_string():
    assert verify(token())["azp"] == CAPTURE["claims"]["azp"]  # aud is a list when the client asked for openid
    assert verify(token(aud=BASE + "/mcp"))["sub"] == "user-1"


@pytest.mark.parametrize("bad", [
    pytest.param(dict(header={"typ": "JWT"}), id="session JWT typ"),
    pytest.param(dict(drop=("azp",)), id="missing azp"),
    pytest.param(dict(drop=("sub",)), id="missing sub"),
    pytest.param(dict(aud=["https://other.example.test/mcp", BASE + "/api/auth/oauth2/userinfo"]), id="wrong aud list"),
    pytest.param(dict(aud=BASE + "/api/auth"), id="wrong aud"),
    pytest.param(dict(iss="https://other.example.test/api/auth"), id="wrong iss"),
    pytest.param(dict(exp=int(time.time()) - 1), id="expired"),
    pytest.param(dict(key=OTHER), id="bad signature"),
    pytest.param(dict(header={"kid": "unknown"}), id="unknown kid"),
])
def test_invalid_token_refused(bad):
    assert verify(token(**bad)) is None


def test_opaque_token_refused():
    assert verify("opaque-token-without-resource") is None
