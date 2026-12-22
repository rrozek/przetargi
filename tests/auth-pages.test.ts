// The auth service's sign-up gate without its stack (npm test; the auth suite drives the running service): the sign-up
// page's required terms box, rendered from auth/src/pages.mjs, and the user-create hook (auth/src/invite.mjs) on a
// stand-in pool. Owner decision 2026-12-18 (ADR 0004 § 3.5): a sign-up ticks acceptance of /terms and /privacy.
// Each test name says the regression it catches.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import _ from "lodash";
import * as web from "../src/web.ts";

// auth/src/config.mjs exits without these; placeholder values, no Google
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
// plain .mjs of the auth package (its own node_modules): no types, imported by URL so tsc does not resolve them
const pages: any = await import(new URL("../auth/src/pages.mjs", import.meta.url).href);
const invite: any = await import(new URL("../auth/src/invite.mjs", import.meta.url).href);
const { config }: any = await import(new URL("../auth/src/config.mjs", import.meta.url).href);
const { makeSignature }: any = await import(new URL("../auth/node_modules/better-auth/dist/crypto/index.mjs", import.meta.url).href);
const html = async (path: string, o: Record<string, unknown> = {}) => (await pages.page(path, o)).text() as Promise<string>;

const BOX = `<label class="check"><input type="checkbox" name="terms" value="tak" required> <span>Akceptuję ` +
  `<a href="/terms" target="_blank" rel="noopener">Regulamin</a> i ` +
  `<a href="/privacy" target="_blank" rel="noopener">Politykę prywatności</a></span></label>`;

test("the sign-up page keeps the unchecked, required terms box with both documents, and not the consent sentence", async () => {
  const page = await (await pages.page("/sign-up")).text();
  assert.equal(pages.TERMS_CHECKBOX, BOX);
  assert.ok(page.includes(BOX), page);
  assert.ok(!/checked/.test(page) && !page.includes("Korzystając z aplikacji"));
  // the box sits in the form, before its submit button
  assert.ok(page.indexOf(BOX) < page.indexOf(`<button class="primary">Załóż konto</button>`));
  // no other page asks for it, and every page links both documents in its footer
  for (const path of ["/sign-in", "/forgot-password", "/sign-up"]) {
    const html = await (await pages.page(path)).text();
    assert.equal(html.includes('name="terms"'), path === "/sign-up", path);
    assert.ok(html.includes('<footer><a href="/terms">Regulamin</a><a href="/privacy">Prywatność</a></footer>'), path);
  }
});

test("the invite link's code is folded as accepted, naming no one who invites, a spent one at its field, none says the service is invite-only", async () => {
  const ok = await html("/sign-up", { invite: { code: "Zx9_k-Q2", valid: true } });
  assert.ok(ok.includes(`<p class="hint ok"><span aria-hidden="true">✓</span> Zaproszenie przyjęte. ` +
    `Kod jest jednorazowy, konto założysz na dowolny e-mail.</p><details><summary>zmień kod</summary>`), ok);
  // the code still goes with the form, under „zmień kod”
  assert.match(ok, /<details><summary>zmień kod<\/summary><div class="field">[^]*<input id="invite" name="invite" type="text" autocomplete="off" required spellcheck="false" autocapitalize="off" value="Zx9_k-Q2">/);
  assert.ok(!ok.includes("działa na zaproszenia")); // the invite-only note is for a visit without a code
  // the field stays editable: a person may paste another code
  assert.ok(!/name="invite"[^>]*(readonly|disabled)/.test(ok));
  assert.ok(!ok.includes("Zaproszenie od")); // the sign-up names no one who invites (owner 2026-12-18)
  const spent = await html("/sign-up", { invite: { code: "used", valid: false },
    error: { field: "invite", text: "kod zaproszenia jest nieważny albo został już użyty" } });
  assert.match(spent, /value="used" aria-describedby="invite-err invite-hint" aria-invalid="true">/);
  assert.match(spent, /<p class="field-err" id="invite-err" role="alert">kod zaproszenia jest nieważny albo został już użyty<\/p>/);
  assert.ok(!spent.includes("Zaproszenie od") && !spent.includes("<details>")); // a spent code is not folded
  const none = await html("/sign-up");
  assert.match(none, /przetargi działa na zaproszenia: konto założysz z kodem z e-maila z zaproszeniem/);
  assert.match(none, /<a href="\/sign-in">Zaloguj się<\/a>/);
});

