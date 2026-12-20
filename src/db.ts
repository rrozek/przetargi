// Postgres access: connections set up one way (search_path bzp, UTC, numbers and times as the code reads them), the
// one writer lock of schema `bzp`, the schema apply, and the `result_lot` refresh (docs/architecture.md, ADR 0001).
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import pg from "pg";
import { z } from "zod";
import * as bzp from "./bzp.ts";
import { SQL } from "./paths.ts";

import { ConfigError } from "./config.ts";
import { logFailure } from "./log.ts";

// Money is numeric(15,2): read as a JS number, as Python read it as a float; storage stays exact. Counts (int8) are
// numbers. Times stay the strings Postgres sends (UTC session): a JS Date drops the microseconds BZP stamps carry,
// and a stamp read back and compared (assessment.basis_published_at) must equal the stored one. `iso` formats them.
pg.types.setTypeParser(pg.types.builtins.NUMERIC, (v) => Number.parseFloat(v));
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number.parseInt(v, 10));
pg.types.setTypeParser(pg.types.builtins.TIMESTAMPTZ, (v) => v);
pg.types.setTypeParser(pg.types.builtins.TIMESTAMP, (v) => v);
pg.types.setTypeParser(pg.types.builtins.DATE, (v) => v);

export const LOCK = 0x70727a74; // pg_advisory_lock key of the one bzp writer (schema apply, ingest, refresh, swap)
// transaction lock around app.sql and docs.sql: `migrate` applies them without waiting for an ingest that holds LOCK
export const APP_LOCK = 0x70727a61;
export const NEXT = "bzp_next"; // a rebuild is written here; only a finished one replaces `bzp` (I6)
export const OLD = "bzp_old";
export const SCHEMA_FILE = SQL + "schema.sql";
const INDEXES_FILE = SQL + "indexes.sql"; // read-only speed-ups over schema.sql's tables: added without a rebuild
const APP_FILE = SQL + "app.sql"; // schema `app`: never rebuilt, so not in the fingerprint
const DOCS_FILE = SQL + "docs.sql"; // schema `doc` (ADR 0002): never rebuilt either
const BK_FILE = SQL + "bk.sql"; // schema `bk` (ADR 0005): re-fetched, never rebuilt from pages
const GRANTS_FILE = SQL + "grants.sql"; // schema `grants` (ADR 0007): the same

export type Conn = pg.Client | pg.PoolClient;
export type Queryable = Pick<pg.Client, "query" | "getTransactionStatus">;

const OPTIONS = "-c search_path=bzp -c timezone=UTC";

export function dsn(given?: string): string {
  const d = given || process.env.PRZETARGI_DSN;
  if (!d) {
    throw new ConfigError(
      "przetargi: PRZETARGI_DSN is not set; run `node --env-file=.env src/cli.ts …` " +
        "(copy .env.example to .env, then `docker compose up -d db`)",
    );
  }
  return d;
}

/** A connection to the index (`PRZETARGI_DSN`, no default); every write sits in `tx`. */
export async function connect(given?: string): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: dsn(given), options: OPTIONS });
  // a connection the server closes between queries (restart, terminate) emits "error"; unheard it ends the process,
  // heard the next query on it fails as usual
  c.on("error", (e) => logFailure("db connection", e));
  await c.connect();
  return c;
}

/** At most `size` connections set up as `connect` sets one up (the server's). */
export function pool(size: number, given?: string): pg.Pool {
  const p = new pg.Pool({ connectionString: dsn(given), options: OPTIONS, max: size });
  // an idle pooled connection the server closes is dropped by the pool; unheard, its "error" ends the process
  p.on("error", (e) => logFailure("db pool", e));
  return p;
}

/** Runs `fn` in a transaction: committed when it returns, rolled back when it throws. Inside an open transaction it
 * is a savepoint (as psycopg's nested `conn.transaction()`), so a caller's transaction is never committed early. */
export async function tx<T>(c: Queryable, fn: () => Promise<T>): Promise<T> {
  const nested = c.getTransactionStatus() !== "I";
  const sp = `sp_${++savepoints}`;
  await c.query(nested ? `SAVEPOINT ${sp}` : "BEGIN");
  try {
    const out = await fn();
    await c.query(nested ? `RELEASE SAVEPOINT ${sp}` : "COMMIT");
    return out;
  } catch (e) {
    await c.query(nested ? `ROLLBACK TO SAVEPOINT ${sp}` : "ROLLBACK").catch(() => {});
    throw e;
  }
}
let savepoints = 0;

