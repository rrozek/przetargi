// The platform network boundary (ADR 0002): it only reads. GET, or a POST to a search address named in the constructor
// (ADR 0007 § 3: some public lists answer only to a form); no credentials, one anonymous cookie jar per run.
// Every request and redirect hop is https on a host under `domains` (R7); robots.txt is read per host before the first
// request to it and a disallowed URL is never requested (D11); one request at a time, at least GAP_S (or the host's
// Crawl-delay) between request starts per politeness domain (D8); 429/5xx/timeouts retried with backoff, every other
// status returned to the adapter; a wait past the run's deadline, or a Retry-After over RETRY_AFTER_CAP_S, raises
// Deferred instead of waiting. The only module that calls the global `fetch` (lint), always with `redirect: "manual"`.
import fs from "node:fs/promises";
import timers from "node:timers/promises";
import { parse as parseContentType } from "content-type";
import robotsParser from "robots-parser";
import { CookieJar } from "tough-cookie";
import { backoff } from "../fetch.ts";
import { hostIn, Unsupported, type Getter, type Page, type Params } from "./core.ts";
import { all, dom } from "./html.ts";

export const GAP_S = 2.0;
export const ATTEMPTS = 4;
export const RETRY_AFTER_CAP_S = 120;
export const TIMEOUT_S = 60;
export const MAX_PAGE = 8 * 2 ** 20; // bytes of a listing page or JSON answer
export const MAX_FILE = 200 * 2 ** 20; // bytes of one downloaded document
export const MAX_HOPS = 5;
const uaFor = (purpose: string) => `przetargi/0.1 (${purpose}; ${process.env.BASE_URL ?? "bez adresu"})`;
export const UA = uaFor("dokumenty publicznych przetargow");
const LOGIN_PATH = /\/(login|logowanie|signin|sign-in)\b/i;
const CAPTCHA = ["h-captcha", "cf-turnstile", "cf-challenge"];
const REDIRECT = new Set([301, 302, 303, 307, 308]);
const DROPPED = ["content-encoding", "content-length", "transfer-encoding"]; // fetch decoded the body already

/** Retries exhausted (429, 5xx, timeout, connection): try the tender again on a later run. */
export class Transient extends Error {
  override name = "Transient";
}
/** The run's deadline would pass before the domain's next request slot, or the platform asked for a wait over
 * RETRY_AFTER_CAP_S: the tender waits for a later run. */
export class Deferred extends Error {
  override name = "Deferred";
}
/** robots.txt disallows the URL for our user agent: nothing was sent. */
export class Disallowed extends Error {
  override name = "Disallowed";
}
/** A page or document over its byte limit: the rest is not read. */
export class TooLarge extends Error {
  override name = "TooLarge";
}
/** A URL or redirect hop outside the allowed domains, or not https (R7). */
export class OffDomain extends Error {
  override name = "OffDomain";
}

/** A final answer, its body read and already decoded. */
export class Answer implements Page {
  readonly status: number;
  readonly url: string;
  readonly headers: Headers;
  readonly body: Buffer;

  constructor(status: number, url: string, headers: ConstructorParameters<typeof Headers>[0] = {}, body: Buffer | string = Buffer.alloc(0)) {
    this.status = status;
    this.url = url;
    this.headers = new Headers(headers);
    this.body = Buffer.from(body);
  }

  /** The body decoded by the Content-Type charset, else UTF-8 (invalid bytes replaced). */
  get text(): string {
    let charset = "utf-8";
    try {
      charset = parseContentType(this.headers.get("content-type") ?? "").parameters.charset ?? charset;
    } catch {
      // no or a malformed Content-Type: UTF-8
    }
    try {
      return new TextDecoder(charset).decode(this.body);
    } catch {
      return new TextDecoder().decode(this.body);
    }
  }

  json(): unknown {
    return JSON.parse(this.text);
  }
}

/** fetch's signature: the real one, or a test's scripted answers. */
export type Transport = (url: string, init: RequestInit) => Promise<Response>;

/** The network: the global `fetch`, which only this module calls (lint). A tool that wraps the transport (a recorder,
 * tools/record-platform.ts) wraps this one. */
export const network: Transport = (url, init) => fetch(url, init);

/** Where a 200 download's bytes go; every attempt starts the file again. */
interface Sink {
  reset(): Promise<void>;
  write(b: Uint8Array): Promise<void>;
}

interface Options {
  deadline?: number; // clock() value after which no request starts
  searches?: readonly string[]; // the exact addresses (origin and path) `search` may POST to; none by default
  purpose?: string; // what the User-Agent says we read
  transport?: Transport;
  clock?: () => number; // seconds, monotonic
  sleep?: (s: number) => Promise<unknown>;
}

interface Hop {
  pastRobots?: boolean;
  within?: readonly string[] | null;
}

type Robots = ReturnType<typeof robotsParser>;

/** A fetch failure the transport or the body stream reports (timeout, connection, cut body): retried. */
const isTransportError = (e: unknown) =>
  e instanceof TypeError || (e instanceof DOMException && (e.name === "TimeoutError" || e.name === "AbortError"));

