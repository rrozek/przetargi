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

const SITE = z.object({ terms: z.iso.date().optional(), termsDraft: z.string().optional(), privacy: z.iso.date() });
const VERSIONS = z.object({ tenders: SITE, grants: SITE }).parse(JSON.parse(readFileSync(PRODUCTS, "utf8")));

/** The versions (dates) of the terms and the privacy policy that a sign-up on `product`'s site accepts and the auth
 * service records (app.terms_acceptance); the pages print them, so what was accepted is what was shown. A product whose
 * terms the owner has not approved has only a marked draft, for localhost: a public server refuses to start without the
 * approved version (ADR 0008 § 9; the auth service's config.mjs refuses the same). */
export function versions(product: ProductId, baseUrl: string): { terms: string; privacy: string } {
  const { terms, termsDraft, privacy } = VERSIONS[product];
  if (terms) return { terms, privacy };
  if (termsDraft && isLocal(baseUrl)) return { terms: termsDraft, privacy };
  throw new ConfigError(`przetargi: ${product} has no approved terms (no "terms" version in auth/src/products.json), so it runs only ` +
    "on localhost: nobody may sign up on a public host before the owner approves them (ADR 0008 § 9)");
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

/** `/privacy` (ADR 0001 § 9) with the controller, the contact and its version. */
export function privacyPage(version: string): string {
  return fill(read("privacy.html"), { ...controller(), privacy_version: version });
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

/** `/terms` of the grants site: the terms are not approved yet, so only the draft's notice exists (localhost). An approved
 * version without the page that holds it stops the start. */
export function grantsTermsPage(version: string): string {
  if (version !== VERSIONS.grants.termsDraft) throw new ConfigError(`przetargi: the grants terms of ${version} have no page yet`);
  return placeholderPage("dotacje", "regulamin", `<p>Regulamin nie jest jeszcze zatwierdzony. Wersja robocza: ${_.escape(version)}.</p>`);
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
