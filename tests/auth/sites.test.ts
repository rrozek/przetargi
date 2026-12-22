// The two sites on one database (ADR 0008): `auth` (tenders) and `auth-grants` share accounts and keys, each token opens
// only its own site, and an account of one site enters the other through /join. The apps' /mcp runs in this process against
// the running auth services. Each test name says the regression it catches.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import * as config from "../../src/config.ts";
import * as db from "../../src/db.ts";
import * as server from "../../src/server.ts";
import {
  PASSWORD, acceptances, api, client, connect, cookieOf, email, internalToken, internalUrl, invite, ownerConnection, postForm, publicUrl,
  serviceDsn, sessionUser, sha256, signUp, skip as noService, userId,
} from "./helpers.ts";

const clean = (key: string) => (process.env[key] ?? "").replace(/\/+$/, "");
const GRANTS = clean("PRZETARGI_TEST_AUTH_GRANTS_URL");
const GRANTS_INTERNAL = clean("AUTH_GRANTS_INTERNAL_URL");
const skip = noService || (!(GRANTS && GRANTS_INTERNAL) &&
  "PRZETARGI_TEST_AUTH_GRANTS_URL and AUTH_GRANTS_INTERNAL_URL are not set (deploy/README.md, the auth test block)");
const owner = ownerConnection();

/** A new account of the tenders site and a grants code for it: the address, the code, the cookie of its session on the grants site. */
async function guest(prefix: string) {
  const conn = owner.conn();
  const a = email(prefix);
  owner.emails.push(a);
  const up = await signUp(a, await invite(conn, a));
  assert.equal(up.status, 200, await up.clone().text());
  const code = await invite(conn, a, "grants");
  const signedIn = await postForm("/sign-in", { email: a, password: PASSWORD }, {}, GRANTS, GRANTS);
  assert.equal(signedIn.headers.get("location"), "/panel"); // whose gate sends an account without access to /join
  assert.ok(signedIn.headers.getSetCookie().length > 0);
  for (const c of signedIn.headers.getSetCookie()) assert.doesNotMatch(c, /domain=/i); // a session stays on its host
  return { a, code, id: await userId(conn, a), tenders: cookieOf(up), grants: cookieOf(signedIn) };
}
const access = async (id: string) =>
  (await owner.conn().query("SELECT product FROM app.access WHERE user_id = $1 ORDER BY 1", [id])).rows.map((r) => r.product);
const unused = async (code: string) =>
  (await owner.conn().query("SELECT used_at IS NULL AS unused FROM app.invite WHERE code_hash = $1", [sha256(code)])).rows[0].unused;
const openJoin = (cookie: string, query = "") => fetch(`${GRANTS}/join${query}`, { headers: { cookie, ...client() }, redirect: "manual" });
/** /join posted by the account the page named. */
const postJoin = (g: { grants: string; id: string }, form: Record<string, string>, origin = GRANTS) =>
  postForm("/join", { account: g.id, ...form }, { cookie: g.grants }, GRANTS, origin);
const OUT = { grants: "", id: "" }; // nobody signed in

