"""The one swappable LLM call: `claude -p` with every tool and MCP server disabled (docs/architecture.md § LLM usage).
Cache in `llm_cache` (hits are free), cap on real calls per run (I8), breaker after 3 consecutive failures."""

import datetime as dt
import hashlib
import json
import subprocess
import tempfile

MODEL = "sonnet"
# claude -p with permission prompts skipped; `--tools ""` keeps that inert (no tool can run, so nothing asks)
CMD = ["claude", "--dangerously-skip-permissions", "-p", "--output-format", "json", "--model", MODEL, "--tools", "", "--strict-mcp-config",
       "--mcp-config", '{"mcpServers":{}}', "--no-session-persistence", "--disable-slash-commands",
       "--safe-mode"]  # safe mode: no user CLAUDE.md, hooks, plugins, skills; subscription auth unchanged
TIMEOUT_S = 300
BREAKER = 3  # consecutive failures, e.g. usage limit reached


class LlmError(Exception):
    """One failed call: nonzero exit, timeout, missing `claude`, is_error, no structured_output, a required key missing."""


class LlmUnavailable(Exception):
    """Breaker open: no more calls this run."""


class CapReached(Exception):
    """`max_llm_calls` real calls already made this run."""


def parse(stdout):
    """`structured_output` of a `--output-format json` envelope; anything but a clean success raises LlmError."""
    try:
        env = json.loads(stdout)
    except ValueError as e:
        raise LlmError(f"envelope is not JSON: {stdout[:200]!r}") from e
    if not isinstance(env, dict) or env.get("is_error") is not False or env.get("subtype") != "success":
        raise LlmError(f"not a success envelope: {str(env)[:200]}")
    out = env.get("structured_output")
    if not isinstance(out, dict):
        raise LlmError("missing structured_output")
    return out


def call(prompt, schema_json):
    with tempfile.TemporaryDirectory() as cwd:  # empty cwd: no project files reach the call
        try:
            r = subprocess.run(CMD + ["--json-schema", schema_json], input=prompt.encode(), capture_output=True,
                               cwd=cwd, timeout=TIMEOUT_S)
        except (OSError, subprocess.TimeoutExpired) as e:
            raise LlmError(f"{type(e).__name__}: {e}") from e
    if r.returncode:
        raise LlmError(f"exit {r.returncode}: {(r.stderr or r.stdout).decode(errors='replace')[-200:]}")
    return parse(r.stdout)


TYPES = {"object": dict, "array": list, "string": str, "integer": int, "boolean": bool}


def _missing(out, schema, path=""):
    """Paths where an answer breaks the schema: wrong type or a required key absent, at any depth (the CLI's
    --json-schema is not trusted to enforce it; callers index nested keys)."""
    t = TYPES.get(schema.get("type"))
    if t and (not isinstance(out, t) or (t is int and isinstance(out, bool))):
        return [path or "."]
    if t is dict:
        return [path + k for k in schema.get("required", []) if k not in out] + [
            m for k, s in schema.get("properties", {}).items() if k in out for m in _missing(out[k], s, f"{path}{k}.")]
    if t is list:
        return [m for i, x in enumerate(out) for m in _missing(x, schema.get("items", {}), f"{path}{i}.")]
    return []


class Llm:
    """One run's LLM: `ask(prompt, schema) -> dict`; counters feed cards.json `llm`."""

    def __init__(self, conn, cap):
        self.conn, self.cap = conn, cap
        self.calls = self.cache_hits = self.errors = self.streak = 0
        conn.execute("CREATE TABLE IF NOT EXISTS llm_cache(key text PRIMARY KEY, response text, at text)")

    def ask(self, prompt, schema):
        schema_json = json.dumps(schema, sort_keys=True, ensure_ascii=False)
        key = hashlib.sha256((MODEL + schema_json + prompt).encode()).hexdigest()
        row = self.conn.execute("SELECT response FROM llm_cache WHERE key = %s", (key,)).fetchone()
        if row and not _missing(json.loads(row[0]), schema):  # an off-schema row (older code cached it) is a miss
            self.cache_hits += 1
            return json.loads(row[0])
        if self.streak >= BREAKER:
            raise LlmUnavailable(f"{self.streak} consecutive failures")
        if self.calls >= self.cap:
            raise CapReached(f"cap {self.cap} reached")
        self.calls += 1
        try:
            out = call(prompt, schema_json)
            if missing := _missing(out, schema):
                raise LlmError(f"schema miss: {missing}")
        except LlmError:
            self.errors += 1
            self.streak += 1
            raise
        self.streak = 0
        with self.conn.transaction():
            self.conn.execute("INSERT INTO llm_cache VALUES (%s, %s, %s) ON CONFLICT (key) DO UPDATE "
                              "SET response = EXCLUDED.response, at = EXCLUDED.at",
                              (key, json.dumps(out, ensure_ascii=False), dt.datetime.now(dt.UTC).isoformat()))
        return out
