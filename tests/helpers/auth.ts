// A stand-in for the auth service's internal listener (auth/src/server.mjs): the JWKS of a locally generated Ed25519
// key, get-session over the cookie `s=<user>`, and the internal user and clients endpoints, every route behind the
// shared token. Tokens are signed in the shape of the S1 capture (tests/fixtures/auth/access-token-claude-ai.json).
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import express from "express";
import * as jose from "jose";
import * as config from "../../src/config.ts";
import { ROOT } from "../../src/paths.ts";
import type { ProductId } from "../../src/store.ts";

export const CAPTURE = JSON.parse(readFileSync(ROOT + "tests/fixtures/auth/access-token-claude-ai.json", "utf8"));
export const AZP: string = CAPTURE.claims.azp;
export const INTERNAL_TOKEN = "test-internal-token";

export interface FakeAuth {
  url: string;
  key: CryptoKey;
  other: CryptoKey; // a key the JWKS does not hold
  jwksFetches: number;
  deleted: string[];
  google: { enabled: boolean; linked: boolean }; // what every account's Google state reads
  users: Map<string, { email: string; clients: { client_id: string; name: string | null; consented_at: string | null; last_token_at: string | null; here?: boolean }[] }>;
  close(): Promise<void>;
}

/** Starts the fake listener on a free port. */
export async function fakeAuth(): Promise<FakeAuth> {
  const { publicKey, privateKey } = await jose.generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  const other = (await jose.generateKeyPair("EdDSA", { crv: "Ed25519" })).privateKey;
  const jwk = { ...(await jose.exportJWK(publicKey)), kid: "k1", alg: "EdDSA" };
  const app = express();
  const state: Omit<FakeAuth, "close" | "url"> = { key: privateKey, other, jwksFetches: 0, deleted: [],
    google: { enabled: false, linked: false }, users: new Map() };
  app.use((req, res, next) => {
    if (req.headers.authorization !== `Bearer ${INTERNAL_TOKEN}`) res.status(401).end();
    else next();
  });
  app.get("/api/auth/jwks", (_req, res) => {
    state.jwksFetches += 1;
    res.json({ keys: [jwk] });
  });
  app.get("/api/auth/get-session", (req, res) => {
    const cookie = req.headers.cookie ?? "";
    if (!cookie.startsWith("s=")) {
      res.json(null);
      return;
    }
    const id = cookie.slice(2);
    // every lookup extends the session, as get-session does past its updateAge, with a new cookie
    res.append("set-cookie", `${cookie}; Max-Age=604800; Path=/; HttpOnly; SameSite=Lax`);
    res.json({ session: { userId: id, id: "s" }, user: { id, email: `${id}@example.test`, name: id } });
  });
  app.get("/internal/users/:id", (req, res) => {
    const id = req.params.id;
    res.json({ id, email: state.users.get(id)?.email ?? `${id}@example.test`, name: id, google: state.google });
  });
  app.get("/internal/users/:id/clients", (req, res) => {
    res.json(state.users.get(req.params.id)?.clients ?? []);
  });
  // the panel's „Odłącz”: drops the client from the user's list, 404 when the user holds none of it
  app.delete("/internal/users/:id/clients/:client", (req, res) => {
    const u = state.users.get(req.params.id);
    const left = u?.clients.filter((c) => c.client_id !== req.params.client);
    if (!u || !left || left.length === u.clients.length) {
      res.status(404).end();
      return;
    }
    u.clients = left;
    res.status(204).end();
  });
  app.delete("/internal/users/:id", (req, res) => {
    if (req.params.id === "missing") {
      res.status(404).end();
      return;
    }
    state.deleted.push(req.params.id);
    res.status(204).end();
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return Object.assign(state, {
    url,
    close: () => new Promise<void>((r) => server.close(() => r())),
  }) as FakeAuth;
}

/** The environment of a deployment of `product` at `base`, its internal auth listener at `authUrl`. */
export function settings(base: string, authUrl: string, hosts = "client.example.test, Other.example.test", product: ProductId = "tenders"): void {
  Object.assign(process.env, {
    PRODUCT: product,
    BASE_URL: base,
    MCP_RESOURCE_URL: base + "/mcp",
    AUTH_INTERNAL_URL: authUrl,
    AUTH_INTERNAL_TOKEN: INTERNAL_TOKEN,
    ALLOWED_CLIENT_HOSTS: hosts,
    PRZETARGI_CONTROLLER: "Administrator <b>X</b>",
    PRZETARGI_CONTACT: "kontakt@example.test",
  });
  config.resetSettings();
}

/** An access token for `sub` from `key` (the JWKS's by default), with `claims` over the capture's and `header` over
 * at+jwt / EdDSA / k1; a claim set to undefined is left out. */
export async function token(key: CryptoKey, sub = "user-a", claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {}): Promise<string> {
  const s = config.settings();
  const now = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000);
  const body = { ...CAPTURE.claims, sub, aud: [s.MCP_RESOURCE_URL, s.AUTH_ISSUER + "/oauth2/userinfo"], iss: s.AUTH_ISSUER,
    iat: now, exp: now + 900, ...claims };
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
  return new jose.SignJWT(body).setProtectedHeader({ alg: "EdDSA", typ: "at+jwt", kid: "k1", ...header }).sign(key);
}
