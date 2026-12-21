// Pages the app server serves as they are, apart from the values only the deployment knows: the landing, /privacy,
// /terms,
// the invite e-mail, the copy-button script, the fonts, and the card list the MCP host shows (ADR 0004 § 3.9).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import _ from "lodash";
import { ConfigError } from "./config.ts";
import { z } from "zod";
import { CARDS_VIEW, PRODUCTS, WEB } from "./paths.ts";
import type { ProductId } from "./store.ts";

export const PRIVACY_KEYS = { controller: "PRZETARGI_CONTROLLER", contact: "PRZETARGI_CONTACT" } as const;

/** Where each site's own landing and invite mail are, under web/ (ADR 0008 § 2). */
const DIR: Record<ProductId, string> = { tenders: "", grants: "grants/" };
const read = (name: string) => readFileSync(WEB + name, "utf8");

/** A page's `$name` / `${name}` placeholders (Python's string.Template, which the templates were written for) filled
 * from `values`; a placeholder without a value throws. */
function fill(page: string, values: Record<string, string>): string {
  return _.template(page, { interpolate: /\$\{?([a-z_]+)\}?/g, escape: /($^)/, evaluate: /($^)/ })(values);
}

const SITE = z.object({ terms: z.iso.date().optional(), privacy: z.iso.date() });
const VERSIONS = z.object({ tenders: SITE, grants: SITE }).parse(JSON.parse(readFileSync(PRODUCTS, "utf8")));

/** The versions (dates) of the terms and the privacy policy that a sign-up on `product`'s site accepts and the auth
 * service records (app.terms_acceptance); the pages print them, so what was accepted is what was shown. A product
 * without the version of approved terms does not start, nor is its invite mail rendered: nobody may sign up to terms
 * that are not there (ADR 0008 § 9; the auth service's config.mjs refuses the same). */
export function versions(product: ProductId): { terms: string; privacy: string } {
  const { terms, privacy } = VERSIONS[product];
  if (terms) return { terms, privacy };
  throw new ConfigError(`przetargi: ${product} has no approved terms (no "terms" version in auth/src/products.json): ` +
    "nobody may sign up before the owner approves them (ADR 0008 § 9)");
}
/** Whether a server at `baseUrl` is a development one. */
export const isLocal = (baseUrl: string) => ["localhost", "127.0.0.1"].includes(new URL(baseUrl).hostname);

/** The controller and the contact from the environment: the names never enter the public repo. Without them it
 * throws, and the server does not start. */
function controller(): Record<keyof typeof PRIVACY_KEYS, string> {
  const missing = Object.values(PRIVACY_KEYS).filter((k) => !process.env[k]);
  if (missing.length) throw new ConfigError(`przetargi: missing environment: ${missing.join(", ")} (see .env.example)`);
  return _.mapValues(PRIVACY_KEYS, (k) => _.escape(process.env[k]));
}

/** What a legal page of the tenders site (privacy.html) shows of its site, and the same on the grants site: the colours
 * of its landing, its masthead and footer (ADR 0008 § 2). The text in between is one document for both sites. */
const GRANTS_CHROME: [string, string][] = [
  ["<title>Prywatność: przetargi</title>", "<title>Prywatność: dotacje</title>"],
  ["--paper: #F4EFE4; --sheet: #FFFDF8; --ink: #1B1A17; --muted: #5C564C; --muted2: #4A453D; --rule: #CFC6B4;\n    --stamp: #B3261E; --link: #9E2A1F; --link-hover: #6E1A12;",
    "--paper: #EDF2EE; --sheet: #FBFDFB; --ink: #14201A; --muted: #4F5E55; --muted2: #3A4840; --rule: #BECBC2;\n    --stamp: #0F6B45; --link: #0F6240; --link-hover: #0A4029;"],
  ["--paper: #1C1A16; --sheet: #26231D; --ink: #EDE6D6; --muted: #B5AC9A; --muted2: #D2C9B6; --rule: #4A453D;\n    --stamp: #F2877B; --link: #F4A493; --link-hover: #FFC9BC;",
    "--paper: #131A16; --sheet: #1A231E; --ink: #E3ECE6; --muted: #9FB0A6; --muted2: #C3D0C8; --rule: #3A4A41;\n    --stamp: #74CFA2; --link: #86D9AF; --link-hover: #B5EFD0;"],
  ["<span>Wydanie codzienne · 06:30</span>", "<span>Zamknięta beta, konto z zaproszeniem</span>"],
  ['<a class="brand" href="/">przetargi<span>.</span></a>', '<a class="brand" href="/">dotacje<span>.</span></a>'],
  ['<span class="motto">Przegląd zamówień publicznych, skrojony pod Twoją firmę</span>', '<span class="motto">Nabory i wnioski dla małych i średnich firm</span>'],
  ["<span>Źródło: Biuletyn Zamówień Publicznych. Kod serwisu jest otwarty (licencja MIT).</span>", "<span>Kod serwisu jest otwarty (licencja MIT).</span>"],
];
/** `page` with the grants site's chrome; each piece must be there once, so a change of the page cannot leave one red. */
export function inGrantsChrome(page: string): string {
  return GRANTS_CHROME.reduce((html, [tenders, grants]) => {
    if (html.split(tenders).length !== 2) throw new Error(`web: a legal page lost its chrome piece ${JSON.stringify(tenders.slice(0, 40))}`);
    return html.replace(tenders, grants);
  }, page);
}

