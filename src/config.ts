// Settings of the hosted service, only from the environment (.env, read by compose or `node --env-file=.env`).
// No key of `settings` has a default, so a missing one stops the start instead of reaching a wrong host (ADR 0001
// § 2.1, R2). The document extraction's model and budget (ADR 0002) have defaults and are read only here.

import { z } from "zod";
import { PRODUCTS } from "./products.ts";

export class ConfigError extends Error {}

const KEYS = [
  "PRODUCT", // the one product this server serves: tenders or grants (ADR 0008)
  "BASE_URL", // public origin, as browsers and MCP clients see it
  "MCP_RESOURCE_URL", // the MCP endpoint: the audience of every access token
  "AUTH_INTERNAL_URL", // the auth service's internal listener: JWKS, get-session, account deletion
  "AUTH_INTERNAL_TOKEN", // the shared secret every call to that listener carries (auth/src/server.mjs)
  "ALLOWED_CLIENT_HOSTS", // the MCP clients' hosts (comma-separated): CIMD in the auth service, Origin in the app
] as const;

export const EXTRACT_MODEL = "claude-haiku-5-5"; // owner decision (ADR 0002 § 8.4)
export const EXTRACT_BUDGET_USD = 50; // owner decision 2026-12-10: the monthly extraction budget

/** The model `docs-extract` pays for and the brief serves. */
export function extractModel(): string {
  return process.env.PRZETARGI_EXTRACT_MODEL || EXTRACT_MODEL;
}

/** This month's extraction budget in USD; a value that is not a number ≥ 0 stops the command with its name. */
export function extractBudgetUsd(): number {
  const raw = process.env.PRZETARGI_EXTRACT_BUDGET_USD ?? "";
  if (!raw.trim()) return EXTRACT_BUDGET_USD;
  const usd = Number(raw);
  if (!(usd >= 0)) {
    throw new ConfigError(`przetargi: PRZETARGI_EXTRACT_BUDGET_USD must be a number of USD ≥ 0, got '${raw}'`);
  }
  return usd;
}

/** The grant sources this host does not read (GRANTS_SOURCES_OFF, comma-separated ids), e.g. one whose site refuses its address. */
export function grantSourcesOff(): string[] {
  return (process.env.GRANTS_SOURCES_OFF ?? "").split(",").map((id) => id.trim()).filter(Boolean);
}

const noSlash = z.string().transform((v) => v.replace(/\/+$/, ""));
/** The environment the server reads (ADR 0001 § 2.1): every KEY set, PRODUCT one of products.json's, OTHER_BASE_URL (the
 * panels link to it) the other site's http(s) origin or nothing, so a path or a typo stops the start. */
const ENV = z.object({
  PRODUCT: z.enum(PRODUCTS, { error: (i) => `PRODUCT must be ${PRODUCTS.join(" or ")}, got '${String(i.input)}'` }),
  BASE_URL: noSlash,
  MCP_RESOURCE_URL: noSlash,
  AUTH_INTERNAL_URL: noSlash,
  AUTH_INTERNAL_TOKEN: z.string(),
  ALLOWED_CLIENT_HOSTS: z.string().transform((v) => v.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean)),
  OTHER_BASE_URL: noSlash.optional().transform((v) => v || null).refine((v) => v === null || isOrigin(v), {
    error: (i) => `OTHER_BASE_URL must be the other site's http(s) origin without a path, got '${String(i.input)}'`,
  }).transform((v) => v && URL.parse(v)!.origin), // as the browser writes it: lower case, no default port
});
function isOrigin(raw: string): boolean {
  const u = URL.parse(raw);
  return Boolean(u && /^https?:$/.test(u.protocol) && u.href === `${u.origin}/`);
}

export type Settings = z.infer<typeof ENV> & { AUTH_ISSUER: string };

let cached: Settings | undefined;

export function settings(): Settings {
  if (cached) return cached;
  const missing = KEYS.filter((k) => !process.env[k]);
  if (missing.length) throw new ConfigError(`przetargi: missing environment: ${missing.join(", ")} (see .env.example)`);
  const parsed = ENV.safeParse(process.env);
  if (!parsed.success) throw new ConfigError(`przetargi: ${parsed.error.issues.map((i) => i.message).join("; ")} (see .env.example)`);
  cached = { ...parsed.data, AUTH_ISSUER: parsed.data.BASE_URL + "/api/auth" }; // Better Auth's issuer = its baseURL + basePath
  return cached;
}

/** Tests only: forget the cached settings after changing the environment. */
export function resetSettings(): void {
  cached = undefined;
}
