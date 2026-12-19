// Tender documents (ADR 0002): which tenders get them (`matches`, D1), fetching them through the platform adapters
// (`fetch`), paying for their extraction once (`extract`, D10 and the budget), and what the brief shows (`forTender`).
// The only writer of schema `doc`; the files live under ROOT/<tender_id>/<set_sha>/ (in/ until converted, then
// pages.jsonl.gz and files.json from convert.ts).
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import _ from "lodash";
import * as bk from "./bk.ts";
import * as cards from "./cards.ts";
import * as config from "./config.ts";
import * as db from "./db.ts";
import type * as extractModule from "./extract.ts";
import { ROOT as REPO } from "./paths.ts";
import { adapterFor, ADAPTERS, DOMAINS, type Adapter, type Doc, type Found, normalise, type Tender, Unsupported } from "./platforms/index.ts";
import { Deferred, Disallowed, GAP_S, Http, OffDomain, TooLarge, Transient } from "./platforms/http.ts";
import * as store from "./store.ts";

export const ROOT = path.join(REPO, "data/docs"); // repo-anchored, like fetch.ROOT
// the daily unit's steps share its 6 h (deploy/przetargi-daily.service): docs-fetch 2 h, convert 1.5 h, extract 1 h
export const RUN_S = 2 * 3600; // one docs-fetch run; what does not fit is deferred to the next run
export const EXTRACT_S = 3600; // one docs-extract run; a tender not started by then waits for the next run
export const MAX_ATTEMPTS = 3; // runs ending `failed` or `error` for one tender before it stays so
export const FINAL = ["fetched", "listed", "unsupported", "other_platform"]; // never requested again in this stage
export const RETRIED = ["failed", "error"]; // requested again on later runs, up to MAX_ATTEMPTS; `deferred` is no attempt
export const LOCK = 0x646f6373; // advisory lock key of the extract step ("docs")
export const MAX_REQUESTS_DAY = 30; // fetch_documents requests over all users in 24 h: the platforms see a person's pace
export const REQUEST_TTL = Temporal.Duration.from({ hours: 48 }); // a request still deferred after this is dropped
export const REQUESTED_RUN_S = 20 * 60; // one docs-requests turn: inside its unit's TimeoutStartSec (1 h) with convert and extract

/** The extract step ends: nothing more is sent this run. */
export class Stopped extends Error {
  override name = "Stopped";
}

export class BudgetReached extends Stopped {
  override name = "BudgetReached";
}

const clock = () => performance.now() / 1000; // seconds, monotonic

/** The run's progress lines; tests replace `log` (`mock.method(io, "log", …)`). */
export const io = {
  log: (line: string): void => {
    process.stdout.write(line + "\n");
  },
};

/** Counts per outcome, as the CLI prints them. */
export type Stats = Record<string, number>;
const add = (s: Stats, k: string, n = 1) => (s[k] = (s[k] ?? 0) + n);

/** D1: bzp numbers (BK keys included, ADR 0005 § 10) of the tenders on some stored profile's cards (cards.select, the
 * same selection the card set serves), newest first. */
export async function matches(c: db.Conn, now: Temporal.Instant): Promise<string[]> {
  const seen = new Map<string, [string, string]>(); // tender_id -> [published_at, bzp_number]
  for (const [, p] of (await store.effectiveProfiles(c, now)).values()) {
    for (const [, n] of (await cards.select(c, p, now)).selected) {
      if (!seen.has(n.tender_id)) seen.set(n.tender_id, [db.iso(n.published_at)!, n.bzp_number]);
    }
  }
  return _.orderBy([...seen.values()], [0, 1], ["desc", "desc"]).map(([, b]) => b);
}

/** The notice `bzpNumber` as an adapter gets it, with its raw `platform_url`; null when it is not in the index. The
 * deadline is the tender's current one (I1, as cards serves it): the one platforms show; a closed tender (only the
 * owner's --bzp reaches one) keeps its notice's own. */
