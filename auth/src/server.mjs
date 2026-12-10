import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { toNodeHandler } from "better-auth/node";
import { getMigrations } from "better-auth/db/migration";
import { oauthProviderAuthServerMetadata, oauthProviderOpenIdConfigMetadata } from "@better-auth/oauth-provider";
import { config } from "./config.mjs";
import { auth, pool } from "./auth.mjs";
import { page } from "./pages.mjs";

const asMetadata = oauthProviderAuthServerMetadata(auth);
const oidcMetadata = oauthProviderOpenIdConfigMetadata(auth);
// RFC 8414 (root and path-inserted issuer /api/auth) and OIDC discovery (both placements); MCP clients probe them in turn
const WELL_KNOWN = {
  "/.well-known/oauth-authorization-server": asMetadata,
  "/.well-known/oauth-authorization-server/api/auth": asMetadata,
  "/.well-known/openid-configuration/api/auth": oidcMetadata,
  "/api/auth/.well-known/openid-configuration": oidcMetadata,
};
// form field -> Better Auth endpoint; the pages post here and the browser gets a 303, so no script runs in them
const FORMS = {
  "/sign-in": ["/api/auth/sign-in/email", (f) => ({ email: f.email, password: f.password })],
  "/sign-up": ["/api/auth/sign-up/email", (f) => ({ email: f.email, password: f.password, name: f.email, inviteCode: f.invite })],
  "/consent": ["/api/auth/oauth2/consent", (f) => ({ accept: f.accept === "tak" })],
};
// x-real-ip: the proxy's client address, the rate limiter's key (auth.mjs)
const FORWARDED = ["cookie", "origin", "referer", "user-agent", "x-real-ip"];

async function submit(request, path) {
  const form = Object.fromEntries(await request.formData());
  const [endpoint, body] = FORMS[path];
  const headers = new Headers({ "content-type": "application/json", accept: "application/json" });
  for (const h of FORWARDED) if (request.headers.has(h)) headers.set(h, request.headers.get(h));
  const res = await auth.handler(new Request(new URL(endpoint, config.BASE_URL), {
    method: "POST",
    headers,
    body: JSON.stringify({ ...body(form), oauth_query: form.oauth_query || undefined }),
  }));
  const out = await res.json().catch(() => ({}));
  if (!res.ok) {
    const why = out.message || out.error_description || out.error || String(res.status);
    return page(path, form.oauth_query, why, res.status === 429 ? 429 : 400);
  }
  // Better Auth names the next step of an OAuth flow (authorize, consent, the client's redirect); a person who signed
  // in or up on their own (no oauth_query) goes to the panel
  const next = new Headers({ location: out.url || "/panel" });
  for (const c of res.headers.getSetCookie()) next.append("set-cookie", c);
  return new Response(null, { status: 303, headers: next });
}

async function handle(request) {
  const { pathname, search } = new URL(request.url);
  if (WELL_KNOWN[pathname]) return WELL_KNOWN[pathname](request);
  if (pathname.startsWith("/api/auth/")) return auth.handler(request);
  if (FORMS[pathname] && request.method === "GET") return page(pathname, search.slice(1));
  if (FORMS[pathname] && request.method === "POST") return submit(request, pathname);
  return new Response("Not found", { status: 404 });
}

// The internal listener: everything above plus account deletion for `przetargi delete-user` (src/przetargi/auth.py).
// Only the compose network reaches it (compose.yaml publishes no host port for it), and every request must carry the
// shared AUTH_INTERNAL_TOKEN (review H1): a neighbouring container or a DNS-rebound page without it gets 401.
const USER = /^\/internal\/users\/([^/]+)$/;
const digest = (s) => createHash("sha256").update(s).digest();
const TOKEN = digest(`Bearer ${config.AUTH_INTERNAL_TOKEN}`);

async function handleInternal(request) {
  if (!timingSafeEqual(digest(request.headers.get("authorization") ?? ""), TOKEN)) return new Response(null, { status: 401 });
  const id = new URL(request.url).pathname.match(USER)?.[1];
  if (!id) return handle(request);
  if (request.method !== "DELETE") return new Response(null, { status: 405 });
  const { internalAdapter } = await auth.$context;
  const userId = decodeURIComponent(id);
  const user = await internalAdapter.findUserById(userId);
  if (!user) return new Response(null, { status: 404 });
  // the invite row holds the email (RODO erasure). It goes first: if the account deletion then fails, a retry still
  // finds the user and deletes both; the other order would leave the email behind a 404
  await pool.query("DELETE FROM app.invite WHERE email = $1", [String(user.email).trim().toLowerCase()]);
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
