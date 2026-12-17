"""One row per tool call (MCP and panel) in app.tool_call, for improving the tools later (docs/mcp-audit.md § 11,
audit Q7): which tool, which agent, how long, how big the reply, the outcome and the refusal, and the arguments cut
down to what says how the tool was used. Free text the person wrote and whole documents (profile, dossier, answer,
letter) are stored as their size only: their content already sits in its own table. Only for a person who consented
(`app.recording`) the row also keeps the full arguments, the reply and the agent's `kontekst` (why it called). The
server never sees the conversation itself: `transcript` is the tool side of it. Rows go with the account
(`UserStore.delete` covers every app table with a `user_id`) and after RETENTION_DAYS (`prune`, daily job). A failed
write never fails the call. Not recorded: a call refused before it gets a worker (busy, too many in flight) and one the
SDK refuses before our code runs (arguments off the input schema)."""

import datetime as dt
import json
import logging
import statistics
from collections import Counter, defaultdict

from psycopg.types.json import Jsonb

from przetargi import store

RETENTION_DAYS = 90
MAX_VALUE = 200  # characters kept of one string argument
MAX_REFUSAL = 300  # characters kept of a refusal (server text)
MAX_FULL = 100_000  # characters kept of recorded arguments or a reply (service.MAX_REPLY and MAX_PROFILE_BYTES fit)
MAX_CONTEXT = 2000  # characters kept of one call's `kontekst`
SIZE_ONLY = {"text", "note", "reason"}  # the person's own words: their length only
OUTCOMES = ("ok", "refused", "timeout", "error")
log = logging.getLogger(__name__)


def args_of(kwargs):
    """The call's given arguments as stored: numbers, booleans and short strings as they are (a string cut to MAX_VALUE),
    the person's free text and every object or list as its size (and an object's top-level keys)."""
    out = {}
    for k, v in kwargs.items():
        if v is None:  # an argument left out
            continue
        if isinstance(v, (bool, int, float)):
            out[k] = v
        elif isinstance(v, str) and k not in SIZE_ONLY:
            out[k] = v[:MAX_VALUE]
        else:
            size = {"znaki": len(v)} if isinstance(v, str) else {
                "bajty": len(json.dumps(v, ensure_ascii=False, default=str).encode())}
            out[k] = size | ({"klucze": sorted(map(str, v))[:30]} if isinstance(v, dict) else {})
    return out


def _text(s, limit):
    """`s` as Postgres text takes it: no NUL, no lone surrogate, at most `limit` characters."""
    return s and s[:limit].replace("\0", "").encode("utf-8", "replace").decode()


def record(conn, user, client, tool, ms, outcome, reply_chars=None, refusal=None, args=None, full_args=None, reply=None,
           context=None):
    """Stores one call of `user`; nothing for a user `delete-user` erased (the store's lock and tombstone, as every
    write of the user's data). `full_args`, `reply` and `context` are dropped unless the person's consent stands at
    this moment (read under the lock `set_recording` takes exclusively)."""
    try:
        full = (_text(json.dumps(full_args or {}, ensure_ascii=False, default=str), MAX_FULL), _text(reply, MAX_FULL),
                _text(context, MAX_CONTEXT))
        with conn.transaction():
            conn.execute("SELECT pg_advisory_xact_lock_shared(%s, hashtext(%s))", (store.USER_LOCK, user))
            conn.execute(
                "INSERT INTO app.tool_call(user_id, at, tool, client, ms, outcome, reply_chars, refusal, args, full_args, "
                "reply, context) SELECT %s, %s, %s, %s, %s, %s, %s, %s, %s, CASE WHEN consent THEN %s::text END, "
                "CASE WHEN consent THEN %s::text END, CASE WHEN consent THEN %s::text END "
                "FROM (SELECT EXISTS (SELECT 1 FROM app.recording WHERE user_id = %s AND enabled) AS consent) r "
                "WHERE NOT EXISTS (SELECT 1 FROM app.deleted_user WHERE sub = %s)",
                (user, dt.datetime.now(dt.UTC), tool, client, ms, outcome, reply_chars,
                 refusal and refusal[:MAX_REFUSAL], Jsonb(args or {}), *full, user, user))
    except Exception:  # telemetry is never worth a failed call
        log.warning("tool_call not recorded for %s", tool, exc_info=True)


