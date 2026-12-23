import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { toNodeHandler } from "better-auth/node";
import { getMigrations } from "better-auth/db/migration";
import { oauthProviderAuthServerMetadata, oauthProviderOpenIdConfigMetadata } from "@better-auth/oauth-provider";
import { config } from "./config.mjs";
import { auth, pool, revokeOAuthGrants } from "./auth.mjs";
import { MERGE_PATH, googleCallback, merge } from "./merge.mjs";
import { GOOGLE_ERRORS, OTHER_SITES_CODE, PASSWORD_MAX, PASSWORD_MIN, TERMS_FOR_GOOGLE, page, signedHere } from "./pages.mjs";
import {
  INVITE_COOKIE, JOIN_COOKIE, JOIN_PATH, SIGNUP_COOKIE_PATH, SIGNUP_COOKIE_SECONDS, TERMS_COOKIE, codeProblem, hasAccess, joinAccount,
  joinCodeOf,
} from "./invite.mjs";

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
  // a sign-up with a Google account that already has an account signs it in and lands on /join (ADR 0008 § 3), which sends
  // one that has access on to the panel
  ...(path === "/sign-up" ? { callbackURL: JOIN_PATH, newUserCallbackURL: WELCOME } : { callbackURL: "/panel" }),
  errorCallbackURL: errorReturn(path, f),
  ...extra,
}];
/** Where Google's error sends the person: the same page with the signed query and, on the sign-up, the invite code
 * (`code`, as in the invite link), so a refusal (the box, the code) reopens the form filled, not from scratch. */
function errorReturn(path, f) {
  const back = new URLSearchParams(f.oauth_query || "");
  if (path === "/sign-up" && f.invite?.trim()) back.set("code", f.invite.trim());
  return back.size ? `${path}?${back}` : path;
}
// where a person who signed up on their own lands: the panel's start guide (connect the assistant, the first conversation)
const WELCOME = "/panel?start";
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
// Better Auth's error codes as the person reads them, at the field they concern; anything else shows its message
const ERRORS = {
  TERMS_REQUIRED: { field: "terms", text: "zaznacz akceptację Regulaminu i Polityki prywatności" },
  INVITE_REQUIRED: { field: "invite", text: "wpisz kod zaproszenia z e-maila" },
  INVITE_INVALID: { field: "invite", text: "kod zaproszenia jest nieważny albo został już użyty" },
  INVITE_OTHER_SITE: { field: "invite", text: OTHER_SITES_CODE },
  INVALID_EMAIL: { field: "email", text: "to nie jest poprawny adres e-mail" },
  PASSWORD_TOO_SHORT: { field: "password", text: `hasło jest za krótkie: co najmniej ${PASSWORD_MIN} znaków` },
  PASSWORD_TOO_LONG: { field: "password", text: `hasło jest za długie: najwyżej ${PASSWORD_MAX} znaków` },
  INVALID_EMAIL_OR_PASSWORD: { text: "nieprawidłowy e-mail lub hasło" },
};
const TAKEN = ["USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL", "USER_ALREADY_EXISTS"]; // Better Auth's codes
/** The error a refused form shows: by Better Auth's code, the taken e-mail with a link to sign in (the signed query
 * kept), a spent reset link, too many attempts. */
function explain(path, out, status, q) {
  if (status === 429) return { text: "za dużo prób; odczekaj minutę i spróbuj ponownie" };
  if (path === "/reset-password" && out.code === "INVALID_TOKEN") return "link wygasł albo został już użyty; poproś o nowy";
  if (TAKEN.includes(out.code)) {
    return { field: "email", text: "konto z tym adresem już istnieje.", link: { href: q ? `/sign-in?${q}` : "/sign-in", label: "Zaloguj się" } };
  }
  return ERRORS[out.code] ?? { text: out.message || out.error_description || out.error || String(status) };
}
// x-real-ip: the proxy's client address, the rate limiter's key (auth.mjs)
const FORWARDED = ["cookie", "origin", "referer", "user-agent", "x-real-ip"];

/** The invite and the ticked acceptance of the terms carried through Google's round trip (invite.mjs reads them in
 * the hook). */
function signupCookies(f) {
  return [cookie(INVITE_COOKIE, f.invite.trim(), SIGNUP_COOKIE_PATH), cookie(TERMS_COOKIE, "tak", SIGNUP_COOKIE_PATH)];
}
/** A cookie of this service: of this host only (no Domain), for one path. An empty value deletes it. */
const cookie = (name, value, path) => `${name}=${encodeURIComponent(value)}; Path=${path}; Max-Age=${value ? SIGNUP_COOKIE_SECONDS : 0}; ` +
  `HttpOnly; SameSite=Lax${config.SECURE_COOKIES ? "; Secure" : ""}`;