/** Rows of one statement. */
export async function rows<T = unknown>(c: Queryable, sql: string, params: unknown[] = []): Promise<T[]> {
  return (await c.query(sql, params)).rows as T[];
}

/** The first row of one statement, or undefined. */
export async function one<T = unknown>(c: Queryable, sql: string, params: unknown[] = []): Promise<T | undefined> {
  return (await c.query(sql, params)).rows[0] as T | undefined;
}

/** A stored time as cards.json prints it: UTC, `Z`, a fraction only when it has one. null stays null. */
export function iso(t: string | Date | null | undefined): string | null {
  if (t == null) return null;
  if (t instanceof Date) return t.toISOString().replace(".000Z", "Z");
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}(?::?\d{2})?)?$/.exec(t.trim());
  if (!m) throw new Error(`not a timestamp: ${t}`);
  const [, day, time, frac = "", zone = "Z"] = m;
  if (zone === "Z" || /^\+00(:?00)?$/.test(zone)) return `${day}T${time}${frac}Z`;
  // another offset: through Date (milliseconds), then the original fraction's digits beyond them are lost
  return new Date(`${day}T${time}${frac}${zone.length === 3 ? zone + ":00" : zone}`).toISOString().replace(".000Z", "Z");
}

/** The one writer of `bzp`: a second caller waits; released when `fn` ends or the connection drops. */
export async function exclusive<T>(c: Queryable, fn: () => Promise<T>): Promise<T> {
  await c.query("SELECT pg_advisory_lock($1)", [LOCK]);
  try {
    return await fn();
  } finally {
    await c.query("SELECT pg_advisory_unlock($1)", [LOCK]).catch(() => {});
  }
}

/** The SQL files `applySchema` runs; only `schema` is fingerprinted (a change of it rebuilds the index). */
export interface SchemaFiles {
  schema: string;
  indexes: string;
  app: string;
  docs: string;
  bk: string;
  grants: string;
}
export const FILES: SchemaFiles = { schema: SCHEMA_FILE, indexes: INDEXES_FILE, app: APP_FILE, docs: DOCS_FILE, bk: BK_FILE, grants: GRANTS_FILE };

export function fingerprint(file = SCHEMA_FILE): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** The files that never rebuild the index, in the order they are applied. */
const unfingerprinted = (f: SchemaFiles) => [f.indexes, f.app, f.docs, f.bk, f.grants];
async function applyRest(c: Queryable, files: SchemaFiles, skip?: string): Promise<void> {
  for (const f of unfingerprinted(files).filter((x) => x !== skip)) await c.query(readFileSync(f, "utf8"));
}

/** indexes.sql, app.sql, docs.sql, bk.sql and grants.sql together: stored as schema app's comment, so `migrate` skips them when unchanged. */
export function sqlFingerprint(files = FILES): string {
  const h = createHash("sha256");
  for (const f of unfingerprinted(files)) h.update(readFileSync(f));
  return h.digest("hex");
}

const ident = (s: string) => `"${s.replaceAll('"', '""')}"`;

/** schema.sql with its fingerprint as the schema's comment, then app.sql, docs.sql, bk.sql and grants.sql
 * (forward-only, idempotent). */
export async function applySchema(c: Queryable, schema = "bzp", files = FILES): Promise<void> {
  await tx(c, async () => {
    await c.query(`CREATE SCHEMA IF NOT EXISTS ${ident(schema)}; SET LOCAL search_path TO ${ident(schema)}`);
    await c.query(readFileSync(files.schema, "utf8"));
    await c.query("SELECT pg_advisory_xact_lock($1)", [APP_LOCK]);
    await applyRest(c, files);
    await c.query(`COMMENT ON SCHEMA app IS '${sqlFingerprint(files)}'`);
    await c.query(`COMMENT ON SCHEMA ${ident(schema)} IS '${fingerprint(files.schema)}'`);
  });
}

