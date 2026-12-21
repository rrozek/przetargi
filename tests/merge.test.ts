// The merge of two accounts in SQL (app.merge, ADR 0008 § 5, S5): all or nothing, the conflict rule, what moves, what is
// united, the recording rule, the erasure of the merged account, the catalogue's fail-closed rule and the locks. The
// auth service's side (both sessions, the page) is tests/auth/merge.test.ts. Each test name says the regression it catches.
import assert from "node:assert/strict";
import { test } from "node:test";
import type pg from "pg";
import * as db from "../src/db.ts";
import * as store from "../src/store.ts";
import { testDsn, withConn } from "./helpers/db.ts";

const AT = Temporal.Instant.from("2026-12-21T12:00:00Z");

/** The tables of Better Auth that app.merge touches, as the auth service creates them (only the columns used here). */
async function authSchema(c: pg.Client) {
  await c.query(`CREATE SCHEMA IF NOT EXISTS auth;
    CREATE TABLE IF NOT EXISTS auth."user"(id text PRIMARY KEY, email text NOT NULL UNIQUE);
    CREATE TABLE IF NOT EXISTS auth.session(id text PRIMARY KEY, token text NOT NULL, "userId" text NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS auth.account(id text PRIMARY KEY, "providerId" text NOT NULL, "userId" text NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS auth.verification(id text PRIMARY KEY, identifier text NOT NULL, value text NOT NULL)`);
}

/** Two accounts with a session and a sign-in each; `b` also a reset link, an invite row and a queued mail. */
async function accounts(c: pg.Client, a: string, b: string) {
  await authSchema(c);
  for (const id of [a, b]) {
    await c.query(`INSERT INTO auth."user"(id, email) VALUES ($1, $1 || '@example.test')`, [id]);
    await c.query(`INSERT INTO auth.session(id, token, "userId") VALUES ($1 || '-s', $1 || '-t', $1)`, [id]);
    await c.query(`INSERT INTO auth.account(id, "providerId", "userId") VALUES ($1 || '-pw', 'credential', $1), ($1 || '-g', 'google', $1)`, [id]);
    await c.query(`INSERT INTO app.access(user_id, product, at) VALUES ($1, $2, now())`, [id, id === a ? "tenders" : "grants"]);
    await c.query(`INSERT INTO app.terms_acceptance(user_id, product, terms_version, privacy_version, at) VALUES ($1, $2, 'v', 'p', now())`, [id, id === a ? "tenders" : "grants"]);
  }
  await c.query(`INSERT INTO auth.verification(id, identifier, value) VALUES ('r', 'reset-password:x', $1), ('other', 'state', '{}')`, [b]);
  await c.query(`SELECT app.add_invite('code-b', $1 || '@example.test', 'grants')`, [b]);
  await c.query(`INSERT INTO app.mail_outbox(address, subject, text, html) VALUES ($1 || '@example.test', 's', 't', 'h')`, [b]);
}
const ins = (c: pg.Client, sql: string, ...args: unknown[]) => c.query(sql, args);
const tenders = (c: pg.Client, user: string) => ins(c, "INSERT INTO app.profile(user_id, version, doc, at) VALUES ($1, 1, '{}', now())", user);
const grants = (c: pg.Client, user: string) =>
  ins(c, "INSERT INTO app.grant_company(user_id, version, doc, at) VALUES ($1, 1, '{}', now())", user).then(() =>
    ins(c, "INSERT INTO app.grant_application(user_id, call_key, snapshot, status, at) VALUES ($1, 'fe:1', '{}', 'rozwazam', now())", user));
const call = (c: pg.Client, user: string) =>
  ins(c, "INSERT INTO app.tool_call(user_id, at, tool, client, ms, outcome, args, full_args, reply) VALUES ($1, now(), 't', 'c', 1, 'ok', '{}', 'a', 'r')", user);
const count = async (c: pg.Client, sql: string, ...args: unknown[]) => (await db.one<{ n: number }>(c, `SELECT count(*)::int AS n FROM ${sql}`, args))!.n;
/** Every row of every table of schema app and of the auth tables, to prove that a refusal changed nothing. */
async function everything(c: pg.Client) {
  const tables = await db.rows<{ t: string }>(c, `SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname IN ('app', 'auth') ORDER BY 1`);
  const out: Record<string, unknown> = {};
  for (const { t } of tables) out[t] = (await db.one<{ j: unknown }>(c, `SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)::text), '[]') AS j FROM ${t} x`))!.j;
  return out;
}
const merge = (c: pg.Client, a: string, b: string) => store.merge(c, a, b);

