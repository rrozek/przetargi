// The merge of two accounts against the running auth services (ADR 0008 § 5, S4, S5): signed in as A, the person signs in
// as B on /merge and confirms; from either site; refused when both hold data of one product; refused without both live
// sessions, a fresh B, this site's Origin, or the ids the page named; cancelled or abandoned, the browser is A's. The SQL
// is tests/merge.test.ts. Each test name says the regression it catches.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PASSWORD, api, client, connect, cookieOf, email, invite, ownerConnection, postForm, publicUrl, sessionUser, skip as noService, userId } from "./helpers.ts";

const GRANTS = (process.env.PRZETARGI_TEST_AUTH_GRANTS_URL ?? "").replace(/\/+$/, "");
const skip = noService || (!GRANTS && "PRZETARGI_TEST_AUTH_GRANTS_URL is not set (deploy/README.md, the auth test block)");
const owner = ownerConnection();
const TENDERS = skip ? "" : publicUrl();
const MERGE_COOKIE = "przetargi_merge"; // http: the test stack has no TLS (on https it is __Host-przetargi_merge)

type Account = { address: string; id: string; cookie: string; base: string };
/** A new account of one site, signed in there (the cookie of that browser's session). */
async function account(prefix: string, base: string): Promise<Account> {
  const conn = owner.conn();
  const address = email(prefix);
  owner.emails.push(address);
  const product = base === GRANTS ? "grants" : "tenders";
  const up = await api("/sign-up/email", { email: address, password: PASSWORD, name: address, inviteCode: await invite(conn, address, product), acceptTerms: true }, {}, base);
  assert.equal(up.status, 200, await up.clone().text());
  return { address, id: await userId(conn, address), cookie: cookieOf(up), base };
}
const q = (sql: string, ...args: unknown[]) => owner.conn().query(sql, args);
const profile = (id: string) => q("INSERT INTO app.profile(user_id, version, doc, at) VALUES ($1, 1, '{}', now())", id);
const company = (id: string) => q("INSERT INTO app.grant_company(user_id, version, doc, at) VALUES ($1, 1, '{}', now())", id);
const exists = async (id: string) => (await q(`SELECT 1 FROM auth."user" WHERE id = $1`, id)).rowCount === 1;
const merged = async (b: string) => (await q("SELECT merged_into FROM app.deleted_user WHERE sub = $1", b)).rows[0]?.merged_into ?? null;
const browser = (a: Account, merge = "") => [a.cookie, merge && `${MERGE_COOKIE}=${merge}`].filter(Boolean).join("; ");
const get = (a: Account, merge = "", path = "/merge") => fetch(`${a.base}${path}`, { headers: { cookie: browser(a, merge), ...client() }, redirect: "manual" });
const post = (a: Account, form: Record<string, string>, merge = "", origin = a.base) => postForm("/merge", form, { cookie: browser(a, merge) }, a.base, origin);
const mergeCookieOf = (res: Response) => res.headers.getSetCookie().find((c) => c.startsWith(`${MERGE_COOKIE}=`))?.split(";")[0].slice(MERGE_COOKIE.length + 1) ?? "";
/** A's browser signs in as B on /merge: the merge cookie it gets (and never B's session as its own). */
async function signInB(a: Account, b: Account) {
  const res = await post(a, { step: "sign-in", email: b.address, password: PASSWORD });
  assert.equal(res.status, 303, await res.clone().text());
  assert.equal(res.headers.get("location"), "/merge");
  assert.ok(!res.headers.getSetCookie().some((c) => c.includes("better-auth.session")), res.headers.getSetCookie().join("\n"));
  return mergeCookieOf(res);
}
const signsIn = async (who: Account, base = who.base) =>
  (await postForm("/sign-in", { email: who.address, password: PASSWORD }, {}, base, base)).headers.get("location") === "/panel";

