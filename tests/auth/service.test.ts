// The auth service's invite gate, internal listener, rate limit, OAuth client
// lockdown, CIMD allowlist and the database roles (helpers.ts says how the tests reach the service).
import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import * as db from "../../src/db.ts";
import { createDatabase, setting } from "../helpers/db.ts";
import {
  api, client, connect, cookieOf, email, internal, invite, ownerConnection, postForm, publicUrl, serviceDsn, sessionUser, sha256,
  signUp, skip, userId, users,
} from "./helpers.ts";
import { VECTOR } from "../helpers/invite.ts";

const owner = ownerConnection();

test("signup requires an unused code under any email", { skip }, async () => {
  const conn = owner.conn();
  const [invited, a, b] = [email("t22"), email("t22"), email("t22")];
  owner.emails.push(invited, a, b);
  const code = await invite(conn, invited);

  assert.equal((await signUp(a)).status, 403); // no code
  assert.equal((await signUp(a, await invite(conn, invited, "grants"))).status, 403); // a code of the other product (ADR 0008)
  assert.equal(await users(conn, a), 0);
  assert.equal((await signUp(a.toUpperCase(), code)).status, 200); // another address than the invited one
  assert.equal(await users(conn, a), 1);
  // the row now holds the account's email, as deletion finds it, and not the invited address
  const row = (await conn.query("SELECT email, used_at IS NOT NULL AS used FROM app.invite WHERE code_hash = $1",
    [sha256(code)])).rows[0];
  assert.deepEqual(row, { email: a, used: true });
  assert.deepEqual((await conn.query("SELECT product FROM app.access WHERE user_id = $1", [await userId(conn, a)])).rows, [{ product: "tenders" }]);

  assert.equal((await signUp(b, code)).status, 403); // a used code never opens a second account
  assert.equal(await users(conn, b), 0);
});

test("the sign-up hook and account deletion apply the invite rule of app.sql, as store.ts does (M5 vector)", { skip }, async () => {
  const conn = owner.conn();
  owner.emails.push(VECTOR.email);
  await conn.query('DELETE FROM auth."user" WHERE email = $1', [VECTOR.email]); // a run that failed half-way
  await conn.query("DELETE FROM app.invite WHERE code_hash = $1", [VECTOR.hash]);
  await conn.query("SELECT app.add_invite($1, $2, 'tenders')", [VECTOR.code, email("vector")]);
  // the code as pasted, the address as typed: the hook trims and hashes the one, normalises the other
  const res = await signUp(VECTOR.email.toUpperCase(), VECTOR.typedCode);
  assert.equal(res.status, 200, await res.text());
  assert.deepEqual((await conn.query("SELECT email, used_at IS NOT NULL AS used FROM app.invite WHERE code_hash = $1",
    [VECTOR.hash])).rows, [{ email: VECTOR.email, used: true }]);
  const id = await userId(conn, VECTOR.email);
  assert.equal((await internal(`/internal/users/${id}`, { method: "DELETE" })).status, 204);
  assert.equal((await conn.query("SELECT count(*) FROM app.invite WHERE code_hash = $1", [VECTOR.hash])).rows[0].count, 0);
});

test("session user and delete user through the internal listener", { skip }, async () => {
  const conn = owner.conn();
  const [a, invited] = [email("del"), email("del")];
  owner.emails.push(a, invited);
  const res = await signUp(a, await invite(conn, invited)); // signed up under another address than the invited one
  assert.equal(res.status, 200);
  const cookie = cookieOf(res);
  const id = await userId(conn, a);

  for (const token of [false, "wrong"] as const) { // whoever reaches the listener without the token
    assert.equal((await internal(`/internal/users/${id}`, { method: "DELETE" }, token)).status, 401);
    assert.equal((await internal("/api/auth/get-session", { headers: { cookie } }, token)).status, 401);
  }
  assert.equal(await users(conn, a), 1);
  assert.equal(await sessionUser(cookie), id);
  assert.equal(await sessionUser(cookie.replace("=", "=x")), null); // a forged cookie is signed out
  assert.equal((await internal(`/internal/users/${id}`, { method: "DELETE" })).status, 204);
  assert.equal(await users(conn, a), 0);
  const invites = await conn.query("SELECT count(*) FROM app.invite WHERE email IN ($1, $2)", [a, invited]);
  assert.equal(invites.rows[0].count, 0); // RODO
  assert.equal((await conn.query('SELECT count(*) FROM auth.session WHERE "userId" = $1', [id])).rows[0].count, 0);
  assert.equal(await sessionUser(cookie), null);
  assert.equal((await internal(`/internal/users/${id}`, { method: "DELETE" })).status, 404);
});

test("sign-in is rate limited per client address", { skip }, async () => {
  const [attacker, other] = [client(), client()];
  // through the page's form, as a browser behind the proxy posts it
  const signIn = (who: Record<string, string>) =>
    postForm("/sign-in", { email: "nobody@example.test", password: "wrong-password" }, who).then((r) => r.status);
  const statuses = [];
  for (let i = 0; i < 4; i++) statuses.push(await signIn(attacker));
  assert.deepEqual(statuses, [400, 400, 400, 429]); // 3 per 10 s
  assert.equal(await signIn(other), 400); // another client is still served
});