test("a merge moves every app row of the merged account, unites access and acceptances, and erases its account, sign-ins and reset links", async () => {
  await withConn(async (c) => {
    await accounts(c, "a", "b");
    await tenders(c, "a");
    await grants(c, "b");
    await call(c, "b");
    await ins(c, "INSERT INTO app.shared_conversation(user_id, url, at) VALUES ('b', 'https://claude.ai/share/x', now())");
    assert.equal(await merge(c, "a", "b"), "merged");
    const tables = await db.rows<{ t: string }>(c, "SELECT table_name AS t FROM information_schema.columns WHERE table_schema = 'app' AND column_name = 'user_id'");
    for (const { t } of tables) assert.equal(await count(c, `app.${t} WHERE user_id = 'b'`), 0, t);
    assert.deepEqual([await count(c, "app.grant_company WHERE user_id = 'a'"), await count(c, "app.grant_application WHERE user_id = 'a'"),
      await count(c, "app.tool_call WHERE user_id = 'a'"), await count(c, "app.shared_conversation WHERE user_id = 'a'"), await count(c, "app.profile WHERE user_id = 'a'")], [1, 1, 1, 1, 1]);
    assert.deepEqual((await db.rows<{ product: string }>(c, "SELECT product FROM app.access WHERE user_id = 'a' ORDER BY 1")).map((r) => r.product), ["grants", "tenders"]);
    assert.deepEqual((await db.rows<{ product: string }>(c, "SELECT product FROM app.terms_acceptance WHERE user_id = 'a' ORDER BY 1")).map((r) => r.product), ["grants", "tenders"]);
    // b is gone with its sessions, password and Google link, reset link, invite row and queued mail; a keeps its own
    assert.deepEqual([await count(c, `auth."user" WHERE id = 'b'`), await count(c, `auth.session WHERE "userId" = 'b'`), await count(c, `auth.account WHERE "userId" = 'b'`),
      await count(c, "auth.verification WHERE value = 'b'"), await count(c, "app.invite WHERE email = 'b@example.test'"), await count(c, "app.mail_outbox WHERE address = 'b@example.test'")], [0, 0, 0, 0, 0, 0]);
    assert.deepEqual([await count(c, `auth.session WHERE "userId" = 'a'`), await count(c, `auth.account WHERE "userId" = 'a'`), await count(c, "auth.verification")], [1, 2, 1]);
    // the tombstone names where b went: a write of b's still-valid token stores nothing, and a restore merges it again
    assert.ok(await store.deleted(c, "b"));
    assert.deepEqual((await store.merges(c)).map((m) => [m.sub, m.merged_into, m.at.length]), [["b", "a", 15]]);
    await assert.rejects(new store.UserStore(c, "b", AT).shareConversation("https://claude.ai/share/y", null), store.Deleted);
  });
});

test("both accounts holding data of one product: refused with the product named, and nothing changes; access alone is not data", async () => {
  for (const [product, seed] of [["tenders", tenders], ["grants", grants]] as const) {
    await withConn(async (c) => {
      await accounts(c, "a", "b");
      await seed(c, "a");
      await seed(c, "b");
      await call(c, "b");
      const before = await everything(c);
      assert.equal(await merge(c, "a", "b"), `conflict:${product}`);
      assert.deepEqual(await everything(c), before);
    });
  }
  await withConn(async (c) => {
    await accounts(c, "a", "b");
    await ins(c, "INSERT INTO app.access(user_id, product, at) VALUES ('a', 'grants', now()), ('b', 'tenders', now())"); // both sites on both, no data
    await tenders(c, "a");
    await grants(c, "a");
    assert.equal(await merge(c, "a", "b"), "merged");
  });
});

test("recording off on either account stays off after the merge and clears what was recorded on both; on and on keeps it", async () => {
  for (const [offOn, expected] of [["b", { off: true, kept: 0 }], ["a", { off: true, kept: 0 }], [null, { off: false, kept: 2 }]] as const) {
    await withConn(async (c) => {
      await accounts(c, "a", "b");
      await call(c, "a");
      await call(c, "b");
      if (offOn) await ins(c, "INSERT INTO app.recording(user_id, enabled, at) VALUES ($1, false, now())", offOn);
      assert.equal(await merge(c, "a", "b"), "merged");
      assert.equal(!(await new store.UserStore(c, "a", AT).recording()), expected.off, String(offOn));
      assert.equal(await count(c, "app.tool_call WHERE user_id = 'a' AND (full_args IS NOT NULL OR reply IS NOT NULL)"), expected.kept, String(offOn));
      assert.equal(await count(c, "app.recording WHERE user_id = 'b'"), 0);
    });
  }
});

test("an app table with a user_id and no merge rule makes the merge fail, changing nothing", async () => {
  await withConn(async (c) => {
    await accounts(c, "a", "b");
    await grants(c, "b");
    await c.query("CREATE TABLE app.something_new(user_id text, x int)");
    await c.query("SAVEPOINT s");
    await assert.rejects(merge(c, "a", "b"), /no merge rule for app\.something_new/);
    await c.query("ROLLBACK TO SAVEPOINT s");
    assert.equal(await count(c, "app.grant_company WHERE user_id = 'b'"), 1);
    assert.equal(await count(c, `auth."user" WHERE id = 'b'`), 1);
  });
});