const redirect = (location, cookies = []) => {
  const headers = new Headers({ location });
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(null, { status: 303, headers });
};
const withQuery = (path, q) => (q ? `${path}?${q}` : path);
/** The authorization request a form carries, percent-encoded: as typed by a script it could hold a character no header takes. */
const queryOf = (form) => new URLSearchParams(form.oauth_query || "").toString();

/** /join (ADR 0008 § 3): a signed-in account without access to this site enters its code and accepts its documents. `q` is
 * the signed authorization request when a connector's consent sent the person here; they go back to it. Any other query is
 * dropped: the page works without it. */
async function join(request, search) {
  const form = request.method === "POST" ? await formOf(request) : null;
  // SameSite=Lax lets the other site (a sibling subdomain) post here with the session cookie; Origin does not
  if (form && request.headers.get("origin") !== new URL(config.BASE_URL).origin) return new Response("Forbidden", { status: 403 });
  const asked = form ? queryOf(form) : search.slice(1);
  const q = asked && await signedHere(asked) ? asked : "";
  if (form?.switch === "tak") return signOut(request, q, { orSignIn: true });
  const code = form ? form.invite?.trim() ?? "" : joinCodeOf(request.headers);
  const session = await auth.api.getSession({ headers: request.headers });
  // the code waits in the cookie: signing in leads back here, through the panel or the consent
  if (!session) return redirect(withQuery("/sign-in", q), form && code ? [cookie(JOIN_COOKIE, code, JOIN_PATH)] : []);
  const { user } = session;
  const done = (panel) => redirect(q ? `/consent?${q}` : panel, [cookie(JOIN_COOKIE, "", JOIN_PATH)]);
  if (await hasAccess(pool, user.id)) return done("/panel");
  const account = { id: user.id, email: user.email, other: await hasAccess(pool, user.id, config.OTHER.product) };
  const again = (error, status = 400) => page(JOIN_PATH, { q, error, status, values: { invite: code }, account });
  if (!form) {
    const problem = code ? await codeProblem(pool, code) : null;
    return again(problem ? ERRORS[problem] : undefined, 200);
  }
  // the page named an account; another one may have signed in here since (another tab): show whose it is now, and ask again
  if (form.account !== user.id) return again("w tej przeglądarce jest teraz zalogowane inne konto. Sprawdź adres powyżej i potwierdź jeszcze raz", 409);
  if (form.terms !== "tak") return again(ERRORS.TERMS_REQUIRED);
  if (!code) return again(ERRORS.INVITE_REQUIRED);
  if (await joinAccount(pool, user, code)) return done(WELCOME);
  if (await hasAccess(pool, user.id)) return done("/panel"); // the person's other click was first
  return again(ERRORS[(await codeProblem(pool, code)) ?? "INVITE_INVALID"]);
}

/** Whether the request's signed-in account has no access to this site: it goes to /join before any consent. */
async function needsToJoin(request) {
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  return session !== null && !(await hasAccess(pool, session.user.id));
}
/** The posted form's fields. */
async function formOf(request) {
  try {
    return Object.fromEntries(await request.formData());
  } catch {
    throw new NotAForm();
  }
}
class NotAForm extends Error {}

/** The sign-up page. A code that opens an account here also waits in /join's cookie: the person may have an account already and
 * go to „Zaloguj się” instead (an address would put the code in the proxy's log). */
async function signUpPage(code, o) {
  const invite = code ? { code, valid: (await codeProblem(pool, code)) === null } : undefined;
  const res = await page("/sign-up", { ...o, invite });
  if (invite?.valid) res.headers.append("set-cookie", cookie(JOIN_COOKIE, code, JOIN_PATH));
  return res;
}