/** The status of `tools/list` with `token` on the MCP endpoint of the site that `product`'s container serves. */
async function ask(product: "tenders" | "grants", token: string): Promise<number> {
  const base = product === "tenders" ? publicUrl() : GRANTS;
  Object.assign(process.env, { PRODUCT: product, BASE_URL: base, MCP_RESOURCE_URL: `${base}/mcp`, ALLOWED_CLIENT_HOSTS: "claude.ai",
    AUTH_INTERNAL_URL: product === "tenders" ? tendersInternal : GRANTS_INTERNAL, AUTH_INTERNAL_TOKEN: internalToken(),
    PRZETARGI_CONTROLLER: "X", PRZETARGI_CONTACT: "kontakt@example.test" });
  config.resetSettings();
  const pool = db.pool(1, serviceDsn());
  const listener = server.createServer({ pool }).app.listen(0, "127.0.0.1");
  await new Promise((r) => listener.once("listening", r));
  try {
    const res = await fetch(`http://127.0.0.1:${(listener.address() as AddressInfo).port}/mcp`, { method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    await res.text();
    return res.status;
  } finally {
    listener.closeAllConnections();
    await new Promise((r) => listener.close(r));
    await pool.end();
  }
}
const tendersInternal = skip ? "" : internalUrl();

test("one stored Claude client works on both sites: consent on each, a token opens only its own (S6), and tenders keep working (S7)", { skip }, async () => {
  const conn = owner.conn();
  const g = await guest("sites");
  const tenders = await connect(g.tenders); // the client is stored by the tenders service first
  assert.match(tenders.said, /czytać przetargi oraz zapisywać profil/);
  assert.equal((await postJoin(g, { invite: g.code, terms: "tak" })).status, 303);
  // what each site's panel is told: the consent given on the tenders site is not one for the grants connector (C7)
  const here = async (at: string) => ((await (await fetch(`${at}/internal/users/${g.id}/clients`, { headers: { authorization: `Bearer ${internalToken()}` } })).json()) as { here: boolean }[])
    .map((c) => c.here);
  assert.deepEqual([await here(tendersInternal), await here(GRANTS_INTERNAL)], [[true], [false]]);
  const grants = await connect(g.grants, GRANTS);
  assert.deepEqual([await here(tendersInternal), await here(GRANTS_INTERNAL)], [[true], [true]]);
  assert.match(grants.said, /czytać nabory dotacji i dane Twojej firmy oraz zapisywać dane do dotacji i Twoje wnioski\./);
  const aud = (c: { aud: string | string[] }) => [c.aud].flat().filter((x) => !x.endsWith("/oauth2/userinfo")); // Better Auth's own, with scope openid
  assert.deepEqual([tenders.asked, aud(tenders.claims), grants.asked, aud(grants.claims)], [true, [`${publicUrl()}/mcp`], true, [`${GRANTS}/mcp`]]);
  assert.deepEqual([await ask("tenders", tenders.token), await ask("tenders", grants.token)], [200, 401]);
  assert.deepEqual([await ask("grants", grants.token), await ask("grants", tenders.token)], [200, 401]);
  // the second site cuts nothing off: both refresh, and the person can connect to the tenders again
  assert.deepEqual([await tenders.refresh(), await grants.refresh()], [200, 200]);
  const again = await connect(g.tenders);
  assert.equal(await ask("tenders", again.token), 200);
  assert.equal(await again.refresh(), 200);
  // one key set signs for both
  assert.equal((await conn.query("SELECT count(*)::int AS n FROM auth.jwks")).rows[0].n, 1);
});

test("signing up on the second site with a taken address leads to sign-in, the code kept for /join and in no address", { skip }, async () => {
  const g = await guest("taken");
  const res = await postForm("/sign-up", { email: g.a, password: PASSWORD, password2: PASSWORD, invite: g.code, terms: "tak" }, {}, GRANTS, GRANTS);
  assert.equal(res.status, 400);
  const html = await res.text();
  assert.match(html, /konto z tym adresem już istnieje\. <a href="\/sign-in">Zaloguj się<\/a>/);
  assert.deepEqual(res.headers.getSetCookie(), [`przetargi_join=${g.code}; Path=/join; Max-Age=600; HttpOnly; SameSite=Lax`]);
  assert.deepEqual([await unused(g.code), await access(g.id)], [true, ["tenders"]]);
  const page = await openJoin(`${g.grants}; ${cookieOf(res)}`);
  const text = await page.text();
  assert.equal(page.status, 200);
  assert.ok(text.includes(`Masz już konto w serwisie <b>przetargi</b>: <b>${g.a}</b>.`) && text.includes(`value="${g.code}"`), text);
  assert.equal(page.headers.get("referrer-policy"), "strict-origin");
});

test("/join gives access only for this site's unused code, with the box ticked, to a signed-in person on this site", { skip }, async () => {
  const conn = owner.conn();
  const g = await guest("join");
  const other = await invite(conn, g.a, "tenders");
  const refused = async (form: Record<string, string>, says: RegExp) => {
    const res = await postJoin(g, form);
    const html = await res.text();
    assert.equal(res.status, 400, html);
    assert.match(html, says);
  };
  await refused({ invite: g.code }, /id="terms-err" role="alert">zaznacz akceptację Regulaminu i Polityki prywatności/);
  await refused({ invite: " ", terms: "tak" }, /id="invite-err" role="alert">wpisz kod zaproszenia/);
  await refused({ invite: other, terms: "tak" }, /id="invite-err" role="alert">to jest kod do przetargów; tutaj wpisz kod do dotacji/);
  await refused({ invite: "nie-ma-takiego", terms: "tak" }, /id="invite-err" role="alert">kod zaproszenia jest nieważny/);
  assert.equal((await postJoin(g, { invite: g.code, terms: "tak" }, publicUrl())).status, 403); // posted by the other site
  // signed out: sign in first, the typed code waits
  const out = await postJoin(OUT, { invite: g.code, terms: "tak" });
  assert.deepEqual([out.status, out.headers.get("location"), out.headers.getSetCookie()[0]?.split(";")[0]], [303, "/sign-in", `przetargi_join=${g.code}`]);
  assert.equal((await openJoin("")).headers.get("location"), "/sign-in");
  assert.deepEqual([await unused(g.code), await unused(other), await access(g.id)], [true, true, ["tenders"]]);

  const done = await postJoin(g, { invite: ` ${g.code} `, terms: "tak" });
  assert.deepEqual([done.status, done.headers.get("location")], [303, "/panel?start"]);
  assert.match(done.headers.getSetCookie()[0], /^przetargi_join=; Path=\/join; Max-Age=0;/);
  assert.deepEqual([await unused(g.code), await access(g.id)], [false, ["grants", "tenders"]]);
  assert.equal((await acceptances(conn, g.a)).length, 2);
  assert.deepEqual((await conn.query("SELECT terms_version FROM app.terms_acceptance WHERE user_id = $1 AND product = 'grants'", [g.id])).rows,
    [{ terms_version: "2026-12-21" }]);
  // it has access now: on to the panel, and a further code stays unused
  const spare = await invite(conn, g.a, "grants");
  assert.equal((await openJoin(g.grants)).headers.get("location"), "/panel");
  assert.equal((await postJoin(g, { invite: spare, terms: "tak" })).headers.get("location"), "/panel");
  assert.equal(await unused(spare), true);
});

test("two codes of one account at once: the second request leads to the panel, its code unused, never an error page", { skip }, async () => {
  const conn = owner.conn();
  const g = await guest("race");
  const second = await invite(conn, g.a, "grants");
  const other = await db.connect(serviceDsn());
  try {
    await other.query("BEGIN"); // the first request, not yet committed when the second one runs
    assert.equal((await other.query("SELECT app.join($1, 'grants', $2, $3, 't', 'p') AS j", [g.code, g.id, g.a])).rows[0].j, true);
    const res = postJoin(g, { invite: second, terms: "tak" });
    await new Promise((r) => setTimeout(r, 500));
    await other.query("COMMIT");
    assert.deepEqual([(await res).status, (await res).headers.get("location")], [303, "/panel"]);
    assert.equal(await unused(second), true);
  } finally {
    await other.end();
  }
});

test("connecting Claude to a site without access goes through /join and back to the consent; no consent before it", { skip }, async () => {
  const g = await guest("connector");
  let query = "";
  const c = await connect(g.grants, GRANTS, async (to) => {
    assert.equal(to.pathname, "/join");
    query = to.search.slice(1);
    // the consent posted without its page: no code for the client, the same way to /join
    const past = await postForm("/consent", { accept: "tak", oauth_query: query }, { cookie: g.grants }, GRANTS, GRANTS);
    assert.equal(new URL(past.headers.get("location")!, GRANTS).pathname, "/join");
    const page = await (await openJoin(g.grants, to.search)).text();
    assert.ok(page.includes("Masz już konto w serwisie"), page);
    return postJoin(g, { invite: g.code, terms: "tak", oauth_query: query });
  });
  assert.ok(c.asked && c.token);
  // signed out half-way: the sign-in keeps the request
  const out = await openJoin("", `?${query}`);
  assert.equal(out.headers.get("location"), `/sign-in?${query}`);
  // „Nie to konto?”: signed out, and the sign-in asks for another
  const left = await postJoin(g, { switch: "tak" });
  assert.equal(left.headers.get("location"), "/sign-in");
  assert.equal(await sessionUser(g.grants), null);
});

test("a new account of the grants site gets only the grants, and signs in on the tenders site without access", { skip }, async () => {
  const conn = owner.conn();
  const a = email("grants-only");
  owner.emails.push(a);
  const body = { email: a, password: PASSWORD, name: a, acceptTerms: true };
  const other = await api("/sign-up/email", { ...body, inviteCode: await invite(conn, a) }, {}, GRANTS); // a tenders code
  assert.deepEqual([other.status, ((await other.json()) as { code: string }).code], [403, "INVITE_OTHER_SITE"]);
  assert.equal((await api("/sign-up/email", { ...body, inviteCode: await invite(conn, a, "grants") }, {}, GRANTS)).status, 200);
  assert.deepEqual(await access(await userId(conn, a)), ["grants"]);
  const cookie = cookieOf(await postForm("/sign-in", { email: a, password: PASSWORD }));
  const page = await (await fetch(`${publicUrl()}/join`, { headers: { cookie, ...client() } })).text();
  assert.ok(page.includes(`Masz już konto w serwisie <b>dotacje</b>: <b>${a}</b>.`), page);
});

test("a malformed form is a refused request, not the end of the service", { skip }, async () => {
  for (const path of ["/join", "/sign-in"]) {
    const res = await fetch(`${GRANTS}${path}`, { method: "POST", headers: { origin: GRANTS, "content-type": "text/plain", ...client() }, body: "x" });
    assert.equal(res.status, 400, path);
  }
  assert.equal((await fetch(`${GRANTS}/api/auth/ok`)).status, 200);
});

test("/join gives nothing when another account has signed in since the page was shown: it names that one and asks again", { skip }, async () => {
  const [one, two] = [await guest("shown"), await guest("signed-in")];
  assert.ok((await (await openJoin(one.grants)).text()).includes(`name="account" value="${one.id}"`));
  const form = { invite: one.code, terms: "tak" };
  const res = await postJoin({ grants: two.grants, id: one.id }, form);
  const html = await res.text();
  assert.equal(res.status, 409, html);
  assert.ok(html.includes("jest teraz zalogowane inne konto") && html.includes(`<b>${two.a}</b>`) && html.includes(`name="account" value="${two.id}"`), html);
  assert.equal((await postForm("/join", form, { cookie: two.grants }, GRANTS, GRANTS)).status, 409); // a form that names nobody
  assert.deepEqual([await access(one.id), await access(two.id), await unused(one.code)], [["tenders"], ["tenders"], true]);
  assert.equal((await postJoin(two, form)).status, 303); // confirmed for the account now shown
  assert.deepEqual(await access(two.id), ["grants", "tenders"]);
});

test("a refresh token is bound to the site that issued it, also when the client named no resource; naming both sites is refused", { skip }, async () => {
  const g = await guest("resource");
  assert.equal((await postJoin(g, { invite: g.code, terms: "tak" })).status, 303);
  const c = await connect(g.tenders, publicUrl(), undefined, null); // no `resource` in the authorize or token request
  assert.equal(await ask("tenders", c.token), 200);
  assert.equal(await c.refresh(GRANTS), 400);
  assert.equal(await c.refresh(), 200);
  const [mine, other] = [`${publicUrl()}/mcp`, `${GRANTS}/mcp`];
  for (const asked of [[mine, other], [other]]) {
    const q = new URLSearchParams([...asked.map((r) => ["resource", r]), ["client_id", "https://claude.ai/x"], ["response_type", "code"]]);
    for (const [path, init] of [[`authorize?${q}`, {}], ["authorize", { method: "POST", body: q }], ["token", { method: "POST", body: q }]] as [string, RequestInit][]) {
      const res = await fetch(`${publicUrl()}/api/auth/oauth2/${path}`, { ...init, headers: { cookie: g.tenders, ...client() }, redirect: "manual" });
      assert.deepEqual([res.status, ((await res.json()) as { error: string }).error], [400, "invalid_target"], `${path} ${asked}`);
    }
  }
  // this site's address with a trailing slash is this site's
  const slash = new URLSearchParams([["resource", `${mine}/`], ["client_id", "https://claude.ai/x"], ["response_type", "code"]]);
  const res = await fetch(`${publicUrl()}/api/auth/oauth2/authorize?${slash}`, { headers: { cookie: g.tenders, ...client() }, redirect: "manual" });
  assert.notEqual((await res.json().catch(() => ({})) as { error?: string }).error, "invalid_target");
});

test("/join with an extra or broken query is the page without a request, never a consent or an error page", { skip }, async () => {
  const g = await guest("query");
  for (const query of ["?x=1", "?sig=a&exp=9999999999&client_id=y", "?%zz=%E0%A4%A", "?a=%C5%82"]) {
    const res = await openJoin(g.grants, query);
    assert.equal(res.status, 200, query);
    assert.match(await res.text(), /name="oauth_query" value=""/, query);
  }
  for (const q of ["x=1", "\u0142=\u0142", "%zz", "\n"]) {
    assert.deepEqual([(await postJoin(OUT, { oauth_query: q })).status, (await postJoin(OUT, { oauth_query: q })).headers.get("location")], [303, "/sign-in"], q);
    // the same characters on the consent: a page that says so, not a server error
    assert.ok([303, 400].includes((await postForm("/consent", { accept: "tak", oauth_query: q }, { cookie: g.grants }, GRANTS, GRANTS)).status), q);
  }
  const done = await postJoin(g, { invite: g.code, terms: "tak", oauth_query: "client_id=x&\u0142=1" });
  assert.deepEqual([done.status, done.headers.get("location")], [303, "/panel?start"]);
});

test("the invite link opened by someone who has an account: „Zaloguj się” keeps the code for /join, and no address holds it", { skip }, async () => {
  const g = await guest("link");
  const up = await fetch(`${GRANTS}/sign-up?code=${g.code}`, { headers: client() });
  assert.match(await up.text(), /Masz konto\? <a href="\/sign-in">Zaloguj się<\/a>/);
  assert.deepEqual(up.headers.getSetCookie(), [`przetargi_join=${g.code}; Path=/join; Max-Age=600; HttpOnly; SameSite=Lax`]);
  assert.ok((await (await openJoin(`${g.grants}; ${cookieOf(up)}`)).text()).includes(`value="${g.code}"`));
  // a code of the other site: said by its name, as /join says it, and not kept
  const other = await fetch(`${GRANTS}/sign-up?code=${await invite(owner.conn(), g.a, "tenders")}`, { headers: client() });
  assert.match(await other.text(), /id="invite-err" role="alert">to jest kod do przetargów; tutaj wpisz kod do dotacji</);
  assert.deepEqual(other.headers.getSetCookie(), []);
});

test("/join does not say that an account has the other site when it has neither", { skip }, async () => {
  const g = await guest("neither");
  await owner.conn().query("DELETE FROM app.access WHERE user_id = $1", [g.id]);
  const html = await (await openJoin(g.grants)).text();
  assert.ok(html.includes(`Twoje konto: <b>${g.a}</b>.`) && !html.includes("Masz już konto"), html);
});

test("a consent request of one site posted on the other gives no code there, also to an account of both sites", { skip }, async () => {
  const g = await guest("cross-consent");
  assert.equal((await postJoin(g, { invite: g.code, terms: "tak" })).status, 303);
  const query = new URLSearchParams({ response_type: "code", client_id: "https://claude.ai/oauth/claude-code-client-metadata", redirect_uri: "http://localhost/callback",
    state: "s", resource: `${GRANTS}/mcp`, code_challenge: "x".repeat(43), code_challenge_method: "S256" });
  const r = await fetch(`${GRANTS}/api/auth/oauth2/authorize?${query}`, { headers: { cookie: g.grants, ...client() }, redirect: "manual" });
  const to = new URL(r.headers.get("location") ?? ((await r.json()) as { url: string }).url, GRANTS);
  assert.equal(to.pathname, "/consent");
  const there = await postForm("/consent", { accept: "tak", oauth_query: to.search.slice(1) }, { cookie: g.tenders });
  assert.equal(there.status, 400);
  assert.equal(there.headers.get("location"), null);
  // refused here before Better Auth is asked (its refusal of the other resource would be an error on the page)
  const body = await there.text();
  assert.match(body, /<h1>Nieważny link<\/h1>/);
  assert.doesNotMatch(body, /role="alert"/);
});
