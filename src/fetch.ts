/// <reference lib="esnext.temporal" />
// BZP raw fetch: newest day first, verbatim pages gzipped, resumable via per-day .done.
// Layout: <root>/<NoticeType>/<YYYY-MM-DD>/page-NNN.json.gz, .done = row count, written only for a past UTC day.
import cp from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import timers from "node:timers/promises";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import _ from "lodash";
import { z } from "zod";
import { ROOT as REPO } from "./paths.ts";

export const URL = "https://ezamowienia.gov.pl/mo-board/api/v1/notice";
export const TYPES = ["ContractNotice", "TenderResultNotice", "NoticeUpdateNotice"];
export const ROOT = path.join(REPO, "data/raw/bzp"); // repo-anchored: a cwd-relative root would re-download into an empty store
export const SINCE = Temporal.PlainDate.from("2021-01-01");
export const PAGE_SIZE = 500;
const GAP_S = 1.5; // DS §1: ≤1 req/1.5 s, never rate-limited
export const ATTEMPTS = 6;
export const BASE_S = 5;
export const CAP_S = 300;
const TIMEOUT_S = 180;
const RETRY = new Set([403, 429]); // plus 5xx and curl failures (timeout, network); 403 seen transient in the backfill log
export const MARK = "\n#przetargi-http "; // curl -w trailer: status code and Retry-After header
const LOCK_HELD = 75; // flock(1) exit code when another process holds the lock

export class FetchError extends Error {
  override name = "FetchError";
}

export type Params = Record<string, string | number>;
/** What a curl run gives back: exit status (null when killed by a signal), stdout and stderr bytes. */
export interface CurlRun {
  status: number | null;
  stdout: Buffer;
  stderr: Buffer;
}

export function curlArgv(params: Params): string[] {
  const q = Object.entries(params)
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  return [
    "curl", "-q", "-sS", // -q first: ignore ~/.curlrc, which could add write flags
    "--max-time", String(TIMEOUT_S), "-w", MARK + "%{http_code} %header{retry-after}",
    `${URL}?${q}`,
  ];
}

const execFile = promisify(cp.execFile);

async function curl(argv: string[]): Promise<CurlRun> {
  try {
    const { stdout, stderr } = await execFile(argv[0], argv.slice(1), { encoding: "buffer", maxBuffer: 2 ** 30 });
    return { status: 0, stdout, stderr };
  } catch (e) {
    const err = e as { code?: unknown; stdout?: unknown; stderr?: unknown };
    if (typeof err.code === "string" || !Buffer.isBuffer(err.stdout)) throw e; // curl missing: not a retry
    return { status: typeof err.code === "number" ? err.code : null, stdout: err.stdout, stderr: err.stderr as Buffer };
  }
}

/** The side effects `get` and `fetch` go through; tests replace them with `mock.method(io, …)`. */
export const io = {
  run: curl,
  sleep: (s: number): Promise<unknown> => timers.setTimeout(s * 1000),
  uniform: (lo: number, hi: number): number => _.random(lo, hi, true),
  log: (line: string): void => {
    process.stdout.write(line + "\n");
  },
};

/** Seconds before retry `attempt` (0-based): full jitter up to base·2^attempt (≤ cap), at least a numeric Retry-After. */
export function backoff(attempt: number, retryAfter: string, base = BASE_S, cap = CAP_S): number {
  const wait = io.uniform(0, Math.min(cap, base * 2 ** attempt));
  return /^\d+$/.test(retryAfter.trim()) ? Math.max(wait, Number(retryAfter.trim())) : wait;
}

const utf8 = new TextDecoder("utf-8", { fatal: true }); // invalid UTF-8 is not JSON, as in Python

/** The JSON a body holds, or undefined when it is none. */
function json(body: Buffer): unknown {
  try {
    return JSON.parse(utf8.decode(body));
  } catch {
    return undefined;
  }
}

const show = (b: Buffer) => JSON.stringify(b.subarray(0, 300).toString("latin1"));

/** Body bytes of a 200 answer; 400 and other 4xx throw at once, 403/429/5xx/curl errors retried with jitter. */
export async function get(params: Params, attempts = ATTEMPTS): Promise<Buffer> {
  const mark = Buffer.from(MARK);
  for (let attempt = 0; attempt < attempts; attempt++) {
    await io.sleep(GAP_S);
    const r = await io.run(curlArgv(params));
    const at = r.stdout.lastIndexOf(mark);
    const body = at < 0 ? Buffer.alloc(0) : r.stdout.subarray(0, at);
    const tail = (at < 0 ? r.stdout : r.stdout.subarray(at + mark.length)).toString("utf8");
    const space = tail.indexOf(" ");
    const [rawCode, retryAfter] = space < 0 ? [tail, ""] : [tail.slice(0, space), tail.slice(space + 1)];
    let code: number | string | null = r.status === 0 && /^\d+$/.test(rawCode) ? Number(rawCode) : null;
    if (code === 200) {
      if (json(body) !== undefined) return body;
      code = "200-not-json"; // a CDN/proxy HTML page: transient
    } else if (code !== null && !RETRY.has(code) && code < 500) {
      throw new FetchError(`HTTP ${code} for ${JSON.stringify(params)}: ${show(body)}`);
    }
    if (attempt === attempts - 1) break;
    const wait = backoff(attempt, retryAfter);
    io.log(
      `retry ${attempt} in ${wait.toFixed(0)}s: ${JSON.stringify(params)} rc=${r.status} http=${code} ${show(r.stderr)}`,
    );
    await io.sleep(wait);
  }
  throw new FetchError(`giving up on ${JSON.stringify(params)} after ${attempts} attempts`);
}