test("sign-up shows the password rule and a confirmation field; errors sit at their field, a taken e-mail links to sign-in", async () => {
  const page = await html("/sign-up");
  assert.match(page, /<input id="password" name="password" type="password" autocomplete="new-password" required minlength="8" maxlength="128" aria-describedby="password-hint">/);
  assert.match(page, /<p class="hint" id="password-hint">Co najmniej 8 znaków\.<\/p>/);
  assert.match(page, /<label for="password2">Powtórz hasło<\/label>/);
  const taken = await html("/sign-up", { values: { email: "a@example.test", invite: "kod" },
    error: { field: "email", text: "konto z tym adresem już istnieje.", link: { href: "/sign-in", label: "Zaloguj się" } } });
  assert.match(taken, /value="a@example\.test" aria-describedby="email-err email-hint" aria-invalid="true">/);
  assert.match(taken, /role="alert">konto z tym adresem już istnieje\. <a href="\/sign-in">Zaloguj się<\/a><\/p>/);
  assert.match(taken, /name="invite"[^>]*value="kod"/); // what the person typed comes back, never the password
  assert.ok(!/name="password"[^>]*value=/.test(taken));
  assert.ok(!taken.includes(`class="err"`)); // shown once, at the field
  const terms = await html("/sign-up", { error: { field: "terms", text: "zaznacz akceptację Regulaminu i Polityki prywatności" } });
  // the refused box is tied to its error: the same box (unchecked, required, both links) marked invalid
  assert.ok(terms.includes(BOX.replace(" required>", ` required aria-invalid="true" aria-describedby="terms-err">`) +
    `<p class="field-err" id="terms-err" role="alert">zaznacz akceptację Regulaminu i Polityki prywatności</p>`), terms);
  assert.ok(!/checked/.test(terms));
  // a field error of a field the page does not have goes above the form, never lost
  assert.match(await html("/sign-in", { error: { field: "terms", text: "x" } }), /<p class="err" role="alert">Nie udało się: x<\/p>/);
  // an error of no field (Google's, a rate limit) goes above the form
  assert.match(await html("/sign-in", { error: "nieprawidłowy e-mail lub hasło" }), /<p class="err" role="alert">Nie udało się: nieprawidłowy e-mail lub hasło<\/p>/);
});

test("sign-in offers the reset and the sign-up; no Google anywhere without its keys", async () => {
  const page = await html("/sign-in");
  assert.match(page, /<a href="\/forgot-password">Nie pamiętasz hasła\?<\/a>/);
  assert.match(page, /Masz zaproszenie\? <a href="\/sign-up">Załóż konto<\/a>/);
  assert.match(page, /<button class="primary">Zaloguj się<\/button>/);
  for (const path of ["/sign-in", "/sign-up"]) assert.doesNotMatch(await html(path), /Google|name="via"/, path);
});