def prune(conn, now):
    """Deletes the rows older than RETENTION_DAYS; returns how many."""
    with conn.transaction():
        return conn.execute("DELETE FROM app.tool_call WHERE at < %s",
                            (now - dt.timedelta(days=RETENTION_DAYS),)).rowcount


def transcript(conn, now, days=7, user=None):
    """The recorded calls of the last `days` (of one `user`), one JSON object per line, per user oldest first: what the
    agent was asked (`kontekst`), sent and got (`przetargi transcript`). Only calls recorded with consent."""
    for u, at, client, tool, ms, outcome, refusal, context, args, reply in conn.execute(
            "SELECT user_id, at, client, tool, ms, outcome, refusal, context, full_args, reply FROM app.tool_call "
            "WHERE at >= %s AND full_args IS NOT NULL AND (%s::text IS NULL OR user_id = %s) ORDER BY user_id, at, id",
            (now - dt.timedelta(days=days), user, user)):
        yield json.dumps({"user": u, "at": at.isoformat(timespec="seconds"), "client": client, "tool": tool, "ms": ms,
                          "outcome": outcome, "refusal": refusal, "kontekst": context, "args": args, "reply": reply},
                         ensure_ascii=False)


def _p(xs, q):
    return round(statistics.quantiles(xs, n=20, method="inclusive")[q - 1]) if len(xs) > 1 else (xs[0] if xs else 0)


def usage(conn, now, days=7):
    """The owner's summary of the last `days` (`przetargi usage`): per tool the calls, users, outcomes, p50/p95 ms
    and reply size; the most frequent refusals and tool-to-tool steps of one user and agent. No argument values."""
    rows = conn.execute("SELECT user_id, client, tool, at, ms, outcome, reply_chars, refusal FROM app.tool_call "
                        "WHERE at >= %s ORDER BY user_id, client, at", (now - dt.timedelta(days=days),)).fetchall()
    by_tool, refusals, steps, prev = defaultdict(list), Counter(), Counter(), {}
    for user, client, tool, at, ms, outcome, chars, refusal in rows:
        by_tool[tool].append((user, ms, outcome, chars))
        if refusal:
            refusals[(tool, refusal[:80])] += 1
        last = prev.get((user, client))
        if last and at - last[1] < dt.timedelta(minutes=30):  # one sitting: calls less than 30 min apart
            steps[(last[0], tool)] += 1
        prev[(user, client)] = (tool, at)
    out = [f"tool calls, last {days} days: {len(rows)} by {len({r[0] for r in rows})} users",
           f"{'tool':<20} {'calls':>6} {'users':>5} {'ok':>5} {'refused':>7} {'timeout':>7} {'error':>5} "
           f"{'p50 ms':>7} {'p95 ms':>7} {'p50 chars':>9} {'p95 chars':>9}"]
    for tool, xs in sorted(by_tool.items(), key=lambda kv: -len(kv[1])):
        n = Counter(x[2] for x in xs)
        ms, chars = [x[1] for x in xs], [x[3] for x in xs if x[3] is not None]
        out.append(f"{tool:<20} {len(xs):>6} {len({x[0] for x in xs}):>5} "
                   + " ".join(f"{n[o]:>{w}}" for o, w in zip(OUTCOMES, (5, 7, 7, 5)))
                   + f" {_p(ms, 10):>7} {_p(ms, 19):>7} {_p(chars, 10):>9} {_p(chars, 19):>9}")
    out += ["", "refusals:"] + [f"  {k:>4} {t}: {r}" for (t, r), k in refusals.most_common(15)]
    out += ["", "steps (previous tool -> tool, same user and agent, < 30 min):"]
    out += [f"  {k:>4} {a} -> {b}" for (a, b), k in steps.most_common(20)]
    return "\n".join(out)