for (const [side, here, there] of [["tenders", () => TENDERS, () => GRANTS], ["grants", () => GRANTS, () => TENDERS]] as const) {
  test(`from the ${side} site: the page names both accounts, the merge moves B's data to A, B's sign-in stops working and A's stays`, { skip }, async () => {
    const a = await account(`merge-${side}-a`, here());
    const b = await account(`merge-${side}-b`, there());
    if (side === "tenders") { await profile(a.id); await company(b.id); } else { await company(a.id); await profile(b.id); }
    if (side === "grants") await q("INSERT INTO app.recording(user_id, enabled, at) VALUES ($1, false, now())", b.id); // B switched recording off
    const claude = await connect(b.cookie, b.base); // B's agent: its consent and tokens go with B
    assert.equal(await claude.refresh(), 200);
    assert.equal((await get(a)).status, 200);
    const sealed = await signInB(a, b);
    assert.equal(await sessionUser(a.cookie), a.id); // the browser is still A's
    const page = await (await get(a, sealed)).text();
    for (const words of [a.address, b.address, "Tego nie można cofnąć", `name="a" value="${a.id}"`, `name="b" value="${b.id}"`])
      assert.ok(page.includes(words), words);
    // what moves is B's product, as app.merge_preview reads the database, and the recording note only when one switched it off
    const [moves, stays] = side === "tenders" ? ["dane z serwisu dotacje", "dane z serwisu przetargi"] : ["dane z serwisu przetargi", "dane z serwisu dotacje"];
    assert.ok(page.includes(moves) && !page.includes(stays), page);
    assert.equal(page.includes("zapis przebiegu jest wyłączony"), side === "grants");
    const done = await post(a, { step: "confirm", a: a.id, b: b.id }, sealed);
    assert.equal(done.status, 200, await done.clone().text());
    assert.match(await done.text(), /Konta scalone/);
    assert.ok(done.headers.getSetCookie().some((c) => c.startsWith(`${MERGE_COOKIE}=;`) && c.includes("Max-Age=0")), "the merge cookie is cleared");
    assert.equal(await exists(b.id), false);
    assert.equal(await merged(b.id), a.id);
    assert.equal(await signsIn(b), false); // B's password stops working
    assert.equal(await signsIn(a), true);
    assert.equal(await sessionUser(b.cookie), null); // B's own sessions are gone
    assert.notEqual(await claude.refresh(), 200); // and its agent's refresh token
    for (const t of ["oauthConsent", "oauthRefreshToken", "oauthAccessToken", "account"])
      assert.equal((await q(`SELECT count(*)::int AS n FROM auth."${t}" WHERE "userId" = $1`, b.id)).rows[0].n, 0, t);
    assert.equal(await sessionUser(a.cookie), a.id);
    await q(`DELETE FROM app.profile WHERE user_id = $1; `.trim(), a.id);
    await q("DELETE FROM app.grant_company WHERE user_id = $1", a.id);
    await q("DELETE FROM app.recording WHERE user_id = $1", a.id);
    await q("DELETE FROM app.deleted_user WHERE sub = $1", b.id);
  });
}

test("both holding data of one site: refused with the accepted words, nothing changes, both still sign in", { skip }, async () => {
  const a = await account("merge-conflict-a", TENDERS);
  const b = await account("merge-conflict-b", TENDERS);
  await profile(a.id);
  await profile(b.id);
  const sealed = await signInB(a, b);
  const page = await get(a, sealed);
  assert.equal(page.status, 409);
  assert.match(await page.text(), /Nie scalamy kont, które mają dane w tym samym serwisie\..*<b>przetargi<\/b>/s);
  const confirmed = await post(a, { step: "confirm", a: a.id, b: b.id }, sealed); // a form kept from before the data came
  assert.equal(confirmed.status, 409);
  assert.match(await confirmed.text(), /<h1>Nie można scalić tych kont<\/h1>.*Nie scalamy kont, które mają dane w tym samym serwisie/s);
  assert.equal(await exists(b.id), true);
  assert.equal(await merged(b.id), null);
  assert.ok((await signsIn(a)) && (await signsIn(b)));
  await q("DELETE FROM app.profile WHERE user_id IN ($1, $2)", a.id, b.id);
});

