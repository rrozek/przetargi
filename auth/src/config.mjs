import PRODUCTS from "./products.json" with { type: "json" };

// Every value comes from the environment and none has a default (ADR 0001 § 2.1): a missing key stops the start.
const KEYS = ["PRODUCT", "BASE_URL", "MCP_RESOURCE_URL", "BETTER_AUTH_SECRET", "AUTH_DATABASE_URL", "AUTH_INTERNAL_TOKEN",
  "ALLOWED_CLIENT_HOSTS"];
// .env.example's placeholders contain "change-me"; a copied .env must not start with a public secret (review M3)
const SECRETS = ["BETTER_AUTH_SECRET", "AUTH_INTERNAL_TOKEN"];

const missing = KEYS.filter((k) => !process.env[k]);
const weak = SECRETS.filter((k) => process.env[k] && (process.env[k].length < 32 || /change-me/i.test(process.env[k])));
if (missing.length || weak.length) {
  if (missing.length) console.error(`auth: missing environment: ${missing.join(", ")}`);
  if (weak.length) console.error(`auth: placeholder or shorter than 32 characters: ${weak.join(", ")} (openssl rand -hex 32)`);
  process.exit(2);
}

const env = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
// the same strip as src/config.ts, so `…/mcp/` in .env cannot make the token audience differ (review L4)
for (const k of ["BASE_URL", "MCP_RESOURCE_URL"]) env[k] = env[k].replace(/\/+$/, "");

// The one product this service opens accounts for (ADR 0008): its words and document versions are products.json's
if (!Object.hasOwn(PRODUCTS, env.PRODUCT)) {
  console.error(`auth: PRODUCT must be ${Object.keys(PRODUCTS).join(" or ")}, got '${env.PRODUCT}'`);
  process.exit(2);
}
const SITE = PRODUCTS[env.PRODUCT];
// A sign-up records the accepted terms, so without approved ones nobody signs up on a public host (ADR 0008 § 9); on
// localhost the marked draft stands in. The app refuses the same (src/web.ts, versions)
const local = ["localhost", "127.0.0.1"].includes(new URL(env.BASE_URL).hostname);
if (!SITE.terms && !(local && SITE.termsDraft)) {
  console.error(`auth: ${env.PRODUCT} has no approved terms (no "terms" version in auth/src/products.json), so it runs only on ` +
    "localhost: nobody may sign up on a public host before the owner approves them (ADR 0008 § 9)");
  process.exit(2);
}
const [OTHER] = Object.keys(PRODUCTS).filter((p) => p !== env.PRODUCT);

// Google sign-in (ADR 0004 § 3.2) is on only when both keys are set; this is the one place that decides it, and the
// pages show the Google button from the same value. One key without the other is a mistake, not "off"
const google = [process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET];
if (google.filter(Boolean).length === 1) {
  console.error("auth: set both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, or neither (Google sign-in off)");
  process.exit(2);
}

export const config = {
  ...env,
  SITE, // this product's entry of products.json
  // the versions of /terms and /privacy a sign-up or /join accepts here (the documents' dates; the app prints the same)
  TERMS: { terms: SITE.terms ?? SITE.termsDraft, privacy: SITE.privacy },
  OTHER: { product: OTHER, ...PRODUCTS[OTHER] }, // the other site, whose accounts are the same accounts
  GOOGLE: google[0] ? { clientId: google[0], clientSecret: google[1] } : null,
  // cookies the service sets itself (the invite carried through Google sign-up) are Secure behind https
  SECURE_COOKIES: env.BASE_URL.startsWith("https://"),
  // client_id hosts whose metadata document is fetched (CIMD); comma-separated, e.g. claude.ai (review M2)
  ALLOWED_CLIENT_HOSTS: env.ALLOWED_CLIENT_HOSTS.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean),
};