export async function currentTender(c: db.Queryable, bzpNumber: string, now: Temporal.Instant):
  Promise<[string | null, Tender] | null> {
  const r = await db.one<{ tender_id: string; platform_url: string | null; title: string | null; published_at: string;
    deadline_utc: string | null }>(
    c,
    "SELECT tender_id, platform_url, title, published_at, deadline_utc FROM bzp.notice WHERE bzp_number = $1",
    [bzpNumber],
  );
  if (!r) return null;
  const cns = await cards.openCns(c, now, [r.tender_id]);
  const deadline = cns.length ? cns[0].deadline_utc : r.deadline_utc;
  return [
    r.platform_url,
    {
      tenderId: r.tender_id,
      bzpNumber,
      url: normalise(r.platform_url) ?? "",
      title: (r.title ?? "").split(/\s+/u).filter(Boolean).join(" "),
      publishedAt: cards.instant(r.published_at),
      deadline: deadline ? cards.instant(deadline) : null,
    },
  ];
}

/** The tender of `key` with its raw link and its document source: a BK key's notice and bk.ATTACHMENTS (ADR 0005
 * D-BK11), else the BZP notice and the adapter its link names (null: no adapter); null when it is not in the index. */
async function tenderOf(c: db.Queryable, key: string, now: Temporal.Instant, adapters: readonly Adapter[]):
  Promise<[string | null, Tender, Adapter | null] | null> {
  if (bk.isBk(key)) {
    const t = await bk.tender(c, key);
    return t && [t.url, t, bk.ATTACHMENTS];
  }
  const got = await currentTender(c, key, now);
  return got && [got[0], got[1], adapterFor(got[1].url, adapters)];
}

/** A row of `doc.tender.docs`: a listed document and whether it was downloaded. */
export interface DocRow {
  name: string;
  url: string;
  fetched: boolean;
  error: string | null;
}

interface Save {
  status: string;
  reason?: string | null;
  platform?: string | null;
  found?: Found | null;
  /** A `link` platform's tender: the BZP notice's link, written as its page (no Found: nothing was requested). */
  pageUrl?: string | null;
  docs?: DocRow[] | null;
  setSha?: string | null;
}

/** One row per tender. Only a success writes page_url/docs/set_sha: a later failure keeps them (D3). */
async function save(c: db.Queryable, t: Tender, s: Save, now: Temporal.Instant): Promise<void> {
  const ok = s.status === "fetched" || s.status === "listed";
  await c.query(
    `INSERT INTO doc.tender AS d (tender_id, bzp_number, platform, status, reason, page_url, docs, set_sha, attempts,
                                  checked_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $11)
     ON CONFLICT (tender_id) DO UPDATE SET status = EXCLUDED.status, reason = EXCLUDED.reason,
       platform = COALESCE(EXCLUDED.platform, d.platform), checked_at = EXCLUDED.checked_at,
       attempts = d.attempts + EXCLUDED.attempts,
       page_url = CASE WHEN $10 THEN EXCLUDED.page_url ELSE d.page_url END,
       docs = CASE WHEN $10 THEN EXCLUDED.docs ELSE d.docs END,
       set_sha = CASE WHEN $10 THEN EXCLUDED.set_sha ELSE d.set_sha END`,
    [t.tenderId, t.bzpNumber, s.platform ?? null, s.status, s.reason ?? null, s.pageUrl ?? s.found?.pageUrl ?? null,
      s.docs == null ? null : JSON.stringify(s.docs), s.setSha ?? null, s.status === "deferred" ? 0 : 1, ok, now.toString()],
  );
}

/** A file name from the platform's listing (untrusted) that stays one plain path component. */
export function safe(name: string): string {
  const s = _.trim(name.replaceAll("/", "_").replaceAll("\\", "_").replace(/[^\p{L}\p{N}_.()+ -]/gu, "_"), " .");
  return [...s].slice(0, 120).join("") || "plik";
}

/** Why the downloaded bytes are a platform's message rather than the listed document, else null. */
async function notAFile(file: string, name: string): Promise<string | null> {
  const fh = await fs.open(file, "r");
  let head: Buffer;
  try {
    const buf = Buffer.alloc(512);
    head = buf.subarray(0, (await fh.read(buf, 0, 512, 0)).bytesRead);
  } finally {
    await fh.close();
  }
  const start = head.findIndex((b) => ![0x20, 0x09, 0x0a, 0x0b, 0x0c, 0x0d].includes(b));
  head = start < 0 ? Buffer.alloc(0) : head.subarray(start);
  const ext = name.toLowerCase().split(".").at(-1)!;
  const lower = head.toString("latin1").toLowerCase();
  if ((lower.startsWith("<!doctype html") || lower.startsWith("<html")) && ext !== "htm" && ext !== "html") {
    return "HTML page instead of the file";
  }
  if (head[0] === 0x7b && ext !== "json") {
    return "JSON message instead of the file: " + new TextDecoder().decode(head.subarray(0, 150));
  }
  return null;
}

