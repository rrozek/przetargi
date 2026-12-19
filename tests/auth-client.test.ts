// auth.ts against a stand-in of the auth service's internal listener (tests/helpers/auth.ts): token verification on
// tokens signed with a locally generated Ed25519 key, get-session, the account's e-mail and clients, and deletion.
// Each test name says the regression it catches.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import * as jose from "jose";
import _ from "lodash";
import * as auth from "../src/auth.ts";
import { AZP, fakeAuth, type FakeAuth, settings, token } from "./helpers/auth.ts";

const BASE = "https://auth.example.test";
let fake: FakeAuth;
const verify = (t: string) => auth.verifyToken(t, BASE + "/mcp");

before(async () => {
  fake = await fakeAuth();
  settings(BASE, fake.url);
  auth.resetKeys();
});
after(() => fake.close());

test("a valid token passes with its audience as a list or a string", async () => {
  assert.equal((await verify(await token(fake.key)))?.azp, AZP); // a list when the client asked for openid
  assert.equal((await verify(await token(fake.key, "user-1", { aud: BASE + "/mcp" })))?.sub, "user-1");
});

test("an invalid token is refused, whatever is wrong with it", async () => {
  const now = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000);
  const bad: Record<string, Promise<string>> = {
    "session JWT typ": token(fake.key, "user-1", {}, { typ: "JWT" }),
    "missing azp": token(fake.key, "user-1", { azp: undefined }),
    "missing sub": token(fake.key, "user-1", { sub: undefined }),
    "wrong aud list": token(fake.key, "user-1", { aud: ["https://other.example.test/mcp", BASE + "/api/auth/oauth2/userinfo"] }),
    "wrong aud": token(fake.key, "user-1", { aud: BASE + "/api/auth" }),
    "wrong iss": token(fake.key, "user-1", { iss: "https://other.example.test/api/auth" }),
    expired: token(fake.key, "user-1", { exp: now - 1 }),
    "bad signature": token(fake.other),
    "unknown kid": token(fake.key, "user-1", {}, { kid: "unknown" }),
    "alg none": Promise.resolve(new jose.UnsecuredJWT({ sub: "user-1", azp: AZP }).encode()),
    opaque: Promise.resolve("opaque-token-without-resource"),
  };
  for (const [why, t] of Object.entries(bad)) assert.equal(await verify(await t), null, why);
});

test("an unknown kid refetches the JWKS at most once per REFETCH_S", async () => {
  auth.resetKeys();
  await verify(await token(fake.key)); // the first fetch
  const fetched = fake.jwksFetches;
  for (let i = 0; i < 5; i++) await verify(await token(fake.key, "u", {}, { kid: `k-${i}` }));
  assert.equal(fake.jwksFetches, fetched); // unauthenticated requests cannot drive the auth service (N7)
});

test("the session, the account and its clients come from the internal listener, signed out stays signed out", async () => {
  assert.deepEqual(await auth.sessionUser(undefined), { user: null, setCookie: [] });
  assert.deepEqual((await auth.sessionUser("other=1")).user, null);
  const got = await auth.sessionUser("s=user-a");
  assert.deepEqual(got.user, { id: "user-a", email: "user-a@example.test" });
  assert.match(got.setCookie[0], /^s=user-a; Max-Age=/); // the extended session's cookie, for the browser
  assert.deepEqual(_.pick(await auth.user("user-a"), "email", "google"), { email: "user-a@example.test", google: { enabled: false, linked: false } });
  fake.users.set("user-c", { email: "c@example.test", clients: [{ client_id: AZP, name: "Claude", consented_at: null, last_token_at: null }] });
  assert.deepEqual((await auth.clients("user-c")).map((c) => c.client_id), [AZP]);
});

test("delete-user deletes the account, says when there was none, and fails on the auth service's errors", async () => {
  assert.equal(await auth.deleteUser("user-x"), true);
  assert.deepEqual(fake.deleted, ["user-x"]);
  assert.equal(await auth.deleteUser("missing"), false);
  process.env.AUTH_INTERNAL_TOKEN = "wrong";
  const { resetSettings } = await import("../src/config.ts");
  resetSettings();
  await assert.rejects(auth.deleteUser("user-y"), /401/); // a refused call never reads as "no such account"
  await assert.rejects(auth.sessionUser("s=user-a"), /401/); // nor as signed out
  settings(BASE, fake.url);
});