async function submit(request, path) {
  const form = await formOf(request);
  const q = queryOf(form);
  // what the person typed comes back with the error (never a password)
  const values = { email: form.email, invite: form.invite };
  if (path === "/consent" && form.switch === "tak") return signOut(request, q);
  if (path === "/consent" && await needsToJoin(request)) return redirect(withQuery(JOIN_PATH, q));
  // the sign-up's code shown again as it was: accepted (folded, who invites) while it is unused
  const again = async (error, status = 400) => {
    const o = { q, error, status, token: form.token, values };
    return path === "/sign-up" ? signUpPage(error?.field === "invite" ? "" : form.invite?.trim(), o) : page(path, o);
  };
  // a request signed for the other site gives nothing here, whatever this page said (the page itself shows the refusal)
  if (path === "/consent" && !(await signedHere(q))) return again();
  if (form.via === "google" && !config.GOOGLE) return again("logowanie przez Google jest wyłączone");
  // the box is required for both buttons (Google's skips the browser's check: formnovalidate); for e-mail the
  // user-create hook refuses it too, for Google nothing goes to Google without it, so no cookie says yes
  if (path === "/sign-up" && form.terms !== "tak") {
    return again(form.via === "google" ? { field: "terms", text: TERMS_FOR_GOOGLE } : ERRORS.TERMS_REQUIRED);
  }
  if (path === "/sign-up" && form.via !== "google" && form.password !== form.password2) {
    return again({ field: "password2", text: "hasła się różnią; wpisz to samo hasło dwa razy" });
  }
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
    return again(explain(path, out, res.status, q), res.status === 429 ? 429 : 400);
  }
  if (DONE[path]) return page(path, { notice: DONE[path] });
  // Better Auth names the next step of an OAuth flow (authorize, consent, the client's redirect, Google); a person who
  // signed up on their own (no oauth_query) goes to the panel's start guide, one who signed in to the panel
  const next = new Headers({ location: out.url || (path === "/sign-up" ? WELCOME : "/panel") });
  // sign-up through Google: the code is checked here, after Better Auth's rate limit has counted the attempt, and
  // used only by the hook when the account is created on Google's callback; the acceptance travels with it
  if (path === "/sign-up" && form.via === "google") {
    if (!form.invite?.trim()) return again(ERRORS.INVITE_REQUIRED);
    const problem = await codeProblem(pool, form.invite.trim());
    if (problem) return again(ERRORS[problem]);
    for (const c of [...signupCookies(form), cookie(JOIN_COOKIE, form.invite.trim(), JOIN_PATH)]) next.append("set-cookie", c);
  }
  for (const c of res.headers.getSetCookie()) next.append("set-cookie", c);
  return new Response(null, { status: 303, headers: next });
}

/** A page opened by a link: the reset token, the invite link's code (`/sign-up?code=`), or Google's error appended
 * to the signed query by Better Auth. */
async function show(path, search, request) {
  const params = new URLSearchParams(search);
  if (path === "/reset-password") {
    const token = params.get("token") ?? "";
    return token ? page(path, { token }) : page(path, { error: "w linku brakuje tokenu; poproś o nowy", status: 400 });
  }
  // the invite e-mail's button: the code fills the field and is checked (without using it), so the person sees it
  // accepted or spent before typing anything. It is no part of a signed OAuth query (whose parameters never include
  // `code`), so it is taken out of the query the form carries on
  let invite = "";
  if (path === "/sign-up" && params.has("code")) {
    invite = params.get("code").trim();
    params.delete("code");
    search = params.size ? `?${params}` : "";
  }
  const problem = invite && ERRORS[await codeProblem(pool, invite)];
  const open = (o) => (path === "/sign-up" ? signUpPage(invite, { ...o, error: problem || o.error }) : page(path, o));
  const code = params.get("error");
  if (!code) {
    if (path === "/consent" && await needsToJoin(request)) return redirect(JOIN_PATH + search);
    const consent = path === "/consent" ? await consentFor(request, params.get("client_id")) : undefined;
    return open({ q: search.slice(1), consent });
  }
  // Better Auth appends error (and error_description) to the errorCallbackURL; the rest is the signed query as it was
  // (and on the sign-up the code, taken out above)
  params.delete("error");
  params.delete("error_description");
  const q = params.toString();
  const error = GOOGLE_ERRORS[code] ?? `logowanie przez Google (${code})`;
  return open({ q, error, status: 400 });
}

/** What the consent page names: the signed-in account's e-mail and the client's registered name (a CIMD client's
 * `client_name`, stored by Better Auth); either may be missing. */
async function consentFor(request, clientId) {
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  const { rows } = clientId
    ? await pool.query(`SELECT name FROM "oauthClient" WHERE "clientId" = $1`, [clientId])
    : { rows: [] };
  return { email: session?.user?.email ?? null, name: rows[0]?.name ?? null };
}

/** „Nie to konto?” on the consent page and /join: sign out, then the same authorization request again (without the signature
 * Better Auth added), so the authorize endpoint asks to sign in and comes back to the consent. Only /join (`orSignIn`)
 * signs out without one, to the sign-in. */
