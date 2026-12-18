import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { toNodeHandler } from "better-auth/node";
import { getMigrations } from "better-auth/db/migration";
import { oauthProviderAuthServerMetadata, oauthProviderOpenIdConfigMetadata } from "@better-auth/oauth-provider";
import { config } from "./config.mjs";
import { auth, pool } from "./auth.mjs";
import { GOOGLE_ERRORS, page } from "./pages.mjs";
import { INVITE_COOKIE, SIGNUP_COOKIE_PATH, SIGNUP_COOKIE_SECONDS, TERMS_COOKIE, inviteIsUnused } from "./invite.mjs";

const asMetadata = oauthProviderAuthServerMetadata(auth);
const oidcMetadata = oauthProviderOpenIdConfigMetadata(auth);
// RFC 8414 (root and path-inserted issuer /api/auth) and OIDC discovery (both placements); MCP clients probe them in turn
const WELL_KNOWN = {
  "/.well-known/oauth-authorization-server": asMetadata,
  "/.well-known/oauth-authorization-server/api/auth": asMetadata,
  "/.well-known/openid-configuration/api/auth": oidcMetadata,
  "/api/auth/.well-known/openid-configuration": oidcMetadata,
};
// form field -> Better Auth endpoint; the pages post here and the browser gets a 303 (or the page again), so no script
// runs in them. A form whose `via` is google starts Google's flow instead (ADR 0004 § 3.2): Better Auth answers with
// Google's URL, and its errors come back to the page as `?error=<code>` (GOOGLE_ERRORS)
const social = (path, f, extra = {}) => ["/api/auth/sign-in/social", {
  provider: "google",
  callbackURL: "/panel",
  errorCallbackURL: f.oauth_query ? `${path}?${f.oauth_query}` : path,
  ...extra,
}];
const FORMS = {
  "/sign-in": (f) => f.via === "google" ? social("/sign-in", f)
    : ["/api/auth/sign-in/email", { email: f.email, password: f.password }],
  "/sign-up": (f) => f.via === "google" ? social("/sign-up", f, { requestSignUp: true })
    : ["/api/auth/sign-up/email",
      { email: f.email, password: f.password, name: f.email, inviteCode: f.invite, acceptTerms: f.terms === "tak" }],
  "/consent": (f) => ["/api/auth/oauth2/consent", { accept: f.accept === "tak" }],
  // the answer is the same whether the address has an account (Better Auth's, and this page's)
  "/forgot-password": (f) => ["/api/auth/request-password-reset", { email: f.email }],
  "/reset-password": (f) => ["/api/auth/reset-password", { newPassword: f.password, token: f.token }],
};
// pages whose success is a message on the page, not a redirect
const DONE = {
  "/forgot-password": "Jeśli konto z tym adresem istnieje, wysłaliśmy na nie link do ustawienia nowego hasła. Link działa" +
    " godzinę. Nie widzisz wiadomości? Sprawdź spam albo poproś o link jeszcze raz za kilka minut.",
  "/reset-password": `Hasło zmienione. <a href="/sign-in">Zaloguj się</a> nowym hasłem.`,
};
// x-real-ip: the proxy's client address, the rate limiter's key (auth.mjs)
const FORWARDED = ["cookie", "origin", "referer", "user-agent", "x-real-ip"];

/** The invite and the ticked acceptance of the terms carried through Google's round trip (invite.mjs reads them in
 * the hook). */
function signupCookies(f) {
  const attrs = `Path=${SIGNUP_COOKIE_PATH}; Max-Age=${SIGNUP_COOKIE_SECONDS}; HttpOnly; SameSite=Lax` +
    (config.SECURE_COOKIES ? "; Secure" : "");
  return [`${INVITE_COOKIE}=${encodeURIComponent(f.invite.trim())}; ${attrs}`, `${TERMS_COOKIE}=tak; ${attrs}`];
}
const TERMS_MISSING = "zaznacz akceptację Regulaminu i Polityki prywatności";

