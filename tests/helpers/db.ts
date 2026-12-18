// DB tests run on the compose Postgres (PRZETARGI_TEST_DSN from the environment, else the repo's .env): one database
// per test file (node --test runs each file in its own process) with the schemas applied, dropped when the file ends;
// `withConn` gives a test one connection inside a transaction rolled back at its end.
import { existsSync, readFileSync } from "node:fs";
import { after } from "node:test";
import pg from "pg";
import * as db from "../../src/db.ts";
import { ROOT } from "../../src/paths.ts";

// a test that reaches db.connect() without a DSN never writes the real index
delete process.env.PRZETARGI_DSN;

/** A test setting from the environment, else from the repo's .env; missing or empty fails hard. */
export function setting(key: string, hint: string): string {
  let value = process.env[key];
  if (!value && existsSync(ROOT + ".env")) {
    for (const line of readFileSync(ROOT + ".env", "utf8").split("\n")) {
      if (line.trimStart().startsWith("#") || !line.includes("=")) continue;
      const [k, ...v] = line.split("=");
      if (k === key) value = v.join("=").replace(/^"(.*)"$/, "$1");
    }
  }
  if (!value) throw new Error(`${key} is not set: ${hint}`);
  return value;
}

export const serverDsn = () => setting("PRZETARGI_TEST_DSN", "cp .env.example .env && docker compose up -d db");

const made: string[] = [];
let admin: pg.Client | undefined;

// registered at import, so it runs when the file's tests end: `after` called inside a test would run after that test
after(async () => {
  if (!admin) return;
  for (const name of made) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.end();
});

/** A fresh database on the test server, dropped when this file's tests end; returns its DSN. */
export async function createDatabase(suffix = ""): Promise<string> {
  if (!admin) {
    admin = new pg.Client({ connectionString: serverDsn() });
    await admin.connect();
  }
  const name = `przetargi_test_${process.pid}${suffix}`;
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
  made.push(name);
  const url = new URL(serverDsn());
  url.pathname = "/" + name;
  return url.toString();
}

let schemaDsn: Promise<string> | undefined;
const SCHEMA_APPLY_LOCK = 0x7a747374;

/** This file's database with the schemas applied (created once per file). */
export function testDsn(): Promise<string> {
  schemaDsn ??= (async () => {
    const dsn = await createDatabase();
    const c = await db.connect(dsn);
    // app.sql grants on the cluster-wide roles: two files applying it at once fail with "tuple concurrently updated",
    // so the applies queue on one lock of the server's admin database (advisory locks are per database)
    await admin!.query("SELECT pg_advisory_lock($1)", [SCHEMA_APPLY_LOCK]);
    try {
      await db.applySchema(c);
    } finally {
      await admin!.query("SELECT pg_advisory_unlock($1)", [SCHEMA_APPLY_LOCK]);
      await c.end();
    }
    return dsn;
  })();
  return schemaDsn;
}

/** Runs `fn` on a connection inside a transaction that is rolled back afterwards. */
export async function withConn<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = await db.connect(await testDsn());
  await c.query("BEGIN");
  try {
    return await fn(c);
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    await c.end();
  }
}
