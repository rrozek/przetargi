// The app's side of the Better Auth service (auth/): MCP access tokens checked against its JWKS, the panel's browser
// session, the account's e-mail and authorised OAuth clients, and account deletion. They meet nowhere else (ADR 0001
// § 2, ADR 0004 § 3.3). Every call goes to the auth service's internal listener with the shared token.
import * as jose from "jose";
import { z } from "zod";
import * as config from "./config.ts";

export const REFETCH_S = 60; // an unknown `kid` refetches the JWKS at most this often: unauthenticated requests drive it (N7)
export const TIMEOUT_S = 5;
export const REQUIRED = ["exp", "iss", "aud", "sub", "azp"]; // azp names the agent on its estimates (I3)

/** The verified claims the app reads. */
export type Claims = jose.JWTPayload & { sub: string; azp: string; exp: number; scope?: string };

/** URL and headers of the auth service's internal listener (every call carries the shared token). */
function internal(): [string, Record<string, string>] {
  const s = config.settings();
  return [s.AUTH_INTERNAL_URL, { authorization: "Bearer " + s.AUTH_INTERNAL_TOKEN }];
}

let jwks: { url: string; get: ReturnType<typeof jose.createRemoteJWKSet> } | undefined;

/** The JWKS of the auth service, fetched on an unknown `kid` at most every REFETCH_S (a failed fetch keeps the known
 * keys); one per internal URL, so a test that changes the settings gets its own. */
function keys(): ReturnType<typeof jose.createRemoteJWKSet> {
  const [url, headers] = internal();
  if (jwks?.url !== url) {
    jwks = {
      url,
      get: jose.createRemoteJWKSet(new URL(url + "/api/auth/jwks"), {
        headers,
        cooldownDuration: REFETCH_S * 1000,
        timeoutDuration: TIMEOUT_S * 1000,
      }),
    };
  }
  return jwks.get;
}

/** Tests only: forget the fetched JWKS. */
export function resetKeys(): void {
  jwks = undefined;
}

/** The claims of a valid access token for our MCP resource, else null (H2: any failure refuses). Valid = an `at+jwt`
 * signed EdDSA by a key of the JWKS, our issuer, the resource asked for (`audience`, one per MCP server) in `aud` (a string, or a list when the client asked for
 * `openid`), `azp` and `sub` present, not expired. Better Auth's session JWTs carry no `typ` and its opaque tokens are
 * no JWT, so both are refused. */
export async function verifyToken(token: string, audience: string): Promise<Claims | null> {
  const s = config.settings(); // outside the try: missing settings stop the server, they never read as a bad token
  try {
    const { payload } = await jose.jwtVerify(token, keys(), {
      algorithms: ["EdDSA"],
      typ: "at+jwt",
      issuer: s.AUTH_ISSUER,
      audience,
      requiredClaims: REQUIRED,
    });
    if (typeof payload.sub !== "string" || !payload.sub || typeof payload.azp !== "string" || !payload.azp) return null;
    return payload as Claims;
  } catch {
    return null;
  }
}

async function get(path: string, extra: Record<string, string> = {}): Promise<Response> {
  const [url, headers] = internal();
  return fetch(url + path, { headers: { ...headers, ...extra }, signal: AbortSignal.timeout(TIMEOUT_S * 1000) });
}

const SESSION = z.object({ user: z.object({ id: z.string().min(1), email: z.string().nullish() }) }).nullable();

/** The signed-in user for the panel (the browser's Cookie header, passed to Better Auth's get-session): `user` null
 * when signed out. An unreachable auth service throws: the panel answers 5xx and never shows anyone signed out.
 * get-session extends a session past its `updateAge` and answers with a new cookie: `setCookie` holds its Set-Cookie
 * values, for the answer to pass on, else the browser's cookie would expire before the extended session. */
export async function sessionUser(cookie: string | undefined): Promise<{ user: { id: string; email: string | null } | null; setCookie: string[] }> {
  if (!cookie) return { user: null, setCookie: [] };
  const res = await get("/api/auth/get-session", { cookie });
  if (!res.ok) throw new Error(`auth get-session: ${res.status}`);
  const body = SESSION.parse(await res.json()); // null when signed out (tests/fixtures/auth/get-session.json)
  return { user: body && { id: body.user.id, email: body.user.email ?? null }, setCookie: res.headers.getSetCookie() };
}

const USER = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string().nullish(),
  // Google sign-in on in the auth service (auth/src/config.mjs decides), and this account linked to Google
  google: z.object({ enabled: z.boolean(), linked: z.boolean() }),
});
export type User = z.infer<typeof USER>;

/** The account `id` (its e-mail: get_profile's „Konto”, the panel's header; its Google state), null when none exists; any other answer
 * throws. */
export async function user(id: string): Promise<User | null> {
  const res = await get("/internal/users/" + encodeURIComponent(id));
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`auth user: ${res.status}`);
  return USER.parse(await res.json());
}

export const CLIENT = z.object({
  client_id: z.string(),
  name: z.string().nullable(),
  consented_at: z.string().nullable(),
  last_token_at: z.string().nullable(),
  // the newest consent or a token names this site's MCP server; both sites' clients are in one list. An auth service before
  // this field does not say, so nothing is claimed
  here: z.boolean().default(false),
});
export type Client = z.infer<typeof CLIENT>;

/** The OAuth clients account `id` consented to or holds tokens of, newest token first ([] for an unknown account). */
export async function clients(id: string): Promise<Client[]> {
  const res = await get(`/internal/users/${encodeURIComponent(id)}/clients`);
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`auth clients: ${res.status}`);
  return z.array(CLIENT).parse(await res.json());
}

/** Revokes what account `id` granted OAuth client `clientId` (its consent, refresh tokens and stored access tokens): the
 * panel's „Odłącz”. True when something was revoked, false when the account holds nothing of that client; any other
 * answer throws. An access token issued as a JWT is not stored and lives out its 15 minutes. */
export async function revokeClient(id: string, clientId: string): Promise<boolean> {
  const [url, headers] = internal();
  const res = await fetch(`${url}/internal/users/${encodeURIComponent(id)}/clients/${encodeURIComponent(clientId)}`, {
    method: "DELETE",
    headers,
    signal: AbortSignal.timeout(TIMEOUT_S * 1000),
  });
  if (res.status === 404) return false;
  if (!res.ok) throw new Error(`auth revoke: ${res.status}`);
  return true;
}

/** Deletes the Better Auth account (its sessions, OAuth tokens and consents cascade). True when one was deleted,
 * false when none exists; any other answer throws. */
export async function deleteUser(id: string): Promise<boolean> {
  const [url, headers] = internal();
  const res = await fetch(url + "/internal/users/" + encodeURIComponent(id), {
    method: "DELETE",
    headers,
    signal: AbortSignal.timeout(TIMEOUT_S * 1000),
  });
  if (res.status === 404) return false;
  if (!res.ok) throw new Error(`auth delete: ${res.status}`);
  return true;
}
