// ADR 0004 § 3.2 with Google on: a second auth container of the test stack started with placeholder Google keys, at
// PRZETARGI_TEST_AUTH_GOOGLE_URL (deploy/README.md, the auth test block). Google itself is never reached: the tests
// stop at the redirect to its consent screen. Skipped, with the reason, when that container is not configured.
import assert from "node:assert/strict";
import { test } from "node:test";
import { email, invite, ownerConnection, postForm, publicUrl, sha256, skip as noService } from "./helpers.ts";

const base = process.env.PRZETARGI_TEST_AUTH_GOOGLE_URL?.replace(/\/+$/, "");
const skip = noService || (!base && "PRZETARGI_TEST_AUTH_GOOGLE_URL is not set (deploy/README.md, the auth test block)");
const owner = ownerConnection();

test("with Google's keys the pages show „Kontynuuj z Google”", { skip }, async () => {
  for (const path of ["/sign-in", "/sign-up"]) {
    assert.match(await (await fetch(`${base}${path}`)).text(),
      /<button class="google" name="via" value="google" formnovalidate><svg[^]*?<span>Kontynuuj z Google<\/span><\/button>/);
  }
});

test("Google sign-in goes to Google with this service's callback and no sign-up", { skip }, async () => {
  const res = await postForm("/sign-in", { via: "google" }, {}, base);
  assert.equal(res.status, 303);
  const to = new URL(res.headers.get("location")!);
  assert.equal(to.origin, "https://accounts.google.com");
  assert.equal(to.searchParams.get("redirect_uri"), `${publicUrl()}/api/auth/callback/google`);
  assert.ok(!res.headers.getSetCookie().some((c) => c.startsWith("przetargi_invite=")));
});

test("Google sign-up with an empty code is refused here and nothing goes to Google", { skip }, async () => {
  const res = await postForm("/sign-up", { invite: " ", via: "google", terms: "tak" }, {}, base);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /wpisz kod zaproszenia z e-maila/);
  assert.ok(!res.headers.getSetCookie().some((c) => /^przetargi_(invite|terms)=/.test(c)));
});

test("Google sign-up checks the box and the code, keeps both in short HttpOnly cookies and does not use the code", { skip }, async () => {
  const conn = owner.conn();
  const a = email("g-up");
  owner.emails.push(a);
  const code = await invite(conn, a);
  // without the ticked box (Google's button skips the browser's `required`): refused here, nothing goes to Google
  const unticked = await postForm("/sign-up", { invite: code, via: "google" }, {}, base);
  assert.equal(unticked.status, 400);
  const untickedPage = await unticked.text();
  assert.match(untickedPage, /zaznacz akceptację Regulaminu i Polityki prywatności/);
  // at the box, saying what to do next, with the code kept (folded as accepted)
  assert.match(untickedPage, /id="terms-err" role="alert">zaznacz akceptację Regulaminu i Polityki prywatności, potem kliknij ponownie Kontynuuj z Google\./);
  assert.ok(untickedPage.includes(`value="${code}"`) && untickedPage.includes("Zaproszenie przyjęte."), untickedPage);
  assert.equal(unticked.headers.getSetCookie().filter((c) => /^przetargi_(invite|terms)=/.test(c)).length, 0);

  const res = await postForm("/sign-up", { invite: code, via: "google", terms: "tak" }, {}, base);
  assert.equal(res.status, 303, await res.text());
  assert.equal(new URL(res.headers.get("location")!).origin, "https://accounts.google.com");
  const cookies = res.headers.getSetCookie();
  const attrs = "Path=/api/auth/callback/; Max-Age=600; HttpOnly; SameSite=Lax";
  assert.ok(cookies.includes(`przetargi_invite=${code}; ${attrs}`), cookies.join("\n"));
  assert.ok(cookies.includes(`przetargi_terms=tak; ${attrs}`), cookies.join("\n"));
  // a Google account that already has an account here signs in and lands on /join with the code, a new one on the start guide
  assert.ok(cookies.includes(`przetargi_join=${code}; Path=/join; Max-Age=600; HttpOnly; SameSite=Lax`), cookies.join("\n"));
  const state = new URL(res.headers.get("location")!).searchParams.get("state");
  const kept = JSON.stringify((await conn.query("SELECT value FROM auth.verification WHERE identifier = $1 OR value LIKE '%' || $1 || '%'", [state])).rows);
  assert.match(kept, /callbackURL[\\":]+\/join[\\"]/);
  assert.match(kept, /newUserURL[\\":]+\/panel\?start[\\"]/);
  assert.ok(!cookies.some((c) => c.startsWith("przetargi_recording=")), cookies.join("\n")); // the box is not about recording
  assert.equal((await conn.query("SELECT used_at FROM app.invite WHERE code_hash = $1", [sha256(code)])).rows[0].used_at, null);

  const bad = await postForm("/sign-up", { invite: "not-a-code", via: "google", terms: "tak" }, {}, base);
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /kod zaproszenia jest nieważny/);
  assert.ok(!bad.headers.getSetCookie().some((c) => /^przetargi_(invite|terms)=/.test(c)));
});

test("Google's error code comes back as a Polish message, the signed query kept", { skip }, async () => {
  const res = await fetch(`${base}/sign-in?client_id=x&sig=y&error=signup_disabled&error_description=x`);
  const html = await res.text();
  assert.equal(res.status, 400);
  assert.match(html, /nie ma konta z tym adresem Google/);
  assert.match(html, /name="oauth_query" value="client_id=x&amp;sig=y"/);
});
