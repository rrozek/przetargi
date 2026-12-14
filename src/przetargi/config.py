"""Settings of the hosted service, only from the environment (`.env`, read by compose or `uv run --env-file .env`).
No key of `settings` has a default, so a missing one stops the start instead of reaching a wrong host (ADR 0001 § 2.1,
R2). The document extraction's model and budget (ADR 0002) have defaults and are read only here, by `job` and `app`
alike, so the extracted model is the served one."""

import functools
import os

KEYS = (
    "BASE_URL",  # public origin, as browsers and MCP clients see it
    "MCP_RESOURCE_URL",  # the MCP endpoint: the audience of every access token
    "AUTH_INTERNAL_URL",  # the auth service's internal listener: JWKS, get-session, account deletion
    "AUTH_INTERNAL_TOKEN",  # the shared secret every call to that listener carries (auth/src/server.mjs)
    "ALLOWED_CLIENT_HOSTS",  # the MCP clients' hosts (comma-separated): CIMD in the auth service, Origin in the app
)
URLS = ("BASE_URL", "MCP_RESOURCE_URL", "AUTH_INTERNAL_URL")  # no trailing slash, the same strip as auth/src/config.mjs


EXTRACT_MODEL = "claude-haiku-5-5"  # owner decision (ADR 0002 § 8.4): Haiku unless the Sonnet comparison says otherwise
EXTRACT_BUDGET_USD = 50.0  # owner decision 2026-12-10: the monthly extraction budget


def extract_model() -> str:
    """The model `docs-extract` pays for and the brief serves."""
    return os.environ.get("PRZETARGI_EXTRACT_MODEL") or EXTRACT_MODEL


def extract_budget_usd() -> float:
    """This month's extraction budget in USD; a value that is not a number ≥ 0 stops the command with its name."""
    raw = os.environ.get("PRZETARGI_EXTRACT_BUDGET_USD") or ""
    if not raw.strip():
        return EXTRACT_BUDGET_USD
    try:
        usd = float(raw)
    except ValueError:
        usd = float("nan")
    if not usd >= 0:  # NaN too
        raise SystemExit(f"przetargi: PRZETARGI_EXTRACT_BUDGET_USD must be a number of USD ≥ 0, got {raw!r}")
    return usd


@functools.cache
def settings():
    missing = [k for k in KEYS if not os.environ.get(k)]
    if missing:
        raise SystemExit(f"przetargi: missing environment: {', '.join(missing)} (see .env.example)")
    s = {k: os.environ[k].rstrip("/") if k in URLS else os.environ[k] for k in KEYS}
    # parsed as auth/src/config.mjs does
    s["ALLOWED_CLIENT_HOSTS"] = [h.strip().lower() for h in s["ALLOWED_CLIENT_HOSTS"].split(",") if h.strip()]
    s["AUTH_ISSUER"] = s["BASE_URL"] + "/api/auth"  # Better Auth's issuer = its baseURL + basePath
    return s
