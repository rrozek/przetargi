// ADR 0004 § 3.1–3.5 and req 10 on the auth service: password reset through the mail outbox, Google sign-in off
// without its keys, the internal user and clients endpoints, the sign-up's required acceptance of the terms and the
// privacy policy (recorded in app.terms_acceptance), the invite and terms cookies of a Google sign-up, and the pages' system fonts (helpers.ts says how the tests reach the service).
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  PASSWORD, TERMS, acceptances, api, client, cookieOf, email, internal, invite, ownerConnection, postForm, publicUrl,
  sessionUser, sha256, signUp, skip, userId, users,
} from "./helpers.ts";
import { setting } from "../helpers/db.ts";

const owner = ownerConnection();

const outbox = async (address: string) =>
  (await owner.conn().query("SELECT subject, text, html FROM app.mail_outbox WHERE address = $1", [address])).rows;

const main = (html: string) => html.slice(html.indexOf("<main"));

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

test("the sign-up page has the unchecked, required terms box with both documents, and no consent sentence", { skip }, async () => {
  const page = await (await fetch(`${publicUrl()}/sign-up`)).text();
  assert.ok(page.includes(`<label class="check"><input type="checkbox" name="terms" value="tak" required> <span>Akceptuję ` +
    `<a href="/terms" target="_blank" rel="noopener">Regulamin</a> i ` +
    `<a href="/privacy" target="_blank" rel="noopener">Politykę prywatności</a></span></label>`), page);
  assert.doesNotMatch(page, /checked/);
  assert.doesNotMatch(page, /Korzystając z aplikacji/); // the sentence 2092b8f put there instead of the box
  assert.doesNotMatch(page, /name="recording"/);
  for (const path of ["/sign-in", "/sign-up", "/forgot-password"]) { // every auth page's footer
    assert.match(await (await fetch(`${publicUrl()}${path}`)).text(), /<footer><a href="\/terms">Regulamin<\/a><a href="\/privacy">Prywatność<\/a><\/footer>/);
  }
});

test("a sign-up without the ticked box is refused (the form and the API) and uses no code", { skip }, async () => {
  const conn = owner.conn();
  const address = email("terms-no");
  owner.emails.push(address);
  const code = await invite(conn, address);
  const form = await postForm("/sign-up", { invite: code, email: address, password: PASSWORD });
  assert.equal(form.status, 400);
  assert.match(await form.text(), /zaznacz akceptację Regulaminu i Polityki prywatności/);
  // a script that skips the page: the user-create hook refuses it
  for (const extra of [{ acceptTerms: false }, { acceptTerms: undefined }, { acceptTerms: "tak" }]) {
    const res = await signUp(address, code, extra);
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as { code?: string }).code, "TERMS_REQUIRED");
  }
  assert.equal(await users(conn, address), 0);
  assert.equal((await conn.query("SELECT used_at FROM app.invite WHERE code_hash = $1", [sha256(code)])).rows[0].used_at, null);
});

test("a sign-up with the ticked box records the accepted versions, and recording stays on by default", { skip }, async () => {
  const conn = owner.conn();
  const address = email("terms-yes");
  owner.emails.push(address);
  const res = await postForm("/sign-up", { invite: await invite(conn, address), email: address, password: PASSWORD,
    password2: PASSWORD, terms: "tak" });
  assert.equal(res.status, 303, await res.text());
  assert.equal(res.headers.get("location"), "/panel?start"); // the panel's start guide, not the generic panel
  assert.deepEqual(await acceptances(conn, address), [{ terms_version: TERMS.terms, privacy_version: TERMS.privacy }]);
  // the box is acceptance of the documents only: no app.recording row (= on, owner decision 2026-12-18)
  assert.deepEqual((await conn.query("SELECT enabled FROM app.recording WHERE user_id = $1", [await userId(conn, address)])).rows, []);
});