/** A visible reCAPTCHA widget; an invisible one (data-size="invisible") guards a form, not the page. */
function visibleRecaptcha(html: string): boolean {
  if (!html.includes("g-recaptcha")) return false;
  return all(".g-recaptcha", dom(html)).some(
    (el) => !Object.entries(el.attribs).some(([k, v]) => k.includes("invisible") || v.includes("invisible")),
  );
}

export class Http implements Getter {
  readonly domains: readonly string[];
  readonly deadline: number;
  requests = 0;
  private readonly searches: readonly string[];
  private readonly ua: string;
  private readonly transport: Transport;
  private readonly clock: () => number;
  private readonly sleep: (s: number) => Promise<unknown>;
  private readonly jar = new CookieJar();
  private readonly gap = new Map<string, number>(); // domain -> s
  private readonly last = new Map<string, number>(); // domain -> clock at its last request start
  private readonly robots = new Map<string, Robots | null>(); // host -> its rules (null: none)
  private readonly quiet = new Map<string, number>(); // domain -> clock before which it asked for no request

  constructor(domains: readonly string[], opts: Options = {}) {
    this.domains = [...domains];
    this.deadline = opts.deadline ?? Infinity;
    this.searches = opts.searches ?? [];
    this.ua = opts.purpose ? uaFor(opts.purpose) : UA;
    this.transport = opts.transport ?? network;
    this.clock = opts.clock ?? (() => performance.now() / 1000);
    this.sleep = opts.sleep ?? ((s) => timers.setTimeout(s * 1000));
  }

  /** The final answer after redirects (body read, ≤ MAX_PAGE). Throws Unsupported on a login or CAPTCHA wall. */
  async get(url: string, params?: Params): Promise<Answer> {
    const r = await this.follow(withParams(url, params), null, MAX_PAGE);
    if (r.status === 401 || r.headers.has("www-authenticate") || LOGIN_PATH.test(new URL(r.url).pathname)) {
      throw new Unsupported("login", r.url);
    }
    if ((r.headers.get("content-type") ?? "").includes("html")) {
      const raw = r.body.toString("latin1");
      if (CAPTCHA.some((m) => raw.includes(m)) || visibleRecaptcha(r.text)) throw new Unsupported("captcha", r.url);
    }
    return r;
  }

  /** The answer of a public list that takes its query as a form (a read: the form holds filters and a page number, never a
   * person's data). Only to an address in `searches`; any other, also by its query, throws before a request. A redirect
   * is refused: a form is never sent on to another address. */
  async search(url: string, form: URLSearchParams | FormData): Promise<Answer> {
    const u = new URL(url);
    if (!this.searches.includes(u.origin + u.pathname)) throw new OffDomain(`${url}: not a declared search address`);
    await this.allowed(url);
    const r = await this.send(url, null, MAX_PAGE, form);
    if (redirect(r) !== null) throw new OffDomain(`${url}: a search answered with a redirect`);
    return r;
  }

  /** Stream the document to `dest` (written .tmp, renamed when complete); bytes written. A non-200 throws.
   * `pastRobots`: a user's request for an `on_demand` platform's files (ADR 0002 D11): a Disallow does not stop it,
   * the host's robots.txt still sets the gap. `within`: the tender's adapter's DOMAINS; a hop outside them (a redirect
   * or link to another platform, maybe a `list` one) throws OffDomain. */
  async download(url: string, dest: string, hop: Hop = {}): Promise<number> {
    const tmp = dest + ".tmp";
    const fh = await fs.open(tmp, "w");
    let pos = 0;
    const sink: Sink = {
      reset: async () => {
        await fh.truncate(0);
        pos = 0;
      },
      write: async (b) => {
        await fh.write(b, 0, b.length, pos);
        pos += b.length;
      },
    };
    try {
      let r: Answer;
      try {
        r = await this.follow(url, sink, MAX_FILE, hop);
      } finally {
        await fh.close();
      }
      if (r.status !== 200) throw new Unsupported("not_found", `HTTP ${r.status} for ${url}`); // 5xx left as Transient
      await fs.rename(tmp, dest);
      return (await fs.stat(dest)).size;
    } finally {
      await fs.rm(tmp, { force: true });
    }
  }

  /** Seconds between requests to `url`'s politeness domain, after reading its host's robots.txt (once per host). */
  async gapOf(url: string): Promise<number> {
    try {
      await this.allowed(url);
    } catch (e) {
      if (!(e instanceof Disallowed)) throw e;
    }
    return this.gap.get(this.domain(url)) ?? GAP_S;
  }

  private domain(url: string): string {
    const u = URL.parse(url);
    const d = u && hostIn(u.hostname, this.domains);
    if (!u || u.protocol !== "https:" || d === null) throw new OffDomain(url);
    return d;
  }

