// web.ts: the invite e-mail that deploy/invite.sh sends through SES, /privacy and the landing filled from the
// deployment's values, and the card list page of the MCP host. Each test name says the regression it catches.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";
import _ from "lodash";
import * as mcp from "../src/mcp.ts";
import * as web from "../src/web.ts";

const CODE = "Zx9_k-Q2wErTyUiOp3aSdF";
const OPTS = { baseUrl: "https://przetargi.example.test/", contact: "kontakt@example.test" };
const SIGN_UP = `https://przetargi.example.test/sign-up?code=${CODE}`;

function parts(o: Partial<typeof OPTS> = {}, code = CODE): [string, string] {
  const body = web.inviteMail("tenders", code, { ...OPTS, ...o }).Simple.Body;
  return [body.Text.Data, body.Html.Data];
}

test("every placeholder is filled in both parts of the invite", () => {
  // a placeholder renamed in one template but not in the code reaches the person as `$mcp_url`
  for (const part of parts()) {
    assert.doesNotMatch(part, /\$\{?[a-z_]/);
    for (const s of ["kontakt@example.test", "https://przetargi.example.test/privacy",
      "https://przetargi.example.test/sign-up"])
      assert.ok(part.includes(s), s);
    assert.ok(!part.includes("//sign-up") && !part.includes("//privacy")); // BASE_URL's trailing slash dropped
  }
});

test("the invite's main button opens the sign-up with the code filled in, not the panel's sign-in", () => {
  const [text, page] = parts();
  assert.match(page, new RegExp(`<a href="${_.escapeRegExp(SIGN_UP)}"[^>]*>Załóż konto</a>`));
  assert.ok(!page.includes("/panel") && !text.includes("/panel") && !page.includes("Otwórz panel"));
  assert.ok(text.includes(`\n    ${SIGN_UP}\n`));
  // the code is URL-encoded in the link (a code is base64url, but the link must survive any)
  assert.equal(web.signUpUrl("https://x.example.test/", "a b+c"), "https://x.example.test/sign-up?code=a%20b%2Bc");
});

test("the invite code is in the link and printed once as the fallback", () => {
  const [text, page] = parts();
  assert.equal(text.split(CODE).length, 3);
  assert.equal(page.split(CODE).length, 3);
  assert.ok(text.includes(`\n    ${CODE}\n`));
  assert.match(page, new RegExp(`<p [^>]*monospace[^>]*>${CODE}</p>`));
});

test("the invite names no address and says the code is one-time and works under any e-mail or Google", () => {
  for (const part of parts()) {
    // the code works under any e-mail: the mail never says it was sent to "this account" or names the address
    assert.doesNotMatch(part, /na ten adres|przyszło na|to this account/);
    assert.ok(!part.replaceAll(OPTS.contact, "").includes("@")); // no address but the contact
    assert.ok(part.replace(/\s+/g, " ").includes("jednorazowy i działa do pierwszego użycia"));
    assert.ok(part.replace(/\s+/g, " ").includes("Konto możesz założyć na dowolny adres e-mail lub kontem Google"));
    assert.ok(part.replace(/\s+/g, " ").includes("Jedno konto to jedna firma"));
  }
});

test("the invite names the guide's steps, two start questions, what each assistant needs, and only the clients that connected", () => {
  for (const part of parts()) {
    const flat = part.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    // the connector's address is the guide's (next to where to paste it), not the mail's
    assert.ok(!part.includes("/mcp"), part);
    for (const step of ["Załóż konto", "Połącz asystenta AI", "Pierwsza rozmowa"]) assert.ok(flat.includes(step), step);
    assert.ok(flat.indexOf("Załóż konto") < flat.indexOf("Połącz asystenta AI") && flat.indexOf("Połącz asystenta AI") < flat.indexOf("Pierwsza rozmowa"));
    assert.ok(flat.includes("Asystent zada dwa pytania o Twoją firmę") && !flat.includes("kilka pytań"));
    assert.ok(flat.includes("Claude: wystarczy darmowe konto, mieści jeden własny konektor. ChatGPT: sprawdziliśmy płatny plan Plus, darmowego jeszcze nie"));
    // Claude Code never connected for real (docs/todo.md): the mail does not name it
    assert.ok(!part.includes("Claude Code"));
  }
});

test("no page or mail presumes one assistant: whichever names Claude names ChatGPT too (owner 2026-12-23)", () => {
  const all: [string, string][] = ["landing.html", "regulamin.html", "invite-mail.txt", "invite-mail.html"]
    .flatMap((f) => [f, `grants/${f}`]).map((f) => [f, readFileSync(new URL(`../src/web/${f}`, import.meta.url), "utf8")]);
  for (const [name, text] of all) assert.ok(text.includes("Claude") && text.includes("ChatGPT"), name);
  // the usual ways a sentence would presume Claude, in the panel, the sign-in pages and the replies too
  const root = new URL("..", import.meta.url);
  const code = [...globSync("panel/src/**/*.{ts,tsx}", { cwd: root }), "auth/src/products.json", "auth/src/pages.mjs",
    ...globSync("src/{*,grants/*}.ts", { cwd: root })].map((f): [string, string] => [f, readFileSync(new URL(f, root), "utf8")]);
  assert.ok(code.length > 40);
  for (const [name, text] of [...all, ...code]) assert.doesNotMatch(text.replace(/\s+/g, " "),
    /(Twój|Twojego|Twoim|swoim|[Pp]ołącz|[Zz]apytaj|[Pp]oproś|\bdo|\bz|\bbez|\bdla|przez) Claude\b|Claude (zada|czyta|zapisze|pobierze|zapyta|pyta|widzi|zobaczy|może|jest połączony)/, name);
});

test("the invite names no one who invites (owner 2026-12-18), and the subject stays", () => {
  const [text, page] = parts();
  assert.ok(page.includes(">Zaproszenie do przetargi</h1>") && page.includes(">Zapraszamy Cię do przetargi: przetargi publiczne"));
  assert.ok(text.startsWith("Zaproszenie do przetargi\n\nZapraszamy Cię do przetargi: przetargi publiczne"));
  for (const part of [text, page]) assert.ok(!part.includes("zaprasza Cię") && !part.includes("Właściciel serwisu"), part);
  assert.equal(web.inviteMail("tenders", CODE, OPTS).Simple.Subject.Data, "Zaproszenie do przetargi");
});

test("the grants invite opens the grants site's sign-up, promises no grant and asks nobody for a second account", () => {
  const { Subject, Body } = web.inviteMail("grants", CODE, { ...OPTS, baseUrl: "https://dotacje.example.test/" }).Simple;
  assert.equal(Subject.Data, "Zaproszenie do serwisu dotacje");
  for (const part of [Body.Text.Data, Body.Html.Data]) {
    assert.ok(part.includes(`https://dotacje.example.test/sign-up?code=${CODE}`) && !part.includes("przetargi.example.test"), part);
    assert.doesNotMatch(part, /\$\{?[a-z_]/);
    const flat = part.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    assert.ok(flat.includes("nie obiecuje dotacji") && flat.includes("Masz już konto w serwisie przetargi? Nie zakładaj drugiego"), flat);
    assert.equal(part.split(CODE).length, 3);
  }
});

const V = web.versions("tenders");

test("/privacy escapes the controller and refuses to render without its settings", () => {
  process.env.PRZETARGI_CONTROLLER = "Administrator <b>X</b>";
  process.env.PRZETARGI_CONTACT = "kontakt@example.test";
  const page = web.privacyPage(V.privacy);
  assert.ok(page.includes("Administrator &lt;b&gt;X&lt;/b&gt;") && !page.includes("<b>X"));
  assert.doesNotMatch(page, /\$(controller|contact)/);
  delete process.env.PRZETARGI_CONTACT;
  assert.throws(() => web.privacyPage(V.privacy), /PRZETARGI_CONTACT/);
});

test("/terms fills the provider, the contact and its version, keeps its note on the lawyer, and refuses without its settings", () => {
  process.env.PRZETARGI_CONTROLLER = "Usługodawca <b>X</b>";
  process.env.PRZETARGI_CONTACT = "kontakt@example.test";
  const page = web.termsPage(V.terms);
  assert.ok(page.includes("Serwis prowadzi Usługodawca &lt;b&gt;X&lt;/b&gt;") && !page.includes("<b>X"));
  assert.doesNotMatch(page, /\$\{?[a-z_]/);
  assert.ok(page.includes(`Wersja z ${V.terms}.`) && page.includes("kontakt@example.test"));
  assert.match(page, /<!-- DRAFT[^]*lawyer[^]*-->/); // the owner reviews it with a lawyer (ADR 0004 § 3.5)
  assert.ok(page.includes('<a href="/privacy">'));
  delete process.env.PRZETARGI_CONTACT;
  assert.throws(() => web.termsPage(V.terms), /PRZETARGI_CONTACT/);
});

test("the landing and /privacy link /terms, and /terms links /privacy", () => {
  process.env.PRZETARGI_CONTROLLER = "Usługodawca";
  process.env.PRZETARGI_CONTACT = "kontakt@example.test";
  for (const page of [web.landingPage("tenders", { mcp_url: "https://przetargi.example.test/mcp" }), web.privacyPage(V.privacy)]) {
    assert.ok(page.includes('<a href="/terms">Regulamin</a>'));
  }
  assert.ok(web.privacyPage(V.privacy).includes(`Wersja z ${V.privacy}.`));
  assert.ok(web.termsPage(V.terms).includes('<a href="/privacy">Prywatność</a>'));
});

test("the landing names this deployment's MCP endpoint, escaped", () => {
  const page = web.landingPage("tenders", { mcp_url: "https://przetargi.example.test/mcp?a=<b>" });
  assert.ok(page.includes("<pre>https://przetargi.example.test/mcp?a=&lt;b&gt;</pre>"));
});

test("the card list page is the self-contained Vite build: the App bridge inlined, the cards read from _meta", () => {
  const page = web.cardsApp();
  // the key the server writes (mcp.VIEW_META), not a copy of it: a renamed key leaves every card list empty
  const quoted = ["\"", "'", "`"].some((q) => page.includes(q + mcp.VIEW_META + q));
  assert.ok(quoted, `the view does not read _meta["${mcp.VIEW_META}"]`);
  assert.ok(page.includes("callServerTool") && page.includes("record_feedback"));
  assert.ok(!/<script[^>]+src=/.test(page) && !/<link[^>]+href=/.test(page)); // a host's sandbox loads nothing else
  // the HTML parser ends a script at any `</script` (any case, then a space, / or >): only the bundle's own one
  assert.equal(page.match(/<\/script/giu)?.length, 1);
});

test("the card list says the host passed no card list, not that there are no cards (review m4)", () => {
  const page = web.cardsApp();
  assert.ok(page.includes("Host nie przekazał listy przetargów") && page.includes("Nie ma przetargów na liście."));
});

test("the grants terms: §§ 6-11 are the tenders' text with exactly the three approved differences, and § 4 names the merge", () => {
  process.env.PRZETARGI_CONTROLLER = "Usługodawca";
  process.env.PRZETARGI_CONTACT = "kontakt@example.test";
  const words = (html: string) => html.slice(html.indexOf("<h2>§ 6."), html.indexOf("</article>")).replace(/\s+/g, " ");
  const tenders = words(web.termsPage("2026-12-18"));
  const grants = web.grantsTermsPage("2026-12-21");
  const DIFFERENCES: [string, string][] = [
    ["codzienna lista może się spóźnić lub nie powstać", "lista naborów może być nieaktualna"],
    ["za nieprzyjęcie lub odrzucenie oferty, przekroczenie terminu, błąd analizy AI, błąd lub niekompletność danych z BZP",
      "za nieprzyznanie, odrzucenie, zmniejszenie lub obowiązek zwrotu dofinansowania, przekroczenie terminu, błąd agenta AI, błąd lub niekompletność danych ze źródeł"],
    ["(szczegóły w <a href=\"/privacy\">informacji o przetwarzaniu danych</a>).", "(szczegóły w <a href=\"/privacy\">informacji o przetwarzaniu danych</a>). Usunięcie konta usuwa dane w obu serwisach; same dane do dotacji usuniesz wcześniej przez agenta."],
  ];
  assert.equal(words(grants), DIFFERENCES.reduce((s, [from, to]) => {
    assert.equal(s.split(from).length, 2, from);
    return s.replace(from, to);
  }, tenders));
  assert.ok(grants.includes("Wersja z 2026-12-21.") && grants.includes("Serwis prowadzi Usługodawca"));
  assert.match(grants.replace(/\s+/g, " "), /Scalenia nie można cofnąć\. Nie scalamy kont, które mają dane w tym samym serwisie\./);
  assert.doesNotMatch(grants, /PROJEKT|niezatwierdzon|\$\{?[a-z_]/);
});