/** What `fetch` needs of the network: the polite Http, or a test's fake. */
export type DocsHttp = Pick<Http, "gapOf" | "download" | "requests" | "get">;

interface DownloadOptions {
  pastRobots: boolean;
  within: readonly string[];
  place?: (i: number) => string; // the file's prefix in the set; default its index
}

/** Downloads every listed document into a fresh directory of `dir` (a tender's or a grant call's, under `root`); returns
 * [docs rows, set_sha or null]. */
export async function download(http: Pick<Http, "download">, dir: string, docs: readonly Doc[], root: string, o: DownloadOptions):
  Promise<[DocRow[], string | null]> {
  const tmp = path.join(root, dir, `.tmp-${process.pid}`);
  await fs.rm(tmp, { recursive: true, force: true });
  await fs.mkdir(path.join(tmp, "in"), { recursive: true });
  const rows: DocRow[] = [];
  const digests: [string, string][] = [];
  try {
    for (const [i, d] of docs.entries()) {
      const row: DocRow = { name: d.name, url: d.url, fetched: false, error: null };
      const dest = path.join(tmp, "in", `${o.place?.(i) ?? String(i).padStart(2, "0")}-${safe(d.name)}`);
      try {
        await http.download(d.url, dest, o);
        const why = await notAFile(dest, d.name);
        if (why) {
          // an error page or message served as 200 (expired token, eb2b's download limit)
          await fs.rm(dest);
          throw new Unsupported("not_found", why);
        }
        row.fetched = true;
        digests.push([d.name, createHash("sha256").update(await fs.readFile(dest)).digest("hex")]);
      } catch (e) {
        if (e instanceof Disallowed) row.error = "robots";
        else if ([Unsupported, TooLarge, OffDomain, Transient].some((k) => e instanceof k)) {
          row.error = `${(e as Error).name}: ${(e as Error).message}`.slice(0, 200);
        } else throw e;
      }
      rows.push(row);
    }
    if (!digests.length) return [rows, null];
    const setSha = createHash("sha256").update(JSON.stringify(_.sortBy(digests, [0, 1]))).digest("hex");
    const final = path.join(root, dir, setSha);
    // the same set again: keep what is there (maybe already converted)
    if (!(await fs.stat(final).then(() => true, () => false))) await fs.rename(tmp, final);
    return [rows, setSha];
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

export interface FetchOptions {
  root?: string;
  http?: DocsHttp;
  runS?: number;
  /** The owner's explicit request: FINAL rows are read again. */
  force?: boolean;
  now: Temporal.Instant;
  /** Users' fetch_documents: `on_demand` platforms are downloaded, a tender not fetched yet is read again. */
  requested?: boolean;
  adapters?: readonly Adapter[];
  /** The BK attachments' network: an Http on bk.DOMAINS only (R7), never the platforms' `http`. */
  bkHttp?: DocsHttp;
}

/** Lists and downloads the documents of each tender once (FINAL rows are skipped unless `force`). The adapter's MODE
 * decides what is read (D11): a `link` platform's tender is recorded `listed`/`link` with the BZP notice's link and no
 * request at all (not even robots.txt, also when `requested` or `force`); `list` platforms and, unless `requested`,
 * `on_demand` ones are only listed; a requested
 * tender is read again unless already fetched. Tenders are taken per politeness domain, the slowest domains last, so a
 * Crawl-delay never starves the rest; what does not fit in `runS` is `deferred`. Returns counts of statuses (and
 * reasons). */
export async function fetch(c: db.Queryable, bzpNumbers: string[], o: FetchOptions): Promise<Stats> {
  const { root = ROOT, runS = RUN_S, force = false, now, requested = false, adapters = ADAPTERS } = o;
  const http = o.http ?? new Http(DOMAINS, { deadline: clock() + runS });
  const bkHttp = o.bkHttp ?? new Http(bk.DOMAINS, { deadline: clock() + runS });
  const httpOf = (a: Adapter) => (a === bk.ATTACHMENTS ? bkHttp : http);
  const stats: Stats = {};
  const todo: [Adapter, Tender][] = [];
  for (const b of bzpNumbers) {
    const got = await tenderOf(c, b, now, adapters);
    if (!got) {
      add(stats, "unknown bzp number");
      continue;
    }
    const [raw, t, adapter] = got;
    const row = await db.one<{ status: string; attempts: number }>(
      c, "SELECT status, attempts FROM doc.tender WHERE tender_id = $1", [t.tenderId]);
    const again = force || (requested && row !== undefined && row.status !== "fetched");
    if (row && !again && (FINAL.includes(row.status) || (RETRIED.includes(row.status) && row.attempts >= MAX_ATTEMPTS))) {
      add(stats, "skipped (done before)");
      continue;
    }
    if (!adapter) {
      await save(c, t, { status: "other_platform", reason: (raw ?? "").slice(0, 200) || "brak adresu platformy" }, now);
      add(stats, "other_platform");
      continue;
    }
    if (adapter.MODE === "link") {
      // the operator refused automated retrieval: the notice's own link is all the card gets, nothing is sent
      const name = adapter.DOMAINS[0];
      await save(c, t, { status: "listed", reason: "link", platform: name, pageUrl: t.url, docs: [] }, now);
      add(stats, `${name} listed link`);
      io.log(`docs-fetch: ${t.bzpNumber} ${name} listed link`);
      continue;
    }
    todo.push([adapter, t]);
  }
  const gaps = new Map<string, number>();
  for (const [adapter, t] of todo) {
    // robots.txt first (one request per host): its Crawl-delay orders the work
    const key = adapter.DOMAINS[0];
    try {
      gaps.set(key, Math.max(gaps.get(key) ?? GAP_S, await httpOf(adapter).gapOf(t.url)));
    } catch (e) {
      // whatever robots.txt answered, it never ends the run: that domain goes last
      if (!gaps.has(key)) gaps.set(key, Infinity);
      io.log(`docs-fetch: robots.txt for ${t.bzpNumber} ${key}: ${describe(e)}`.slice(0, 300));
    }
  }
  for (const [adapter, t] of _.sortBy(todo, ([a]) => gaps.get(a.DOMAINS[0]) ?? GAP_S)) {
    const name = adapter.DOMAINS[0];
    let status: string;
    let reason: string | null = null;
    const h = httpOf(adapter);
    try {
      const found = await adapter.find(t, h, now);
      const mode = adapter.MODE;
      if (mode === "list" || (mode === "on_demand" && !requested)) {
        const docs = found.docs.map((d) => ({ name: d.name, url: d.url, fetched: false, error: null }));
        await save(c, t, { status: "listed", reason: mode, platform: name, found, docs }, now);
        add(stats, `${name} listed ${mode}`);
        io.log(`docs-fetch: ${t.bzpNumber} ${name} listed ${mode}`);
        continue;
      }
      const [docs, setSha] = await download(h, t.tenderId, found.docs, root, { pastRobots: mode === "on_demand", within: adapter.DOMAINS });
      if (setSha) status = "fetched";
      else if (docs.some((d) => d.error === "robots")) [status, reason] = ["listed", "robots"];
      else [status, reason] = ["failed", _.sortBy(_.uniq(docs.map((d) => d.error ?? ""))).join("; ").slice(0, 200)];
      await save(c, t, { status, reason, platform: name, found, docs, setSha }, now);
    } catch (e) {
      if (e instanceof Unsupported) {
        [status, reason] = ["unsupported", e.reason];
        await save(c, t, { status, reason: `${e.reason}: ${e.detail}`.slice(0, 200), platform: name }, now);
      } else if (e instanceof Disallowed) {
        // the listing page itself
        [status, reason] = ["unsupported", "robots"];
        await save(c, t, { status, reason, platform: name }, now);
      } else if (e instanceof Deferred) {
        status = "deferred";
        await save(c, t, { status, platform: name }, now);
      } else if (e instanceof Transient) {
        [status, reason] = ["failed", "transient"];
        await save(c, t, { status, reason: e.message.slice(0, 200), platform: name }, now);
      } else {
        // a page the adapter cannot parse (layout change, maintenance page): retried
        [status, reason] = ["error", e instanceof Error ? e.name : "Error"];
        await save(c, t, { status, reason: describe(e).slice(0, 200), platform: name }, now);
      }
    }
    add(stats, `${name} ${status}${reason ? " " + reason : ""}`);
    io.log(`docs-fetch: ${t.bzpNumber} ${name} ${status} ${reason ?? ""}`);
  }
  stats.requests = http.requests + bkHttp.requests;
  return stats;
}

const describe = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));

