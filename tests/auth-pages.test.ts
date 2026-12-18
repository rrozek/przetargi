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

const BOX = `<label class="check"><input type="checkbox" name="terms" value="tak" required> <span>Akceptuję ` +
  `<a href="/regulamin" target="_blank" rel="noopener">Regulamin</a> i ` +
  `<a href="/privacy" target="_blank" rel="noopener">Politykę prywatności</a></span></label>`;

test("the sign-up page keeps the unchecked, required terms box with both documents, and not the consent sentence", async () => {
  const page = await (await pages.page("/sign-up")).text();
  assert.equal(pages.TERMS_CHECKBOX, BOX);
  assert.ok(page.includes(BOX), page);
  assert.ok(!/checked/.test(page) && !page.includes("Korzystając z aplikacji"));
  // the box sits in the form, before its submit button
  assert.ok(page.indexOf(BOX) < page.indexOf("<button>Załóż konto</button>"));
  // no other page asks for it, and every page links both documents in its footer
  for (const path of ["/sign-in", "/forgot-password", "/sign-up"]) {
    const html = await (await pages.page(path)).text();
    assert.equal(html.includes('name="terms"'), path === "/sign-up", path);
    assert.ok(html.includes('<footer><a href="/regulamin">Regulamin</a><a href="/privacy">Prywatność</a></footer>'), path);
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