test("a signed-in user cannot create an OAuth client", { skip }, async () => {
  const conn = owner.conn();
  const a = email("cc");
  owner.emails.push(a);
  const cookie = cookieOf(await signUp(a, await invite(conn, a)));
  const count = async () => (await conn.query('SELECT count(*) FROM auth."oauthClient"')).rows[0].count;
  const before = await count();
  const res = await api("/oauth2/create-client",
    { redirect_uris: ["https://phish.example.test/cb"], client_name: "claude.ai" }, { cookie });
  assert.equal(res.status, 401);
  assert.equal(await count(), before);
});

test("one client connects to both MCP servers: consent is asked for each, and a token opens only its own (ADR 0007)", { skip }, async () => {
  const conn = owner.conn();
  const a = email("grants");
  owner.emails.push(a);
  const cookie = cookieOf(await signUp(a, await invite(conn, a)));
  const refreshes: (() => Promise<number>)[] = [];
  for (const key of ["MCP_RESOURCE_URL", "GRANTS_MCP_RESOURCE_URL"]) {
    const resource = setting(key, "the auth test block in deploy/README.md");
    const { asked, said, claims, refresh } = await connect(cookie, resource);
    const aud = [claims.aud].flat().filter((x) => !x.endsWith("/oauth2/userinfo")); // Better Auth's own, with scope openid
    assert.deepEqual([asked, aud], [true, [resource]], key);
    assert.match(said, key === "MCP_RESOURCE_URL" ? /czytać przetargi oraz zapisywać profil/ : /czytać nabory dotacji i dane Twojej firmy oraz zapisywać dane do dotacji i Twoje wnioski\./);
    refreshes.push(refresh);
  }
  // connecting the second server must not cut the first one off when its 15-minute token ends
  assert.deepEqual([await refreshes[0](), await refreshes[1]()], [200, 200]);
});

