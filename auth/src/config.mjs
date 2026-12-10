// Every value comes from the environment and none has a default (ADR 0001 § 2.1): a missing key stops the start.
const KEYS = ["BASE_URL", "MCP_RESOURCE_URL", "BETTER_AUTH_SECRET", "AUTH_DATABASE_URL", "AUTH_INTERNAL_TOKEN",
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
// the same strip as src/przetargi/config.py, so `…/mcp/` in .env cannot make the token audience differ (review L4)
for (const k of ["BASE_URL", "MCP_RESOURCE_URL"]) env[k] = env[k].replace(/\/+$/, "");

export const config = {
  ...env,
  // client_id hosts whose metadata document is fetched (CIMD); comma-separated, e.g. claude.ai (review M2)
  ALLOWED_CLIENT_HOSTS: env.ALLOWED_CLIENT_HOSTS.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean),
};