export type RequestAnswer = "queued" | "already" | "list" | "link" | "other" | "limit";

/** A user's fetch_documents (D11) for one open tender: queued for the next `docs-fetch --requested` run, or why not:
 * 'already' (its files are fetched), 'list' (its platform forbids downloads), 'link' (its platform's operator refused
 * any automated request: the documents are on the platform only), 'other' (no adapter), 'limit'
 * (`maxPerDay` reached). Holds no user id: the queue is per tender. */
export async function request(c: db.Queryable, bzpNumber: string, now: Temporal.Instant,
  { adapters = ADAPTERS, maxPerDay = MAX_REQUESTS_DAY }: { adapters?: readonly Adapter[]; maxPerDay?: number } = {}):
  Promise<RequestAnswer> {
  const got = await tenderOf(c, bzpNumber, now, adapters);
  const adapter = got?.[2];
  if (!got || !adapter) return "other";
  if (adapter.MODE === "list" || adapter.MODE === "link") return adapter.MODE;
  const tenderId = got[1].tenderId;
  const row = await db.one<{ status: string }>(c, "SELECT status FROM doc.tender WHERE tender_id = $1", [tenderId]);
  if (row?.status === "fetched") return "already";
  if (await db.one(c, "SELECT 1 FROM doc.request WHERE tender_id = $1 AND done_at IS NULL", [tenderId])) return "queued";
  const n = await db.one<{ n: number }>(c, "SELECT count(*) AS n FROM doc.request WHERE requested_at > $1",
    [now.subtract({ hours: 24 }).toString()]);
  if (n!.n >= maxPerDay) return "limit";
  await c.query(
    `INSERT INTO doc.request (tender_id, bzp_number, requested_at) VALUES ($1, $2, $3)
     ON CONFLICT (tender_id) DO UPDATE SET requested_at = EXCLUDED.requested_at, done_at = NULL`,
    [tenderId, bzpNumber, now.toString()],
  );
  return "queued";
}

