// The calls for applications in schema `grants` (ADR 0007): the run that fills it from every source, and what the server,
// the commands and grants/docs.ts read and write there. No other module names the schema (lint).
import * as config from "../config.ts";
import * as db from "../db.ts";
import type { Page } from "../extract.ts";
import type { Role, Company, File, Grant, Kind, Searcher, Section, Source } from "./core.ts";
import { OffShape, sha, words } from "./core.ts";
import { BGK } from "./bgk.ts";
import { EU } from "./eu.ts";
import { FE } from "./fe.ts";
import { NCBR } from "./ncbr.ts";

export const SOURCES: readonly Source[] = [FE, NCBR, EU, BGK];
/** The sources this host reads: one switched off is not fetched, its stored calls are not shown, and the replies say it is missing. */
export function active(): Source[] {
  const off = config.grantSourcesOff();
  const unknown = off.filter((id) => !SOURCES.some((s) => s.id === id));
  if (unknown.length) throw new config.ConfigError(`przetargi: GRANTS_SOURCES_OFF names no grant source: ${unknown.join(", ")}`);
  return SOURCES.filter((s) => !off.includes(s.id));
}

/** A source's name for a person: „Narodowe Centrum Badań i Rozwoju”. */
export const nameOf = (s: Source) => s.name.split(/[,(]/)[0].trim();
/** Whether loans and guarantees are read too: only BGK has them. */
export const lends = () => active().some((s) => s.id === "bgk");

/** G1: in the source's latest complete listing and before its deadline; $1 is now. */
const OPEN = "k.listed AND (k.deadline IS NULL OR k.deadline > $1)";
// how old a read call may get: the page changes without its list row. Under a day, so that a daily run never skips one
const REREAD_H: Record<Company, number> = { yes: 20, check: 20, no: 7 * 24 };

export interface RunStats {
  listed: number;
  complete: boolean;
  read: number;
  failed: number;
  closed: number;
}

/** Reads every source, each on its own network and in its own try: one that fails leaves its stored calls as they are and the
 * others run. Returns the counts per source, or the error's text. */
export async function fetch(c: db.Queryable, sources: readonly Source[], httpOf: (s: Source) => Searcher, now: Temporal.Instant,
  log: (line: string) => void = () => {}): Promise<Record<string, RunStats | string>> {
  const out: Record<string, RunStats | string> = {};
  for (const s of sources) {
    try {
      out[s.id] = await fetchOne(c, s, httpOf(s), now, log);
    } catch (e) {
      out[s.id] = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    }
    const r = out[s.id];
    const whole = typeof r === "object" && r.complete;
    await c.query(
      `INSERT INTO grants.source_run(source, tried_at, listed_at, outcome) VALUES ($1, $2, $3, $4) ON CONFLICT (source) DO UPDATE
       SET tried_at = EXCLUDED.tried_at, listed_at = coalesce(EXCLUDED.listed_at, grants.source_run.listed_at), outcome = EXCLUDED.outcome`,
      [s.id, now.toString(), whole ? now.toString() : null, typeof r === "string" ? r : JSON.stringify(r)]);
  }
  return out;
}

async function fetchOne(c: db.Queryable, s: Source, http: Searcher, now: Temporal.Instant, log: (line: string) => void): Promise<RunStats> {
  const { items, complete } = await s.list(http, now);
  if (!items.length) throw new OffShape("the list is empty"); // a maintenance page, not the end of every call (G6)
  const known = new Map((await db.rows<{ key: string; list_sha: string; company: Company; fetched_at: string }>(c,
    "SELECT key, list_sha, company, fetched_at FROM grants.call WHERE source = $1", [s.id])).map((r) => [r.key, r]));
  const stats: RunStats = { listed: items.length, complete, read: 0, failed: 0, closed: 0 };
  for (const i of items) {
    const k = known.get(i.key);
    const old = now.subtract({ hours: k ? REREAD_H[k.company] : 0 }).toString();
    if (k && k.list_sha === i.sha && Temporal.Instant.compare(db.iso(k.fetched_at)!, old) > 0) continue;
    try {
      await save(c, s, i.key, i.sha, await i.load(), now);
      stats.read++;
    } catch (e) {
      stats.failed++; // the stored version stays
      log(`grants-fetch: ${i.key}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const keys = items.map((i) => i.key);
  await c.query("UPDATE grants.call SET listed = true WHERE source = $1 AND key = ANY($2) AND NOT listed", [s.id, keys]);
  if (complete) {
    const gone = await c.query("UPDATE grants.call SET listed = false WHERE source = $1 AND listed AND NOT key = ANY($2)", [s.id, keys]);
    stats.closed = gone.rowCount ?? 0;
  }
  return stats;
}

async function save(c: db.Queryable, source: Source, key: string, listSha: string, g: Grant, now: Temporal.Instant): Promise<void> {
  // what an applicant reads: a better rule on `company` is not a change of the call
  const content = sha([g.title, g.planned, g.opens_on, g.deadline, g.sections, g.files]);
  await db.tx(c, async () => {
    await c.query(
      `INSERT INTO grants.call(key, source, url, title, programme, planned, opens_on, deadline, deadline_exact, regions, company,
         company_why, sections, list_sha, content_sha, changed_at, fetched_at, listed, kind)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $16, true, $17)
       ON CONFLICT (key) DO UPDATE SET (url, title, programme, planned, opens_on, deadline, deadline_exact, regions, company, company_why,
         sections, list_sha, content_sha, changed_at, fetched_at, listed, kind) = (EXCLUDED.url, EXCLUDED.title, EXCLUDED.programme,
         EXCLUDED.planned, EXCLUDED.opens_on, EXCLUDED.deadline, EXCLUDED.deadline_exact, EXCLUDED.regions, EXCLUDED.company,
         EXCLUDED.company_why, EXCLUDED.sections, EXCLUDED.list_sha, EXCLUDED.content_sha,
         CASE WHEN grants.call.content_sha = EXCLUDED.content_sha THEN grants.call.changed_at ELSE EXCLUDED.changed_at END,
         EXCLUDED.fetched_at, true, EXCLUDED.kind)`,
      [key, source.id, g.url, g.title, g.programme, g.planned, g.opens_on, g.deadline, g.deadline_exact, g.regions, g.company, g.why,
        JSON.stringify(g.sections), listSha, content, now.toString(), g.kind]);
    const before = await db.rows<File>(c, "SELECT role, name, url FROM grants.document WHERE call_key = $1 ORDER BY no", [key]);
    if (sha(before.map((f) => [f.role, f.name, f.url])) === sha(g.files.map((f) => [f.role, f.name, f.url]))) return;
    await c.query("DELETE FROM grants.document WHERE call_key = $1", [key]);
    for (const [i, f] of g.files.entries()) {
      const hosted = source.DOMAINS.includes(new URL(f.url).hostname) && !/\.html?$|\/$/.test(new URL(f.url).pathname);
      await c.query("INSERT INTO grants.document(call_key, no, role, name, url, status) VALUES ($1, $2, $3, $4, $5, $6)",
        [key, i + 1, f.role, f.name, f.url, hosted ? "listed" : "link"]);
    }
  });
}

// --- reading ---

export interface Call {
  key: string;
  source: string;
  url: string;
  title: string;
  programme: string | null;
  kind: Kind;
  planned: boolean;
  opens_on: string | null;
  deadline: string | null; // ISO, UTC
  deadline_exact: boolean;
  regions: string[] | null;
  company: Company;
  company_why: string;
  sections: Section[];
  content_sha: string;
  changed_at: string;
  fetched_at: string;
  open: boolean; // G1
}
type Raw = Omit<Call, "deadline" | "changed_at" | "fetched_at"> & { deadline: string | null; changed_at: string; fetched_at: string };
const COLUMNS = `k.key, k.source, k.url, k.title, k.programme, k.kind, k.planned, k.opens_on, k.deadline, k.deadline_exact, k.regions, k.company,
  k.company_why, k.sections, k.content_sha, k.changed_at, k.fetched_at, (${OPEN}) AS open`;
const call = (r: Raw): Call => ({ ...r, deadline: db.iso(r.deadline), changed_at: db.iso(r.changed_at)!, fetched_at: db.iso(r.fetched_at)! });

/** Every open and planned call, the nearest deadline first. */
export async function open(c: db.Queryable, now: Temporal.Instant): Promise<Call[]> {
  return (await db.rows<Raw>(c, `SELECT ${COLUMNS} FROM grants.call k WHERE ${OPEN} AND k.source = ANY($2) ORDER BY k.planned, k.deadline NULLS LAST, k.key`,
    [now.toString(), active().map((s) => s.id)])).map(call);
}

/** One call, also a closed one. */
export async function one(c: db.Queryable, key: string, now: Temporal.Instant): Promise<Call | undefined> {
  const r = await db.one<Raw>(c, `SELECT ${COLUMNS} FROM grants.call k WHERE k.key = $2`, [now.toString(), key]);
  return r && call(r);
}

export interface Document {
  no: number;
  role: Role;
  name: string;
  url: string;
  status: "link" | "listed" | "fetched" | "read" | "no_text" | "failed";
  set_sha: string | null;
  fetched_at: string | null;
}
export async function documents(c: db.Queryable, key: string): Promise<Document[]> {
  return (await db.rows<Document>(c, "SELECT no, role, name, url, status, set_sha, fetched_at FROM grants.document WHERE call_key = $1 ORDER BY no",
    [key])).map((d) => ({ ...d, fetched_at: db.iso(d.fetched_at) }));
}

/** The text of one document, [] when it was not read. */
export async function pages(c: db.Queryable, key: string, no: number): Promise<Page[]> {
  return (await db.one<{ pages: Page[] | null }>(c, "SELECT pages FROM grants.document WHERE call_key = $1 AND no = $2", [key, no]))?.pages ?? [];
}

/** The documents whose text has any of these words (core.lookups): per document, which of them. */
export async function documentsWith(c: db.Queryable, looked: string[]): Promise<{ call_key: string; no: number; name: string; has: boolean[] }[]> {
  return db.rows(c, `SELECT * FROM (SELECT call_key, no, name, ARRAY(SELECT strpos(words, w) > 0 FROM unnest($1::text[]) WITH ORDINALITY u(w, i) ORDER BY i) AS has
    FROM grants.document WHERE words IS NOT NULL) d WHERE true = ANY(has) ORDER BY call_key, no`, [looked]);
}

/** When each source was last listed whole, and how its last run ended. */
export async function sourceRuns(c: db.Queryable): Promise<{ source: string; tried_at: string; listed_at: string | null; outcome: string }[]> {
  return (await db.rows<{ source: string; tried_at: string; listed_at: string | null; outcome: string }>(c,
    "SELECT source, tried_at, listed_at, outcome FROM grants.source_run ORDER BY source"))
    .map((r) => ({ ...r, tried_at: db.iso(r.tried_at)!, listed_at: db.iso(r.listed_at) }));
}

// --- the documents' run (grants/docs.ts) ---

/** The calls with files to download: open or planned, for companies (yes or check), never downloaded or failed. */
export async function undownloaded(c: db.Queryable, now: Temporal.Instant): Promise<{ key: string; source: string }[]> {
  return db.rows(c, `SELECT k.key, k.source FROM grants.call k WHERE ${OPEN} AND k.company <> 'no' AND EXISTS (SELECT 1 FROM grants.document d
    WHERE d.call_key = k.key AND d.status IN ('listed', 'failed')) ORDER BY k.company DESC, k.deadline NULLS LAST, k.key`, [now.toString()]);
}

/** The downloaded sets waiting for their text. */
export async function unread(c: db.Queryable): Promise<{ key: string; set_sha: string }[]> {
  return db.rows(c, "SELECT DISTINCT call_key AS key, set_sha FROM grants.document WHERE status = 'fetched' ORDER BY 1");
}

export async function setDocument(c: db.Queryable, key: string, no: number,
  d: { status: Document["status"]; set_sha?: string | null; pages?: Page[]; fetched_at?: string }): Promise<void> {
  await c.query(`UPDATE grants.document SET status = $3, set_sha = $4, pages = $5, words = $6, fetched_at = coalesce($7, fetched_at)
    WHERE call_key = $1 AND no = $2`, [key, no, d.status, d.set_sha ?? null, d.pages ? JSON.stringify(d.pages) : null, d.pages ? words(d.pages.map((p) => p.text).join(" ")) : null, d.fetched_at ?? null]);
}
