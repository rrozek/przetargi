// Settings of the hosted service, only from the environment (.env, read by compose or `node --env-file=.env`).
// No key of `settings` has a default, so a missing one stops the start instead of reaching a wrong host (ADR 0001
// § 2.1, R2). The document extraction's model and budget (ADR 0002) have defaults and are read only here.

import type { ProductId } from "./store.ts";

export class ConfigError extends Error {}

const KEYS = [
  "PRODUCT", // the one product this server serves: tenders or grants (ADR 0008)
  "BASE_URL", // public origin, as browsers and MCP clients see it
  "MCP_RESOURCE_URL", // the MCP endpoint: the audience of every access token
  "AUTH_INTERNAL_URL", // the auth service's internal listener: JWKS, get-session, account deletion
  "AUTH_INTERNAL_TOKEN", // the shared secret every call to that listener carries (auth/src/server.mjs)
  "ALLOWED_CLIENT_HOSTS", // the MCP clients' hosts (comma-separated): CIMD in the auth service, Origin in the app
] as const;
const URLS = new Set(["BASE_URL", "MCP_RESOURCE_URL", "AUTH_INTERNAL_URL"]); // no trailing slash, as auth/src/config.mjs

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

/** OTHER_BASE_URL, null when unset: the panels link to it, so a path or a typo stops the start instead of leading nowhere. */
function otherSite(): string | null {
  const raw = process.env.OTHER_BASE_URL?.replace(/\/+$/, "");
  if (!raw) return null;
  const u = URL.parse(raw);
  if (!u || !/^https?:$/.test(u.protocol) || u.href !== `${u.origin}/`) {
    throw new ConfigError(`przetargi: OTHER_BASE_URL must be the other site's http(s) origin without a path, got '${raw}' (see .env.example)`);
  }
  return u.origin;
}

export type Settings = {
  PRODUCT: ProductId;
  BASE_URL: string;
  MCP_RESOURCE_URL: string;
  AUTH_INTERNAL_URL: string;
  AUTH_INTERNAL_TOKEN: string;
  ALLOWED_CLIENT_HOSTS: string[];
  AUTH_ISSUER: string;
  OTHER_BASE_URL: string | null; // optional: the other site's origin, for the link between the panels (ADR 0008 § 4)
};

let cached: Settings | undefined;

export function settings(): Settings {
  if (cached) return cached;
  const missing = KEYS.filter((k) => !process.env[k]);
  if (missing.length) throw new ConfigError(`przetargi: missing environment: ${missing.join(", ")} (see .env.example)`);
  const product = process.env.PRODUCT;
  if (product !== "tenders" && product !== "grants") {
    throw new ConfigError(`przetargi: PRODUCT must be tenders or grants, got '${product}' (see .env.example)`);
  }
  const s = Object.fromEntries(
    KEYS.map((k) => [k, URLS.has(k) ? process.env[k]!.replace(/\/+$/, "") : process.env[k]!]),
  ) as Record<(typeof KEYS)[number], string>;
  cached = {
    ...s,
    PRODUCT: product,
    ALLOWED_CLIENT_HOSTS: s.ALLOWED_CLIENT_HOSTS.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean),
    AUTH_ISSUER: s.BASE_URL + "/api/auth", // Better Auth's issuer = its baseURL + basePath
    OTHER_BASE_URL: otherSite(),
  };
  return cached;
}

/** Tests only: forget the cached settings after changing the environment. */
export function resetSettings(): void {
  cached = undefined;
}