/** Recompute `result_lot`: CONCURRENTLY once populated, plain before. Returns the mode. */
export async function refresh(c: Queryable): Promise<"concurrent" | "plain"> {
  const r = await one<{ relispopulated: boolean }>(
    c,
    "SELECT relispopulated FROM pg_class WHERE oid = 'result_lot'::regclass",
  );
  const populated = r!.relispopulated;
  await c.query(`REFRESH MATERIALIZED VIEW ${populated ? "CONCURRENTLY " : ""}result_lot`);
  return populated ? "concurrent" : "plain";
}

// Ingest: the raw BZP store → schema `bzp` (rebuildable, ADR 0001). Each page's rows go in one statement per table
// (`unnest` of one array per column), in one transaction per page.

const NOTICE = {
  bzp_number: "text", notice_type: "text", tender_id: "text", object_id: "text", published_at: "timestamptz",
  deadline_utc: "timestamptz", order_type: "text", main_cpv: "text", cpvs: "text", buyer_name: "text",
  buyer_id: "text", province: "text", title: "text", parsed: "int", platform_url: "text", description: "text",
  conditions_text: "text", conditions_status: "text", wadium_required: "int", wadium_text: "text",
  wadium_pln: "numeric", duration_days: "int", cn_number: "text", non_pln: "int", page_path: "text",
};
const LOT = {
  bzp_number: "text", part_no: "int", estimate_pln: "numeric", price_weight: "float8", weight_mode: "text",
  outcome: "text", cancel_reason: "text", offers: "int", lowest_pln: "numeric", winning_pln: "numeric",
  winner_name: "text", winner_id: "text", contract_pln: "numeric",
};
const CRITERION = { bzp_number: "text", part_no: "int", idx: "int", name: "text", weight: "float8", is_price: "int" };

/** INSERT of many rows: one array parameter per column. */
const insert = (table: string, cols: Record<string, string>) =>
  `INSERT INTO ${table}(${Object.keys(cols).join(",")}) SELECT * FROM unnest(` +
  Object.values(cols)
    .map((t, i) => `$${i + 1}::${t}[]`)
    .join(",") +
  ")";
const keys = Object.keys(NOTICE);
const UPSERT =
  insert("notice", NOTICE) +
  ` ON CONFLICT (bzp_number) DO UPDATE SET (${keys.slice(1).join(",")}) = ` +
  `(${keys
    .slice(1)
    .map((k) => "EXCLUDED." + k)
    .join(",")}) WHERE notice.published_at <= EXCLUDED.published_at RETURNING bzp_number`;

/** Column arrays of `items` for `insert`, a missing key as `missing(key)`. */
function columns(cols: Record<string, string>, items: object[], missing: (k: string) => unknown = () => null): unknown[][] {
  return Object.keys(cols).map((k) => items.map((x) => (x as Record<string, unknown>)[k] ?? missing(k)));
}

/** A notice as `store` writes it: the parser's row plus the page it came from. */
export type StoredNotice = Partial<bzp.Notice> &
  Pick<bzp.Notice, "bzp_number" | "notice_type" | "tender_id" | "object_id" | "published_at"> & { page_path: string };
export type Parsed = [StoredNotice, Partial<bzp.Lot>[], bzp.Criterion[]];

/** One page of (notice, lots, criteria): latest published_at wins per bzp_number; an older version is ignored, an
 * equal one (re-read page, or the same number twice in one page) replaces. */
export async function store(c: Queryable, page: Parsed[]): Promise<void> {
  const last = new Map<string, Parsed>();
  for (const item of page) {
    const prev = last.get(item[0].bzp_number);
    if (!prev || Temporal.Instant.compare(bzp.instant(prev[0].published_at), bzp.instant(item[0].published_at)) <= 0) {
      last.set(item[0].bzp_number, item);
    }
  }
  const notices = [...last.values()].map(([n]) => n);
  const zero = (k: string) => (k === "parsed" || k === "non_pln" ? 0 : null);
  const accepted = (await rows<{ bzp_number: string }>(c, UPSERT, columns(NOTICE, notices, zero))).map((r) => r.bzp_number);
  const kept = accepted.map((b) => last.get(b)!);
  await c.query("DELETE FROM lot WHERE bzp_number = ANY($1)", [accepted]);
  await c.query("DELETE FROM criterion WHERE bzp_number = ANY($1)", [accepted]);
  await c.query(insert("lot", LOT), columns(LOT, kept.flatMap(([, lots]) => lots)));
  const cpvs = kept.flatMap(([n]) => Object.entries(n.cpv_names ?? {}));
  await c.query(insert("cpv", { code: "text", name: "text" }) + " ON CONFLICT DO NOTHING", [
    cpvs.map(([code]) => code),
    cpvs.map(([, name]) => name),
  ]);
  await c.query(insert("criterion", CRITERION), columns(CRITERION, kept.flatMap(([, , crit]) => crit)));
}

