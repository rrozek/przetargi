// One row per tool call (MCP and panel) in app.tool_call, for improving the tools later (docs/mcp-audit.md § 11,
// audit Q7): which tool, which agent, how long, how big the reply, the outcome and the refusal, and the arguments cut
// down to what says how the tool was used. Free text the person wrote and whole documents (profile, dossier, answer,
// letter) are stored as their size only: their content already sits in its own table. Unless the person switched full
// recording off (`app.recording`; on by default, owner decision 2026-12-18) the row also keeps the full arguments, the
// reply and the agent's `kontekst` (why it called). The
// server never sees the conversation itself: `transcript` is the tool side of it. Rows go with the account
// (`UserStore.delete` covers every app table with a `user_id`) and after RETENTION_DAYS (`prune`, daily job). A failed
// write never fails the call. Not recorded: a call refused before it gets a worker (busy, too many in flight) and one
// the SDK refuses before our code runs (arguments off the input schema).
import _ from "lodash";
import * as db from "./db.ts";
import { logFailure } from "./log.ts";
import { counts, mostCommon, quantiles, roundHalfEven } from "./stats.ts";
import { type ProductId, USER_LOCK } from "./store.ts";

export { logFailure };

export const RETENTION_DAYS = 90;
export const MAX_VALUE = 200; // characters kept of one string argument
export const MAX_REFUSAL = 300; // characters kept of a refusal (server text)
export const MAX_FULL = 100_000; // characters kept of recorded arguments or a reply
export const MAX_CONTEXT = 2000; // characters kept of one call's `kontekst`
const SIZE_ONLY = new Set(["text", "note", "reason"]); // the person's own words: their length only
export const OUTCOMES = ["ok", "refused", "timeout", "error"] as const;
export type Outcome = (typeof OUTCOMES)[number];

type Stored = number | boolean | string | { znaki?: number; bajty?: number; klucze?: string[] };

/** The call's given arguments as stored: numbers, booleans and short strings as they are (a string cut to MAX_VALUE),
 * the person's free text and every object or list as its size (and an object's top-level keys). */
export function argsOf(args: Record<string, unknown>): Record<string, Stored> {
  const out: Record<string, Stored> = {};
  for (const [k, v] of Object.entries(args)) {
    if (v == null) continue; // an argument left out
    if (typeof v === "number" || typeof v === "boolean") out[k] = v;
    else if (typeof v === "string") out[k] = SIZE_ONLY.has(k) ? { znaki: [...v].length } : [...v].slice(0, MAX_VALUE).join("");
    else {
      const size = { bajty: Buffer.byteLength(JSON.stringify(v)) };
      out[k] = _.isPlainObject(v) ? { ...size, klucze: Object.keys(v as object).sort().slice(0, 30) } : size;
    }
  }
  return out;
}

/** `s` as Postgres text takes it: no NUL, no lone surrogate, at most `limit` characters. */
function text(s: string | null | undefined, limit: number): string | null {
  return s ? s.slice(0, limit).replaceAll("\0", "").toWellFormed() : (s ?? null);
}

export interface Call {
  user: string;
  at: string; // the call's `now` (ISO), read by the server
  client: string;
  tool: string;
  ms: number;
  outcome: Outcome;
  replyChars?: number | null;
  refusal?: string | null;
  args?: Record<string, unknown>; // already cut down by argsOf
  fullArgs?: Record<string, unknown>;
  reply?: string | null;
  context?: string | null;
}

/** Stores one call; nothing for a user `delete-user` erased (the store's lock and tombstone, as every write of the
 * user's data). `fullArgs`, `reply` and `context` are dropped when the person has switched recording off at this moment (read
 * under the lock `setRecording` takes exclusively). */
