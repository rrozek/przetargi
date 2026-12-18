// The adapter interface (ADR 0002 § Adapter interface), apart from index.ts so that an adapter, match.ts and http.ts
// import it without a cycle through the adapter list. Adapters only call `http.get` and build URLs from `t.url`'s
// origin or a host they read: no URL literal (architecture rule R2).
import { z } from "zod";

// auto: the daily job downloads; on_demand: only at a user's request for one tender (fetch_documents), past a
// robots.txt Disallow; list: file names and the tender link only, never a download; link: no request at all to the
// platform's domains (no robots.txt, no listing, no download, also when asked), the BZP notice's link only, its
// `find` never called and its domains outside what Http may reach (ADR 0002 D11)
export const MODES = ["auto", "on_demand", "list", "link"] as const;
export type Mode = (typeof MODES)[number];
export const REASONS = z.enum(["bad_url", "login", "captcha", "robots", "not_found", "no_documents"]);
export type Reason = z.infer<typeof REASONS>;

export interface Tender {
  tenderId: string; // 'ocds-148610-…'
  bzpNumber: string; // '2026/BZP 00574524'
  url: string; // normalise(platform_url): an absolute https URL on one of the adapter's DOMAINS
  title: string;
  publishedAt: Temporal.Instant;
  deadline: Temporal.Instant | null; // the tender's current one (I1)
}

export interface Doc {
  name: string; // as the platform's listing shows it (never from Content-Disposition); untrusted
  url: string; // absolute https URL on one of the adapter's DOMAINS
}

/** The tender's documents cannot be read on its platform, for one of REASONS (final for that tender). */
export class Unsupported extends Error {
  override name = "Unsupported";
  readonly reason: Reason;
  readonly detail: string;

  constructor(reason: Reason, detail = "") {
    super(detail ? `${reason}: ${detail}` : reason);
    this.reason = REASONS.parse(reason);
    this.detail = detail;
  }
}

/** The tender's public page and its documents: non-empty, in platform order, de-duplicated by url. */
export class Found {
  readonly pageUrl: string;
  readonly docs: readonly Doc[];

  constructor(pageUrl: string, docs: readonly Doc[]) {
    if (docs.length === 0) throw new Unsupported("no_documents", pageUrl);
    if (new Set(docs.map((d) => d.url)).size !== docs.length) throw new Error(`duplicate document urls on ${pageUrl}`);
    this.pageUrl = pageUrl;
    this.docs = docs;
  }
}

export type Params = Record<string, string | number>;

/** A platform's final answer: what `Http.get` returns and what an adapter reads. */
export interface Page {
  status: number;
  url: string; // the final URL, after redirects
  headers: Headers;
  body: Buffer;
  text: string;
  json(): unknown;
}

/** What an adapter may do on the network: GET a page (http.ts `Http`, or a test's fake). */
export interface Getter {
  get(url: string, params?: Params): Promise<Page>;
}

export interface Adapter {
  DOMAINS: readonly string[]; // registrable domains; the first is its politeness key
  MODE: Mode;
  /** `now`: the clock the search needs (platformazakupowa reads ended proceedings only for a past deadline). */
  find(t: Tender, http: Getter, now: Temporal.Instant): Promise<Found>;
}

/** The domain of `domains` that `host` is or is a subdomain of. */
export function hostIn(host: string, domains: readonly string[]): string | null {
  return domains.find((d) => host === d || host.endsWith("." + d)) ?? null;
}

/** An https URL on `host` (a host the caller read from the tender's URL or a page, never a literal: R2). */
export function https(host: string, path = "/", search = ""): string {
  const u = new URL("https:" + host);
  u.pathname = path;
  u.search = search;
  return u.href;
}