/** BZP numbers waiting in the fetch_documents queue, oldest first, at most REQUEST_TTL old. */
export async function requested(c: db.Queryable, now: Temporal.Instant): Promise<string[]> {
  return (await db.rows<{ bzp_number: string }>(c,
    "SELECT bzp_number FROM doc.request WHERE done_at IS NULL AND requested_at > $1 ORDER BY requested_at",
    [now.subtract(REQUEST_TTL).toString()])).map((r) => r.bzp_number);
}

/** Closes the requests of a run; a `deferred` tender (a Crawl-delay or Retry-After) stays queued. */
export async function requestsDone(c: db.Queryable, bzpNumbers: string[], now: Temporal.Instant): Promise<void> {
  await c.query(
    `UPDATE doc.request r SET done_at = $1 WHERE r.bzp_number = ANY($2) AND r.done_at IS NULL
     AND NOT EXISTS (SELECT 1 FROM doc.tender t WHERE t.tender_id = r.tender_id AND t.status = 'deferred')`,
    [now.toString(), bzpNumbers],
  );
}

/** Deletes the files and page text of every tender no longer open (I1: deadline passed or a result published); its doc
 * rows (status, document list, fields) stay. Returns the number of tenders pruned. */
export async function prune(c: db.Queryable, now: Temporal.Instant, root = ROOT): Promise<number> {
  const dirs = (await fs.readdir(root, { withFileTypes: true }).catch(() => []))
    .filter((d) => d.isDirectory() && (d.name.startsWith("ocds-") || bk.isBk(d.name)))
    .map((d) => ({ tender_id: d.name }));
  const open = await cards.isOpen(c, dirs, now);
  const gone = dirs.filter((_d, i) => !open[i]);
  for (const d of gone) await fs.rm(path.join(root, d.tender_id), { recursive: true, force: true });
  return gone.length;
}