async function signOut(request, q, { orSignIn = false } = {}) {
  if (!(orSignIn && !q) && !(await signedHere(q))) return page("/consent", { q });
  const headers = new Headers({ "content-type": "application/json", accept: "application/json" });
  for (const h of FORWARDED) if (request.headers.has(h)) headers.set(h, request.headers.get(h));
  const res = await auth.handler(new Request(new URL("/api/auth/sign-out", config.BASE_URL), { method: "POST", headers, body: "{}" }));
  const params = new URLSearchParams(q);
  for (const k of SIGNATURE) params.delete(k);
  const next = new Headers({ location: q ? `/api/auth/oauth2/authorize?${params}` : "/sign-in" });
  for (const c of res.headers.getSetCookie()) next.append("set-cookie", c);
  return new Response(null, { status: 303, headers: next });
}
// what Better Auth adds when it signs an authorization request (@better-auth/oauth-provider's signParams)
const SIGNATURE = ["sig", "exp", "ba_iat", "ba_pl", "ba_param"];

/** An authorize or token request bound to this site's MCP server (ADR 0008 S6). Better Auth itself takes a request naming no
 * resource, or both sites' (they share one table), and the refresh token it then issues could be redeemed on the other site; so
 * one naming none gets this site's, one naming any other is refused, and every refresh token names one site. */
async function bound(request) {
  const url = new URL(request.url);
  const inBody = request.method === "POST";
  if (inBody && !request.headers.get("content-type")?.toLowerCase().startsWith("application/x-www-form-urlencoded")) return auth.handler(request);
  const body = inBody ? new URLSearchParams(await request.text()) : null;
  const asked = [...url.searchParams.getAll("resource"), ...(body?.getAll("resource") ?? [])];
  if (asked.some((r) => r.replace(/\/+$/, "") !== config.MCP_RESOURCE_URL)) {
    return Response.json({ error: "invalid_target", error_description: `the resource here is ${config.MCP_RESOURCE_URL}` }, { status: 400 });
  }
  (body ?? url.searchParams).set("resource", config.MCP_RESOURCE_URL);
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  return auth.handler(new Request(url, { method: request.method, headers, body: body?.toString() }));
}
const BOUND = ["/api/auth/oauth2/authorize", "/api/auth/oauth2/token"];

async function handle(request) {
  const { pathname, search } = new URL(request.url);
  if (WELL_KNOWN[pathname]) return WELL_KNOWN[pathname](request);
  if (BOUND.includes(pathname)) return bound(request);
  if (pathname === "/api/auth/callback/google") return googleCallback(request);
  if (pathname === MERGE_PATH && (request.method === "GET" || request.method === "POST")) return merge(request, new URL(request.url));
  if (pathname.startsWith("/api/auth/")) return auth.handler(request);
  if (pathname === JOIN_PATH && (request.method === "GET" || request.method === "POST")) return join(request, search);
  if (FORMS[pathname] && request.method === "GET") return show(pathname, search, request);
  if (FORMS[pathname] && request.method === "POST") return submit(request, pathname);
  return new Response("Not found", { status: 404 });
}

// The internal listener: everything above plus, for the app (src/auth.ts), account deletion (`przetargi delete-user`),
// the account's e-mail (`get_profile`'s "Konto: <email>", the panel's header, with its Google state), the OAuth clients it authorised (the
// panel's "Połączone aplikacje"; ADR 0004 § 3.3) and the revocation of one of them (the panel's „Odłącz”). Only the compose network reaches it (compose.yaml publishes no host port
// for it), and every request must carry the shared AUTH_INTERNAL_TOKEN (review H1): a neighbouring container or a
// DNS-rebound page without it gets 401.
const USER = /^\/internal\/users\/([^/]+)(\/clients(?:\/([^/]+))?)?$/;
const digest = (s) => createHash("sha256").update(s).digest();
const TOKEN = digest(`Bearer ${config.AUTH_INTERNAL_TOKEN}`);
const json = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