export async function record(c: db.Conn, call: Call): Promise<void> {
  try {
    const full = [text(JSON.stringify(call.fullArgs ?? {}), MAX_FULL), text(call.reply, MAX_FULL), text(call.context, MAX_CONTEXT)];
    await db.tx(c, async () => {
      await c.query("SELECT pg_advisory_xact_lock_shared($1, hashtext($2))", [USER_LOCK, call.user]);
      await c.query(
        `INSERT INTO app.tool_call(user_id, at, tool, client, ms, outcome, reply_chars, refusal, args, full_args, reply,
           context)
         SELECT $1, $12, $2, $3, $4, $5, $6, $7, $8, CASE WHEN consent THEN $9::text END,
           CASE WHEN consent THEN $10::text END, CASE WHEN consent THEN $11::text END
         FROM (SELECT NOT EXISTS (SELECT 1 FROM app.recording WHERE user_id = $1 AND NOT enabled) AS consent) r
         WHERE NOT EXISTS (SELECT 1 FROM app.deleted_user WHERE sub = $1)`,
        [call.user, call.tool, call.client, Math.round(call.ms), call.outcome, call.replyChars ?? null,
          call.refusal ? call.refusal.slice(0, MAX_REFUSAL) : null, JSON.stringify(call.args ?? {}), ...full, call.at],
      );
    });
  } catch (e) {
    logFailure(`tool_call record for ${call.tool}`, e); // telemetry is never worth a failed call
  }
}

/** The latest recorded call of `user` to `product`'s tools per client (the agent's `azp`, or „panel”), newest first: that
 * product's panel's „Połączony Claude” status (ADR 0004 § 3.3, 3.4; ADR 0008 § 4). */
export interface LastCall {
  client: string;
  tool: string;
  at: string;
}
/** The grants site's calls are recorded under this prefix (ADR 0007 § 8): a panel's „połączony” is about its own product. */
export const GRANTS = "grants/";
export async function lastCalls(c: db.Queryable, user: string, product: ProductId): Promise<LastCall[]> {
  const rows = await db.rows<LastCall>(
    c,
    `SELECT * FROM (SELECT DISTINCT ON (client) client, tool, at FROM app.tool_call WHERE user_id = $1 AND (tool LIKE '${GRANTS}%') = $2
       ORDER BY client, at DESC, id DESC) x ORDER BY at DESC`,
    [user, product === "grants"],
  );
  return rows.map((r) => ({ ...r, at: db.iso(r.at)! }));
}


/** Deletes the rows older than RETENTION_DAYS at `now`; returns how many. */
export async function prune(c: db.Queryable, now: string): Promise<number> {
  const r = await c.query(`DELETE FROM app.tool_call WHERE at < $1::timestamptz - interval '${RETENTION_DAYS} days'`, [now]);
  // the conversation links people sent from the panel keep the same retention (/privacy)
  await c.query(`DELETE FROM app.shared_conversation WHERE at < $1::timestamptz - interval '${RETENTION_DAYS} days'`, [now]);
  return r.rowCount ?? 0;
}

/** The recorded calls of the last `days` before `now` (of one `user`), one JSON object per line, per user oldest
 * first: what the agent was asked (`kontekst`), sent and got (`przetargi transcript`). Only calls recorded in
 * full. */
export async function transcript(c: db.Queryable, now: string, days = 7, user: string | null = null): Promise<string[]> {
  const rows = await db.rows<{ user_id: string; at: string; client: string; tool: string; ms: number; outcome: Outcome;
    refusal: string | null; context: string | null; full_args: unknown; reply: string | null }>(
    c,
    `SELECT user_id, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"+00:00"') AS at, client, tool, ms, outcome,
       refusal, context, full_args, reply FROM app.tool_call
     WHERE at >= $1::timestamptz - make_interval(days => $2) AND full_args IS NOT NULL AND ($3::text IS NULL OR user_id = $3)
     ORDER BY user_id, tool_call.at, id`,
    [now, days, user],
  );
  return rows.map((r) =>
    JSON.stringify({ user: r.user_id, at: r.at, client: r.client, tool: r.tool, ms: r.ms, outcome: r.outcome,
      refusal: r.refusal, kontekst: r.context, args: r.full_args, reply: r.reply }),
  );
}

/** The tools whose argument names one tender (`card_id` or `bzp_number`), and search_tenders, whose results only the
 * recorded reply holds. */
export const TENDER_TOOLS = ["tender_details", "submit_assessment", "record_feedback", "fetch_documents", "bid_plan", "track_bid",
  "add_letter", "forget_bid"] as const;
export interface SourceCall {
  user_id: string;
  at: string;
  tool: string;
  outcome: Outcome;
  tender: string | null; // the argument as given: `bzp:…`, `bk:…` or a bare BZP number
  reply: string | null; // search_tenders only, null when not recorded (recording off)
}

/** The calls since the day `since` (YYYY-MM-DD, UTC) that name a tender, and every search_tenders with its reply when
 * recorded: the owner's per-source funnel (funnel.ts). Oldest first. A letter reads as `add_letter`, its own tool until
 * 2026-12-20; a submit_assessment since then names its tenders only in the assessments it stored, so
 * its refusals are in no source's `odmowy`. */
