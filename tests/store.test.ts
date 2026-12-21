// store.ts and the app.sql migrations on the compose Postgres. Each test name says the regression it catches.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import * as db from "../src/db.ts";
import * as market from "../src/market.ts";
import { ROOT, SQL } from "../src/paths.ts";
import * as store from "../src/store.ts";
import * as telemetry from "../src/telemetry.ts";
import { createDatabase, testDsn, withConn } from "./helpers/db.ts";
import { VECTOR } from "./helpers/invite.ts";

const BASIS = "2026-11-02 08:00:00+00";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const NOW = "2026-12-17T10:00:00Z";
const AT = Temporal.Instant.from(NOW);

/** Everything one user can read back from the store. */
async function written(s: store.UserStore) {
  return [await s.profile(), await s.feedback(), await s.answers([["2026/BZP 1", "sha", BASIS]], "v1"), await s.cardSets(),
    await s.report()];
}
const line = (card: string, rating: object, reason = "") => ({ card_id: card, run_id: "2026-11-07", reason, at: NOW, ...rating });

test("two users never see each other's rows (H1)", async () => {
  await withConn(async (c) => {
    const [a, b] = [new store.UserStore(c, "user-a", AT), new store.UserStore(c, "user-b", AT)];
    const empty = await written(b);
    assert.deepEqual(empty, [undefined, [], {}, [], undefined]);
    await a.saveProfile({ limits: { max_cards: 10 } });
    await a.addFeedback(line("bzp:2026/BZP 1", { verdict: "bad" }));
    await a.saveAssessment("2026/BZP 1", "sha", BASIS, { fit: 3 }, "claude-code", "v1");
    await a.saveCardSet("2026-11-07", { cards: ["a"] }, { x: "y" });
    await a.saveReport(1, "raport A");
    assert.deepEqual(await written(b), empty);
    const mine = await written(a);
    assert.deepEqual((mine[0] as any).doc, { limits: { max_cards: 10 } });
    assert.deepEqual((mine[2] as any)["2026/BZP 1"].answer, { fit: 3 });
    await b.saveProfile({ limits: { max_cards: 20 } }); // same keys as A's rows, other user
    await b.saveAssessment("2026/BZP 1", "sha", BASIS, { fit: 9 }, "claude-ai", "v1");
    await b.saveCardSet("2026-11-07", { cards: ["b"] }, {});
    await b.saveReport(1, "raport B");
    assert.deepEqual(await written(a), mine);
  });
});

test("I17: profile and dossier versions count per user from 1, without gaps, and only the newest stay", async () => {
  await withConn(async (c) => {
    const [a, b] = [new store.UserStore(c, "user-a", AT), new store.UserStore(c, "user-b", AT)];
    assert.equal(await a.saveProfile({ n: 1 }), 1);
    assert.equal(await b.saveProfile({ n: 1 }), 1); // a global sequence gave 2 („wersja 5” on a first profile)
    for (let i = 2; i <= store.PROFILE_VERSIONS + 2; i++) assert.equal(await a.saveProfile({ n: i }), i);
    const kept = await db.rows<any>(c, "SELECT version FROM app.profile WHERE user_id = 'user-a' ORDER BY version");
    assert.deepEqual(kept.map((r) => r.version), Array.from({ length: store.PROFILE_VERSIONS }, (_x, i) => i + 3));
    assert.deepEqual(await a.profile(), { version: store.PROFILE_VERSIONS + 2, doc: { n: store.PROFILE_VERSIONS + 2 } });
    assert.equal(await b.saveDossier({ d: 1 }), 1);
    assert.equal(await a.saveDossier({ d: 1 }), 1);
    assert.equal(await a.saveDossier({ d: 2 }), 2);
  });
});