/** The finished rebuild replaces `bzp` in one committed rename; the DROP runs after it, so only this writer waits for
 * readers still holding the old tables. Only the writer lock's holder swaps: a plain ingest let in during the DROP
 * would write into `bzp_old` and lose its pages. */
export async function swap(c: Queryable): Promise<void> {
  const held = await one<{ n: number }>(
    c,
    "SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND classid = 0 " +
      "AND objid::bigint = $1 AND objsubid = 1 AND pid = pg_backend_pid()",
    [LOCK],
  );
  if (!held!.n) throw new Error("swap outside the writer lock (db.exclusive)");
  await tx(c, async () => {
    await c.query(`ALTER SCHEMA bzp RENAME TO ${OLD}`);
    await c.query(`ALTER SCHEMA ${NEXT} RENAME TO bzp`);
  });
  await c.query(`DROP SCHEMA ${OLD} CASCADE`);
}

const TYPES = ["ContractNotice", "TenderResultNotice", "NoticeUpdateNotice"] as const;
export interface IngestStats {
  files: number;
  skipped: number;
  rows: Record<(typeof TYPES)[number], number>;
  refresh: "concurrent" | "plain";
  rebuild: boolean;
}
export interface IngestOptions {
  rebuildAll?: boolean;
  files?: SchemaFiles;
}

/** Raw pages not yet read → `bzp` under the writer lock, then the `result_lot` refresh; a rebuild (asked, or `bzp`
 * built from another schema.sql) fills `bzp_next` and swaps it in only on success (I6). */
/** Whether `bzp` is missing or carries `files.schema`'s fingerprint (applySchema runs on it as it is); else ingest
 * rebuilds. Read under the writer lock. */
async function current(c: Queryable, files: SchemaFiles): Promise<boolean> {
  const stored = await one<{ d: string | null }>(
    c,
    "SELECT obj_description(oid, 'pg_namespace') AS d FROM pg_namespace WHERE nspname = 'bzp'",
  );
  return stored === undefined || stored.d === fingerprint(files.schema);
}

/** The schemas the auth service and the app server need, without reading a page (`przetargi migrate`, the compose
 * one-shot `auth`, `app` and `ingest` start after): the whole schema on a fresh or current index; on an index whose
 * schema.sql changed only app.sql and docs.sql (the rebuild stays ingest's). Under the writer lock, so its grants on
 * the cluster-wide roles never race an ingest's. Returns whether the index awaits that rebuild. */
export async function migrate(c: Queryable, files = FILES): Promise<{ rebuildPending: boolean }> {
  const stored = await one<{ d: string | null }>(c, "SELECT obj_description(oid, 'pg_namespace') AS d FROM pg_namespace WHERE nspname = 'bzp'");
  if (stored !== undefined && stored.d === fingerprint(files.schema)) {
    // the index is current: only app.sql and docs.sql, under their own lock, so a compose `up` while the daily ingest
    // holds LOCK (a refresh of result_lot runs for minutes) does not keep auth and app from starting
    // and only when they changed: their grants on the index wait for an ingest's open transaction (a refresh of
    // result_lot holds the rows they update), so a plain restart must not run them
    const applied = await one<{ d: string | null }>(c, "SELECT obj_description(oid, 'pg_namespace') AS d FROM pg_namespace WHERE nspname = 'app'");
    if (applied?.d === sqlFingerprint(files)) return { rebuildPending: false };
    await tx(c, async () => {
      await c.query("SELECT pg_advisory_xact_lock($1)", [APP_LOCK]);
      await c.query("SET LOCAL search_path TO bzp"); // app.sql grants `serve` the index it reads
      await applyRest(c, files);
      await c.query(`COMMENT ON SCHEMA app IS '${sqlFingerprint(files)}'`);
    });
    return { rebuildPending: false };
  }
  return exclusive(c, async () => {
    if (await current(c, files)) {
      await applySchema(c, "bzp", files);
      return { rebuildPending: false };
    }
    await tx(c, async () => {
      await c.query("SET LOCAL search_path TO bzp"); // app.sql grants `serve` the index it reads
      // not indexes.sql: it may name a column only the rebuilt tables have, and auth and app start after this
      await applyRest(c, files, files.indexes);
    });
    return { rebuildPending: true };
  });
}

