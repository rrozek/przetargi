// Pages the app server serves as they are, apart from the values only the deployment knows: the landing, /privacy,
// /regulamin,
// the invite e-mail, the copy-button script, the fonts, and the card list the MCP host shows (ADR 0004 § 3.9).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import _ from "lodash";
import { ConfigError } from "./config.ts";
import { z } from "zod";
import { CARDS_VIEW, TERMS_VERSIONS, WEB } from "./paths.ts";

export const PRIVACY_KEYS = { controller: "PRZETARGI_CONTROLLER", contact: "PRZETARGI_CONTACT" } as const;

const read = (name: string) => readFileSync(WEB + name, "utf8");

/** A page's `$name` / `${name}` placeholders (Python's string.Template, which the templates were written for) filled
 * from `values`; a placeholder without a value throws. */
function fill(page: string, values: Record<string, string>): string {
  return _.template(page, { interpolate: /\$\{?([a-z_]+)\}?/g, escape: /($^)/, evaluate: /($^)/ })(values);
}

/** The versions (dates) of the terms and the privacy policy that a sign-up accepts and the auth service records
 * (app.terms_acceptance); the pages print them, so what was accepted is what was shown. */
export const TERMS = z.object({ terms: z.iso.date(), privacy: z.iso.date() }).parse(JSON.parse(readFileSync(TERMS_VERSIONS, "utf8")));

/** The controller and the contact from the environment: the names never enter the public repo. Without them it
 * throws, and the server does not start. */
function controller(): Record<keyof typeof PRIVACY_KEYS, string> {
  const missing = Object.values(PRIVACY_KEYS).filter((k) => !process.env[k]);
  if (missing.length) throw new ConfigError(`przetargi: missing environment: ${missing.join(", ")} (see .env.example)`);
  return _.mapValues(PRIVACY_KEYS, (k) => _.escape(process.env[k]));
}

/** `/privacy` (ADR 0001 § 9) with the controller, the contact and its version. */
export function privacyPage(): string {
  return fill(read("privacy.html"), { ...controller(), privacy_version: TERMS.privacy });
}

/** `/regulamin` (ADR 0004 § 3.5): the terms, with the service provider (the controller), the contact and its version. */
export function termsPage(): string {
  return fill(read("regulamin.html"), { ...controller(), terms_version: TERMS.terms });
}

/** `/`: what the service is and how to connect an agent to `mcpUrl` (the deployment's MCP_RESOURCE_URL). */
export function landingPage(mcpUrl: string): string {
  return fill(read("landing.html"), { mcp_url: _.escape(mcpUrl) });
}

export const INVITE_SUBJECT = "Zaproszenie do przetargi";

/** Who the invite e-mail says invites the person when `PRZETARGI_INVITER` is not set. */
export const DEFAULT_INVITER = "Właściciel serwisu przetargi";

/** The sign-up link of an invite: the auth service's /sign-up fills and checks the code from it. */
export const signUpUrl = (baseUrl: string, code: string) => `${baseUrl.replace(/\/+$/, "")}/sign-up?code=${encodeURIComponent(code)}`;

/** The invite e-mail (`deploy/invite.sh`) as the `--content` of `aws sesv2 send-email`: the plain text and the HTML
 * part from `invite-mail.txt` and `.html`, whose button opens /sign-up with the code filled in. It names no address:
 * the code works under any e-mail. Only the HTML part is escaped; every placeholder must be filled. The connector's
 * address is not in it (`mcpUrl` is ignored): the panel's start guide gives it, next to where to paste it. */
export function inviteMail(code: string, o: { baseUrl: string; mcpUrl?: string; contact: string; inviter?: string }) {
  const values = { code, signup_url: signUpUrl(o.baseUrl, code), base_url: o.baseUrl.replace(/\/+$/, ""),
    contact: o.contact, inviter: o.inviter?.trim() || DEFAULT_INVITER };
  const part = (name: string, esc: (s: string) => string) => ({
    Data: fill(read(`invite-mail.${name}`), _.mapValues(values, esc)),
    Charset: "UTF-8",
  });
  return {
    Simple: {
      Subject: { Data: INVITE_SUBJECT, Charset: "UTF-8" },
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