test("I17: two saves of one user at once get two consecutive versions, not a duplicate key", async () => {
  const dsn = await testDsn();
  const [c1, c2] = [await db.connect(dsn), await db.connect(dsn)];
  const user = `user-race-${process.pid}`;
  try {
    const versions: number[] = [];
    for (let i = 0; i < 3; i++) // one save per connection at a time; the two connections race
      versions.push(...(await Promise.all([c1, c2].map((c) => new store.UserStore(c, user, AT).saveProfile({ i })))));
    assert.deepEqual(versions.sort(), [1, 2, 3, 4, 5, 6]);
  } finally {
    await c1.query("DELETE FROM app.profile WHERE user_id = $1", [user]);
    await c1.end();
    await c2.end();
  }
});

test("a migration renumbers profile and dossier versions written by the global sequence and remaps reports", async () => {
  const c = await db.connect(await createDatabase("_versions"));
  try {
    const appSql = readFileSync(SQL + "app.sql", "utf8");
    const base = appSql.slice(0, appSql.indexOf("-- ADR 0004 § 3.11"));
    assert.ok(base.length > 1000 && base.length < appSql.length);
    await c.query("CREATE SCHEMA bzp");
    await c.query(base); // schema app as the Python code left it
    for (const u of ["a", "b", "a", "b", "a", "c"]) {
      await c.query("INSERT INTO app.profile(user_id, doc, at) VALUES ($1, '{}', now())", [u]);
      await c.query("INSERT INTO app.dossier(user_id, doc, at) VALUES ($1, '{}', now())", [u]);
    }
    await c.query("DELETE FROM app.profile WHERE user_id = 'c'"); // c's only profile was dropped: its report points nowhere
    await c.query(
      "INSERT INTO app.report(user_id, profile_version, md, at) VALUES ('a', 5, 'r', now()), ('b', 2, 'r', now()), ('c', 6, 'r', now())",
    );
    const state = async () => [
      await db.rows(c, "SELECT user_id, version FROM app.profile ORDER BY 1, 2"),
      await db.rows(c, "SELECT user_id, version FROM app.dossier ORDER BY 1, 2"),
      await db.rows(c, "SELECT user_id, profile_version FROM app.report ORDER BY 1"),
    ];
    await db.applySchema(c);
    const want = [
      [{ user_id: "a", version: 1 }, { user_id: "a", version: 2 }, { user_id: "a", version: 3 },
        { user_id: "b", version: 1 }, { user_id: "b", version: 2 }],
      [{ user_id: "a", version: 1 }, { user_id: "a", version: 2 }, { user_id: "a", version: 3 },
        { user_id: "b", version: 1 }, { user_id: "b", version: 2 }, { user_id: "c", version: 1 }],
      [{ user_id: "a", profile_version: 3 }, { user_id: "b", profile_version: 1 }, { user_id: "c", profile_version: 0 }],
    ];
    assert.deepEqual(await state(), want);
    await db.applySchema(c); // forward-only and idempotent: a second apply changes nothing
    assert.deepEqual(await state(), want);
    assert.equal(await new store.UserStore(c, "a", AT).saveProfile({}), 4);
    assert.equal(await db.one<any>(c, "SELECT to_regclass('app.profile_version_seq') AS s").then((r) => r.s), null);
  } finally {
    await c.end();
  }
});

test("a can_bid rating replaces the card's line but keeps its verdict and chips; a verdict keeps the can_bid", async () => {
  await withConn(async (c) => {
    const s = new store.UserStore(c, "user-a", AT);
    await s.addFeedback(line("bzp:1", { verdict: "bad", exclude: { buyer_id: ["b1"] } }, "szpital"));
    await s.addFeedback(line("bzp:2", { verdict: "good" }));
    await s.addFeedback(line("bzp:1", { can_bid: "nie" }, "brak referencji"));
    assert.deepEqual(await s.feedback(), [
      line("bzp:2", { verdict: "good" }),
      line("bzp:1", { can_bid: "nie", verdict: "bad", exclude: { buyer_id: ["b1"] } }, "brak referencji"),
    ]);
    await s.addFeedback(line("bzp:1", { verdict: "good" }));
    assert.deepEqual((await s.feedback())[1], line("bzp:1", { verdict: "good", can_bid: "nie" }));
  });
});

