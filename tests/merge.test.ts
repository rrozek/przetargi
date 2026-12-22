// The merge of two accounts in SQL (app.merge, ADR 0008 § 5, S5): all or nothing, the conflict rule, what moves, what is
// united, the recording rule, the erasure of the merged account, the catalogue's fail-closed rule and the locks. The
// auth service's side (both sessions, the page) is tests/auth/merge.test.ts. Each test name says the regression it catches.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type pg from "pg";
import * as cli from "../src/cli.ts";
import * as db from "../src/db.ts";
import * as store from "../src/store.ts";
import { fakeAuth, settings } from "./helpers/auth.ts";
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

/** Two accounts with a session and a sign-in each; `b` also a reset link, the code it used and a queued mail. */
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
  await c.query(`UPDATE app.invite SET used_at = now() WHERE code_hash = app.invite_hash('code-b')`);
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

test("merge-replay after a restore: B goes into A; B in the backup and not mergeable is deleted and named with its e-mail; B left halfway by a failed replay is deleted and named; B not in it, or the same, is nothing", async (t) => {
  const fake = await fakeAuth();
  t.after(async () => {
    mock.restoreAll();
    await fake.close();
  });
  settings("https://przetargi.example.test", fake.url);
  /** `przetargi merge-replay <merged> <into>` on `c`: what it printed and whom it deleted through the auth service. */
  const replay = async (c: pg.Client, merged = "b", into = "a") => {
    const out: string[] = [];
    mock.method(cli.io, "connect", async () => c);
    mock.method(cli.io, "close", async () => {});
    mock.method(cli.io, "out", (line: string) => out.push(line));
    fake.deleted.length = 0;
    await cli.main(["merge-replay", merged, into]);
    return { out: out.join("\n"), deleted: [...fake.deleted] };
  };
  await withConn(async (c) => { // both there: merged, in that direction
    await accounts(c, "a", "b");
    await grants(c, "b");
    const r = await replay(c);
    assert.deepEqual([r.deleted, await count(c, "app.grant_company WHERE user_id = 'a'"), await store.deleted(c, "b"), await store.deleted(c, "a")], [[], 1, true, false]);
    assert.equal(r.out, "merge-replay: b merged into a");
  });
  // b is in the backup but cannot be merged: it never comes back, it is deleted and the line says so for restore.sh's summary
  for (const why of ["conflict", "a missing", "a deleted"]) {
    await withConn(async (c) => {
      await accounts(c, "a", "b");
      if (why === "conflict") await tenders(c, "a").then(() => tenders(c, "b"));
      else if (why === "a missing") await ins(c, `DELETE FROM auth."user" WHERE id = 'a'`);
      else await ins(c, "INSERT INTO app.deleted_user(sub, at) VALUES ('a', now())");
      const r = await replay(c);
      assert.deepEqual(r.deleted, ["b"], why);
      // with b's e-mail, read before the deletion: the owner's only way to reach the person (H2)
      assert.match(r.out, /^merge-replay: NOT REPLAYED b into a \((conflict:tenders|gone)\), deleting b <b@example\.test>$/m, why);
      assert.equal(await count(c, "app.profile WHERE user_id = 'a'"), why === "conflict" ? 1 : 0, why); // a keeps its own
    });
  }
  // b's account deleted by an earlier replay that failed before its app rows went (no tombstone yet): deleted now and
  // named, the e-mail pointed to in the earlier run's output; a rerun after that says nothing
  await withConn(async (c) => {
    await accounts(c, "a", "b");
    await grants(c, "b");
    await ins(c, `DELETE FROM auth."user" WHERE id = 'b'`);
    const r = await replay(c);
    assert.deepEqual(r.deleted, ["b"]);
    assert.equal(r.out.split("\n")[0], "merge-replay: NOT REPLAYED b into a (gone), deleting b <e-mail in the output of the earlier run>");
    assert.deepEqual([await count(c, "app.grant_company WHERE user_id = 'b'"), await count(c, "app.access WHERE user_id = 'b'"), await store.deleted(c, "b")], [0, 0, true]);
    assert.deepEqual(await replay(c), { out: "", deleted: [] });
  });
  // b not in the backup (made after it, or merged or deleted before it), or the same account: nothing to do, nothing said
  for (const why of ["b made after the backup", "b merged before the backup", "same"]) {
    await withConn(async (c) => {
      await accounts(c, "a", "b");
      if (why !== "same") await ins(c, `DELETE FROM auth."user" WHERE id = 'b'`);
      if (why === "b made after the backup") for (const t of ["access", "terms_acceptance"]) await ins(c, `DELETE FROM app.${t} WHERE user_id = 'b'`); // nothing of b at all
      if (why === "b merged before the backup") await ins(c, "INSERT INTO app.deleted_user(sub, at, merged_into) VALUES ('b', now(), 'a')");
      const r = why === "same" ? await replay(c, "a", "a") : await replay(c);
      assert.deepEqual([r.out, r.deleted], ["", []], why);
    });
  }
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

/** One row of `table` for `user`: the data tables of each product (app.merge_rules()) and the moved ones. */
const ROW: Record<string, string> = {
  assessment: "INSERT INTO app.assessment(user_id, bzp_number, company_sha, basis_published_at, answer, client, at) VALUES ($1, 'n', 's', now(), '{}', 'c', now())",
  bid: "INSERT INTO app.bid(user_id, tender_id, line, at) VALUES ($1, 't', '{}', now())",
  card_set: "INSERT INTO app.card_set(user_id, run_id, doc, reasons, at) VALUES ($1, 'r', '{}', '{}', now())",
  dossier: "INSERT INTO app.dossier(user_id, version, doc, at) VALUES ($1, 1, '{}', now())",
  feedback: "INSERT INTO app.feedback(user_id, line, at) VALUES ($1, '{}', now())",
  market_report: "INSERT INTO app.market_report(user_id, at, profile_version, schema, doc, inputs) VALUES ($1, now(), 1, 1, '{}', '{}')",
  profile: "INSERT INTO app.profile(user_id, version, doc, at) VALUES ($1, 1, '{}', now())",
  report: "INSERT INTO app.report(user_id, profile_version, md, at) VALUES ($1, 1, 'm', now())",
  grant_application: "INSERT INTO app.grant_application(user_id, call_key, snapshot, status, at) VALUES ($1, 'fe:1', '{}', 'rozwazam', now())",
  grant_company: "INSERT INTO app.grant_company(user_id, version, doc, at) VALUES ($1, 1, '{}', now())",
  grant_item: "INSERT INTO app.grant_item(user_id, call_key, key, doc, at) VALUES ($1, 'fe:1', 'p-1', '{}', now())",
  shared_conversation: "INSERT INTO app.shared_conversation(user_id, url, at) VALUES ($1, 'https://claude.ai/share/x', now())",
  tool_call: "INSERT INTO app.tool_call(user_id, at, tool, client, ms, outcome, args, full_args, reply, context) VALUES ($1, now(), 't', 'c', 1, 'ok', '{}', 'a', 'r', 'x')",
};
const PRODUCT_OF: Record<string, string> = {
  assessment: "tenders", bid: "tenders", card_set: "tenders", dossier: "tenders", feedback: "tenders", market_report: "tenders", profile: "tenders",
  report: "tenders", grant_application: "grants", grant_company: "grants", grant_item: "grants",
};

test("each table is data of its product as ADR 0008 § 5 lists it: one row of it on both accounts is a conflict, on b alone it moves", async () => {
  for (const [table, product] of Object.entries(PRODUCT_OF)) {
    await withConn(async (c) => {
      await accounts(c, "a", "b");
      await ins(c, ROW[table], "a");
      await ins(c, ROW[table], "b");
      assert.equal(await merge(c, "a", "b"), `conflict:${product}`, table);
    });
    await withConn(async (c) => {
      await accounts(c, "a", "b");
      await (product === "tenders" ? grants(c, "a") : tenders(c, "a")); // a holds the other product's data
      await ins(c, ROW[table], "b");
      assert.equal(await merge(c, "a", "b"), "merged", table);
      assert.equal(await count(c, `app.${table} WHERE user_id = 'a'`), 1, table);
    });
  }
});

test("the call log, shared conversations, the recording switch and acceptances of one version on both accounts never block a merge", async () => {
  await withConn(async (c) => {
    await accounts(c, "a", "b");
    for (const id of ["a", "b"]) {
      await ins(c, ROW.shared_conversation, id);
      await ins(c, ROW.tool_call, id);
      await ins(c, "INSERT INTO app.recording(user_id, enabled, at) VALUES ($1, true, now())", id);
      await ins(c, "INSERT INTO app.access(user_id, product, at) VALUES ($1, 'tenders', now()) ON CONFLICT DO NOTHING", id);
      await ins(c, "INSERT INTO app.terms_acceptance(user_id, product, terms_version, privacy_version, at) VALUES ($1, 'tenders', 'v', 'p', now()) ON CONFLICT DO NOTHING", id);
    }
    assert.equal(await merge(c, "a", "b"), "merged");
    assert.deepEqual([await count(c, "app.shared_conversation WHERE user_id = 'a'"), await count(c, "app.tool_call WHERE user_id = 'a'"),
      await count(c, "app.recording WHERE user_id = 'a'"), await count(c, "app.terms_acceptance WHERE user_id = 'a'")], [2, 2, 1, 2]);
  });
});

test("b's acceptances and access keep the time they were given, and recording stays off since the time it was switched off", async () => {
  await withConn(async (c) => {
    await accounts(c, "a", "b");
    await ins(c, "UPDATE app.terms_acceptance SET at = '2026-12-01T10:00:00Z' WHERE user_id = 'b'");
    await ins(c, "UPDATE app.access SET at = '2026-12-02T10:00:00Z' WHERE user_id = 'b'");
    assert.equal(await merge(c, "a", "b"), "merged");
    assert.equal(await count(c, "app.terms_acceptance WHERE user_id = 'a' AND product = 'grants' AND at = '2026-12-01T10:00:00Z'"), 1);
    assert.equal(await count(c, "app.access WHERE user_id = 'a' AND product = 'grants' AND at = '2026-12-02T10:00:00Z'"), 1);
  });
  // [a's switch, b's switch] -> when a's is off since: b's time when only b switched it off, a's own when a did; whichever
  // row the table holds first (b's first: what a scan without an order would then pick)
  for (const [a, b, since] of [[null, false, "B"], [true, false, "B"], [false, false, "A"], [false, null, "A"], [false, true, "A"]] as const) {
    for (const bFirst of [false, true]) {
      await withConn(async (c) => {
        await accounts(c, "a", "b");
        const at = { A: "2026-11-01T10:00:00Z", B: "2026-11-02T10:00:00Z" };
        const rows = [["a", a, at.A], ["b", b, at.B]] as const;
        for (const [id, on, when] of bFirst ? [...rows].reverse() : rows)
          if (on !== null) await ins(c, "INSERT INTO app.recording(user_id, enabled, at) VALUES ($1, $2, $3)", id, on, when);
        assert.equal(await merge(c, "a", "b"), "merged");
        assert.equal(await count(c, "app.recording WHERE user_id = 'a' AND NOT enabled AND at = $1", at[since]), 1, `${a} ${b} b first: ${bFirst}`);
      });
    }
  }
});

test("recording explicitly on for a and off for b ends off, and the recorded context goes with the arguments and replies", async () => {
  await withConn(async (c) => {
    await accounts(c, "a", "b");
    await ins(c, ROW.tool_call, "a");
    await ins(c, ROW.tool_call, "b");
    await ins(c, "INSERT INTO app.recording(user_id, enabled, at) VALUES ('a', true, now()), ('b', false, now())");
    assert.equal(await merge(c, "a", "b"), "merged");
    assert.equal(await new store.UserStore(c, "a", AT).recording(), false);
    assert.equal(await count(c, "app.tool_call WHERE user_id = 'a' AND (full_args IS NOT NULL OR reply IS NOT NULL OR context IS NOT NULL)"), 0);
  });
});

test("a merge erases every invite row with b's address, used or not, as a deletion does, and b's reset link; nobody else's", async () => {
  await withConn(async (c) => {
    await accounts(c, "a", "b");
    await c.query(`SELECT app.add_invite('code-b-2', 'B@example.test', 'tenders')`); // sent to b's address, not used yet
    await c.query(`SELECT app.add_invite('code-a', 'a@example.test', 'grants')`);
    await ins(c, `INSERT INTO auth.verification(id, identifier, value) VALUES ('r-a', 'reset-password:y', 'a')`);
    assert.equal(await merge(c, "a", "b"), "merged");
    assert.deepEqual(await db.rows(c, "SELECT email FROM app.invite ORDER BY 1"), [{ email: "a@example.test" }]);
    assert.deepEqual((await db.rows<{ id: string }>(c, "SELECT id FROM auth.verification ORDER BY id")).map((r) => r.id), ["other", "r-a"]);
  });
});

test("a tombstoned a is no merge either, and nothing of b moves", async () => {
  await withConn(async (c) => {
    await accounts(c, "a", "b");
    await grants(c, "b");
    await ins(c, "INSERT INTO app.deleted_user(sub, at) VALUES ('a', now())");
    assert.equal(await merge(c, "a", "b"), "gone");
    assert.equal(await count(c, "app.grant_company WHERE user_id = 'b'"), 1);
  });
});

test("merge_preview says per product which account holds data, in the order (a, b), and whether either switched recording off", async () => {
  await withConn(async (c) => {
    await accounts(c, "a", "b");
    await tenders(c, "a");
    await grants(c, "b");
    const preview = async () => (await db.one<{ p: unknown }>(c, "SELECT app.merge_preview('a', 'b') AS p"))!.p;
    assert.deepEqual(await preview(), { tenders: [true, false], grants: [false, true], recording_off: false });
    await ins(c, "INSERT INTO app.recording(user_id, enabled, at) VALUES ('b', false, now())");
    assert.deepEqual(await preview(), { tenders: [true, false], grants: [false, true], recording_off: true });
    await ins(c, "UPDATE app.recording SET user_id = 'a'"); // off on a alone: b's recorded content is erased too, so the page says it
    assert.equal(((await preview()) as { recording_off: boolean }).recording_off, true);
    // a product of products.json (the auth service's list) without a key here would make /merge fail
    assert.deepEqual(Object.keys((await preview()) as object).filter((k) => k !== "recording_off").sort(), [...store.PRODUCTS].sort());
  });
});

test("only role auth may run the merge and its preview; the app server's role serve may not", async () => {
  await withConn(async (c) => {
    const may = async (role: string, fn: string) => (await db.one<{ x: boolean }>(c, "SELECT has_function_privilege($1, $2, 'EXECUTE') AS x", [role, fn]))!.x;
    for (const fn of ["app.merge(text, text)", "app.merge_preview(text, text)", "app.forget_mail(text)"]) {
      assert.deepEqual([await may("auth", fn), await may("serve", fn), await may("public", fn)], [true, false, false], fn);
    }
  });
});

test("two merges of one pair in opposite directions behind a held lock: one merges, the other finds it gone, no deadlock", async () => {
  await live(["dl-a", "dl-b"], async (one, two) => {
    const three = await db.connect(await testDsn());
    try {
      await three.query("BEGIN");
      await three.query("SELECT pg_advisory_xact_lock($1, hashtext('dl-a'))", [store.USER_LOCK]); // a write of dl-a in progress
      const results = Promise.all([merge(one, "dl-a", "dl-b"), new Promise((r) => setTimeout(r, 100)).then(() => merge(two, "dl-b", "dl-a"))]);
      await new Promise((r) => setTimeout(r, 300)); // both wait now, in that order
      await three.query("COMMIT");
      assert.deepEqual((await results).sort(), ["gone", "merged"]);
    } finally {
      await three.end();
    }
  });
});

test("a write of the remaining account in progress when the merge starts: the merge waits for it and then sees its data", async () => {
  await live(["wa-a", "wa-b"], async (one, two) => {
    await ins(one, ROW.profile, "wa-b");
    await two.query("BEGIN");
    await new store.UserStore(two, "wa-a", AT).saveProfile({}); // its lock is held until the COMMIT below
    const merged = merge(one, "wa-a", "wa-b");
    await new Promise((r) => setTimeout(r, 200));
    await two.query("COMMIT");
    assert.equal(await merged, "conflict:tenders");
  });
});
