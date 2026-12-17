// ADR 0004 § 3.1–3.5 and req 10 on the auth service: password reset through the mail outbox, Google sign-in off
// without its keys, the internal user and clients endpoints, the recording consent at sign-up, the invite cookie of a
// Google sign-up, and the pages' system fonts (helpers.ts says how the tests reach the service).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  PASSWORD, api, cookieOf, email, internal, invite, ownerConnection, postForm, publicUrl, sessionUser, sha256, signUp,
  skip, userId,
} from "./helpers.ts";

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
