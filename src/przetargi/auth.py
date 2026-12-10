"""The app's side of the Better Auth service (auth/): MCP access tokens checked against its JWKS, the panel's browser
session, and account deletion. They meet nowhere else (ADR 0001 § 2)."""

import time
import urllib.parse

import httpx
import jwt

from przetargi import config

REFETCH_S = 60  # an unknown `kid` refetches the JWKS at most this often: unauthenticated requests drive it (N7)
TIMEOUT_S = 5
REQUIRED = ["exp", "iss", "aud", "sub", "azp"]  # azp names the agent on its estimates (I3)
_jwks = {"keys": {}, "at": float("-inf")}


def _internal():
    """URL and headers of the auth service's internal listener (every call carries the shared token)."""
    s = config.settings()
    return s["AUTH_INTERNAL_URL"], {"authorization": "Bearer " + s["AUTH_INTERNAL_TOKEN"]}


async def _key(kid):
    if kid not in _jwks["keys"] and time.monotonic() - _jwks["at"] >= REFETCH_S:
        _jwks["at"] = time.monotonic()  # before the fetch: concurrent misses and failures count against the limit
        url, headers = _internal()
        async with httpx.AsyncClient(timeout=TIMEOUT_S) as client:
            res = await client.get(url + "/api/auth/jwks", headers=headers)
        res.raise_for_status()
        _jwks["keys"] = {k["kid"]: jwt.PyJWK(k) for k in res.json()["keys"]}  # a failed fetch keeps the known keys
    return _jwks["keys"][kid]


async def verify_token(token):
    """The claims of a valid access token for our MCP resource, else None (H2: any failure refuses). Valid = an
    `at+jwt` signed EdDSA by a key of the JWKS, our issuer, our resource in `aud` (a string, or a list when the client
    asked for `openid`), `azp` and `sub` present, not expired. Better Auth's session JWTs carry no `typ` and its opaque
    tokens are no JWT, so both are refused."""
    s = config.settings()  # outside the try: missing settings stop the server, they never read as a bad token
    try:
        header = jwt.get_unverified_header(token)
        if header.get("typ") != "at+jwt" or header.get("alg") != "EdDSA":
            return None
        return jwt.decode(token, await _key(header["kid"]), algorithms=["EdDSA"], audience=s["MCP_RESOURCE_URL"],
                          issuer=s["AUTH_ISSUER"], options={"require": REQUIRED})
    except Exception:
        return None


async def session_user(cookie, refreshed=None):
    """The signed-in user's id for the panel (the browser's Cookie header, passed to Better Auth's get-session), None
    when signed out. An unreachable auth service raises: the panel answers 5xx and never shows anyone signed out.
    get-session extends a session past its `updateAge` and answers with a new cookie; its Set-Cookie values go into
    `refreshed`, else the browser's cookie would expire before the extended session."""
    if not cookie:
        return None
    url, headers = _internal()
    async with httpx.AsyncClient(timeout=TIMEOUT_S) as client:
        res = await client.get(url + "/api/auth/get-session", headers=headers | {"cookie": cookie})
    res.raise_for_status()
    if refreshed is not None:
        refreshed += res.headers.get_list("set-cookie")
    body = res.json()  # null when signed out; else {"session": …, "user": {"id": …}} (tests/fixtures/auth)
    return body["user"]["id"] if body else None


def delete_user(user_id):
    """Deletes the Better Auth account (its sessions, OAuth tokens and consents cascade). True when one was deleted,
    False when none exists; any other answer raises."""
    url, headers = _internal()
    res = httpx.delete(url + "/internal/users/" + urllib.parse.quote(user_id, safe=""), headers=headers,
                       timeout=TIMEOUT_S)
    if res.status_code == 404:
        return False
    res.raise_for_status()
    return True