test("an invite stores only the hash and the normalised email", async () => {
  await withConn(async (c) => {
    const code = await store.invite(c, " Osoba@Example.com ", "grants");
    assert.deepEqual(await db.rows(c, "SELECT code_hash, email, product, used_at FROM app.invite"),
      [{ code_hash: sha(code), email: "osoba@example.com", product: "grants", used_at: null }]);
  });
});

test("the invite rule has one implementation: app.sql's functions, as store.ts and the auth hook call them (M5)", async () => {
  await withConn(async (c) => {
    assert.deepEqual(await db.one(c, "SELECT app.invite_hash($1) AS hash, app.invite_email($2) AS email",
      [VECTOR.typedCode, VECTOR.typedEmail]), { hash: VECTOR.hash, email: VECTOR.email });
    assert.equal(VECTOR.hash, sha(VECTOR.code)); // the stored hash of a code store.invite returns is its sha256
    // what the auth hook does with what the person typed: an unused code is found, used once, the address normalised
    await c.query("SELECT app.add_invite($1, $2, 'tenders')", [VECTOR.code, "kto@example.com"]);
    assert.equal((await db.one<any>(c, "SELECT app.invite_unused($1, 'tenders') AS u", [VECTOR.typedCode]))!.u, true);
    assert.equal(await join(c, VECTOR.typedCode, "tenders", "user-a", VECTOR.typedEmail), true);
    assert.equal(await join(c, VECTOR.code, "tenders", "user-b", "inny@example.com"), false);
    assert.deepEqual(await db.rows(c, "SELECT code_hash, email, used_at IS NOT NULL AS used FROM app.invite"),
      [{ code_hash: VECTOR.hash, email: VECTOR.email, used: true }]);
    assert.equal(await store.revokeInvite(c, VECTOR.typedCode), false); // used: stays
    await c.query("SELECT app.forget_invites($1)", [VECTOR.typedEmail]); // account deletion finds it by the address
    assert.deepEqual(await db.rows(c, "SELECT 1 FROM app.invite"), []);
  });
});

/** app.join as the auth service calls it. */
const join = async (c: db.Queryable, code: string, product: string, user: string, email = "a@example.com", terms: string | null = "2026-12-18") =>
  (await db.one<{ j: boolean }>(c, "SELECT app.join($1, $2, $3, $4, $5, '2026-12-19') AS j", [code, product, user, email, terms]))!.j;
/** Everything app.join writes. */
const joined = async (c: db.Queryable) => [
  await db.rows(c, "SELECT product, email, used_at IS NOT NULL AS used FROM app.invite ORDER BY 1, 2"),
  await db.rows(c, "SELECT user_id, product FROM app.access ORDER BY 1, 2"),
  await db.rows(c, "SELECT user_id, product, terms_version, privacy_version FROM app.terms_acceptance ORDER BY 1, 2"),
];

test("a code gives access to its own product once, with the acceptance recorded or not at all (ADR 0008, S2, S3)", async () => {
  await withConn(async (c) => {
    const code = await store.invite(c, "kto@example.com", "grants");
    const before = await joined(c);
    assert.equal(await join(c, code, "tenders", "user-a"), false); // a code of the other product stays unused
    await assert.rejects(db.tx(c, () => join(c, code, "grants", "user-a", "a@example.com", null)), /null value/); // no acceptance, no access
    assert.deepEqual(await joined(c), before);
    assert.equal(await join(c, code, "grants", "user-a"), true);
    const after = [[{ product: "grants", email: "a@example.com", used: true }], [{ user_id: "user-a", product: "grants" }],
      [{ user_id: "user-a", product: "grants", terms_version: "2026-12-18", privacy_version: "2026-12-19" }]];
    assert.deepEqual(await joined(c), after);
    assert.equal(await join(c, code, "grants", "user-b"), false); // a used code opens nothing
    assert.deepEqual(await joined(c), after);
    // the same versions accepted on the other product are a second acceptance
    assert.equal(await join(c, await store.invite(c, "kto@example.com", "tenders"), "tenders", "user-a"), true);
    assert.deepEqual((await joined(c))[2].map((r: any) => r.product), ["grants", "tenders"]);
    // an account that has the product keeps the next code unused
    const spare = await store.invite(c, "spare@example.com", "tenders");
    assert.equal(await join(c, spare, "tenders", "user-a"), false);
    assert.equal(await store.revokeInvite(c, spare), true);
  });
});