test("only allowlisted CIMD clients, and only signed consent queries", { skip }, async () => {
  const query = new URLSearchParams({
    response_type: "code", client_id: "https://claude.ai.phish.example.test/oauth/client-metadata",
    redirect_uri: "https://claude.ai.phish.example.test/cb", code_challenge: "x".repeat(43),
    code_challenge_method: "S256", state: "s", resource: setting("MCP_RESOURCE_URL", "the auth settings in .env"),
  });
  const res = await fetch(`${publicUrl()}/api/auth/oauth2/authorize?${query}`, { headers: client(), redirect: "manual" });
  assert.equal(res.status, 400); // refused before any fetch: the host is not in ALLOWED_CLIENT_HOSTS
  assert.match(await res.text(), /not permitted by the server's fetch policy/);

  const forged = await fetch(`${publicUrl()}/consent?${new URLSearchParams({ client_id: "https://claude.ai/x", scope: "openid", sig: "x" })}`);
  const text = await forged.text();
  assert.equal(forged.status, 400);
  assert.ok(!text.includes("claude.ai") && !text.includes("<form"));
  assert.match(forged.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
});

test("roles serve and auth reach only their schemas", { skip }, async () => {
  // dbinit's roles: `serve` (the app server) reads the index and writes `app`, and reads nothing of `auth`; `auth`
  // reads nothing of the index or of the users' data, only appends to the mail outbox, and reaches invites and the
  // recording answers only through app.sql's functions.
  // Deviation from the Python test: the index is applied here, not built by a rebuild ingest and swapped in (the
  // ingest port lands in parallel; its own tests cover the swap's grants)
  const role = async (name: string, key: string, dbname: string) => {
    const c = new pg.Client({ connectionString: serviceDsn(dbname, { name, password: setting(key, "the role passwords in .env") }) });
    await c.connect();
    return c;
  };
  const refused = async (c: pg.Client, sql: string) =>
    assert.rejects(c.query(sql), (e: { code?: string }) => e.code === "42501", sql); // insufficient_privilege

  const dsn = await createDatabase("_roles");
  const dbname = new URL(dsn).pathname.slice(1);
  const ownerConn = await db.connect(dsn);
  await db.applySchema(ownerConn);
  await db.applySchema(ownerConn); // the blanket grant to serve reaches every table from the second apply
  await db.refresh(ownerConn); // ingest populates result_lot after the apply
  await ownerConn.end();

  const serve = await role("serve", "SERVE_DB_PASSWORD", dbname);
  try {
    assert.equal((await serve.query("SELECT count(*) FROM bzp.notice")).rows[0].count, 0);
    assert.equal((await serve.query("SELECT count(*) FROM bzp.result_lot")).rows[0].count, 0);
    await serve.query("INSERT INTO app.feedback(user_id, line, at) VALUES ('u', '{}', now())");
    // ADR 0003: tables appended after the blanket grant are usable after this one apply (the named grant block)
    await serve.query("INSERT INTO app.dossier(user_id, version, doc, at) VALUES ('u', 1, '{}', now())");
    await serve.query("INSERT INTO app.bid(user_id, tender_id, line, at) VALUES ('u', 't', '{}', now())");
    await refused(serve, "INSERT INTO bzp.cpv VALUES ('x', 'y')");
    // review 10 M5, M4, H1: no invite (emails, code hashes) for the app, the tombstones read-only, statements bounded;
    // ADR 0004: no reset mails (their links) either
    assert.equal((await serve.query("SELECT count(*) FROM app.deleted_user")).rows[0].count, 0);
    for (const sql of ["SELECT 1 FROM app.invite LIMIT 1", "INSERT INTO app.invite(code_hash, email) VALUES ('h', 'e')",
      "UPDATE app.invite SET used_at = now()", "DELETE FROM app.deleted_user", "INSERT INTO app.deleted_user VALUES ('u', now())",
      "SELECT 1 FROM app.mail_outbox LIMIT 1", "DELETE FROM app.mail_outbox",
      "SELECT 1 FROM app.terms_acceptance LIMIT 1", "SELECT app.accept_terms('u', 't', 'p')",
      // ADR 0008: the app reads who may use what and gives access to nobody
      "INSERT INTO app.access VALUES ('u', 'grants', now())", "DELETE FROM app.access", "UPDATE app.access SET product = 'grants'",
      "SELECT app.join('c', 'grants', 'u', 'e', 't', 'p')"]) {
      await refused(serve, sql);
    }
    assert.equal((await serve.query("SELECT count(*) FROM app.access")).rows[0].count, 0);
    assert.equal((await serve.query("SHOW statement_timeout")).rows[0].statement_timeout, "30s");
  } finally {
    await serve.end();
  }

  const serveMain = await role("serve", "SERVE_DB_PASSWORD", "przetargi");
  try {
    for (const table of ['auth."user"', "auth.account", "auth.session"]) await refused(serveMain, `SELECT 1 FROM ${table} LIMIT 1`);
  } finally {
    await serveMain.end();
  }
  const auth = await role("auth", "AUTH_DB_PASSWORD", dbname);
  try {
    // review M5: invites and the recording answer only through app.sql's functions, no table grant
    for (const sql of ["SELECT 1 FROM bzp.notice LIMIT 1", "SELECT 1 FROM app.profile LIMIT 1",
      "SELECT 1 FROM app.feedback LIMIT 1", "SELECT 1 FROM app.invite LIMIT 1", "UPDATE app.invite SET code_hash = code_hash",
      "UPDATE app.invite SET used_at = now()", "DELETE FROM app.invite", "INSERT INTO app.invite(code_hash, email) VALUES ('h', 'e')",
      "SELECT app.add_invite('c', 'e', 'tenders')", "SELECT app.invite_hash('c')",
      "SELECT 1 FROM app.access LIMIT 1", "INSERT INTO app.access VALUES ('u', 'grants', now())",
      "SELECT 1 FROM app.mail_outbox LIMIT 1", "DELETE FROM app.mail_outbox", "UPDATE app.mail_outbox SET address = ''",
      "SELECT 1 FROM app.recording LIMIT 1", "INSERT INTO app.recording(user_id, enabled, at) VALUES ('u', true, now())",
      "UPDATE app.recording SET enabled = false", "DELETE FROM app.recording",
      "SELECT app.record_consent('u', false)", // review m2: the upsert is serve's (set_recording), not auth's
      "SELECT 1 FROM app.terms_acceptance LIMIT 1", "INSERT INTO app.terms_acceptance VALUES ('u', 't', 'p', now())",
      "DELETE FROM app.terms_acceptance"]) {
      await refused(auth, sql);
    }
    // what the service does: append a mail, check, use and forget invites, record a yes
    await auth.query("INSERT INTO app.mail_outbox(address, subject, text, html) VALUES ('a@example.test', 's', 't', 'h')");
    assert.equal((await auth.query("SELECT app.invite_unused('no-such-code', 'tenders') AS u")).rows[0].u, false);
    assert.equal((await auth.query("SELECT app.join('no-such-code', 'tenders', 'u', 'a@example.test', 't', 'p') AS j")).rows[0].j, false);
    // what an auth image from before app.join calls until a deploy replaces it
    assert.equal((await auth.query("SELECT app.invite_unused('no-such-code') AS u")).rows[0].u, false);
    assert.equal((await auth.query("SELECT app.use_invite('no-such-code', 'a@example.test') AS u")).rows[0].u, false);
    await auth.query("SELECT app.forget_invites('nobody@example.test')");
    await auth.query("SELECT app.record_signup_consent('u-signup', true)");
    await auth.query("SELECT app.record_signup_consent('u-signup', true)"); // a second yes: no error, no change
    await auth.query("SELECT app.accept_terms('u-signup', '2026-12-18', '2026-12-18')");
    await auth.query("SELECT app.accept_terms('u-signup', '2026-12-18', '2026-12-18')");
  } finally {
    await auth.end();
  }
});