export async function sourceCalls(c: db.Queryable, since: string): Promise<SourceCall[]> {
  const rows = await db.rows<SourceCall>(
    c,
    `SELECT user_id, at, CASE WHEN tool = 'track_bid' AND args ? 'pismo' THEN 'add_letter' ELSE tool END AS tool, outcome, coalesce(args->>'card_id', args->>'bzp_number') AS tender,
       CASE WHEN tool = 'search_tenders' THEN reply END AS reply
     FROM app.tool_call WHERE at >= $1::timestamptz AND (tool = ANY($2) OR tool = 'search_tenders') ORDER BY at, id`,
    [`${since}T00:00:00Z`, [...TENDER_TOOLS]],
  );
  return rows.map((r) => ({ ...r, at: db.iso(r.at)! }));
}

function p(xs: number[], q: number): number {
  return xs.length > 1 ? roundHalfEven(quantiles(xs, 20)[q - 1]) : (xs[0] ?? 0);
}

/** The owner's summary of the last `days` before `now` (`przetargi usage`): per tool the calls, users, outcomes,
 * p50/p95 ms and reply size; the most frequent refusals and tool-to-tool steps of one user and agent. No argument
 * values. */
export async function usage(c: db.Queryable, now: string, days = 7): Promise<string> {
  const rows = await db.rows<{ user_id: string; client: string; tool: string; epoch: number; ms: number; outcome: string;
    reply_chars: number | null; refusal: string | null }>(
    c,
    `SELECT user_id, client, tool, extract(epoch FROM at)::float8 AS epoch, ms, outcome, reply_chars, refusal
     FROM app.tool_call WHERE at >= $1::timestamptz - make_interval(days => $2) ORDER BY user_id, client, at`,
    [now, days],
  );
  const byTool = new Map<string, typeof rows>();
  const refusals: string[] = [];
  const steps: string[] = [];
  const prev = new Map<string, [string, number]>();
  for (const r of rows) {
    byTool.set(r.tool, [...(byTool.get(r.tool) ?? []), r]);
    if (r.refusal) refusals.push(`${r.tool}: ${r.refusal.slice(0, 80)}`);
    const key = JSON.stringify([r.user_id, r.client]);
    const last = prev.get(key);
    if (last && r.epoch - last[1] < 30 * 60) steps.push(`${last[0]} -> ${r.tool}`); // one sitting: < 30 min apart
    prev.set(key, [r.tool, r.epoch]);
  }
  const out = [
    `tool calls, last ${days} days: ${rows.length} by ${new Set(rows.map((r) => r.user_id)).size} users`,
    `${"tool".padEnd(20)} ${"calls".padStart(6)} ${"users".padStart(5)} ${"ok".padStart(5)} ${"refused".padStart(7)} ` +
      `${"timeout".padStart(7)} ${"error".padStart(5)} ${"p50 ms".padStart(7)} ${"p95 ms".padStart(7)} ` +
      `${"p50 chars".padStart(9)} ${"p95 chars".padStart(9)}`,
  ];
  for (const [tool, xs] of _.orderBy([...byTool], ([, xs]) => xs.length, "desc")) {
    const n = counts(xs.map((x) => x.outcome));
    const ms = xs.map((x) => x.ms);
    const chars = xs.flatMap((x) => (x.reply_chars === null ? [] : [x.reply_chars]));
    const widths = [5, 7, 7, 5];
    out.push(
      `${tool.padEnd(20)} ${String(xs.length).padStart(6)} ${String(new Set(xs.map((x) => x.user_id)).size).padStart(5)} ` +
        OUTCOMES.map((o, i) => String(n.get(o) ?? 0).padStart(widths[i])).join(" ") +
        ` ${String(p(ms, 10)).padStart(7)} ${String(p(ms, 19)).padStart(7)} ${String(p(chars, 10)).padStart(9)} ` +
        String(p(chars, 19)).padStart(9),
    );
  }
  out.push("", "refusals:", ...mostCommon(counts(refusals), 15).map(([r, k]) => `  ${String(k).padStart(4)} ${r}`));
  out.push("", "steps (previous tool -> tool, same user and agent, < 30 min):");
  out.push(...mostCommon(counts(steps), 20).map(([s, k]) => `  ${String(k).padStart(4)} ${s}`));
  return out.join("\n");
}
