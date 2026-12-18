// The auth service's sign-up gate without its stack (npm test; the auth suite drives the running service): the sign-up
// page's required terms box, rendered from auth/src/pages.mjs, and the user-create hook (auth/src/invite.mjs) on a
// stand-in pool. Owner decision 2026-12-18 (ADR 0004 § 3.5): a sign-up ticks acceptance of /regulamin and /privacy.
// Each test name says the regression it catches.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as web from "../src/web.ts";

// auth/src/config.mjs exits without these; placeholder values, no Google
Object.assign(process.env, {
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
const html = async (path: string, o: Record<string, unknown> = {}) => (await pages.page(path, o)).text() as Promise<string>;

const BOX = `<label class="check"><input type="checkbox" name="terms" value="tak" required> <span>Akceptuję ` +
  `<a href="/regulamin" target="_blank" rel="noopener">Regulamin</a> i ` +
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
    assert.ok(html.includes('<footer><a href="/regulamin">Regulamin</a><a href="/privacy">Prywatność</a></footer>'), path);
  }
});

test("the invite link's code is filled in and shown accepted, a spent one at its field, none says the service is invite-only", async () => {
  const ok = await html("/sign-up", { invite: { code: "Zx9_k-Q2", valid: true } });
  assert.match(ok, /<input id="invite" name="invite" type="text" autocomplete="off" required spellcheck="false" autocapitalize="off" value="Zx9_k-Q2" aria-describedby="invite-hint">/);
  assert.match(ok, /<p class="hint ok" id="invite-hint">Kod przyjęty\. Jest jednorazowy; konto możesz założyć na dowolny adres e-mail\.<\/p>/);
  assert.ok(!ok.includes("działa na zaproszenia")); // the invite-only note is for a visit without a code
  // the field stays editable: a person may paste another code
  assert.ok(!/name="invite"[^>]*(readonly|disabled)/.test(ok));
  const spent = await html("/sign-up", { invite: { code: "used", valid: false },
    error: { field: "invite", text: "kod zaproszenia jest nieważny albo został już użyty" } });
  assert.match(spent, /value="used" aria-describedby="invite-err invite-hint" aria-invalid="true">/);
  assert.match(spent, /<p class="field-err" id="invite-err" role="alert">kod zaproszenia jest nieważny albo został już użyty<\/p>/);
  assert.ok(!spent.includes("Kod przyjęty"));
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
  assert.ok(terms.includes(`${BOX}<p class="field-err" role="alert">zaznacz akceptację Regulaminu i Polityki prywatności</p>`));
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
    assert.match(up, /Kod przyjęty\. Jest jednorazowy; konto możesz założyć na dowolny adres e-mail lub kontem Google\./);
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

/** A stand-in pool: answers use_invite with `used`, records every statement. */
function pool(used = true) {
  const calls: [string, unknown[]][] = [];
  return {
    calls,
    query: async (sql: string, params: unknown[]) => {
      calls.push([sql, params]);
      return { rows: [{ used }] };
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
      ["SELECT app.use_invite($1, $2) AS used", ["code", "a@example.test"]],
      ["SELECT app.accept_terms($1, $2, $3)", ["generated-id", web.TERMS.terms, web.TERMS.privacy]],
    ]);
  }
  // a used code: refused, nothing recorded
  const p = pool(false);
  await assert.rejects(invite.requireInvite(p)({ email: "a@example.test" }, ctx({ inviteCode: "code", acceptTerms: true })),
    (e: any) => e.body?.code === "INVITE_INVALID");
  assert.equal(p.calls.length, 1);
});

test("the versions the auth service records are the ones the pages print", () => {
  assert.deepEqual(invite.TERMS, web.TERMS);
  process.env.PRZETARGI_CONTROLLER = "Usługodawca";
  process.env.PRZETARGI_CONTACT = "kontakt@example.test";
  assert.ok(web.termsPage().includes(`Wersja z ${web.TERMS.terms}.`));
  assert.ok(web.privacyPage().includes(`Wersja z ${web.TERMS.privacy}.`));
});