test("two accounts using one code at once: one gets access, the other nothing (ADR 0008, S2)", async () => {
  const dsn = await testDsn();
  const [c1, c2] = [await db.connect(dsn), await db.connect(dsn)];
  const users = [`user-race-1-${process.pid}`, `user-race-2-${process.pid}`];
  try {
    const code = await store.invite(c1, "race@example.com", "grants");
    await c1.query("BEGIN"); // the first use is not committed when the second starts
    assert.equal(await join(c1, code, "grants", users[0]), true);
    const second = join(c2, code, "grants", users[1]);
    await new Promise((r) => setTimeout(r, 100));
    await c1.query("COMMIT");
    assert.equal(await second, false);
    assert.deepEqual(await db.rows(c1, "SELECT user_id FROM app.access WHERE user_id = ANY($1)", [users]), [{ user_id: users[0] }]);
  } finally {
    for (const table of ["access", "terms_acceptance"]) await c1.query(`DELETE FROM app.${table} WHERE user_id = ANY($1)`, [users]);
    await c1.query("DELETE FROM app.invite");
    await c1.end();
    await c2.end();
  }
});

/** The SQL files of the last commit before app.access (4b0f64a). */
const BEFORE_ACCESS = Object.fromEntries(Object.entries(db.FILES).map(([key, file]) =>
  [key, `${ROOT}tests/fixtures/sql-before-access/${path.basename(file)}`])) as unknown as db.SchemaFiles;
const accessRows = async (c: db.Queryable) =>
  (await db.rows<any>(c, "SELECT user_id, product FROM app.access ORDER BY 1, 2")).map((r) => `${r.user_id} ${r.product}`);

