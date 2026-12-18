// web.ts: the invite e-mail that deploy/invite.sh sends through SES, /privacy and the landing filled from the
// deployment's values, and the card list page of the MCP host. Each test name says the regression it catches.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as server from "../src/server.ts";
import * as web from "../src/web.ts";

const CODE = "Zx9_k-Q2wErTyUiOp3aSdF";
const URLS = ["https://przetargi.example.test/", "https://przetargi.example.test/mcp", "kontakt@example.test"] as const;

function parts(email = "osoba@example.test", code = CODE): [string, string] {
  const body = web.inviteMail(code, email, ...URLS).Simple.Body;
  return [body.Text.Data, body.Html.Data];
}

test("every placeholder is filled in both parts of the invite", () => {
  // a placeholder renamed in one template but not in the code reaches the person as `$mcp_url`
  for (const part of parts()) {
    assert.doesNotMatch(part, /\$\{?[a-z_]/);
    for (const s of ["https://przetargi.example.test/mcp", "kontakt@example.test", "https://przetargi.example.test/privacy",
      "https://przetargi.example.test/panel"])
      assert.ok(part.includes(s), s);
    assert.ok(!part.includes("//panel") && !part.includes("//privacy")); // BASE_URL's trailing slash dropped
  }
});

test("the invite code appears once in its place", () => {
  const [text, page] = parts();
  assert.equal(text.split(CODE).length, 2);
  assert.equal(page.split(CODE).length, 2);
  assert.ok(text.includes(`\n    ${CODE}\n`));
  assert.match(page, new RegExp(`<p [^>]*monospace[^>]*>${CODE}</p>`));
});

test("the e-mail address is escaped in the HTML part only", () => {
  const email = 'a<b>&"c@example.test';
  const [text, page] = parts(email);
  assert.ok(!page.includes("<b>") && page.includes("a&lt;b&gt;&amp;&quot;c@example.test"));
  assert.equal(text.split(email).length, 2);
  assert.equal(web.inviteMail(CODE, email, ...URLS).Simple.Subject.Data, web.INVITE_SUBJECT);
});

test("/privacy escapes the controller and refuses to render without its settings", () => {
  process.env.PRZETARGI_CONTROLLER = "Administrator <b>X</b>";
  process.env.PRZETARGI_CONTACT = "kontakt@example.test";
  const page = web.privacyPage();
  assert.ok(page.includes("Administrator &lt;b&gt;X&lt;/b&gt;") && !page.includes("<b>X"));
  assert.doesNotMatch(page, /\$(controller|contact)/);
  delete process.env.PRZETARGI_CONTACT;
  assert.throws(() => web.privacyPage(), /PRZETARGI_CONTACT/);
});

test("/regulamin fills the provider, the contact and its version, is marked a draft, and refuses without its settings", () => {
  process.env.PRZETARGI_CONTROLLER = "Usługodawca <b>X</b>";
  process.env.PRZETARGI_CONTACT = "kontakt@example.test";
  const page = web.termsPage();
  assert.ok(page.includes("Serwis prowadzi Usługodawca &lt;b&gt;X&lt;/b&gt;") && !page.includes("<b>X"));
  assert.doesNotMatch(page, /\$\{?[a-z_]/);
  assert.ok(page.includes(`Wersja z ${web.TERMS.terms}.`) && page.includes("kontakt@example.test"));
  assert.match(page, /<!-- DRAFT[^]*lawyer[^]*-->/); // the owner reviews it with a lawyer (ADR 0004 § 3.5)
  assert.ok(page.includes('<a href="/privacy">'));
  delete process.env.PRZETARGI_CONTACT;
  assert.throws(() => web.termsPage(), /PRZETARGI_CONTACT/);
});

test("the landing and /privacy link /regulamin, and /regulamin links /privacy", () => {
  process.env.PRZETARGI_CONTROLLER = "Usługodawca";
  process.env.PRZETARGI_CONTACT = "kontakt@example.test";
  for (const page of [web.landingPage("https://przetargi.example.test/mcp"), web.privacyPage()]) {
    assert.ok(page.includes('<a href="/regulamin">Regulamin</a>'));
  }
  assert.ok(web.privacyPage().includes(`Wersja z ${web.TERMS.privacy}.`));
  assert.ok(web.termsPage().includes('<a href="/privacy">Prywatność</a>'));
});

test("the landing names this deployment's MCP endpoint, escaped", () => {
  const page = web.landingPage("https://przetargi.example.test/mcp?a=<b>");
  assert.ok(page.includes("<pre>https://przetargi.example.test/mcp?a=&lt;b&gt;</pre>"));
});

test("the card list page is the self-contained Vite build: the App bridge inlined, the cards read from _meta", () => {
  const page = web.cardsApp();
  // the key the server writes (server.VIEW_META), not a copy of it: a renamed key leaves every card list empty
  const quoted = ["\"", "'", "`"].some((q) => page.includes(q + server.VIEW_META + q));
  assert.ok(quoted, `the view does not read _meta["${server.VIEW_META}"]`);
  assert.ok(page.includes("callServerTool") && page.includes("record_feedback"));
  assert.ok(!/<script[^>]+src=/.test(page) && !/<link[^>]+href=/.test(page)); // a host's sandbox loads nothing else
  // the HTML parser ends a script at any `</script` (any case, then a space, / or >): only the bundle's own one
  assert.equal(page.match(/<\/script/giu)?.length, 1);
});

test("the card list says the host passed no card list, not that there are no cards (review m4)", () => {
  const page = web.cardsApp();
  assert.ok(page.includes("Host nie przekazał listy przetargów") && page.includes("Nie ma przetargów na liście."));
});