test("with Google's keys „Kontynuuj z Google” comes first, after the code and the box on sign-up, and Enter stays on e-mail", async () => {
  config.GOOGLE = { clientId: "placeholder", clientSecret: "placeholder" };
  try {
    const GOOGLE = `<button class="google" name="via" value="google" formnovalidate>`;
    const IMPLICIT = `<button class="implicit" tabindex="-1" aria-hidden="true"></button>`;
    for (const path of ["/sign-in", "/sign-up"]) {
      const page = await html(path);
      assert.ok(page.includes(GOOGLE) && page.includes("<span>Kontynuuj z Google</span>"), path);
      // the first submit button of the form is the one Enter presses: the e-mail path's, before Google's
      assert.equal(page.indexOf("<button"), page.indexOf(IMPLICIT), path);
      assert.ok(page.indexOf(GOOGLE) < page.indexOf('name="email"'), path); // Google first, then „lub e-mailem”
      assert.ok(page.indexOf(GOOGLE) < page.indexOf("lub e-mailem") && page.indexOf("lub e-mailem") < page.indexOf('name="email"'));
    }
    const up = await html("/sign-up", { invite: { code: "c", valid: true } });
    // the code and the box gate both paths, so both sit before Google's button, in the same form
    assert.ok(up.indexOf('name="invite"') < up.indexOf(BOX) && up.indexOf(BOX) < up.indexOf(GOOGLE));
    assert.equal(up.split("<form").length, 2);
    assert.match(up, /przyjęte\. Kod jest jednorazowy, konto założysz na dowolny e-mail lub kontem Google\./);
  } finally {
    config.GOOGLE = null;
  }
});

test("the auth pages send only the origin as referrer and load nothing from another site (the invite code is in the URL)", async () => {
  const res = await pages.page("/sign-up", { invite: { code: "secret-code", valid: true } });
  assert.equal(res.headers.get("referrer-policy"), "strict-origin");
  assert.match(res.headers.get("content-security-policy"), /^default-src 'none';/);
  const page = await res.text();
  assert.doesNotMatch(page, /<(img|script|link|iframe)\b|src=|url\(/);
  // the only links out of the page are this site's (paths) and nothing carries the code
  for (const [, href] of page.matchAll(/href="([^"]*)"/g)) {
    assert.ok(href.startsWith("/"), href);
    assert.ok(!href.includes("secret-code"), href);
  }
});

test("sign-in says the same account connects Claude", async () => {
  assert.match(await html("/sign-in"), /<p class="lead">Zaloguj się do przetargi\. Tym samym kontem łączysz Claude\.<\/p>/);
});

test("Google's refusals of a sign-up come back at their field, saying to click Google again", () => {
  assert.deepEqual(pages.GOOGLE_ERRORS.TERMS_REQUIRED,
    { field: "terms", text: "zaznacz akceptację Regulaminu i Polityki prywatności, potem kliknij ponownie Kontynuuj z Google." });
  assert.equal(pages.GOOGLE_ERRORS.INVITE_INVALID.field, "invite");
  assert.equal(pages.GOOGLE_ERRORS.INVITE_REQUIRED.field, "invite");
  assert.deepEqual(pages.GOOGLE_ERRORS.INVITE_OTHER_SITE, { field: "invite", text: "to jest kod do dotacji; tutaj wpisz kod do przetargów." });
  for (const e of Object.values(pages.GOOGLE_ERRORS)) assert.doesNotMatch(JSON.stringify(e), /zacznij od nowa/);
});

/** An authorization request as Better Auth signs it for the consent page (@better-auth/oauth-provider signParams). */
async function signed(params: Record<string, string>): Promise<string> {
  const p = new URLSearchParams({ ...params, exp: String(Math.floor(Date.now() / 1000) + 600) });
  const canonical = new URLSearchParams([...p.entries()].sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : 1)));
  p.set("sig", await makeSignature(canonical.toString(), config.BETTER_AUTH_SECRET));
  return p.toString();
}