test("accounts from before access per product keep the tenders, and grants when they used them; later applies add nothing (ADR 0008, S7)", async () => {
  const c = await db.connect(await createDatabase("_access"));
  try {
    await db.applySchema(c, "bzp", BEFORE_ACCESS);
    await c.query(`CREATE SCHEMA auth; CREATE TABLE auth."user"(id text PRIMARY KEY, email text NOT NULL);
      INSERT INTO auth."user" SELECT x, x || '@example.com' FROM unnest(ARRAY['plain', 'company', 'application', 'item', 'erased']) x;
      INSERT INTO app.deleted_user VALUES ('erased', now());
      INSERT INTO app.grant_company VALUES ('company', 1, '{}', now()), ('no-account', 1, '{}', now());
      INSERT INTO app.grant_application VALUES ('application', 'fe:1', '{}', 'rozwazam', NULL, now());
      INSERT INTO app.grant_item VALUES ('item', 'fe:1', 'p-1', '{}', now());
      INSERT INTO app.invite(code_hash, email, used_at) VALUES (app.invite_hash('used'), 'plain@example.com', now()), (app.invite_hash('sent'), 'b@example.com', NULL),
        (app.invite_hash('sent-2'), 'c@example.com', NULL);
      SELECT app.accept_terms('plain', '2026-12-18', '2026-12-18')`);
    const old = ["application grants", "application tenders", "company grants", "company tenders", "item grants", "item tenders", "plain tenders"];
    assert.deepEqual(await db.migrate(c), { rebuildPending: false });
    assert.deepEqual(await accessRows(c), old);
    assert.deepEqual(await db.rows(c, "SELECT user_id, product FROM app.terms_acceptance"), [{ user_id: "plain", product: "tenders" }]); // none invented
    assert.equal(await join(c, "used", "tenders", "x"), false);
    assert.equal(await join(c, "sent", "tenders", "sent"), true); // a code sent before the change opens the tenders
    // a grants-only account made later never gets the tenders
    const code = await store.invite(c, "g@example.com", "grants");
    // the functions an auth image from before app.join calls during the deploy: a grants code opens nothing, a tenders one the tenders
    const says = async (sql: string, ...args: string[]) => (await db.one<{ x: boolean }>(c, `SELECT ${sql} AS x`, args))!.x;
    assert.equal(await says("app.invite_unused($1)", code), false);
    assert.equal(await says("app.invite_unused($1, 'tenders')", code), false);
    assert.equal(await says("app.use_invite($1, 'g@example.com')", code), false);
    assert.equal(await says("app.invite_unused($1, 'grants')", code), true);
    assert.equal(await says("app.invite_unused($1)", "sent-2"), true);
    assert.equal(await says("app.use_invite($1, 'c@example.com')", "sent-2"), true);
    await c.query("SELECT app.accept_terms('old-image', '2026-12-18', '2026-12-18')");
    assert.deepEqual((await accessRows(c)).filter((r) => r.startsWith("old-image")), ["old-image tenders"]);
    assert.equal(await join(c, code, "grants", "grants-only"), true);
    await c.query(`INSERT INTO auth."user" VALUES ('grants-only', 'g@example.com'), ('sent', 'b@example.com'), ('old-image', 'c@example.com')`);
    await db.applySchema(c);
    assert.deepEqual(await accessRows(c), [...old, "grants-only grants", "old-image tenders", "sent tenders"].sort());
  } finally {
    await c.end();
  }
});

test("a backup from before access per product, restored by restore.sh, is migrated before the stack serves it", async () => {
  const script = readFileSync(ROOT + "deploy/restore.sh", "utf8");
  const clear = /exec -T db psql .*-c "([^"]+)"/.exec(script)!;
  assert.ok(clear.index < script.indexOf("pg_restore -U")); // a failure in between must not leave the old tables marked as current
  const c = await db.connect(await createDatabase("_restore"));
  try {
    await db.applySchema(c);
    await c.query(clear[1]);
    // what `pg_restore -n app --clean` of that dump leaves: its tables, the schema's comment untouched
    await c.query("DO $$ DECLARE t text; BEGIN FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'app' LOOP EXECUTE format('DROP TABLE app.%I CASCADE', t); END LOOP; END $$");
    await c.query("DO $$ DECLARE f text; BEGIN FOR f IN SELECT p.oid::regprocedure FROM pg_proc p WHERE pronamespace = 'app'::regnamespace LOOP EXECUTE 'DROP FUNCTION ' || f || ' CASCADE'; END LOOP; END $$");
    await c.query(readFileSync(BEFORE_ACCESS.app, "utf8"));
    await c.query(`CREATE SCHEMA auth; CREATE TABLE auth."user"(id text PRIMARY KEY); INSERT INTO auth."user" VALUES ('plain')`);
    await db.migrate(c);
    assert.deepEqual(await accessRows(c), ["plain tenders"]);
  } finally {
    await c.end();
  }
});

test("revoking an address's invites deletes only its unused codes", async () => {
  await withConn(async (c) => {
    await store.invite(c, "a@example.com", "tenders");
    await store.invite(c, "a@example.com", "grants");
    const [used, other] = [await store.invite(c, "a@example.com", "tenders"), await store.invite(c, "b@example.com", "tenders")];
    await c.query("UPDATE app.invite SET used_at = now() WHERE code_hash = $1", [sha(used)]);
    assert.equal(await store.revokeInvitesOf(c, " A@Example.com "), 2);
    const left = await db.rows<any>(c, "SELECT code_hash FROM app.invite ORDER BY 1");
    assert.deepEqual(left.map((r) => r.code_hash), [sha(used), sha(other)].sort());
  });
});

