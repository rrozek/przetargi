// The auth service's merge flow without its stack (ADR 0008 § 5, S4): the sealed cookie that carries B's session, the
// removal of a sign-in's session cookies, Google's callback taken over only for this browser's merge, and the pages'
// words. The flow against the running service is tests/auth/merge.test.ts. Each test name says the regression it catches.
import assert from "node:assert/strict";
import { test } from "node:test";

Object.assign(process.env, {
  PRODUCT: "tenders",
  BASE_URL: "https://przetargi.example.test",
  MCP_RESOURCE_URL: "https://przetargi.example.test/mcp",
  BETTER_AUTH_SECRET: "x".repeat(40),
  AUTH_DATABASE_URL: "postgresql://auth@db.example.test/przetargi",
  AUTH_INTERNAL_TOKEN: "y".repeat(40),
  ALLOWED_CLIENT_HOSTS: "claude.ai",
});
delete process.env.GOOGLE_CLIENT_ID;
delete process.env.GOOGLE_CLIENT_SECRET;
// plain .mjs of the auth package: no types, imported by URL so tsc does not resolve them
const merge: any = await import(new URL("../auth/src/merge.mjs", import.meta.url).href);
const pages: any = await import(new URL("../auth/src/pages.mjs", import.meta.url).href);
const { auth }: any = await import(new URL("../auth/src/auth.mjs", import.meta.url).href);
auth.$context.catch(() => {}); // never used here: the adapter below stands in

const NOW = 1_800_000_000_000;
const cookieValue = (setCookies: string[], name: string) =>
  setCookies.find((c) => c.startsWith(`${name}=`))?.split(";")[0].slice(name.length + 1);

test("the merge state is sealed: changed, signed with another key, stale or from the future, it is nobody's", () => {
  const sealed = merge.seal({ a: "sess-a", b: "tok-b", at: NOW });
  assert.deepEqual(merge.unseal(sealed, NOW + 1000), { a: "sess-a", b: "tok-b", at: NOW });
  const [body, sig] = sealed.split(".");
  const other = Buffer.from(JSON.stringify({ a: "sess-x", b: "tok-b", at: NOW })).toString("base64url");
  for (const bad of [`${other}.${sig}`, `${body}.${sig.slice(0, -2)}AA`, `${body}.`, body, "", undefined, `${body}.${sig}x`])
    assert.equal(merge.unseal(bad, NOW), null, String(bad));
  assert.equal(merge.unseal(sealed, NOW + merge.FRESH_MS + 1), null);
  assert.equal(merge.unseal(sealed, NOW - 1), null);
  assert.equal(merge.FRESH_MS, 10 * 60 * 1000);
});

test("on https the merge cookie is __Host- (a sibling subdomain cannot set it)", () => {
  assert.equal(merge.MERGE_COOKIE, "__Host-przetargi_merge");
});

test("a sign-in for the merge gives the browser none of Better Auth's session cookies, and B's token is the signed cookie's first part", () => {
  const { token, rest } = merge.takeSession([
    "__Secure-better-auth.session_token=bbb.sss%3D; Path=/; HttpOnly; Secure",
    "__Secure-better-auth.session_data=xyz; Path=/",
    "better-auth.dont_remember=1; Path=/",
    "better-auth.state=s; Path=/",
  ]);
  assert.equal(token, "bbb");
  assert.deepEqual(rest, ["better-auth.state=s; Path=/"]);
  assert.equal(merge.takeSession(["better-auth.session_token=; Max-Age=0"]).token, null);
});

/** googleCallback against a stand-in Better Auth: the browser is signed in with session `here`, carries `cookie` as the
 * merge cookie, and the callback answers `location` with a session cookie for `token`. The response and what was done. */
async function callback({ here = "sess-a", cookie = "", location = "/merge", token = "tok-b" as string | null } = {}) {
  const done: string[] = [];
  auth.api.getSession = async () => (here ? { session: { id: here }, user: { id: "user-a" } } : null);
  auth.handler = async () => {
    const headers = new Headers({ location });
    if (token) headers.append("set-cookie", `__Secure-better-auth.session_token=${token}.sig; Path=/; HttpOnly; Secure`);
    headers.append("set-cookie", "__Secure-better-auth.session_data=d; Path=/");
    return new Response(null, { status: 302, headers });
  };
  const adapter = {
    findSession: async (t: string) => ({ session: { token: t, createdAt: new Date(), expiresAt: new Date(Date.now() + 3600_000) }, user: { id: "user-b" } }),
    updateSession: async (t: string, s: { expiresAt: Date }) => void done.push(`shorten ${t} ${s.expiresAt.getTime() - Date.now() <= merge.FRESH_MS}`),
    deleteSession: async (t: string) => void done.push(`end ${t}`),
  };
  auth.$context = Promise.resolve({ internalAdapter: adapter });
  const res: Response = await merge.googleCallback(new Request("https://przetargi.example.test/api/auth/callback/google?code=c&state=s",
    { headers: cookie ? { cookie: `${merge.MERGE_COOKIE}=${cookie}` } : {} }));
  const set: string[] = res.headers.getSetCookie();
  return { res, set, done, location: res.headers.get("location"), sealed: merge.unseal(cookieValue(set, merge.MERGE_COOKIE)) };
}