/** `/privacy` (ADR 0001 § 9) with the controller, the contact and its version, in the chrome of `product`'s site. */
export function privacyPage(version: string, product: ProductId = "tenders"): string {
  const page = fill(read("privacy.html"), { ...controller(), privacy_version: version });
  return product === "grants" ? inGrantsChrome(page) : page;
}

/** `/terms` of the tenders site (ADR 0004 § 3.5): the terms, with the service provider (the controller), the contact and its version. */
export function termsPage(version: string): string {
  return fill(read("regulamin.html"), { ...controller(), terms_version: version });
}

/** `/` of `product`'s site: what the service is and how to connect an agent to `mcp_url` (the deployment's MCP_RESOURCE_URL); the grants
 * page also names the sources this host reads. */
export function landingPage(product: ProductId, values: { mcp_url: string } & Record<string, string>): string {
  return fill(read(DIR[product] + "landing.html"), _.mapValues(values, _.escape));
}

/** A bare page of `brand` that stands in for one not written yet; `html` is trusted. */
export const placeholderPage = (brand: string, title: string, html: string) =>
  `<!doctype html><html lang="pl"><meta charset="utf-8"><title>${brand}: ${title}</title>\n${html}`;

/** `/terms` of the grants site (grants/regulamin.html, approved 2026-12-21) with the controller, the contact and its version. */
export function grantsTermsPage(version: string): string {
  return fill(read(DIR.grants + "regulamin.html"), { ...controller(), terms_version: version });
}

export const INVITE_SUBJECT: Record<ProductId, string> = { tenders: "Zaproszenie do przetargi", grants: "Zaproszenie do serwisu dotacje" };

/** The sign-up link of an invite: the auth service's /sign-up fills and checks the code from it. */
export const signUpUrl = (baseUrl: string, code: string) => `${baseUrl.replace(/\/+$/, "")}/sign-up?code=${encodeURIComponent(code)}`;

/** The invite e-mail of `product`'s site (`deploy/invite.sh`) as the `--content` of `aws sesv2 send-email`: the plain text and the HTML
 * part from `invite-mail.txt` and `.html`, whose button opens /sign-up with the code filled in. It names no address:
 * the code works under any e-mail. Only the HTML part is escaped; every placeholder must be filled. The connector's
 * address is not in it: the panel gives it, next to where to paste it. */
export function inviteMail(product: ProductId, code: string, o: { baseUrl: string; contact: string }) {
  const values = { code, signup_url: signUpUrl(o.baseUrl, code), base_url: o.baseUrl.replace(/\/+$/, ""),
    contact: o.contact };
  const part = (name: string, esc: (s: string) => string) => ({
    Data: fill(read(`${DIR[product]}invite-mail.${name}`), _.mapValues(values, esc)),
    Charset: "UTF-8",
  });
  return {
    Simple: {
      Subject: { Data: INVITE_SUBJECT[product], Charset: "UTF-8" },
      Body: { Text: part("txt", String), Html: part("html", _.escape) },
    },
  };
}

/** The copy buttons' script (/copy.js). */
export const COPY_JS = readFileSync(WEB + "copy.js");
/** /fonts/<name>: only the woff2 files of web/fonts. */
export const FONTS: Map<string, Buffer> = new Map(
  readdirSync(WEB + "fonts").filter((n) => n.endsWith(".woff2")).map((n) => [n, readFileSync(WEB + "fonts/" + n)]),
);

/** The card list (`ui://przetargi/karty`): the self-contained page Vite builds from `panel/karty` (vite-plugin-singlefile,
 * the ext-apps App bridge bundled in). Read once; a missing build throws, naming the command that makes it. */
export const cardsApp = _.memoize((): string => {
  if (!existsSync(CARDS_VIEW)) throw new ConfigError(`przetargi: ${CARDS_VIEW} missing: npm --prefix panel run build`);
  return readFileSync(CARDS_VIEW, "utf8");
});