test("confirming needs both live sessions in the one request, a fresh B from this flow, this site's Origin and the ids the page named", { skip }, async () => {
  const a = await account("merge-s4-a", TENDERS);
  const b = await account("merge-s4-b", GRANTS);
  const c = await account("merge-s4-c", GRANTS);
  const form = { step: "confirm", a: a.id, b: b.id };
  const sealed = await signInB(a, b);
  const unchanged = async (why: string) => assert.ok(await exists(b.id), why);
  // another site's page (a sibling subdomain, a forged form) posts with its own Origin
  assert.equal((await post(a, form, sealed, "https://evil.example.test")).status, 403);
  assert.equal((await post(a, form, sealed, GRANTS)).status, 403);
  await unchanged("origin");
  // no A session: nothing, not even with B's sealed session
  const out = await postForm("/merge", form, { cookie: `${MERGE_COOKIE}=${sealed}` }, TENDERS, TENDERS);
  assert.equal(out.headers.get("location"), "/sign-in");
  await unchanged("no A");
  // A's session without the merge cookie, with a changed one, or with one of another A session (another browser of A)
  const other = cookieOf(await postForm("/sign-in", { email: a.address, password: PASSWORD }, {}, TENDERS, TENDERS));
  // the page itself: a cookie sealed for another session of A shows the start, never B
  const elsewhere = await (await get({ ...a, cookie: other }, sealed)).text();
  assert.ok(elsewhere.includes("Zaloguj się poniżej na drugie konto") && !elsewhere.includes(b.address), elsewhere);
  for (const [why, cookie, merge] of [["no cookie", a.cookie, ""], ["changed", a.cookie, sealed.slice(0, -3) + "AAA"], ["another session", other, sealed]] as const) {
    const res = await post({ ...a, cookie }, form, merge);
    assert.equal(res.headers.get("location"), "/merge?error=expired", why);
    await unchanged(why);
  }
  // ids that are not the page's: another account signed in as B meanwhile, or a form edited by hand
  const sealedC = await signInB(a, c);
  const mismatch = await post(a, form, sealedC);
  assert.equal(mismatch.status, 409);
  assert.match(await mismatch.text(), /inne konta niż na stronie/);
  assert.ok((await exists(b.id)) && (await exists(c.id)));
  assert.equal((await post(a, { ...form, a: c.id, b: b.id }, sealed)).status, 409);
  await unchanged("ids");
  // B's merge session fresh but expired (ended by Better Auth's own expiry): refused like none. Only this newest session
  // of B: `sealed` stays live, so the age check below is the one that refuses it
  const ended = await signInB(a, b);
  await q(`UPDATE auth.session SET "expiresAt" = now() - interval '1 second' WHERE id = (SELECT id FROM auth.session WHERE "userId" = $1 ORDER BY "createdAt" DESC LIMIT 1)`, b.id);
  const expired = await post(a, form, ended);
  assert.equal(expired.headers.get("location"), "/merge?error=expired");
  await unchanged("expired");
  // B's session older than ten minutes: refused, and that session ended
  await q(`UPDATE auth.session SET "createdAt" = now() - interval '11 minutes' WHERE "userId" = $1 AND "expiresAt" < now() + interval '11 minutes'`, b.id);
  const stale = await post(a, form, sealed);
  assert.equal(stale.headers.get("location"), "/merge?error=expired");
  await unchanged("stale");
  assert.equal((await q(`SELECT count(*)::int AS n FROM auth.session WHERE "userId" = $1`, b.id)).rows[0].n, 1); // B's own browser keeps its session
  // the merge's B session lives at most ten minutes, whatever Better Auth gives a sign-in
  await signInB(a, b);
  const { rows } = await q(`SELECT "expiresAt" - "createdAt" <= interval '10 minutes' AS short FROM auth.session WHERE "userId" = $1 ORDER BY "createdAt" DESC LIMIT 1`, b.id);
  assert.equal(rows[0].short, true);
});

test("signing in as the same account, a wrong password, or Better Auth's error: the page says so and the browser stays A's", { skip }, async () => {
  const a = await account("merge-same-a", GRANTS);
  const same = await post(a, { step: "sign-in", email: a.address, password: PASSWORD });
  assert.equal(same.status, 400);
  assert.match(await same.text(), /to jest konto, na którym już jesteś zalogowany/);
  assert.equal(mergeCookieOf(same), "");
  const wrong = await post(a, { step: "sign-in", email: a.address, password: "not-the-password" });
  assert.equal(wrong.status, 400);
  assert.match(await wrong.text(), /nieprawidłowy e-mail lub hasło/);
  assert.ok(!wrong.headers.getSetCookie().some((c) => c.includes("better-auth.session")));
  assert.equal(await sessionUser(a.cookie), a.id);
  assert.equal((await get({ ...a, cookie: "" })).headers.get("location"), "/sign-in"); // nobody signed in: sign in first
});

test("„Anuluj” and abandoning halfway leave the browser A's: B's merge session ends, B's account and A's are as they were", { skip }, async () => {
  const a = await account("merge-cancel-a", TENDERS);
  const b = await account("merge-cancel-b", GRANTS);
  const sealed = await signInB(a, b);
  const cancelled = await post(a, { step: "cancel" }, sealed);
  assert.equal(cancelled.headers.get("location"), "/panel");
  assert.ok(cancelled.headers.getSetCookie().some((c) => c.startsWith(`${MERGE_COOKIE}=;`) && c.includes("Max-Age=0")));
  assert.equal(await sessionUser(a.cookie), a.id);
  const left = await post(a, { step: "confirm", a: a.id, b: b.id }, sealed); // the cancelled flow cannot be confirmed later
  assert.equal(left.headers.get("location"), "/merge?error=expired");
  // abandoned without a click: the next visit of /merge starts over as A, the stale cookie named
  const again = await get(a, sealed);
  assert.equal(again.status, 200);
  assert.match(await again.text(), /Jesteś zalogowany jako <b>[^<]*merge-cancel-a/);
  assert.ok(await exists(b.id));
  assert.ok(await signsIn(b));
});