test("Google's callback of this browser's merge keeps the browser's session A's and seals B's session, shortened, into the merge cookie", async () => {
  const r = await callback({ cookie: merge.seal({ a: "sess-a", b: null, at: Date.now() }) });
  assert.equal(r.location, "/merge");
  assert.ok(!r.set.some((c) => /better-auth\.session_(token|data)=/.test(c)), r.set.join("\n"));
  assert.equal(r.sealed.a, "sess-a");
  assert.equal(r.sealed.b, "tok-b");
  assert.deepEqual(r.done, ["shorten tok-b true"]);
  const set = r.set.find((c) => c.startsWith(`${merge.MERGE_COOKIE}=`))!;
  for (const attr of ["; Path=/;", "; Max-Age=600;", "; HttpOnly", "; Secure"]) assert.ok(set.includes(attr), set);
  assert.doesNotMatch(set, /domain=/i);
});

test("Google's callback for /merge that is not this browser's merge ends the new session and signs in nobody", async () => {
  for (const [why, o] of [
    ["no merge cookie", {}],
    ["another session's merge", { cookie: merge.seal({ a: "sess-other", b: null, at: Date.now() }) }],
    ["a merge that already has B", { cookie: merge.seal({ a: "sess-a", b: "tok-old", at: Date.now() }) }],
    ["a forged cookie", { cookie: "e30.forged" }],
    ["nobody signed in", { here: "", cookie: merge.seal({ a: "sess-a", b: null, at: Date.now() }) }],
  ] as const) {
    const r = await callback(o);
    assert.equal(r.location, "/merge?error=expired", why);
    assert.ok(!r.set.some((c) => /better-auth\.session_(token|data)=/.test(c)), why);
    assert.deepEqual(r.done, ["end tok-b"], why);
    assert.equal(r.sealed, null, why);
  }
});

test("any other Google callback is Better Auth's as it was; a failed one for the merge passes its error on", async () => {
  const other = await callback({ location: "/panel" });
  assert.ok(other.set.some((c) => c.startsWith("__Secure-better-auth.session_token=tok-b")));
  assert.deepEqual(other.done, []);
  const failed = await callback({ location: "/merge?error=access_denied", token: null, cookie: merge.seal({ a: "sess-a", b: null, at: Date.now() }) });
  assert.equal(failed.location, "/merge?error=access_denied");
  assert.deepEqual(failed.done, []);
});

const html = async (path: string, o: Record<string, unknown>) => (await pages.page(path, o)).text() as Promise<string>;
const MERGING = { a: { id: "id-a", email: "a@example.test", signIns: "hasłem" }, b: { id: "id-b", email: "<b>b@example.test", signIns: "przez Google" },
  moves: ["grants"], recordingOff: true, conflict: null };

test("the confirmation names both accounts, what moves, which sign-in remains and that it cannot be undone, and posts both ids", async () => {
  const page = await html("/merge/confirm", { merging: MERGING });
  for (const words of ["<dt>Zostaje</dt><dd><b>a@example.test</b>: logujesz się do niego jak dotąd (hasłem).",
    "<dt>Usuwamy</dt><dd><b>&lt;b&gt;b@example.test</b> razem z adresem e-mail i logowaniem (przez Google): przestanie działać.",
    "dane z serwisu dotacje (dane firmy i wnioski)", "historia tego, co asystent robił w serwisach", "zapis przebiegu jest wyłączony", "<b>Tego nie można cofnąć.</b>",
    `<form method="post" action="/merge">`, `name="a" value="id-a"`, `name="b" value="id-b"`, `name="step" value="confirm"`, `name="step" value="cancel"`])
    assert.ok(page.includes(words), words);
  assert.ok(!page.includes("<b>b@example.test"), "the address is escaped");
  assert.ok(!(await html("/merge/confirm", { merging: { ...MERGING, recordingOff: false } })).includes("zapis przebiegu"));
  // the tenders data in the words of products.json (the grants' above)
  assert.ok((await html("/merge/confirm", { merging: { ...MERGING, moves: ["tenders"] } }))
    .includes("dane z serwisu przetargi (profil, opinie, analizy, teczka firmy i śledzone przetargi); dostęp do serwisów"));
});

test("the refusal and the start page say the accepted words; the refusal names the product, that nothing changed and what to do next", async () => {
  const refused = await html("/merge/refused", { merging: { ...MERGING, conflict: "tenders" }, status: 409 });
  for (const words of ["Nie scalamy kont, które mają dane w tym samym serwisie.", "mają dane w serwisie <b>przetargi</b>", "Nic się nie zmieniło",
    "Co możesz zrobić: korzystać z obu kont osobno", `<a href="/privacy">polityce prywatności</a>`])
    assert.ok(refused.includes(words), words);
  assert.ok(!refused.includes(`value="confirm"`));
  // the product in conflict, not this site: on the tenders site a conflict in grants data names dotacje
  assert.ok((await html("/merge/refused", { merging: { ...MERGING, conflict: "grants" }, status: 409 })).includes("mają dane w serwisie <b>dotacje</b>"));
  // the start page says first which account stays (ADR 0008 § 5), and the browser does not fill B's sign-in with A's
  const start = await html("/merge", { account: { id: "id-a", email: "a@example.test" } });
  for (const words of ["Jesteś zalogowany jako <b>a@example.test</b>. To konto zostanie.", "Nie scalamy kont, które mają dane w tym samym serwisie.",
    `name="step" value="sign-in"`, `type="email" autocomplete="off"`, `type="password" autocomplete="off"`])
    assert.ok(start.includes(words), words);
});
