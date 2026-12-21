// The tests in tests/auth/ run against the running compose services `auth` and `auth-grants` (deploy/README.md, Proxy, the
// test block), the second only in sites.test.ts:
// the public side at PRZETARGI_TEST_AUTH_URL, the internal listener at AUTH_INTERNAL_URL (published by
// compose.test.yaml), and the database the service uses (`przetargi` on the PRZETARGI_TEST_DSN server, as its owner).
// Without a reachable service every test is skipped with the reason; with one, a missing setting fails. Each test
// removes the rows it made. Every request names its own client address (X-Real-IP, as the proxy sets it), so tests
// never share a rate-limit bucket.
import { createHash, randomBytes, randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before } from "node:test";
import pg from "pg";
import * as db from "../../src/db.ts";
import { serverDsn, setting } from "../helpers/db.ts";

const hint = "the auth test settings (deploy/README.md, the auth test block)";
export const publicUrl = () => setting("PRZETARGI_TEST_AUTH_URL", hint).replace(/\/+$/, "");
export const internalUrl = () => setting("AUTH_INTERNAL_URL", hint).replace(/\/+$/, "");
export const internalToken = () => setting("AUTH_INTERNAL_TOKEN", hint);

/** Why the auth tests are skipped (no service URL, or the service does not answer), or false when it answers. */
export const skip: string | false = process.env.PRZETARGI_TEST_AUTH_URL
  ? await fetch(`${publicUrl()}/api/auth/ok`, { signal: AbortSignal.timeout(3000) })
    .then((r) => (r.ok ? false : `the auth service at ${publicUrl()} answers ${r.status}`))
    .catch(() => `no auth service at ${publicUrl()} (deploy/README.md, the auth test block)`)
  : "PRZETARGI_TEST_AUTH_URL is not set (deploy/README.md, the auth test block)";

/** The service's database (`przetargi`) on the test server, as a DSN for `user` (default: the owner). */
export function serviceDsn(dbname = "przetargi", user?: { name: string; password: string }): string {
  const url = new URL(serverDsn());
  url.pathname = "/" + dbname;
  if (user) {
    url.username = user.name;
    url.password = user.password;
  }
  return url.toString();
}

/**
 * The owner's connection to the service's database for this file, with the schemas applied (what the compose `migrate`
 * does on every start; the test stack does not run it), and the e-mails whose rows are removed when the file ends.
 */
export function ownerConnection(): { conn: () => pg.Client; emails: string[] } {
  let conn: pg.Client | undefined;
  const emails: string[] = [];
  before(async () => {
    if (skip) return;
    conn = await db.connect(serviceDsn());
    await db.exclusive(conn, () => db.applySchema(conn!)); // test files run in parallel; as ingest does, under the lock
  });
  after(async () => {
    if (!conn) return;
    for (const email of emails) {
      for (const table of ["terms_acceptance", "access"])
        await conn.query(`DELETE FROM app.${table} WHERE user_id IN (SELECT id FROM auth."user" WHERE lower(email) = $1)`, [email]);
      await conn.query('DELETE FROM auth."user" WHERE lower(email) = $1', [email]);
      await conn.query("DELETE FROM app.invite WHERE lower(email) = $1", [email]);
      await conn.query("DELETE FROM app.mail_outbox WHERE address = $1", [email]);
    }
    await conn.end();
  });
  return { conn: () => conn!, emails };
}

/** An address no other test uses. */
export const email = (prefix: string) => `${prefix}-${randomBytes(4).toString("hex")}@example.test`;

/** A one-time invite code sent to `to`, stored as store.invite stores it (app.add_invite: its sha256, the address
 * normalised). */
export async function invite(conn: pg.Client, to: string, product = "tenders"): Promise<string> {
  const code = randomBytes(16).toString("base64url");
  await conn.query("SELECT app.add_invite($1, $2, $3)", [code, to, product]);
  return code;
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** A fresh client address, as the proxy's X-Real-IP header carries it. */
export const client = () => ({ "x-real-ip": `10.${randomInt(256)}.${randomInt(256)}.${randomInt(256)}` });

/** A browser's form post to a page of the service, behind the proxy; redirects are not followed. `origin`: the site the
 * browser is on, when it is not where the request goes (the Google container answers for the first service's BASE_URL). */
export function postForm(path: string, form: Record<string, string>, extra: Record<string, string> = {}, base = publicUrl(), origin = publicUrl()) {
  return fetch(`${base}${path}`, {
    method: "POST",
    body: new URLSearchParams(form),
    headers: { origin, ...client(), ...extra },
    redirect: "manual",
  });
}

/** A JSON call to Better Auth's API, as a script would make it. */
export function api(path: string, body: unknown, extra: Record<string, string> = {}, base = publicUrl()) {
  return fetch(`${base}/api/auth${path}`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", origin: base, ...client(), ...extra },
    redirect: "manual",
  });
}

export const PASSWORD = "correct-horse-battery";