// the clients this user consented to or holds tokens of (CIMD clients: client_id is the metadata document's URL), with
// the newest consent and the newest token issued (a refresh token is issued on every refresh; access tokens are JWTs
// and are stored only when not); only this user's rows. `here`: one of them names this site's MCP server ($2): both
// sites' clients are in these tables, and a consent given on one says nothing about the other's connector
const CLIENTS = `
WITH mine AS (
  SELECT "clientId", "updatedAt" AS consent, NULL::timestamptz AS token, resources FROM "oauthConsent" WHERE "userId" = $1
  UNION ALL SELECT "clientId", NULL, "createdAt", resources FROM "oauthRefreshToken" WHERE "userId" = $1
  UNION ALL SELECT "clientId", NULL, "createdAt", resources FROM "oauthAccessToken" WHERE "userId" = $1)
SELECT c."clientId" AS client_id, c.name, max(m.consent) AS consented_at, max(m.token) AS last_token_at,
       coalesce(bool_or(jsonb_exists(m.resources, $2)), false) AS here
  FROM mine m JOIN "oauthClient" c USING ("clientId")
 GROUP BY c."clientId", c.name
 ORDER BY max(m.token) DESC NULLS LAST, c."clientId"`;

async function handleInternal(request) {
  if (!timingSafeEqual(digest(request.headers.get("authorization") ?? ""), TOKEN)) return new Response(null, { status: 401 });
  const [, id, clients, client] = new URL(request.url).pathname.match(USER) ?? [];
  if (!id) return handle(request);
  const { internalAdapter } = await auth.$context;
  const userId = decodeURIComponent(id);
  // DELETE /internal/users/<id>/clients/<client_id>: the panel's „Odłącz”, this user's grants to that client go
  if (client) {
    if (request.method !== "DELETE") return new Response(null, { status: 405 });
    if (!(await internalAdapter.findUserById(userId))) return new Response(null, { status: 404 });
    return new Response(null, { status: (await revokeOAuthGrants(userId, decodeURIComponent(client))) ? 204 : 404 });
  }
  if (request.method === "GET") {
    const user = await internalAdapter.findUserById(userId);
    if (!user) return new Response(null, { status: 404 });
    if (!clients) {
      // whether the panel offers „Połącz konto Google” (Google on here, the account not linked yet) or shows it linked
      const linked = (await internalAdapter.findAccounts(userId)).some((a) => a.providerId === "google");
      return json({ id: user.id, email: user.email, name: user.name, google: { enabled: config.GOOGLE !== null, linked } });
    }
    const { rows } = await pool.query(CLIENTS, [userId, config.MCP_RESOURCE_URL]);
    return json(rows.map((r) => ({ ...r, consented_at: r.consented_at?.toISOString() ?? null,
      last_token_at: r.last_token_at?.toISOString() ?? null })));
  }
  if (request.method !== "DELETE" || clients) return new Response(null, { status: 405 });
  const user = await internalAdapter.findUserById(userId);
  if (!user) return new Response(null, { status: 404 });
  // the invite row holds the email (RODO erasure). It goes first: if the account deletion then fails, a retry still
  // finds the user and deletes both; the other order would leave the email behind a 404
  await pool.query("SELECT app.forget_invites($1)", [String(user.email)]);
  await pool.query("SELECT app.forget_mail($1)", [String(user.email)]); // a queued reset mail holds the address and a link
  await pool.query("DELETE FROM verification WHERE value = $1", [userId]); // a reset link's row names the account
  await internalAdapter.deleteUser(userId); // sessions and accounts; OAuth tokens and consents cascade (FKs)
  return new Response(null, { status: 204 });
}

// Better Auth owns schema auth (search_path of role auth); its migrations only add tables and columns
const { runMigrations } = await getMigrations(auth.options);
await runMigrations();
// An error nobody caught would end the process, so one malformed post would stop sign-in for everyone until it
// restarts: it is an answer instead. The log gets the error's type only: a message can quote a code or an address
const answered = (handler) => async (request) => {
  try {
    return await handler(request);
  } catch (e) {
    if (e instanceof NotAForm) return new Response("Bad request", { status: 400 });
    console.error(`auth: request failed: ${e?.code ?? e?.name}`);
    return new Response("Błąd serwera; spróbuj za chwilę.", { status: 500, headers: { "content-type": "text/plain; charset=utf-8" } });
  }
};
// Bodies here are a form or a small JSON (sign-in, token, consent): a larger or unbounded one is refused before it is
// buffered (review L6); Node's parser stops at content-length, so the declared size bounds what is read
const MAX_BODY = 16 * 1024;
const bounded = (handler) => (req, res) => {
  if (req.headers["transfer-encoding"]) return res.writeHead(411).end();
  if (Number(req.headers["content-length"] ?? 0) > MAX_BODY) return res.writeHead(413).end();
  return handler(req, res);
};
createServer(bounded(toNodeHandler(answered(handle)))).listen(3000, () => console.log("auth: listening on :3000"));
createServer(bounded(toNodeHandler(answered(handleInternal)))).listen(3001, () => console.log("auth: internal listener on :3001"));