test("consent names the app, the account it gets, what it may do, and offers another account", async () => {
  const q = await signed({ client_id: "https://claude.ai/oauth/claude-client-metadata", scope: "openid offline_access",
    redirect_uri: "https://claude.ai/api/mcp/auth_callback", response_type: "code", state: "s" });
  const page = await html("/consent", { q, consent: { email: "ola@example.test", name: "Claude" } });
  assert.ok(page.includes("<p><b>Claude</b> prosi o dostęp do Twojego konta przetargi: <b>ola@example.test</b>. Będzie mógł" +
    " czytać przetargi oraz zapisywać profil Twojej firmy i Twoje oceny.</p>" +
    `<p class="hint consent-to">Po zgodzie wrócisz do claude.ai.</p>`), page);
  // no raw client_id URL, no raw scopes in what the page says (the signed request rides in hidden fields)
  const said = page.slice(page.indexOf("<main"), page.indexOf("<form"));
  assert.ok(!said.includes("claude-client-metadata") && !said.includes("offline_access") && !said.includes("zakres"), said);
  assert.match(page, /<button class="primary" name="accept" value="tak">Zezwól<\/button>/);
  // „Nie to konto?”: its own form to the consent page, with the signed request, outside the consent's form
  const other = page.slice(page.indexOf(`<form class="switch"`));
  assert.ok(other.startsWith(`<form class="switch" method="post" action="/consent"><input type="hidden" name="oauth_query" value="${_.escape(q)}">` +
    `Nie to konto? <button class="link" name="switch" value="tak">Wyloguj się i zaloguj innym</button></form>`), other);
  assert.equal(page.split("<form").length, 3);
  // without a registered name: the client's host; the e-mail escaped; a forged query: no client shown at all
  const bare = await html("/consent", { q, consent: { email: "<b>x@example.test", name: null } });
  assert.ok(bare.includes("<p><b>claude.ai</b> prosi o dostęp do Twojego konta przetargi: <b>&lt;b&gt;x@example.test</b>."), bare);
  const forged = await pages.page("/consent", { q: q.replace("state=s", "state=t"), consent: { email: "a@example.test", name: "Claude" } });
  assert.equal(forged.status, 400);
  assert.ok(!(await forged.text()).includes("Claude</b>"));
});

/** A stand-in pool: answers app.join with `joined` and app.invite_unused by the product `codeOf` the code is for, records every statement. */
function pool(joined = true, codeOf = "") {
  const calls: [string, unknown[]][] = [];
  return {
    calls,
    query: async (sql: string, params: unknown[]) => {
      calls.push([sql, params]);
      return { rows: [{ joined, unused: params[1] === codeOf }] };
    },
  };
}
const ctx = (body: Record<string, unknown>, cookie = "") => ({
  body,
  headers: new Headers({ cookie }),
  context: { generateId: () => "generated-id" },
});

test("the user-create hook refuses a sign-up without the ticked box before it uses the code", async () => {
  for (const c of [ctx({ inviteCode: "code" }), ctx({ inviteCode: "code", acceptTerms: "tak" }),
    ctx({}, "przetargi_invite=code"), ctx({}, "przetargi_invite=code; przetargi_terms=nie")]) {
    const p = pool();
    await assert.rejects(invite.requireInvite(p)({ email: "a@example.test" }, c), (e: any) => e.body?.code === "TERMS_REQUIRED");
    assert.deepEqual(p.calls, []); // the invite is untouched
  }
});