async function submit(request, path) {
  const form = Object.fromEntries(await request.formData());
  const q = form.oauth_query || "";
  const again = (error, status = 400) => page(path, { q, error, status, token: form.token });
  if (form.via === "google" && !config.GOOGLE) return again("logowanie przez Google jest wyłączone");
  // the box is required for both buttons (Google's skips the browser's check: formnovalidate); for e-mail the
  // user-create hook refuses it too, for Google nothing goes to Google without it, so no cookie says yes
  if (path === "/sign-up" && form.terms !== "tak") return again(TERMS_MISSING);
  const [endpoint, body] = FORMS[path](form);
  const headers = new Headers({ "content-type": "application/json", accept: "application/json" });
  for (const h of FORWARDED) if (request.headers.has(h)) headers.set(h, request.headers.get(h));
  const res = await auth.handler(new Request(new URL(endpoint, config.BASE_URL), {
    method: "POST",
    headers,
    body: JSON.stringify({ ...body, oauth_query: q || undefined }),
  }));
  const out = await res.json().catch(() => ({}));
  if (!res.ok) {
    const why = path === "/reset-password" && out.code === "INVALID_TOKEN"
      ? "link wygasł albo został już użyty; poproś o nowy"
      : out.message || out.error_description || out.error || String(res.status);
    return again(why, res.status === 429 ? 429 : 400);
  }
  if (DONE[path]) return page(path, { notice: DONE[path] });
  const next = new Headers({ location: out.url || "/panel" });
  // sign-up through Google: the code is checked here, after Better Auth's rate limit has counted the attempt, and
  // used only by the hook when the account is created on Google's callback; the acceptance travels with it
  if (path === "/sign-up" && form.via === "google") {
    if (!(await inviteIsUnused(pool, form.invite))) return again("kod zaproszenia jest nieważny albo został już użyty");
    for (const c of signupCookies(form)) next.append("set-cookie", c);
  }
  // Better Auth names the next step of an OAuth flow (authorize, consent, the client's redirect, Google); a person who
  // signed in or up on their own (no oauth_query) goes to the panel
  for (const c of res.headers.getSetCookie()) next.append("set-cookie", c);
  return new Response(null, { status: 303, headers: next });
}

/** A page opened by a link: the reset token, or Google's error appended to the signed query by Better Auth. */
function show(path, search) {
  const params = new URLSearchParams(search);
  if (path === "/reset-password") {
    const token = params.get("token") ?? "";
    return token ? page(path, { token }) : page(path, { error: "w linku brakuje tokenu; poproś o nowy", status: 400 });
  }
  const code = params.get("error");
  if (!code) return page(path, { q: search.slice(1) });
  // Better Auth appends error (and error_description) to the errorCallbackURL; the rest is the signed query as it was
  params.delete("error");
  params.delete("error_description");
  const q = params.toString();
  return page(path, { q, error: GOOGLE_ERRORS[code] ?? `logowanie przez Google (${code})`, status: 400 });
}

async function handle(request) {
  const { pathname, search } = new URL(request.url);
  if (WELL_KNOWN[pathname]) return WELL_KNOWN[pathname](request);
  if (pathname.startsWith("/api/auth/")) return auth.handler(request);
  if (FORMS[pathname] && request.method === "GET") return show(pathname, search);
  if (FORMS[pathname] && request.method === "POST") return submit(request, pathname);
  return new Response("Not found", { status: 404 });
}

// The internal listener: everything above plus, for the app (src/auth.ts), account deletion (`przetargi delete-user`),
// the account's e-mail (`get_profile`'s "Konto: <email>", the panel's header, with its Google state) and the OAuth clients it authorised (the
// panel's "Połączony Claude"; ADR 0004 § 3.3). Only the compose network reaches it (compose.yaml publishes no host port
// for it), and every request must carry the shared AUTH_INTERNAL_TOKEN (review H1): a neighbouring container or a
// DNS-rebound page without it gets 401.
const USER = /^\/internal\/users\/([^/]+)(\/clients)?$/;
const digest = (s) => createHash("sha256").update(s).digest();
const TOKEN = digest(`Bearer ${config.AUTH_INTERNAL_TOKEN}`);
const json = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