  private async allowed(url: string): Promise<void> {
    const d = this.domain(url);
    const host = new URL(url).hostname;
    if (!this.robots.has(host)) {
      const r = await this.robotsTxt(url); // a 5xx after the retries is Transient there: nothing is crawled
      // 4xx: no rules (RFC 9309 2.3.1.3); the rules found behind a redirect apply to the host asked
      const rules = r.status === 200 ? robotsParser(new URL("/robots.txt", url).href, r.text) : null;
      this.gap.set(d, Math.max(this.gap.get(d) ?? GAP_S, rules?.getCrawlDelay(this.ua) ?? 0));
      this.robots.set(host, rules);
    }
    if (this.robots.get(host)?.isDisallowed(url, this.ua)) throw new Disallowed(url);
  }

  /** The host's robots.txt, redirects followed (RFC 9309 2.3.1.2), every hop https on our domains (R7). A redirect
   * left unresolved is Transient. */
  private async robotsTxt(of: string): Promise<Answer> {
    let url = new URL("/robots.txt", of).href;
    for (let i = 0; i <= MAX_HOPS; i++) {
      this.domain(url);
      const r = await this.send(url, null, MAX_PAGE);
      const next = redirect(r);
      if (next === null) return r;
      url = next;
    }
    throw new Transient(`robots.txt of ${new URL(of).hostname}: more than ${MAX_HOPS} redirects`);
  }

  private async follow(url: string, sink: Sink | null, cap: number, hop: Hop = {}): Promise<Answer> {
    for (let i = 0; i <= MAX_HOPS; i++) {
      this.domain(url);
      if (hop.within && hostIn(new URL(url).hostname, hop.within) === null) {
        throw new OffDomain(`${url}: outside the tender's platform`);
      }
      if (hop.pastRobots) await this.gapOf(url);
      else await this.allowed(url);
      const r = await this.send(url, sink, cap);
      const next = redirect(r);
      if (next === null) return r;
      url = next;
    }
    throw new Transient(`more than ${MAX_HOPS} redirects from ${url}`);
  }

  private async send(url: string, sink: Sink | null, cap: number, form?: URLSearchParams | FormData): Promise<Answer> {
    const d = this.domain(url);
    for (let attempt = 0; ; attempt++) {
      if ((this.quiet.get(d) ?? -Infinity) > this.clock()) {
        throw new Deferred(`${d}: quiet until its Retry-After`); // no sleep: the run goes on with other platforms
      }
      const wait = Math.max(0, (this.last.get(d) ?? -Infinity) + (this.gap.get(d) ?? GAP_S) - this.clock());
      if (this.clock() + wait > this.deadline) throw new Deferred(d);
      await this.sleep(wait);
      this.last.set(d, this.clock());
      this.requests++;
      await sink?.reset();
      let retryAfter = "";
      let code: number | string;
      try {
        const r = await this.one(url, sink, cap, form);
        if (r.status !== 429 && r.status < 500) return r;
        retryAfter = r.headers.get("retry-after") ?? "";
        code = r.status;
      } catch (e) {
        if (!isTransportError(e)) throw e;
        code = (e as Error).name;
      }
      const ra = /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter.trim()) : null;
      if (ra !== null && ra > RETRY_AFTER_CAP_S) {
        this.quiet.set(d, this.clock() + ra); // the server's hint is kept: no request to it before then
        throw new Deferred(`${d}: Retry-After ${ra} s`);
      }
      if (attempt === ATTEMPTS - 1) throw new Transient(`${code} for ${url} after ${ATTEMPTS} attempts`);
      this.last.set(d, this.clock() + backoff(attempt, ra === null ? "" : String(ra), GAP_S, RETRY_AFTER_CAP_S));
    }
  }

  private async one(url: string, sink: Sink | null, cap: number, form?: URLSearchParams | FormData): Promise<Answer> {
    const headers: Record<string, string> = { "user-agent": this.ua };
    const cookie = await this.jar.getCookieString(url);
    if (cookie) headers.cookie = cookie;
    const r = await this.transport(url, {
      method: form ? "POST" : "GET",
      body: form,
      redirect: "manual",
      headers,
      signal: AbortSignal.timeout(TIMEOUT_S * 1000),
    });
    for (const c of r.headers.getSetCookie()) await this.jar.setCookie(c, url, { ignoreError: true });
    if (r.status !== 200) cap = Math.min(cap, MAX_PAGE); // an error body is read as a page, never at a file's size
    const chunks: Buffer[] = [];
    let n = 0;
    if (r.body) {
      for await (const b of r.body) {
        n += b.length;
        if (n > cap) throw new TooLarge(`over ${cap} bytes: ${url}`); // leaving the loop cancels the stream
        if (sink && r.status === 200) await sink.write(b);
        else chunks.push(Buffer.from(b));
      }
    }
    const kept = new Headers(r.headers);
    for (const h of DROPPED) kept.delete(h);
    return new Answer(r.status, url, kept, Buffer.concat(chunks));
  }
}

/** `url` with `params` added to its query (form encoding, as the platforms' own forms send it). */
export function withParams(url: string, params?: Params): string {
  if (!params) return url;
  const u = new URL(url);
  for (const [k, v] of Object.entries(params)) u.searchParams.append(k, String(v));
  return u.href;
}

/** The next hop of a redirect answer, else null. */
function redirect(r: Answer): string | null {
  const location = r.headers.get("location");
  return REDIRECT.has(r.status) && location !== null ? new URL(location, r.url).href : null;
}