test("the user-create hook records the accepted versions under the new account's id, from the body or Google's cookies", async () => {
  for (const c of [ctx({ inviteCode: "code", acceptTerms: true }), ctx({}, "przetargi_invite=code; przetargi_terms=tak")]) {
    const p = pool();
    assert.deepEqual(await invite.requireInvite(p)({ email: "a@example.test" }, c), { data: { id: "generated-id" } });
    assert.deepEqual(p.calls, [
      ["SELECT app.join($1, $2, $3, $4, $5, $6) AS joined",
        ["code", "tenders", "generated-id", "a@example.test", config.TERMS.terms, config.TERMS.privacy]],
    ]);
  }
  // a used code, or one of the other product: refused, and the second said by its name (as /join says it); after the one
  // app.join, which wrote nothing, only reads
  const used = pool(false);
  await assert.rejects(invite.requireInvite(used)({ email: "a@example.test" }, ctx({ inviteCode: "code", acceptTerms: true })),
    (e: any) => e.body?.code === "INVITE_INVALID");
  assert.match(used.calls[0][0], /^SELECT app\.join\(/);
  assert.ok(used.calls.slice(1).every(([sql]) => /^SELECT app\.invite_unused\(/.test(sql)), JSON.stringify(used.calls));
  await assert.rejects(invite.requireInvite(pool(false, "grants"))({ email: "a@example.test" }, ctx({ inviteCode: "code", acceptTerms: true })),
    (e: any) => e.body?.code === "INVITE_OTHER_SITE");
});

test("the versions the auth service records are the ones the pages print", () => {
  assert.deepEqual(config.TERMS, web.versions("tenders"));
  process.env.PRZETARGI_CONTROLLER = "Usługodawca";
  process.env.PRZETARGI_CONTACT = "kontakt@example.test";
  assert.ok(web.termsPage(config.TERMS.terms).includes(`Wersja z ${config.TERMS.terms}.`));
  assert.ok(web.privacyPage(config.TERMS.privacy).includes(`Wersja z ${config.TERMS.privacy}.`));
});

/** The auth package's code run by itself with `env` over this file's settings (config.mjs reads them once, at import). */
function auth(env: Record<string, string>, code: string) {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", env: { ...process.env, ...env } });
  return { status: r.status, out: r.stdout, err: r.stderr };
}
const src = (name: string) => JSON.stringify(new URL(`../auth/src/${name}`, import.meta.url).href);

test("the auth service does not start without a known PRODUCT, nor for a product without the version of approved terms (ADR 0008 § 9)", (t) => {
  const start = (env: Record<string, string>, at = src("config.mjs")) => auth(env, `const { config } = await import(${at}); console.log(JSON.stringify(config.TERMS))`);
  assert.match(start({ PRODUCT: "" }).err, /missing environment: PRODUCT/);
  assert.match(start({ PRODUCT: "both" }).err, /PRODUCT must be tenders or grants, got 'both'/);
  // the approved versions (2026-12-21): the grants terms of that day, one privacy policy for both sites; the tenders terms as they were
  assert.deepEqual(JSON.parse(start({ PRODUCT: "tenders" }).out), { terms: "2026-12-18", privacy: "2026-12-21" });
  assert.deepEqual(JSON.parse(start({ PRODUCT: "grants" }).out), { terms: "2026-12-21", privacy: "2026-12-21" });
  assert.deepEqual(web.versions("grants"), { terms: "2026-12-21", privacy: "2026-12-21" });
  // without a terms version it stops, on localhost too: there is no draft to stand in any more
  const d = mkdtempSync(path.join(tmpdir(), "auth-terms-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  cpSync(new URL("../auth/src", import.meta.url), d, { recursive: true });
  const words = JSON.parse(readFileSync(path.join(d, "products.json"), "utf8"));
  delete words.grants.terms;
  writeFileSync(path.join(d, "products.json"), JSON.stringify(words));
  for (const BASE_URL of ["https://dotacje.example.test", "http://localhost:3003"]) {
    const none = start({ PRODUCT: "grants", BASE_URL }, JSON.stringify(pathToFileURL(path.join(d, "config.mjs")).href));
    assert.equal(none.status, 2, none.err);
    assert.match(none.err, /grants has no approved terms/);
  }
});

test("the grants site's pages carry its own name and the approved consent sentence, with the same required terms box", async () => {
  const q = await signed({ client_id: "https://claude.ai/x", redirect_uri: "https://claude.ai/cb", response_type: "code", state: "s" });
  const r = auth({ PRODUCT: "grants", BASE_URL: "http://localhost:3003" }, `const { page } = await import(${src("pages.mjs")});
    const text = async (path, o) => (await page(path, o)).text();
    console.log(JSON.stringify([await text("/sign-up"), await text("/consent", { q: ${JSON.stringify(q)}, consent: { email: "a@example.test", name: "Claude" } })]))`);
  assert.equal(r.status, 0, r.err);
  const [up, consent] = JSON.parse(r.out);
  assert.ok(up.includes("<title>Załóż konto · dotacje</title>") && up.includes("dotacje działa na zaproszenia") && up.includes(BOX), up);
  // the brand's dot has the colour of its landing, light and dark
  const landing = readFileSync(new URL("../src/web/grants/landing.html", import.meta.url), "utf8");
  const stamps = [...landing.matchAll(/--stamp:\s*(#\w+)/g)].map((m) => m[1]);
  assert.equal(new Set(stamps).size, 2);
  for (const c of stamps) assert.ok(up.includes(`--dot:${c};`), c);
  assert.ok(up.includes(".brand span{color:var(--dot)}"), "the brand's dot is drawn in --dot");
  assert.match(await html("/sign-up"), /--dot:var\(--destructive\);/);
  // the approved sentence, with „konta dotacje” on this site only (owner, 2026-12-21)
  assert.ok(consent.includes("<b>Claude</b> prosi o dostęp do Twojego konta dotacje: <b>a@example.test</b>. Będzie mógł" +
    " czytać nabory dotacji i dane Twojej firmy oraz zapisywać dane do dotacji i Twoje wnioski.</p>"), consent);
});

test("the reset mail names the site it was asked for on, and links to it", () => {
  const mail = (env: Record<string, string>) => {
    const r = auth(env, `const { resetMail } = await import(${src("mail.mjs")}); console.log(JSON.stringify(resetMail("t")))`);
    assert.equal(r.status, 0, r.err);
    return JSON.parse(r.out) as { subject: string; text: string; html: string };
  };
  assert.equal(mail({ PRODUCT: "tenders" }).subject, "Ustaw nowe hasło w przetargach");
  const m = mail({ PRODUCT: "grants", BASE_URL: "http://localhost:3003" });
  assert.equal(m.subject, "Ustaw nowe hasło w dotacjach");
  for (const part of [m.text, m.html]) assert.ok(part.includes("http://localhost:3003/reset-password?token=t") && !/przetarg/.test(part), part);
  // in the colours of its own invite mail
  const dot = (html: string) => /<span style="color:(#\w+);">\.<\/span>/.exec(html)![1];
  assert.deepEqual([dot(m.html), dot(mail({ PRODUCT: "tenders" }).html)], ["#0F6B45", "#B3261E"]);
  assert.ok(!m.html.includes("#F4EFE4") && !m.html.includes("#9E2A1F"));
});

test("an authorization request signed for the other site is none here (both sign with one secret)", async () => {
  const p = { client_id: "https://claude.ai/x", redirect_uri: "https://claude.ai/cb", response_type: "code", state: "s" };
  const here = await signed({ ...p, resource: config.MCP_RESOURCE_URL });
  assert.equal(await pages.signedHere(here), true);
  assert.equal(await pages.signedHere(await signed({ ...p, resource: "https://dotacje.example.test/mcp" })), false);
  assert.equal(await pages.signedHere(here + "&x=1"), false);
  assert.equal(await pages.signedHere(await signed({ ...p, resource: config.MCP_RESOURCE_URL + "/" })), true); // a client may add the slash
});

test("/join says whose account it is and that it becomes one for both sites, before the code and the unchecked, required box", async () => {
  // an account that may use neither site (its access was never given) is not told that it has the other one
  const neither = await html("/join", { account: { id: "u", email: "a@example.test", other: false } });
  assert.ok(neither.includes("Twoje konto: <b>a@example.test</b>.") && !/Masz już konto|dotacje/.test(neither), neither);
  const page = await html("/join", { account: { id: "user-1", email: "<b>a@example.test", other: true }, values: { invite: "kod" } });
  assert.ok(page.includes(`<input type="hidden" name="account" value="user-1">`));
  const said = page.slice(0, page.indexOf("<form"));
  assert.ok(said.includes("Masz już konto w serwisie <b>dotacje</b>: <b>&lt;b&gt;a@example.test</b>."), said);
  assert.ok(said.includes("Po potwierdzeniu połączymy to konto z serwisem <b>przetargi</b>. Będzie to jedno konto dla obu serwisów"), said);
  assert.ok(page.includes(BOX) && !/checked/.test(page));
  assert.match(page, /<input id="invite" name="invite"[^>]*value="kod"/);
  assert.match(page, /<button class="link" name="switch" value="tak">/); // a wrong account can leave
});