test("the same account, a deleted one or one missing in auth is no merge", async () => {
  await withConn(async (c) => {
    await accounts(c, "a", "b");
    assert.equal(await merge(c, "a", "a"), "same");
    await ins(c, "INSERT INTO app.deleted_user(sub, at) VALUES ('b', now())");
    assert.equal(await merge(c, "a", "b"), "gone");
    assert.equal(await merge(c, "a", "nobody"), "gone");
    assert.equal(await count(c, `auth."user" WHERE id = 'b'`), 1);
  });
});

test("the accounts merged into one, also through one merged into it, are found for its deletion", async () => {
  await withConn(async (c) => {
    await accounts(c, "a", "b");
    await c.query(`INSERT INTO auth."user"(id, email) VALUES ('c', 'c@example.test')`);
    assert.equal(await merge(c, "b", "c"), "merged");
    assert.equal(await merge(c, "a", "b"), "merged");
    assert.deepEqual(await store.mergedInto(c, "a"), ["b", "c"]);
    assert.deepEqual(await store.mergedInto(c, "c"), []);
  });
});

/** Two connections on committed data of `ids` (unique per test), cleaned up after. */
async function live<T>(ids: string[], fn: (one: pg.Client, two: pg.Client) => Promise<T>): Promise<T> {
  const [one, two] = [await db.connect(await testDsn()), await db.connect(await testDsn())];
  try {
    await authSchema(one).catch(() => {}); // created once; a concurrent create of the same table fails harmlessly here
    for (const id of ids) await one.query(`INSERT INTO auth."user"(id, email) VALUES ($1, $1 || '@example.test')`, [id]);
    return await fn(one, two);
  } finally {
    for (const id of ids) {
      for (const t of ["profile", "grant_company", "shared_conversation", "access"]) await one.query(`DELETE FROM app.${t} WHERE user_id = $1`, [id]);
      await one.query(`DELETE FROM app.deleted_user WHERE sub = $1`, [id]);
      await one.query(`DELETE FROM auth."user" WHERE id = $1`, [id]);
    }
    await one.end();
    await two.end();
  }
}

test("two merges of one pair at once: one merges, the other finds it gone; neither deadlocks", async () => {
  await live(["race-a", "race-b"], async (one, two) => {
    const results = await Promise.all([merge(one, "race-a", "race-b"), merge(two, "race-b", "race-a")]);
    assert.deepEqual(results.sort(), ["gone", "merged"]);
  });
});

test("a write of the merged account waiting on the merge stores nothing; one of the remaining account lands after it", async () => {
  await live(["wr-a", "wr-b"], async (one, two) => {
    await one.query("BEGIN");
    assert.equal(await merge(one, "wr-a", "wr-b"), "merged");
    const late = new store.UserStore(two, "wr-b", AT).shareConversation("https://claude.ai/share/late", null);
    const kept = (async () => {
      const three = await db.connect(await testDsn());
      try {
        await new store.UserStore(three, "wr-a", AT).shareConversation("https://claude.ai/share/a", null);
      } finally {
        await three.end();
      }
    })();
    await new Promise((r) => setTimeout(r, 200)); // both writes now wait on the merge's locks
    await one.query("COMMIT");
    await assert.rejects(late, store.Deleted);
    await kept;
    assert.equal(await count(one, "app.shared_conversation WHERE user_id = 'wr-a'"), 1);
  });
});

test("a merge racing the deletion of the merged account: whichever is first, nothing of it is left", async () => {
  await live(["del-a", "del-b"], async (one, two) => {
    await ins(one, "INSERT INTO app.grant_company(user_id, version, doc, at) VALUES ('del-b', 1, '{}', now())");
    await one.query("BEGIN");
    await new store.UserStore(one, "del-b", AT).delete(); // holds b's lock, tombstone written
    const merged = merge(two, "del-a", "del-b");
    await new Promise((r) => setTimeout(r, 200));
    await one.query("COMMIT");
    assert.equal(await merged, "gone");
    assert.equal(await count(one, "app.grant_company WHERE user_id IN ('del-a', 'del-b')"), 0);
  });
});

test("a merge racing the deletion of the merged account by the auth service: the merge waits, finds it gone and moves nothing", async () => {
  await live(["auth-a", "auth-b"], async (one, two) => {
    await ins(one, "INSERT INTO app.grant_company(user_id, version, doc, at) VALUES ('auth-b', 1, '{}', now())");
    await one.query("BEGIN");
    await one.query(`DELETE FROM auth."user" WHERE id = 'auth-b'`); // the internal listener's deletion, not yet committed
    const merged = merge(two, "auth-a", "auth-b");
    await new Promise((r) => setTimeout(r, 200));
    await one.query("COMMIT");
    assert.equal(await merged, "gone");
    assert.equal(await count(one, "app.grant_company WHERE user_id = 'auth-a'"), 0);
  });
});
