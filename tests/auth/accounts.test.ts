// ADR 0004 § 3.1–3.5 and req 10 on the auth service: password reset through the mail outbox, Google sign-in off
// without its keys, the internal user and clients endpoints, the recording consent at sign-up, the invite cookie of a
// Google sign-up, and the pages' system fonts (helpers.ts says how the tests reach the service).
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  PASSWORD, api, client, cookieOf, email, internal, invite, ownerConnection, postForm, publicUrl, sessionUser, sha256,
  signUp, skip, userId,
} from "./helpers.ts";
import { setting } from "../helpers/db.ts";

const owner = ownerConnection();

const outbox = async (address: string) =>
  (await owner.conn().query("SELECT subject, text, html FROM app.mail_outbox WHERE address = $1", [address])).rows;

const main = (html: string) => html.slice(html.indexOf("<main>"));

test("password reset: a mail in the outbox, the link sets a new password once, sessions end", { skip }, async () => {
  const conn = owner.conn();
  const a = email("reset");
  owner.emails.push(a);
  const res = await signUp(a, await invite(conn, a));
  assert.equal(res.status, 200);
  const cookie = cookieOf(res);

  const asked = await postForm("/forgot-password", { email: a.toUpperCase() });
  assert.equal(asked.status, 200);
  const answer = main(await asked.text());
  assert.match(answer, /Jeśli konto z tym adresem istnieje/);
  const [mail, ...more] = await outbox(a);
  assert.equal(more.length, 0);
  assert.equal(mail.subject, "Ustaw nowe hasło w przetargach");
  const link = new RegExp(`${publicUrl()}/reset-password\\?token=([A-Za-z0-9_-]+)`);
  const token = link.exec(mail.text)?.[1];
  assert.ok(token, mail.text);
  assert.ok(mail.html.includes(`${publicUrl()}/reset-password?token=${token}`)); // the HTML part carries the same link
  assert.match(mail.html, /<html lang="pl">/);

  const form = await fetch(`${publicUrl()}/reset-password?token=${token}`);
  assert.equal(form.status, 200);
  assert.ok((await form.text()).includes(`name="token" value="${token}"`));

  const newPassword = "another-horse-battery";
  const done = await postForm("/reset-password", { token, password: newPassword });
  assert.equal(done.status, 200);
  assert.match(await done.text(), /Hasło zmienione/);
  assert.equal(await sessionUser(cookie), null); // revokeSessionsOnPasswordReset
  assert.equal((await api("/sign-in/email", { email: a, password: PASSWORD })).status, 401);
  assert.equal((await api("/sign-in/email", { email: a, password: newPassword })).status, 200);

  const again = await postForm("/reset-password", { token, password: "third-horse-battery" }); // the link works once
  assert.equal(again.status, 400);
  assert.match(await again.text(), /link wygasł albo został już użyty/);
});

/** The reset token the outbox's newest mail to `address` links to, after asking for one. */
async function resetToken(address: string): Promise<string> {
  assert.equal((await postForm("/forgot-password", { email: address })).status, 200);
  const mails = await outbox(address);
  return new RegExp(`${publicUrl()}/reset-password\\?token=([A-Za-z0-9_-]+)`).exec(mails.at(-1)!.text)![1];
}

/** A password reset of `address` through the outbox's link, as the person does it. */
async function resetPassword(address: string, newPassword: string) {
  const done = await postForm("/reset-password", { token: await resetToken(address), password: newPassword });
  assert.equal(done.status, 200, await done.text());
}

/** A new account with one MCP connector authorised (a refresh token and a consent): its id, cookie, the connector's
 * refresh call, the count of its grants, and the cleanup. */