const Page = z.array(z.unknown());
const Row = z.looseObject({ objectId: z.string() });

/** The UTC day of an instant. */
const utcDay = (t: Temporal.Instant) => t.toZonedDateTimeISO("UTC").toPlainDate();

export interface DayOptions {
  root?: string;
  pageSize?: number;
  /** The clock (`Temporal.Now.instant` from the CLI). */
  now: () => Temporal.Instant;
}

/** One day of one notice type: pages written `.tmp` then renamed (I6), `.done` only for a past UTC day (I5, I6).
 * Returns the row count, 0 for a done day (no request). */
export async function fetchDay(
  day: Temporal.PlainDate,
  ntype: string,
  { root = ROOT, pageSize = PAGE_SIZE, now }: DayOptions,
): Promise<number> {
  const today = utcDay(now()); // before the first request: a fetch crossing midnight never seals today
  const d = path.join(root, ntype, day.toString());
  if (fs.existsSync(path.join(d, ".done"))) return 0;
  fs.mkdirSync(d, { recursive: true });
  let after: string | null = null;
  let page = 0;
  let total = 0;
  for (;;) {
    const p: Params = {
      NoticeType: ntype, PublicationDateFrom: day.toString(), PublicationDateTo: day.toString(), PageSize: pageSize,
    };
    if (after) p.SearchAfter = after;
    const body = await get(p);
    const rows = Page.safeParse(json(body));
    if (!rows.success) throw new FetchError(`not a JSON list for ${JSON.stringify(p)}: ${show(body)}`);
    const out = path.join(d, `page-${String(page).padStart(3, "0")}.json.gz`);
    const tmp = out + ".tmp";
    try {
      fs.writeFileSync(tmp, gzipSync(body));
      fs.renameSync(tmp, out);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    total += rows.data.length;
    page += 1;
    if (rows.data.length < pageSize) break;
    after = Row.parse(rows.data.at(-1)).objectId;
  }
  if (Temporal.PlainDate.compare(day, today) < 0) fs.writeFileSync(path.join(d, ".done"), String(total));
  return total;
}

/** Oldest day a fetch without `since` goes back to: the last explicit `since` (<root>/../fetch.since), else the oldest
 * day already in the store (a copied store keeps its range), else SINCE. */
export function rememberedSince(root = ROOT): Temporal.PlainDate {
  const f = path.join(path.dirname(root), "fetch.since");
  if (fs.existsSync(f)) return Temporal.PlainDate.from(fs.readFileSync(f, "utf8").trim());
  const days = TYPES.flatMap((t) => {
    const dir = path.join(root, t);
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => /^.{4}-.{2}-.{2}$/u.test(n)) : [];
  });
  return days.length ? Temporal.PlainDate.from(_.min(days)!) : SINCE;
}

/** flock(2) LOCK_EX|LOCK_NB on `fd`, through flock(1) on the inherited descriptor: the lock belongs to the open file,
 * so it stays held after flock(1) exits, until `fd` is closed or this process dies — the lock `deploy/sync_raw.sh`
 * takes on the same file (Node has no flock; macOS: `brew install flock`). */
async function flock(fd: number, file: string): Promise<boolean> {
  const child = cp.spawn("flock", ["-x", "-n", "-E", String(LOCK_HELD), "3"], { stdio: ["ignore", "ignore", "inherit", fd] });
  let code: number | null;
  try {
    [code] = await once(child, "exit");
  } catch (e) {
    throw new FetchError(`cannot run flock(1) for ${file} (macOS: brew install flock; Linux: util-linux)`, { cause: e });
  }
  if (code === 0) return true;
  if (code === LOCK_HELD) return false;
  throw new FetchError(`flock(1) exited ${code} on ${file}`);
}

export interface FetchOptions extends DayOptions {
  since?: Temporal.PlainDate;
  lock?: string;
}

/** Newest day first down to `since`; an explicit `since` is remembered for later fetches once the lock is held. */
export async function fetch({ since, root = ROOT, pageSize = PAGE_SIZE, lock, now }: FetchOptions): Promise<void> {
  // lock next to the store (data/raw/fetch.lock), so every checkout fetching one root shares it, and so does
  // deploy/sync_raw.sh. The bootstrap backfill script takes no lock: it ends on its own; fetch only after that.
  const file = lock ?? path.join(path.dirname(root), "fetch.lock");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, "w");
  try {
    if (!(await flock(fd, file))) throw new FetchError(`another fetch is running (holds ${file})`);
    if (since) fs.writeFileSync(path.join(path.dirname(root), "fetch.since"), since.toString());
    const oldest = since ?? rememberedSince(root);
    for (let day = utcDay(now()); Temporal.PlainDate.compare(day, oldest) >= 0; day = day.subtract({ days: 1 })) {
      for (const t of TYPES) {
        const n = await fetchDay(day, t, { root, pageSize, now });
        if (n) io.log(`${day} ${t} ${n}`);
      }
    }
  } finally {
    fs.closeSync(fd); // releases the lock
  }
}