test("revoking an invite deletes only that unused code", async () => {
  await withConn(async (c) => {
    const [sent, failed] = [await store.invite(c, "a@example.com", "tenders"), await store.invite(c, "a@example.com", "tenders")];
    const used = await store.invite(c, "b@example.com", "tenders");
    await c.query("UPDATE app.invite SET used_at = now() WHERE code_hash = $1", [sha(used)]);
    assert.equal(await store.revokeInvite(c, failed), true);
    assert.equal(await store.revokeInvite(c, failed), false);
    assert.equal(await store.revokeInvite(c, used), false);
    const left = await db.rows<any>(c, "SELECT code_hash FROM app.invite ORDER BY 1");
    assert.deepEqual(left.map((r) => r.code_hash), [sha(sent), sha(used)].sort());
  });
});

for (const userId of ["", null, 7]) {
  test(`the store refuses an empty or non-string user id: ${JSON.stringify(userId)}`, async () => {
    await withConn(async (c) => assert.throws(() => new store.UserStore(c, userId, AT), TypeError));
  });
}

test("the mail outbox drain returns due mails oldest first, deletes them and drops expired ones unsent", async () => {
  await withConn(async (c) => {
    const add = (to: string, at: string) =>
      c.query("INSERT INTO app.mail_outbox(address, subject, text, html, at) VALUES ($1, 's', 't', '<p>h</p>', $2)", [to, at]);
    await add("b@example.com", "2026-12-17T09:30:00Z");
    await add("old@example.com", "2026-12-17T08:59:59Z"); // past the hour: its reset link has expired
    await add("a@example.com", "2026-12-17T09:59:00Z");
    assert.deepEqual(await store.drainMailOutbox(c, NOW), [
      { to: "b@example.com", subject: "s", text: "t", html: "<p>h</p>" },
      { to: "a@example.com", subject: "s", text: "t", html: "<p>h</p>" },
    ]);
    assert.deepEqual(await db.rows(c, "SELECT * FROM app.mail_outbox"), []);
    assert.deepEqual(await store.drainMailOutbox(c, NOW), []);
  });
});

test("full recording is on for an account that never switched it, off only after the person's switch", async () => {
  await withConn(async (c) => {
    const [a, b] = [new store.UserStore(c, "user-a", AT), new store.UserStore(c, "user-b", AT)];
    assert.deepEqual([await a.recording(), await b.recording()], [true, true]); // no row: on (owner decision 2026-12-18)
    await a.setRecording(false);
    assert.deepEqual([await a.recording(), await b.recording()], [false, true]);
    await a.setRecording(true);
    assert.equal(await a.recording(), true);
  });
});

test("a shared conversation link is stored with the caller's time and listed for the owner", async () => {
  await withConn(async (c) => {
    await new store.UserStore(c, "user-a", AT).shareConversation("https://claude.ai/share/abc-12345678", null);
    await new store.UserStore(c, "user-b", AT.add({ minutes: 1 })).shareConversation("https://claude.ai/share/def-12345678", "zły termin");
    const lines = (await store.sharedConversations(c, AT.add({ hours: 1 }).toString())).map((x) => JSON.parse(x));
    assert.deepEqual(lines, [
      { user: "user-a", at: "2026-12-17T10:00:00+00:00", url: "https://claude.ai/share/abc-12345678", komentarz: null },
      { user: "user-b", at: "2026-12-17T10:01:00+00:00", url: "https://claude.ai/share/def-12345678", komentarz: "zły termin" },
    ]);
    assert.deepEqual(await store.sharedConversations(c, AT.add({ hours: 24 * 8 }).toString(), 7), []);
    await new store.UserStore(c, "user-a", AT).delete();
    assert.deepEqual(await store.sharedConversations(c, AT.add({ hours: 1 }).toString()), [lines[1]].map((x) => JSON.stringify(x)));
  });
});

