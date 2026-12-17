// Postgres access: connections set up one way (search_path bzp, UTC, numbers and times as the code reads them), the
// one writer lock of schema `bzp`, the schema apply, and the `result_lot` refresh (docs/architecture.md, ADR 0001).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { SQL } from "./paths.ts";

import { ConfigError } from "./config.ts";

// Money is numeric(15,2): read as a JS number, as Python read it as a float; storage stays exact. Counts (int8) are
// numbers. Times stay the strings Postgres sends (UTC session): a JS Date drops the microseconds BZP stamps carry,
// and a stamp read back and compared (assessment.basis_published_at) must equal the stored one. `iso` formats them.
pg.types.setTypeParser(pg.types.builtins.NUMERIC, (v) => Number.parseFloat(v));
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number.parseInt(v, 10));
pg.types.setTypeParser(pg.types.builtins.TIMESTAMPTZ, (v) => v);
pg.types.setTypeParser(pg.types.builtins.TIMESTAMP, (v) => v);
pg.types.setTypeParser(pg.types.builtins.DATE, (v) => v);

export const LOCK = 0x70727a74; // pg_advisory_lock key of the one bzp writer (schema apply, ingest, refresh, swap)
export const NEXT = "bzp_next"; // a rebuild is written here; only a finished one replaces `bzp` (I6)
export const OLD = "bzp_old";
export const SCHEMA_FILE = SQL + "schema.sql";
const APP_FILE = SQL + "app.sql"; // schema `app`: never rebuilt, so not in the fingerprint
const DOCS_FILE = SQL + "docs.sql"; // schema `doc` (ADR 0002): never rebuilt either

export type Conn = pg.Client | pg.PoolClient;
export type Queryable = Pick<pg.Client, "query">;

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
  await c.connect();
  return c;
}

/** At most `size` connections set up as `connect` sets one up (the server's). */
export function pool(size: number, given?: string): pg.Pool {
  return new pg.Pool({ connectionString: dsn(given), options: OPTIONS, max: size });
}

/** Runs `fn` in a transaction: committed when it returns, rolled back when it throws. */
export async function tx<T>(c: Queryable, fn: () => Promise<T>): Promise<T> {
  await c.query("BEGIN");
  try {
    const out = await fn();
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  }
}

/** Rows of one statement. */
export async function rows<T = any>(c: Queryable, sql: string, params: unknown[] = []): Promise<T[]> {
  return (await c.query(sql, params)).rows as T[];
}

/** The first row of one statement, or undefined. */
export async function one<T = any>(c: Queryable, sql: string, params: unknown[] = []): Promise<T | undefined> {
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

export function fingerprint(): string {
  return createHash("sha256").update(readFileSync(SCHEMA_FILE)).digest("hex");
}

const ident = (s: string) => `"${s.replaceAll('"', '""')}"`;

/** schema.sql with its fingerprint as the schema's comment, then app.sql and docs.sql (forward-only, idempotent). */
export async function applySchema(c: Queryable, schema = "bzp"): Promise<void> {
  await tx(c, async () => {
    await c.query(`CREATE SCHEMA IF NOT EXISTS ${ident(schema)}; SET LOCAL search_path TO ${ident(schema)}`);
    await c.query(readFileSync(SCHEMA_FILE, "utf8"));
    await c.query(readFileSync(APP_FILE, "utf8"));
    await c.query(readFileSync(DOCS_FILE, "utf8"));
    await c.query(`COMMENT ON SCHEMA ${ident(schema)} IS '${fingerprint()}'`);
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