test("the invite link fills the code and checks it without using it; the signed query is kept, the code is not", { skip }, async () => {
  const conn = owner.conn();
  const address = email("link");
  owner.emails.push(address);
  const code = await invite(conn, address);
  const res = await fetch(`${publicUrl()}/sign-up?code=${encodeURIComponent(code)}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("referrer-policy"), "strict-origin"); // the code in the URL never leaves as a referrer
  const page = await res.text();
  assert.ok(page.includes(`value="${code}"`) && page.includes("✓</span> Zaproszenie przyjęte. Kod jest jednorazowy") &&
    !page.includes("Zaproszenie od"), page);
  assert.match(page, /name="oauth_query" value="">/); // the code is not carried on as an OAuth query
  assert.equal((await conn.query("SELECT used_at FROM app.invite WHERE code_hash = $1", [sha256(code)])).rows[0].used_at, null);
  const kept = await (await fetch(`${publicUrl()}/sign-up?client_id=x&code=${encodeURIComponent(code)}&sig=y`)).text();
  assert.match(kept, /name="oauth_query" value="client_id=x&amp;sig=y">/);
  const spent = await (await fetch(`${publicUrl()}/sign-up?code=not-a-code`)).text();
  assert.match(spent, /<p class="field-err" id="invite-err" role="alert">kod zaproszenia jest nieważny albo został już użyty<\/p>/);
  assert.ok(!spent.includes("Zaproszenie przyjęte."));
});

test("a sign-up Google refused reopens with the invite code, the error at its field, not from scratch", { skip }, async () => {
  const conn = owner.conn();
  const address = email("g-back");
  owner.emails.push(address);
  const code = await invite(conn, address);
  // Better Auth sends Google's refusal to the errorCallbackURL, which carries the code (server.mjs errorReturn)
  const res = await fetch(`${publicUrl()}/sign-up?code=${encodeURIComponent(code)}&error=TERMS_REQUIRED&error_description=x`);
  assert.equal(res.status, 400);
  const page = await res.text();
  assert.ok(page.includes(`value="${code}"`) && page.includes("Zaproszenie przyjęte."), page);
  assert.match(page, /aria-invalid="true" aria-describedby="terms-err">[^]*<p class="field-err" id="terms-err" role="alert">zaznacz akceptację Regulaminu i Polityki prywatności, potem kliknij ponownie Kontynuuj z Google\.<\/p>/);
  assert.doesNotMatch(page, /zacznij od nowa|class="err"/);
  assert.match(page, /name="oauth_query" value="">/);
  const spent = await (await fetch(`${publicUrl()}/sign-up?code=not-a-code&error=INVITE_INVALID`)).text();
  assert.match(spent, /id="invite-err" role="alert">kod zaproszenia jest nieważny/);
});

test("consent names the app and the signed-in account; „Nie to konto?” signs out and asks again", { skip }, async () => {
  const conn = owner.conn();
  const a = email("consent");
  owner.emails.push(a);
  const cookie = cookieOf(await signUp(a, await invite(conn, a)));
  const clientId = `test-client-${randomBytes(4).toString("hex")}`;
  const redirect = "http://localhost:9/cb";
  await conn.query(`INSERT INTO auth."oauthClient"(id, "clientId", name, "redirectUris", "tokenEndpointAuthMethod",
                      "grantTypes", "responseTypes", "createdAt", "updatedAt")
                    VALUES ($1, $1, 'Claude', $2, 'none', '["authorization_code","refresh_token"]', '["code"]', now(), now())`,
    [clientId, JSON.stringify([redirect])]);
  // the link a client gets when it is registered (CIMD): every request is for this site's MCP server (server.mjs, bound)
  await conn.query(`INSERT INTO auth."oauthClientResource"(id, "clientId", "resourceId") VALUES ($1, $1, $2)`, [clientId, `${publicUrl()}/mcp`]);
  try {
    const query = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, state: "s",
      scope: "openid", code_challenge_method: "S256", code_challenge: createHash("sha256").update("v".repeat(43)).digest("base64url") });
    const authorized = await fetch(`${publicUrl()}/api/auth/oauth2/authorize?${query}`, { headers: { cookie, ...client() }, redirect: "manual" });
    const consentUrl = new URL(((await authorized.json()) as { url: string }).url, publicUrl());
    assert.equal(consentUrl.pathname, "/consent");
    const page = await (await fetch(consentUrl, { headers: { cookie } })).text();
    assert.ok(page.includes(`<p><b>Claude</b> prosi o dostęp do Twojego konta przetargi: <b>${a}</b>.`), page);
    assert.ok(page.includes(`<p class="hint consent-to">Po zgodzie wrócisz do localhost:9.</p>`), page);
    assert.match(page, /<button class="link" name="switch" value="tak">Wyloguj się i zaloguj innym<\/button>/);
    // without the signed request nobody is signed out (a page of another site posting here)
    assert.equal((await postForm("/consent", { switch: "tak" }, { cookie })).status, 400);
    assert.notEqual(await sessionUser(cookie), null);
    const other = await postForm("/consent", { switch: "tak", oauth_query: consentUrl.search.slice(1) }, { cookie });
    assert.equal(other.status, 303, await other.text());
    const again = new URL(other.headers.get("location")!, publicUrl());
    // the same authorization request, without Better Auth's signature, and the session is over
    assert.equal(again.pathname, "/api/auth/oauth2/authorize");
    for (const [k, v] of query) assert.equal(again.searchParams.get(k), v, k);
    for (const k of ["sig", "exp", "ba_iat", "ba_param"]) assert.ok(!again.searchParams.has(k), k);
    assert.equal(await sessionUser(cookie), null);
    // it asks to sign in, with a freshly signed request
    const signIn = await fetch(again, { headers: client(), redirect: "manual" });
    // Better Auth answers a fetch with JSON {url} (a browser gets the redirect)
    const to = new URL(((await signIn.json()) as { url: string }).url, publicUrl());
    assert.equal(to.pathname, "/sign-in");
    assert.ok(to.searchParams.has("sig"));
    // a forged request signs no one out
    const forged = await postForm("/consent", { switch: "tak", oauth_query: "client_id=x&sig=y" });
    assert.equal(forged.status, 400);
  } finally {
    await conn.query(`DELETE FROM auth."oauthClient" WHERE "clientId" = $1`, [clientId]);
  }
});

test("sign-up errors are Polish and at their field: different passwords, a short one, a spent code, a taken e-mail", { skip }, async () => {
  const conn = owner.conn();
  const [address, other] = [email("errors"), email("errors")];
  owner.emails.push(address, other);
  const code = await invite(conn, address);
  const form = (o: Record<string, string>) => postForm("/sign-up", { invite: code, email: address, password: PASSWORD,
    password2: PASSWORD, terms: "tak", ...o });
  const differ = await form({ password2: "something-else-entirely" });
  assert.equal(differ.status, 400);
  const differs = await differ.text();
  assert.match(differs, /id="password2-err" role="alert">hasła się różnią/);
  assert.ok(differs.includes("Zaproszenie przyjęte.") && differs.includes(`value="${code}"`), differs); // the unused code shown accepted again
  const short = await form({ password: "krotkie", password2: "krotkie" });
  assert.match(await short.text(), /id="password-err" role="alert">hasło jest za krótkie: co najmniej 8 znaków/);
  assert.equal(await users(conn, address), 0);
  assert.equal((await conn.query("SELECT used_at FROM app.invite WHERE code_hash = $1", [sha256(code)])).rows[0].used_at, null);
  assert.match(await (await form({ invite: "not-a-code" })).text(), /id="invite-err" role="alert">kod zaproszenia jest nieważny/);
  assert.equal((await form({})).status, 303);
  // the address has an account now: another code, the same address
  const taken = await postForm("/sign-up", { invite: await invite(conn, other), email: address, password: PASSWORD,
    password2: PASSWORD, terms: "tak" });
  assert.equal(taken.status, 400);
  assert.match(await taken.text(), /id="email-err" role="alert">konto z tym adresem już istnieje\. <a href="\/sign-in">Zaloguj się<\/a>/);
  const wrong = await postForm("/sign-in", { email: address, password: "not-the-password" });
  assert.match(await wrong.text(), /Nie udało się: nieprawidłowy e-mail lub hasło/);
});

test("a sign-up takes the invite and the acceptance from the cookies /sign-up sets before Google", { skip }, async () => {
  // the browser sends these cookies only to the OAuth callback, where Better Auth runs the user-create hook; a direct
  // call with them stands in for Google's callback, which a test cannot reach
  const conn = owner.conn();
  const [a, b] = [email("cookie"), email("cookie")];
  owner.emails.push(a, b);
  const code = await invite(conn, a);
  // the invite cookie without the terms cookie opens nothing and uses nothing
  const refused = await signUp(a, undefined, { acceptTerms: undefined }, { cookie: `przetargi_invite=${code}` });
  assert.equal(refused.status, 403);
  assert.equal(((await refused.json()) as { code?: string }).code, "TERMS_REQUIRED");
  assert.equal((await conn.query("SELECT used_at FROM app.invite WHERE code_hash = $1", [sha256(code)])).rows[0].used_at, null);
  const res = await signUp(a, undefined, { acceptTerms: undefined }, { cookie: `przetargi_invite=${code}; przetargi_terms=tak` });
  assert.equal(res.status, 200);
  assert.equal((await conn.query("SELECT email FROM app.invite WHERE code_hash = $1 AND used_at IS NOT NULL",
    [sha256(code)])).rows[0].email, a);
  assert.deepEqual(await acceptances(conn, a), [{ terms_version: TERMS.terms, privacy_version: TERMS.privacy }]);
  // the cookie of a used code opens nothing
  assert.equal((await signUp(b, undefined, { acceptTerms: undefined }, { cookie: `przetargi_invite=${code}; przetargi_terms=tak` })).status, 403);
  assert.equal(await users(conn, b), 0);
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
    // A's token is for this site's MCP server, B's for another site's: `here` says which
    for (const [id, client, user, at, mcp] of [[`ra-${tag}`, x, idA, "2026-12-03T10:00:00Z", `${publicUrl()}/mcp`], [`rb-${tag}`, y, idB, "2026-12-04T10:00:00Z", "http://other.example.test/mcp"]]) {
      await conn.query(`INSERT INTO auth."oauthRefreshToken"(id, token, "clientId", "userId", scopes, "expiresAt", "createdAt", resources)
                        VALUES ($1, $1, $2, $3, '["openid"]', now() + interval '1 day', $4, $5)`, [id, client, user, at, JSON.stringify([mcp])]);
    }

    for (const path of [`/internal/users/${idA}`, `/internal/users/${idA}/clients`]) {
      for (const token of [false, "wrong"] as const) assert.equal((await internal(path, {}, token)).status, 401);
    }
    assert.deepEqual(await (await internal(`/internal/users/${idA}`)).json(), { id: idA, email: a, name: a,
      google: { enabled: false, linked: false } }); // this stack runs without Google
    assert.deepEqual(await (await internal(`/internal/users/${idA}/clients`)).json(), [
      { client_id: x, name: "Claude", consented_at: "2026-12-02T10:00:00.000Z", last_token_at: "2026-12-03T10:00:00.000Z", here: true },
    ]);
    assert.deepEqual(await (await internal(`/internal/users/${idB}/clients`)).json(), [
      { client_id: y, name: "Claude Code", consented_at: null, last_token_at: "2026-12-04T10:00:00.000Z", here: false },
    ]);
    assert.equal((await internal("/internal/users/no-such-user")).status, 404);
    assert.equal((await internal("/internal/users/no-such-user/clients")).status, 404);
    assert.equal((await internal(`/internal/users/${idA}/clients`, { method: "DELETE" })).status, 405);

    // the panel's „Odłącz”: one client's grants of one user go, nobody else's (token required)
    const revoke = (id: string, client: string, token?: string | false) =>
      internal(`/internal/users/${id}/clients/${encodeURIComponent(client)}`, { method: "DELETE" }, token);
    for (const token of [false, "wrong"] as const) assert.equal((await revoke(idA, x, token)).status, 401);
    assert.equal((await internal(`/internal/users/${idA}/clients/${encodeURIComponent(x)}`)).status, 405);
    assert.equal((await revoke(idA, y)).status, 404); // B's client: nothing of A's to revoke, B keeps it
    assert.equal((await revoke("no-such-user", x)).status, 404);
    assert.equal((await revoke(idA, x)).status, 204);
    assert.deepEqual(await (await internal(`/internal/users/${idA}/clients`)).json(), []);
    for (const t of ["oauthConsent", "oauthRefreshToken"]) {
      assert.equal(Number((await conn.query(`SELECT count(*) FROM auth."${t}" WHERE "userId" = $1`, [idA])).rows[0].count), 0, t);
    }
    assert.equal((await (await internal(`/internal/users/${idB}/clients`)).json() as unknown[]).length, 1);
    assert.equal((await revoke(idA, x)).status, 404); // already revoked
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