test("the sign-up consent writes only a first answer, never over the person's later one (review m2)", async () => {
  await withConn(async (c) => {
    const s = new store.UserStore(c, "user-a", AT);
    await c.query("SELECT app.record_signup_consent('user-a', true)"); // forward-only: no caller since 2026-12-18
    assert.equal(await s.recording(), true);
    await s.setRecording(false);
    await c.query("SELECT app.record_signup_consent('user-a', true)"); // a replayed or forged hook call
    assert.equal(await s.recording(), false);
    await s.setRecording(true); // set_recording still changes it
    assert.equal(await s.recording(), true);
  });
});

test("T23: delete-user leaves no app rows of the user, keeps the other's, writes the tombstone", async () => {
  await withConn(async (c) => {
    for (const u of ["user-a", "user-b"]) {
      const s = new store.UserStore(c, u, AT);
      await s.saveProfile({ p: 1 });
      await s.addFeedback(line("bzp:X", { verdict: "bad" }));
      await s.saveAssessment("X", "sha", BASIS, { fit: 1 }, "client", "v1");
      await s.saveCardSet("2026-12-10", { cards: [] }, {});
      await s.saveMarket(market.report({ generatedAt: Temporal.Instant.from(NOW), dataAsOf: null, profileVersion: 1,
        segments: [market.segment("all", "Wszystkie", [], [], Temporal.Instant.from(NOW))], tables: {} as never }), {}, "raport");
      await s.saveDossier({ firma: { nazwa: "Firma", nip: "5270010985" } });
      await s.addBidLine("ocds-x", { rodzaj: "status", status: "rozwazana" });
      await s.saveGrantCompany(() => ({ zatrudnienie: 12 }));
      await s.saveGrantApplication("fe:x", () => ({ application: { snapshot: {}, status: "rozwazam", form: null }, items: new Map([["p-1", {}]]) }));
      await telemetry.record(c, { user: u, at: NOW, client: "client", tool: "get_profile", ms: 5, outcome: "ok", replyChars: 10 });
      await s.setRecording(true);
      await s.shareConversation("https://claude.ai/share/abc-12345678", "komentarz");
      assert.equal(await join(c, await store.invite(c, u, "tenders"), "tenders", u), true); // auth's sign-up hook: access and acceptance
    }
    const tables = (await db.rows<any>(c, "SELECT table_name FROM information_schema.columns WHERE table_schema = 'app' AND " +
      "column_name = 'user_id'")).map((r) => r.table_name);
    assert.equal(tables.length, 16);
    const count = async (u: string) => {
      let n = 0;
      for (const t of tables) n += (await db.one<any>(c, `SELECT count(*) AS n FROM app.${t} WHERE user_id = $1`, [u])).n;
      return n;
    };
    assert.equal(await new store.UserStore(c, "user-a", AT).delete(), 16);
    assert.deepEqual([await count("user-a"), await count("user-b")], [0, 16]); // app.shared_conversation, app.terms_acceptance,
    // app.market_report (ADR 0006 § 7), app.access (ADR 0008) too
    assert.deepEqual([await store.deleted(c, "user-a"), await store.deleted(c, "user-b")], [true, false]);
    await assert.rejects(new store.UserStore(c, "user-a", AT).saveProfile({}), store.Deleted); // a token issued before
    assert.equal(await join(c, await store.invite(c, "a@example.com", "tenders"), "tenders", "user-a"), false); // nor is access given back
  });
});

test("bid lines are capped per tender, oldest first", async () => {
  await withConn(async (c) => {
    const s = new store.UserStore(c, "user-a", AT);
    for (let i = 0; i < store.MAX_BID_LINES; i++) await s.addBidLine("t1", { i });
    await assert.rejects(s.addBidLine("t1", { i: -1 }), store.Capped);
    await s.addBidLine("t2", [1]); // a JSON array stays one jsonb value
    assert.deepEqual((await s.bidLines("t2")).map((r) => r.line), [[1]]);
    assert.equal((await s.bidLines()).length, store.MAX_BID_LINES + 1);
    assert.equal(await s.forgetBid("t1"), store.MAX_BID_LINES);
  });
});