export async function ingest(c: Queryable, rawRoot: string, { rebuildAll = false, files = FILES }: IngestOptions = {}): Promise<IngestStats> {
  return exclusive(c, async () => {
    if (!rebuildAll && (await current(c, files))) {
      await applySchema(c, "bzp", files);
      return { ...(await ingestPages(c, rawRoot)), rebuild: false };
    }
    // the old index only has to exist for the swap; a changed schema.sql may not apply to it
    await c.query("CREATE SCHEMA IF NOT EXISTS bzp");
    await c.query(`DROP SCHEMA IF EXISTS ${NEXT}, ${OLD} CASCADE`); // left by a failed rebuild or a crash before DROP
    await applySchema(c, NEXT, files);
    let stats: IngestStats;
    try {
      await c.query(`SET search_path TO ${NEXT}`);
      stats = { ...(await ingestPages(c, rawRoot)), rebuild: true };
    } finally {
      await c.query("SET search_path TO bzp").catch(() => {}); // a broken connection: keep the real error
    }
    await swap(c);
    return stats;
  });
}

const utf8 = new TextDecoder("utf-8", { fatal: true });
const Page = z.array(z.unknown());

/** <root>/<type>/<day>/ directories in path order. */
function dayDirs(root: string): string[] {
  const dirs = (p: string) =>
    existsSync(p) ? readdirSync(p).filter((n) => statSync(path.join(p, n)).isDirectory()) : [];
  return dirs(root)
    .sort()
    .flatMap((t) => dirs(path.join(root, t)).sort().map((d) => `${t}/${d}`));
}

/** Every page not yet read into the schema on the search_path, then its refresh. */
async function ingestPages(c: Queryable, root: string): Promise<Omit<IngestStats, "rebuild">> {
  const counts = Object.fromEntries(TYPES.map((t) => [t, 0])) as IngestStats["rows"];
  let files = 0;
  let skipped = 0;
  await c.query("SET synchronous_commit = off"); // derived data: a crash loses only the last pages, re-read next run
  const read = new Set((await rows<{ path: string }>(c, "SELECT path FROM ingested WHERE day_done = 1")).map((r) => r.path));
  for (const day of dayDirs(root)) {
    const done = existsSync(path.join(root, day, ".done")); // checked before listing: a done day's page set is final
    for (const name of readdirSync(path.join(root, day)).filter((n) => /^page-.*\.json\.gz$/su.test(n)).sort()) {
      const rel = `${day}/${name}`;
      if (read.has(rel)) continue;
      let recs: unknown[];
      try {
        recs = Page.parse(JSON.parse(utf8.decode(gunzipSync(readFileSync(path.join(root, rel))))));
      } catch (e) {
        if (done) throw e;
        skipped += 1; // a non-done day: counted, retried on the next ingest
        continue;
      }
      const parsed: Parsed[] = recs.map((rec) => {
        const [notice, lots, criteria] = bzp.parse(rec);
        const type = notice.notice_type as keyof IngestStats["rows"];
        if (!(type in counts)) throw new Error(`unknown noticeType ${JSON.stringify(type)} in ${rel}`);
        counts[type] += 1;
        return [{ ...notice, page_path: rel }, lots, criteria];
      });
      await tx(c, async () => {
        // one transaction per page: an interrupted ingest resumes at the next page
        await store(c, parsed);
        await c.query(
          "INSERT INTO ingested VALUES ($1, $2, $3) ON CONFLICT (path) DO UPDATE " +
            "SET rows = EXCLUDED.rows, day_done = EXCLUDED.day_done",
          [rel, recs.length, done ? 1 : 0],
        );
      });
      files += 1;
    }
  }
  return { files, skipped, rows: counts, refresh: await refresh(c) };
}