/** The converted pages of a set (convert.ts's pages.jsonl.gz), null when it is not converted yet. */
export async function pages(root: string, dir: string, setSha: string): Promise<extractModule.Page[] | null> {
  const f = path.join(root, dir, setSha, "pages.jsonl.gz");
  const gz = await fs.readFile(f).catch(() => null);
  if (gz === null) return null;
  return gunzipSync(gz).toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

/** This UTC month's extraction spend (every model, failures included). */
export async function monthUsd(c: db.Queryable, now: Temporal.Instant): Promise<number> {
  const start = now.toZonedDateTimeISO("UTC").with({ day: 1 }).startOfDay().toInstant();
  const r = await db.one<{ usd: number }>(c, "SELECT COALESCE(sum(usd), 0) AS usd FROM doc.extraction WHERE at >= $1",
    [start.toString()]);
  return Number(r!.usd);
}

/** What `extract` uses of extract.ts (a test passes a fake). */
export type Extractor = Pick<typeof extractModule, "pack" | "worstCase" | "extract" | "ApiError" | "KeyRefused"> & {
  SCHEMA_ID: string;
};

export interface ExtractOptions {
  model?: string;
  budget?: number;
  root?: string;
  bzpNumbers?: string[] | null;
  ex?: Extractor;
  client?: extractModule.Client;
  now: Temporal.Instant;
  runS?: number;
}

/** Extracts every converted document set without a row for `model` and the current extract SCHEMA_ID, once (D10),
 * under one lock; an `api_error` row is not final and is retried, its spend added up. Before each tender: this month's
 * spend + its worst case ≤ `budget`, else BudgetReached (nothing sent); past `runS` the rest waits for the next run
 * (`deferred`). An API error before any billed call writes nothing (retried next run); a refused key stops the step
 * (Stopped); a billed failure writes its row. */
export async function extract(c: db.Queryable, o: ExtractOptions): Promise<Stats> {
  const ex: Extractor = o.ex ?? (await import("./extract.ts")); // the SDK loads only for this step
  const model = o.model ?? config.extractModel();
  const budget = o.budget ?? config.extractBudgetUsd();
  const { root = ROOT, bzpNumbers = null, client, now, runS = EXTRACT_S } = o;
  const stats: Stats = {};
  const end = clock() + runS;
  await c.query("SELECT pg_advisory_lock($1)", [LOCK]);
  try {
    const rows = await db.rows<{ tender_id: string; set_sha: string }>(
      c,
      `SELECT t.tender_id, t.set_sha FROM doc.tender t
       WHERE t.set_sha IS NOT NULL AND ($1::text[] IS NULL OR t.bzp_number = ANY($1))
         AND NOT EXISTS (SELECT 1 FROM doc.extraction e WHERE e.tender_id = t.tender_id AND e.set_sha = t.set_sha
                         AND e.model = $2 AND e.schema_id = $3 AND e.status <> 'api_error')
       ORDER BY t.checked_at, t.tender_id`,
      [bzpNumbers, model, ex.SCHEMA_ID],
    );
    for (const [i, { tender_id: tenderId, set_sha: setSha }] of rows.entries()) {
      if (clock() >= end) {
        // the daily unit's limit would kill a billed call before its row
        stats.deferred = rows.length - i;
        break;
      }
      const all = await pages(root, tenderId, setSha);
      if (all === null) {
        add(stats, "not converted yet");
        continue;
      }
      const text = all.filter((p) => _.size(p.text.replace(/\s+/gu, "")) >= 20);
      let res: extractModule.Result;
      if (!text.length) {
        res = { status: "no_text", fields: null, dropped: 0, calls: 0, input_tokens: 0, output_tokens: 0, usd: 0, truncated_pages: 0 };
      } else {
        const [chunks] = ex.pack(text);
        const worst = _.sumBy(chunks, (ch) => ex.worstCase(model, ch));
        const spent = await monthUsd(c, now);
        if (spent + worst > budget) {
          throw new BudgetReached(`${spent.toFixed(2)} USD spent this month + ${worst.toFixed(2)} USD worst case > ${budget} USD`);
        }
        try {
          res = await ex.extract(text, model, client);
        } catch (e) {
          if (e instanceof ex.KeyRefused) throw new Stopped(`the API refused the key: ${e.message}`);
          if (!(e instanceof ex.ApiError)) throw e;
          // API down, rate limited after the SDK's retries, before any billed call
          add(stats, `api error ${e.message.split(" ")[0]}`);
          continue;
        }
      }
      await c.query(
        `INSERT INTO doc.extraction (tender_id, set_sha, model, status, schema_id, fields, dropped, pages,
           truncated_pages, calls, input_tokens, output_tokens, usd, at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (tender_id, set_sha, model) DO UPDATE SET status = EXCLUDED.status,
           schema_id = EXCLUDED.schema_id, fields = EXCLUDED.fields, dropped = EXCLUDED.dropped,
           pages = EXCLUDED.pages, truncated_pages = EXCLUDED.truncated_pages, calls = EXCLUDED.calls,
           input_tokens = EXCLUDED.input_tokens, output_tokens = EXCLUDED.output_tokens,
           usd = doc.extraction.usd + EXCLUDED.usd, at = EXCLUDED.at`,
        [tenderId, setSha, model, res.status, ex.SCHEMA_ID, res.fields === null ? null : JSON.stringify(res.fields),
          res.dropped, all.length, res.truncated_pages, res.calls, res.input_tokens, res.output_tokens, res.usd,
          now.toString()],
      );
      add(stats, res.status);
      stats.usd = _.round((stats.usd ?? 0) + res.usd, 6);
      io.log(`docs-extract: ${tenderId} ${model} ${res.status} ${res.usd.toFixed(4)} USD`);
    }
  } finally {
    await c.query("SELECT pg_advisory_unlock($1)", [LOCK]).catch(() => {});
  }
  return stats;
}

/** What the brief shows of a tender's documents: status, page link, the listed names, the fields of the newest `ok`
 * extraction of the served model with when it was made (an ISO string, JSON-safe: ADR 0004 § 3.13) and whether it
 * read the current file set (audit Q10), and the status of that model's extraction of the current set (null: not yet
 * extracted); null when the tender was never looked at. */
export async function forTender(c: db.Queryable, tenderId: string, model = config.extractModel()):
  Promise<cards.Documents | null> {
  return (await forTenders(c, [tenderId], model)).get(tenderId) ?? null;
}

/** `forTender` for many tenders in three statements, whatever their number (ADR 0004 § 3.14): a tender never looked at
 * has no entry. */
export async function forTenders(c: db.Queryable, tenderIds: string[], model = config.extractModel()):
  Promise<Map<string, cards.Documents>> {
  const ids = [...new Set(tenderIds)];
  const rows = await db.rows<{ tender_id: string; platform: string | null; status: string; reason: string | null;
    page_url: string | null; docs: DocRow[] | null; checked_at: string }>(
    c, "SELECT tender_id, platform, status, reason, page_url, docs, checked_at FROM doc.tender WHERE tender_id = ANY($1)", [ids]);
  if (!rows.length) return new Map();
  const fields = _.keyBy(await db.rows<{ tender_id: string; fields: cards.Documents["fields"]; at: string; current: boolean }>(
    c,
    `SELECT DISTINCT ON (e.tender_id) e.tender_id, e.fields, e.at, e.set_sha = t.set_sha AS current
     FROM doc.extraction e JOIN doc.tender t USING (tender_id)
     WHERE e.tender_id = ANY($1) AND e.model = $2 AND e.status = 'ok'
     ORDER BY e.tender_id, (e.set_sha = t.set_sha) DESC, e.at DESC`,
    [ids, model],
  ), "tender_id");
  const current = _.keyBy(await db.rows<{ tender_id: string; status: string }>(
    c,
    `SELECT e.tender_id, e.status FROM doc.extraction e JOIN doc.tender t ON t.tender_id = e.tender_id AND t.set_sha = e.set_sha
     WHERE e.tender_id = ANY($1) AND e.model = $2`,
    [ids, model],
  ), "tender_id");
  return new Map(rows.map((row) => {
    const f = fields[row.tender_id] as (typeof fields)[string] | undefined;
    return [row.tender_id, {
      status: row.status,
      reason: row.reason,
      platform: row.platform,
      page_url: row.page_url,
      docs: (row.docs ?? []).map((d) => ({ name: d.name, fetched: d.fetched })),
      fields: f?.fields ?? null,
      extraction: (current[row.tender_id] as (typeof current)[string] | undefined)?.status ?? null,
      fields_at: f ? db.iso(f.at) : null,
      fields_current: !!f?.current,
      checked_at: db.iso(row.checked_at),
    }];
  }));
}