test("effective profiles fold each user's feedback into their latest profile", async () => {
  await withConn(async (c) => {
    const s = new store.UserStore(c, "user-a", AT);
    await s.saveProfile({ v: 1 });
    await s.saveProfile({ v: 2 });
    await s.addFeedback(line("bzp:1", { verdict: "good", boost: { cpv: ["72"] } }));
    const [version, folded] = (await store.effectiveProfiles(c, AT)).get("user-a")!;
    assert.equal(version, 2);
    assert.deepEqual([folded.v, folded.boost.cpv, folded.feedback.verdicts], [2, { "72": 1 }, { "bzp:1": "good" }]);
  });
});

test("profile versions name their author (ADR 0006 § 2); a row from before reads as null; the agent's last read is found", async () => {
  await withConn(async (c) => {
    const s = new store.UserStore(c, "user-a", AT);
    await s.saveProfile({ n: 1 });
    await s.saveProfile({ n: 2 }, "claude-ai");
    await new store.UserStore(c, "user-a", AT.add({ minutes: 5 })).saveProfile({ n: 3 }, "panel");
    const v = await s.profileVersions();
    assert.deepEqual(v.map((x) => [x.version, x.author, x.doc]), [[3, "panel", { n: 3 }], [2, "claude-ai", { n: 2 }], [1, null, { n: 1 }]]);
    assert.equal(v[0].at, AT.add({ minutes: 5 }).toString());
    assert.deepEqual(await s.profile(), { version: 3, doc: { n: 3 } }); // the latest, as before
    assert.equal(await s.agentReadAt("panel", ["get_profile"]), null);
    await telemetry.record(c, { user: "user-a", at: AT.add({ minutes: 1 }).toString(), client: "claude-ai", tool: "get_profile",
      ms: 1, outcome: "ok", args: {}, fullArgs: {}, context: null });
    await telemetry.record(c, { user: "user-a", at: AT.add({ minutes: 9 }).toString(), client: "panel", tool: "get_profile",
      ms: 1, outcome: "ok", args: {}, fullArgs: {}, context: null });
    assert.equal(await s.agentReadAt("panel", ["get_profile"]), AT.add({ minutes: 1 }).toString());
  });
});

test("market reports append with their inputs; the latest of this schema is read back, its markdown kept as the report", async () => {
  await withConn(async (c) => {
    const s = (at: string) => new store.UserStore(c, "user-a", Temporal.Instant.from(at));
    const seg = market.segment("all", "Wszystkie przetargi", [], [], Temporal.Instant.from(NOW));
    const doc = (v: number) => market.report({ generatedAt: Temporal.Instant.from(NOW), dataAsOf: null, profileVersion: v,
      segments: [seg], tables: {} as never });
    assert.equal(await s(NOW).market(), undefined);
    await s(NOW).saveMarket(doc(1), { all: { cn: ["C1"], lots: [] } }, "# raport 1");
    await s("2026-12-18T10:00:00Z").saveMarket(doc(2), { all: { cn: [], lots: [] } }, "# raport 2");
    assert.equal((await s(NOW).market())!.doc.profile_version, 2);
    assert.equal((await s(NOW).report())!.md, "# raport 2");
    const rows = await db.rows<{ inputs: unknown }>(c, "SELECT inputs FROM app.market_report WHERE user_id = 'user-a' ORDER BY id");
    assert.deepEqual(rows.map((r) => r.inputs), [{ all: { cn: ["C1"], lots: [] } }, { all: { cn: [], lots: [] } }]); // nothing replaced
    await c.query("UPDATE app.market_report SET schema = 0"); // an older document: not served as this version
    assert.equal(await s(NOW).market(), undefined);
  });
});