async function connected(prefix: string) {
  const conn = owner.conn();
  const a = email(prefix);
  owner.emails.push(a);
  const cookie = cookieOf(await signUp(a, await invite(conn, a)));
  const id = await userId(conn, a);
  // a public client linked to the MCP resource, as the CIMD plugin registers claude.ai's (a test cannot serve the
  // metadata document from an allowlisted host)
  const clientId = `test-client-${randomBytes(4).toString("hex")}`;
  const [redirect, resource] = ["http://localhost:9/cb", setting("MCP_RESOURCE_URL", "the auth settings in .env")];
  await conn.query(`INSERT INTO auth."oauthClient"(id, "clientId", name, "redirectUris", "tokenEndpointAuthMethod",
                      "grantTypes", "responseTypes", "createdAt", "updatedAt")
                    VALUES ($1, $1, 'Test', $2, 'none', '["authorization_code","refresh_token"]', '["code"]', now(), now())`,
    [clientId, JSON.stringify([redirect])]);
  const cleanup = () => conn.query(`DELETE FROM auth."oauthClient" WHERE "clientId" = $1`, [clientId]); // links and tokens cascade
  await conn.query(`INSERT INTO auth."oauthClientResource"(id, "clientId", "resourceId", "createdAt")
                    VALUES ($1, $1, $2, now())`, [clientId, resource]);
  // the client's flow: authorize with PKCE, consent on the page, the code for tokens
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, state: "s",
    resource, scope: "openid offline_access", code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url") });
  const authorized = await fetch(`${publicUrl()}/api/auth/oauth2/authorize?${query}`,
    { headers: { cookie, ...client() }, redirect: "manual" });
  const consentUrl = new URL(((await authorized.json()) as { url: string }).url, publicUrl());
  assert.equal(consentUrl.pathname, "/consent");
  const consented = await postForm("/consent", { accept: "tak", oauth_query: consentUrl.search.slice(1) }, { cookie });
  assert.equal(consented.status, 303, await consented.text());
  const code = new URL(consented.headers.get("location")!).searchParams.get("code")!;
  const token = (body: Record<string, string>) => fetch(`${publicUrl()}/api/auth/oauth2/token`, {
    method: "POST", headers: client(), body: new URLSearchParams({ client_id: clientId, resource, ...body }) });
  const issued = await token({ grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier });
  assert.equal(issued.status, 200, await issued.clone().text());
  const { refresh_token: refreshToken } = (await issued.json()) as { refresh_token: string };
  const grants = async () => Number((await conn.query(`SELECT (SELECT count(*) FROM auth."oauthRefreshToken" WHERE "userId" = $1)
    + (SELECT count(*) FROM auth."oauthConsent" WHERE "userId" = $1) AS n`, [id])).rows[0].n);
  assert.ok((await grants()) >= 2);
  const refresh = () => token({ grant_type: "refresh_token", refresh_token: refreshToken });
  return { a, id, cookie, refresh, grants, cleanup };
}

test("a password reset ends the connectors: their refresh tokens and consents go (review B2)", { skip }, async () => {
  const c = await connected("reset-oauth");
  try {
    await resetPassword(c.a, "reset-horse-battery");
    const refreshed = await c.refresh();
    assert.equal(refreshed.status, 400, await refreshed.text()); // invalid_grant: the connector must be authorised again
    assert.equal(await c.grants(), 0);
  } finally {
    await c.cleanup();
  }
});

test("a password change ends the connectors too (review M-c)", { skip }, async () => {
  const c = await connected("change-oauth");
  try {
    const changed = await api("/change-password", { currentPassword: PASSWORD, newPassword: "changed-horse-battery" },
      { cookie: c.cookie });
    assert.equal(changed.status, 200, await changed.clone().text());
    const refreshed = await c.refresh();
    assert.equal(refreshed.status, 400, await refreshed.text());
    assert.equal(await c.grants(), 0);
    assert.equal((await api("/sign-in/email", { email: c.a, password: "changed-horse-battery" })).status, 200);
  } finally {
    await c.cleanup();
  }
});

test("a reset whose revocation fails changes nothing: the password, the grants and the link stay (review M-c)", { skip }, async () => {
  const conn = owner.conn();
  const c = await connected("reset-fail");
  const block = `test_block_${randomBytes(4).toString("hex")}`;
  // the revocation's DELETE of this user's consent fails, as a lost connection or a lock timeout would
  await conn.query(`CREATE FUNCTION auth.${block}() RETURNS trigger LANGUAGE plpgsql AS $$
                    BEGIN IF OLD."userId" = '${c.id}' THEN RAISE EXCEPTION 'blocked'; END IF; RETURN OLD; END $$`);
  await conn.query(`CREATE TRIGGER ${block} BEFORE DELETE ON auth."oauthConsent" FOR EACH ROW EXECUTE FUNCTION auth.${block}()`);
  try {
    const token = await resetToken(c.a);
    const failed = await postForm("/reset-password", { token, password: "lost-horse-battery" });
    assert.notEqual(failed.status, 200, await failed.text());
    assert.equal((await api("/sign-in/email", { email: c.a, password: PASSWORD })).status, 200); // the old password
    assert.equal((await api("/sign-in/email", { email: c.a, password: "lost-horse-battery" })).status, 401);
    assert.ok((await c.grants()) >= 2);
    assert.equal((await c.refresh()).status, 200);
    await conn.query(`DROP TRIGGER ${block} ON auth."oauthConsent"`);
    const done = await postForm("/reset-password", { token, password: "lost-horse-battery" }); // the link still works
    assert.equal(done.status, 200, await done.text());
    assert.equal(await c.grants(), 0);
  } finally {
    await conn.query(`DROP TRIGGER IF EXISTS ${block} ON auth."oauthConsent"`);
    await conn.query(`DROP FUNCTION IF EXISTS auth.${block}()`);
    await c.cleanup();
  }
});

