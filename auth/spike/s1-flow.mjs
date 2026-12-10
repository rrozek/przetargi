// Spike S1 (ADR 0001 commit 9): one MCP client's whole authorization flow against a running auth service, as the
// client sees it. Usage (from auth/, after npm ci):
//   AUTH_URL=… RESOURCE=… CLIENT_ID=<CIMD url> REDIRECT_URI=… EMAIL=… PASSWORD=… [INVITE=<code>] node spike/s1-flow.mjs
// With INVITE it signs up on the way, without it it signs in. Prints one JSON report on stdout; raw tokens never.
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { createRemoteJWKSet, decodeProtectedHeader, decodeJwt, jwtVerify } from "jose";

const env = (k) => process.env[k] ?? (() => { throw new Error(`missing ${k}`); })();
const [AUTH, RESOURCE, CLIENT_ID, REDIRECT] = ["AUTH_URL", "RESOURCE", "CLIENT_ID", "REDIRECT_URI"].map(env);
const report = { client_id: CLIENT_ID, steps: [] };
const step = (name, data) => { report.steps.push({ name, ...data }); };
const fail = (why) => { console.log(JSON.stringify(report, null, 2)); console.error(`S1 failed: ${why}`); process.exit(1); };
const jar = new Map();
const cookies = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
// Browser steps go through node:http(s), not fetch: undici always sends `sec-fetch-mode: cors`, which Better Auth
// answers with JSON instead of the redirect a navigating browser gets.
function go(url, init = {}) {
  const u = new URL(url);
  const headers = { accept: "text/html", "sec-fetch-mode": "navigate", ...init.headers };
  if (jar.size) headers.cookie = cookies();
  const body = init.body?.toString();
  if (body) headers["content-length"] = Buffer.byteLength(body);
  return new Promise((resolve, reject) => {
    const req = (u.protocol === "https:" ? https : http).request(u, { method: init.method ?? "GET", headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        for (const c of res.headers["set-cookie"] ?? []) {
          const [kv] = c.split(";"); const i = kv.indexOf("="); jar.set(kv.slice(0, i), kv.slice(i + 1));
        }
        const text = Buffer.concat(chunks).toString();
        resolve({ status: res.statusCode, headers: new Headers({ location: res.headers.location ?? "" }),
          text: async () => text, json: async () => JSON.parse(text) });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}
const b64url = (b) => b.toString("base64url");

// 1. discovery
const meta = await (await fetch(`${AUTH}/.well-known/oauth-authorization-server`)).json();
step("as_metadata", {
  client_id_metadata_document_supported: meta.client_id_metadata_document_supported,
  token_endpoint_auth_methods_supported: meta.token_endpoint_auth_methods_supported,
  code_challenge_methods_supported: meta.code_challenge_methods_supported,
  registration_endpoint: meta.registration_endpoint ?? null,
  grant_types_supported: meta.grant_types_supported,
  issuer: meta.issuer,
});

// 2. authorize with PKCE (S256) and the RFC 8707 resource
const verifier = b64url(randomBytes(32));
const state = b64url(randomBytes(16));
const q = new URLSearchParams({
  response_type: "code", client_id: CLIENT_ID, redirect_uri: REDIRECT, state, resource: RESOURCE,
  code_challenge: b64url(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256",
  scope: "openid offline_access",
});
let res = await go(`${meta.authorization_endpoint}?${q}`);
let loc = res.headers.get("location") || null;
step("authorize", { status: res.status, location_path: loc && new URL(loc, AUTH).pathname });
if (!loc) { step("authorize_body", { body: await res.text() }); fail("authorize did not redirect"); }

// 3. sign up (with invite) or sign in, through the server-rendered page and its form
const pageUrl = new URL(loc, AUTH);
const formPath = process.env.INVITE ? "/sign-up" : "/sign-in";
const html = await (await go(`${AUTH}${formPath}${pageUrl.search}`)).text();
const oauthQuery = html.match(/name="oauth_query" value="([^"]*)"/)[1].replaceAll("&#38;", "&");
const form = new URLSearchParams({ email: env("EMAIL"), password: env("PASSWORD"), oauth_query: oauthQuery });
if (process.env.INVITE) form.set("invite", process.env.INVITE);
res = await go(`${AUTH}${formPath}`, {
  method: "POST", body: form,
  headers: { "content-type": "application/x-www-form-urlencoded", origin: new URL(AUTH).origin },
});
loc = res.headers.get("location") || null;
step(formPath.slice(1), { status: res.status, location_path: loc && new URL(loc, AUTH).pathname, cookies: [...jar.keys()] });
if (res.status !== 303) { step("form_error", { body: (await res.text()).match(/class="err">([^<]*)/)?.[1] }); fail("form failed"); }

// 4. consent, when asked for
if (new URL(loc, AUTH).pathname === "/consent") {
  const ch = await (await go(new URL(loc, AUTH))).text();
  const cq = ch.match(/name="oauth_query" value="([^"]*)"/)[1].replaceAll("&#38;", "&");
  res = await go(`${AUTH}/consent`, {
    method: "POST", body: new URLSearchParams({ accept: "tak", oauth_query: cq }),
    headers: { "content-type": "application/x-www-form-urlencoded", origin: new URL(AUTH).origin },
  });
  loc = res.headers.get("location") || null;
  step("consent", { status: res.status, location_origin_path: loc && (({ origin, pathname }) => origin + pathname)(new URL(loc)) });
}

// 5. the redirect back carries the code, our state and the issuer (RFC 9207)
const back = new URL(loc);
step("callback", {
  redirect_matches: back.origin + back.pathname === new URL(REDIRECT).origin + new URL(REDIRECT).pathname,
  state_matches: back.searchParams.get("state") === state, iss: back.searchParams.get("iss"),
  has_code: !!back.searchParams.get("code"),
});

// 6. token exchange as a public client (no secret, PKCE verifier)
const tok = await fetch(meta.token_endpoint, {
  method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    grant_type: "authorization_code", code: back.searchParams.get("code"), redirect_uri: REDIRECT,
    client_id: CLIENT_ID, code_verifier: verifier, resource: RESOURCE,
  }),
});
const t = await tok.json();
step("token", { status: tok.status, token_type: t.token_type, expires_in: t.expires_in, scope: t.scope,
  has_refresh_token: !!t.refresh_token, has_id_token: !!t.id_token, error: t.error, error_description: t.error_description });

// 7. the access token: header, claims, signature against the JWKS
const header = decodeProtectedHeader(t.access_token);
const claims = decodeJwt(t.access_token);
const { payload } = await jwtVerify(t.access_token, createRemoteJWKSet(new URL(meta.jwks_uri)), {
  issuer: meta.issuer, audience: RESOURCE, typ: "at+jwt", algorithms: ["EdDSA"],
});
step("access_token", { header, claims, verified_with_jwks: payload.sub === claims.sub });

// 8. refresh, as clients do when the short access token expires
const rt = await fetch(meta.token_endpoint, {
  method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: CLIENT_ID, resource: RESOURCE }),
});
const r = await rt.json();
step("refresh", { status: rt.status, is_jwt: (r.access_token ?? "").split(".").length === 3,
  aud: r.access_token && decodeJwt(r.access_token).aud, error: r.error });

// 9. the browser session the panel will check
const gs = await go(`${AUTH}/api/auth/get-session`);
step("get_session", { status: gs.status, body: await gs.json() });

console.log(JSON.stringify(report, null, 2));
