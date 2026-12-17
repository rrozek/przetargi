// Pages the app server serves as they are, apart from the values only the deployment knows: the landing, /privacy,
// the invite e-mail, the copy-button script, the fonts, and the card list the MCP host shows (ADR 0004 § 3.9).
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import _ from "lodash";
import { ConfigError } from "./config.ts";
import { WEB } from "./paths.ts";

export const PRIVACY_KEYS = { controller: "PRZETARGI_CONTROLLER", contact: "PRZETARGI_CONTACT" } as const;

const read = (name: string) => readFileSync(WEB + name, "utf8");

/** A page's `$name` / `${name}` placeholders (Python's string.Template, which the templates were written for) filled
 * from `values`; a placeholder without a value throws. */
function fill(page: string, values: Record<string, string>): string {
  return _.template(page, { interpolate: /\$\{?([a-z_]+)\}?/g, escape: /($^)/, evaluate: /($^)/ })(values);
}

/** `/privacy` (ADR 0001 § 9) with the controller and the contact from the environment: the names never enter the
 * public repo. Without them it throws, and the server does not start. */
export function privacyPage(): string {
  const missing = Object.values(PRIVACY_KEYS).filter((k) => !process.env[k]);
  if (missing.length) throw new ConfigError(`przetargi: missing environment: ${missing.join(", ")} (see .env.example)`);
  return fill(read("privacy.html"), _.mapValues(PRIVACY_KEYS, (k) => _.escape(process.env[k])));
}

/** `/`: what the service is and how to connect an agent to `mcpUrl` (the deployment's MCP_RESOURCE_URL). */
export function landingPage(mcpUrl: string): string {
  return fill(read("landing.html"), { mcp_url: _.escape(mcpUrl) });
}

export const INVITE_SUBJECT = "Zaproszenie do przetargi";

/** The invite e-mail (`deploy/invite.sh`) as the `--content` of `aws sesv2 send-email`: the plain text and the HTML
 * part from `invite-mail.txt` and `.html`. Only the HTML part is escaped; every placeholder must be filled. */
export function inviteMail(code: string, email: string, baseUrl: string, mcpUrl: string, contact: string) {
  const values = { code, email, base_url: baseUrl.replace(/\/+$/, ""), mcp_url: mcpUrl, contact };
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

const require = createRequire(import.meta.url);

/** The card list (`ui://przetargi/karty`): one self-contained page, its App bridge the ext-apps package's prebuilt
 * bundle inlined into the page's module script (the bundle names `App` under a minified local name, read from its
 * export clause). */
export function cardsApp(): string {
  const bundle = readFileSync(require.resolve("@modelcontextprotocol/ext-apps/app-with-deps"), "utf8");
  const local = /export\s*\{[^}]*?\b([\w$]+) as App\b/.exec(bundle)?.[1];
  if (!local || bundle.includes("</script")) throw new Error("ext-apps bundle: no App export, or it cannot be inlined");
  return read("karty.html").replace("/*APP_BRIDGE*/", () => `${bundle}\nconst App = ${local};`);
}