test("password reset for an unknown address: the same answer and no mail", { skip }, async () => {
  const conn = owner.conn();
  const [known, unknown] = [email("reset-known"), email("reset-unknown")];
  owner.emails.push(known, unknown);
  assert.equal((await signUp(known, await invite(conn, known))).status, 200);
  const answers = [];
  for (const address of [known, unknown]) {
    const res = await postForm("/forgot-password", { email: address });
    answers.push([res.status, main(await res.text())]);
  }
  assert.deepEqual(answers[1], answers[0]);
  assert.equal((await outbox(unknown)).length, 0);
  assert.equal((await outbox(known)).length, 1);
});

test("a reset page without a token or with a forged one sets nothing", { skip }, async () => {
  assert.equal((await fetch(`${publicUrl()}/reset-password`)).status, 400);
  const forged = await postForm("/reset-password", { token: randomBytes(18).toString("base64url"), password: "forged-horse-battery" });
  assert.equal(forged.status, 400);
});

test("sign-in links to the password reset", { skip }, async () => {
  const page = await (await fetch(`${publicUrl()}/sign-in`)).text();
  assert.match(page, /<a href="\/forgot-password">Nie pamiętasz hasła\?<\/a>/);
});

test("Google is hidden and refused without its keys", { skip }, async () => {
  // this stack runs without GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET (deploy/README.md, the auth test block)
  for (const path of ["/sign-in", "/sign-up"]) {
    assert.doesNotMatch(await (await fetch(`${publicUrl()}${path}`)).text(), /Google/);
  }
  const social = await api("/sign-in/social", { provider: "google", callbackURL: "/panel" });
  assert.ok(social.status >= 400, `sign-in/social answered ${social.status}`);
  const conn = owner.conn();
  const a = email("g-off");
  owner.emails.push(a);
  const code = await invite(conn, a);
  const form = await postForm("/sign-up", { invite: code, via: "google" });
  assert.equal(form.status, 400);
  assert.match(await form.text(), /logowanie przez Google jest wyłączone/);
  assert.equal((await conn.query("SELECT used_at FROM app.invite WHERE code_hash = $1", [sha256(code)])).rows[0].used_at, null);
});

test("the recording consent is stored only when the sign-up box is checked", { skip }, async () => {
  const conn = owner.conn();
  const [yes, no] = [email("rec-yes"), email("rec-no")];
  owner.emails.push(yes, no);
  const page = await (await fetch(`${publicUrl()}/sign-up`)).text();
  // unchecked by default
  assert.match(page, /<input type="checkbox" name="recording" value="tak"> Zgadzam się na zapis pełnego przebiegu rozmów \(pomaga ulepszać usługę\)/);
  for (const [address, box] of [[yes, { recording: "tak" }], [no, {}]] as const) {
    const res = await postForm("/sign-up", { invite: await invite(conn, address), email: address, password: PASSWORD, ...box });
    assert.equal(res.status, 303, await res.text());
    assert.equal(res.headers.get("location"), "/panel");
  }
  const recording = async (address: string) =>
    (await conn.query("SELECT enabled FROM app.recording WHERE user_id = $1", [await userId(conn, address)])).rows;
  assert.deepEqual(await recording(yes), [{ enabled: true }]);
  assert.deepEqual(await recording(no), []); // no row: not asked; the agent may ask later
  await conn.query("DELETE FROM app.recording WHERE user_id = $1", [await userId(conn, yes)]);
});