/** Better Auth's e-mail sign-up with the terms accepted, as the sign-up form sends it; `extra` overrides (acceptTerms). */
export function signUp(to: string, code?: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return api("/sign-up/email",
    { email: to, password: PASSWORD, name: to, ...(code ? { inviteCode: code } : {}), acceptTerms: true, ...extra }, headers);
}

/** The versions a sign-up on the tenders site accepts (the auth service's file, which the app's pages print). */
export const TERMS: { terms: string; privacy: string } = JSON.parse(
  readFileSync(new URL("../../auth/src/products.json", import.meta.url), "utf8")).tenders;

/** The acceptance rows of the account with this address. */
export async function acceptances(conn: pg.Client, address: string) {
  return (await conn.query(`SELECT terms_version, privacy_version FROM app.terms_acceptance
    WHERE user_id = (SELECT id FROM auth."user" WHERE email = $1)`, [address])).rows;
}

/** The cookies a response set, as the browser sends them back. */
export const cookieOf = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

export async function users(conn: pg.Client, address: string): Promise<number> {
  return (await conn.query('SELECT count(*) FROM auth."user" WHERE lower(email) = $1', [address])).rows[0].count;
}

export async function userId(conn: pg.Client, address: string): Promise<string> {
  return (await conn.query('SELECT id FROM auth."user" WHERE email = $1', [address])).rows[0].id;
}

/** A call to the internal listener; `token` false sends none, a string sends that one. */
export function internal(path: string, init: RequestInit = {}, token: string | false = internalToken()) {
  const headers = new Headers(init.headers);
  if (token !== false) headers.set("authorization", `Bearer ${token}`);
  return fetch(`${internalUrl()}${path}`, { ...init, headers });
}

/** The session's user id through the internal listener (as the app's auth.ts asks), or null when signed out. */
export async function sessionUser(cookie: string): Promise<string | null> {
  const res = await internal("/api/auth/get-session", { headers: { cookie } });
  const body = (await res.json()) as { user?: { id?: string } } | null;
  return body?.user?.id ?? null;
}

/** A real public MCP client: its metadata document (claude.ai, the allowlisted host) is fetched by the service. */
const CLIENT_ID = "https://claude.ai/oauth/claude-code-client-metadata";
const REDIRECT = "http://localhost/callback";

/** One MCP connection of the signed-in person to the site at `base`, as Claude Code makes it: authorize for its `/mcp`, the
 * consent page (accepted), the code exchanged with PKCE. `asked` says whether the consent page was shown, `refresh` the
 * status of a token refresh (`at` another site, for its resource); `resource` null: the client names none; `join` (an account without access) answers the page the consent sends it to. */
export async function connect(cookie: string, base = publicUrl(), join?: (to: URL) => Promise<Response>, resource: string | null = `${base}/mcp`):
  Promise<{ asked: boolean; said: string; token: string; claims: { aud: string | string[] }; refresh: (at?: string) => Promise<number> }> {
  const named: Record<string, string> = resource ? { resource } : {};
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({ response_type: "code", client_id: CLIENT_ID, redirect_uri: REDIRECT, state: "s", ...named,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" });
  const who = client();
  // the next address: a redirect, or for a script's fetch (it names no navigation) `url` in the JSON
  const next = async (r: Response) =>
    new URL(r.headers.get("location") ?? ((await r.json().catch(() => ({}))) as { url?: string }).url ?? `/none-${r.status}`, base);
  let to = await next(await fetch(`${base}/api/auth/oauth2/authorize?${query}`, { headers: { cookie, ...who }, redirect: "manual" }));
  const asked = to.pathname === "/consent";
  const page = asked ? await fetch(to, { headers: { cookie, ...who }, redirect: "manual" }) : null;
  if (page?.status === 303 && join) {
    to = await next(await join(await next(page)));
    if (to.pathname !== "/consent") throw new Error(`/join led to ${to.href}`);
  }
  const said = !asked ? "" : await (page!.status === 303 ? await fetch(to, { headers: { cookie, ...who }, redirect: "manual" }) : page!).text();
  if (asked) to = await next(await postForm("/consent", { accept: "tak", oauth_query: to.search.slice(1) }, { cookie, ...who }, base, base));
  const code = to.searchParams.get("code");
  if (!code) throw new Error(`no code for ${resource}: ${to.href}`);
  const ask = (grant: Record<string, string>, at = base) => fetch(`${at}/api/auth/oauth2/token`, { method: "POST", headers: who,
    body: new URLSearchParams({ client_id: CLIENT_ID, ...named, ...(at === base ? {} : { resource: `${at}/mcp` }), ...grant }) });
  const token = await ask({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: verifier });
  const body = (await token.json()) as { access_token?: string; refresh_token?: string };
  if (!body.access_token) throw new Error(`no token for ${resource}: ${token.status} ${JSON.stringify(body)}`);
  return { asked, said, token: body.access_token, refresh: (at) => ask({ grant_type: "refresh_token", refresh_token: body.refresh_token ?? "" }, at).then((r) => r.status),
    claims: JSON.parse(Buffer.from(body.access_token.split(".")[1], "base64url").toString()) };
}