// the clients this user consented to or holds tokens of (CIMD clients: client_id is the metadata document's URL), with
// the newest consent and the newest token issued (a refresh token is issued on every refresh; access tokens are JWTs
// and are stored only when not); only this user's rows
const CLIENTS = `
WITH mine AS (
  SELECT "clientId", "updatedAt" AS consent, NULL::timestamptz AS token FROM "oauthConsent" WHERE "userId" = $1
  UNION ALL SELECT "clientId", NULL, "createdAt" FROM "oauthRefreshToken" WHERE "userId" = $1
  UNION ALL SELECT "clientId", NULL, "createdAt" FROM "oauthAccessToken" WHERE "userId" = $1)
SELECT c."clientId" AS client_id, c.name, max(m.consent) AS consented_at, max(m.token) AS last_token_at
  FROM mine m JOIN "oauthClient" c USING ("clientId")
 GROUP BY c."clientId", c.name
 ORDER BY max(m.token) DESC NULLS LAST, c."clientId"`;

async function handleInternal(request) {
  if (!timingSafeEqual(digest(request.headers.get("authorization") ?? ""), TOKEN)) return new Response(null, { status: 401 });
  const [, id, clients] = new URL(request.url).pathname.match(USER) ?? [];
  if (!id) return handle(request);
  const { internalAdapter } = await auth.$context;
  const userId = decodeURIComponent(id);
  if (request.method === "GET") {
    const user = await internalAdapter.findUserById(userId);
    if (!user) return new Response(null, { status: 404 });
    if (!clients) {
      // whether the panel offers „Połącz konto Google” (Google on here, the account not linked yet) or shows it linked
      const linked = (await internalAdapter.findAccounts(userId)).some((a) => a.providerId === "google");
      return json({ id: user.id, email: user.email, name: user.name, google: { enabled: config.GOOGLE !== null, linked } });
    }
    const { rows } = await pool.query(CLIENTS, [userId]);
    return json(rows.map((r) => ({ ...r, consented_at: r.consented_at?.toISOString() ?? null,
      last_token_at: r.last_token_at?.toISOString() ?? null })));
  }
  if (request.method !== "DELETE" || clients) return new Response(null, { status: 405 });
  const user = await internalAdapter.findUserById(userId);
  if (!user) return new Response(null, { status: 404 });
  // the invite row holds the email (RODO erasure). It goes first: if the account deletion then fails, a retry still
  // finds the user and deletes both; the other order would leave the email behind a 404
  await pool.query("SELECT app.forget_invites($1)", [String(user.email)]);
  await internalAdapter.deleteUser(userId); // sessions and accounts; OAuth tokens and consents cascade (FKs)
  return new Response(null, { status: 204 });
}

// Better Auth owns schema auth (search_path of role auth); its migrations only add tables and columns
const { runMigrations } = await getMigrations(auth.options);
await runMigrations();
// Bodies here are a form or a small JSON (sign-in, token, consent): a larger or unbounded one is refused before it is
// buffered (review L6); Node's parser stops at content-length, so the declared size bounds what is read
const MAX_BODY = 16 * 1024;
const bounded = (handler) => (req, res) => {
  if (req.headers["transfer-encoding"]) return res.writeHead(411).end();
  if (Number(req.headers["content-length"] ?? 0) > MAX_BODY) return res.writeHead(413).end();
  return handler(req, res);
};
createServer(bounded(toNodeHandler(handle))).listen(3000, () => console.log("auth: listening on :3000"));
createServer(bounded(toNodeHandler(handleInternal))).listen(3001, () => console.log("auth: internal listener on :3001"));