test("a sign-up takes the invite (and the recording answer) from the cookie /sign-up sets before Google", { skip }, async () => {
  // the browser sends these cookies only to the OAuth callback, where Better Auth runs the user-create hooks; a direct
  // call with them stands in for Google's callback, which a test cannot reach
  const conn = owner.conn();
  const [a, b] = [email("cookie"), email("cookie")];
  owner.emails.push(a, b);
  const code = await invite(conn, a);
  const res = await signUp(a, undefined, {}, { cookie: `przetargi_invite=${code}; przetargi_recording=tak` });
  assert.equal(res.status, 200);
  const id = await userId(conn, a);
  assert.equal((await conn.query("SELECT email FROM app.invite WHERE code_hash = $1 AND used_at IS NOT NULL",
    [sha256(code)])).rows[0].email, a);
  assert.deepEqual((await conn.query("SELECT enabled FROM app.recording WHERE user_id = $1", [id])).rows, [{ enabled: true }]);
  await conn.query("DELETE FROM app.recording WHERE user_id = $1", [id]);
  // the cookie of a used code opens nothing
  assert.equal((await signUp(b, undefined, {}, { cookie: `przetargi_invite=${code}` })).status, 403);
});

test("internal user and clients: token required, only the user's own clients", { skip }, async () => {
  const conn = owner.conn();
  const [a, b] = [email("clients"), email("clients")];
  owner.emails.push(a, b);
  for (const address of [a, b]) assert.equal((await signUp(address, await invite(conn, address))).status, 200);
  const [idA, idB] = [await userId(conn, a), await userId(conn, b)];
  // two CIMD clients as the oauth-provider stores them; A consented to X and holds a refresh token of it, B holds Y's
  const tag = randomBytes(4).toString("hex");
  const [x, y] = [`https://claude.ai/oauth/x-${tag}`, `https://claude.ai/oauth/y-${tag}`];
  for (const [id, name] of [[x, "Claude"], [y, "Claude Code"]]) {
    await conn.query(`INSERT INTO auth."oauthClient"(id, "clientId", name, "redirectUris", "createdAt", "updatedAt")
                      VALUES ($1, $1, $2, '["https://claude.ai/cb"]', now(), now())`, [id, name]);
  }
  try {
    await conn.query(`INSERT INTO auth."oauthConsent"(id, "clientId", "userId", scopes, "createdAt", "updatedAt")
                      VALUES ($1, $2, $3, '["openid"]', '2026-12-01T10:00:00Z', '2026-12-02T10:00:00Z')`, [`c-${tag}`, x, idA]);
    for (const [id, client, user, at] of [[`ra-${tag}`, x, idA, "2026-12-03T10:00:00Z"], [`rb-${tag}`, y, idB, "2026-12-04T10:00:00Z"]]) {
      await conn.query(`INSERT INTO auth."oauthRefreshToken"(id, token, "clientId", "userId", scopes, "expiresAt", "createdAt")
                        VALUES ($1, $1, $2, $3, '["openid"]', now() + interval '1 day', $4)`, [id, client, user, at]);
    }

    for (const path of [`/internal/users/${idA}`, `/internal/users/${idA}/clients`]) {
      for (const token of [false, "wrong"] as const) assert.equal((await internal(path, {}, token)).status, 401);
    }
    assert.deepEqual(await (await internal(`/internal/users/${idA}`)).json(), { id: idA, email: a, name: a,
      google: { enabled: false, linked: false } }); // this stack runs without Google
    assert.deepEqual(await (await internal(`/internal/users/${idA}/clients`)).json(), [
      { client_id: x, name: "Claude", consented_at: "2026-12-02T10:00:00.000Z", last_token_at: "2026-12-03T10:00:00.000Z" },
    ]);
    assert.deepEqual(await (await internal(`/internal/users/${idB}/clients`)).json(), [
      { client_id: y, name: "Claude Code", consented_at: null, last_token_at: "2026-12-04T10:00:00.000Z" },
    ]);
    assert.equal((await internal("/internal/users/no-such-user")).status, 404);
    assert.equal((await internal("/internal/users/no-such-user/clients")).status, 404);
    assert.equal((await internal(`/internal/users/${idA}/clients`, { method: "DELETE" })).status, 405);
  } finally {
    await conn.query(`DELETE FROM auth."oauthClient" WHERE "clientId" IN ($1, $2)`, [x, y]); // consents and tokens cascade
  }
});

test("auth pages use the system font stack and load no font", { skip }, async () => {
  for (const path of ["/sign-in", "/sign-up", "/forgot-password"]) {
    const res = await fetch(`${publicUrl()}${path}`);
    const html = await res.text();
    assert.doesNotMatch(html, /Fraunces|Plex|@font-face|\/fonts\//);
    assert.match(html, /--sans:system-ui,/);
    assert.match(html, /prefers-color-scheme: dark/);
    assert.doesNotMatch(res.headers.get("content-security-policy")!, /font-src/);
  }
});
