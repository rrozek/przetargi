// docs.ts (ADR 0002) on the compose Postgres: selection (D1), fetch outcomes (D2, D3,
// D11), paying once (D10) and the budget, with a stub adapter, a fake Http and a fake extract module. Each test name
// says the regression it catches.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock, test } from "node:test";
import { gzipSync } from "node:zlib";
import * as bzp from "../src/bzp.ts";
import * as cards from "../src/cards.ts";
import * as convert from "../src/convert.ts";
import * as db from "../src/db.ts";
import * as docs from "../src/docs.ts";
import * as realEx from "../src/extract.ts";
import { ROOT } from "../src/paths.ts";
import { ADAPTERS, type Adapter, Found, type Mode, Unsupported } from "../src/platforms/index.ts";
import { Deferred, Disallowed, TooLarge, Transient } from "../src/platforms/http.ts";
import * as profile from "../src/profile.ts";
import * as store from "../src/store.ts";
import { withConn } from "./helpers/db.ts";

type Conn = Parameters<Parameters<typeof withConn>[0]>[0];

mock.method(docs.io, "log", () => {});

const NOW = Temporal.Instant.from("2026-11-07T18:00:00Z");
const CORE = "contract_notice_it72_criteria_2026-BZP-00388815"; // 72*, deadline 2026-08-27 (closed at NOW)
const EXPLORE = "contract_notice_cpv73_2026-BZP-00517340"; // 73*, deadline 2026-11-12
const OPEN = { submittingOffersDate: "2026-11-20T10:00:00Z" };
const URL_ = "https://buyer.eb2b.com.pl/open-preview-auction.html/1/x";

/** Stores a fixture CN; `i` gives it its own bzp number and tender (a copy). */
async function cn(c: Conn, name: string, i: number | null = null, over: Record<string, unknown> = {}): Promise<string> {
  let r = { ...JSON.parse(fs.readFileSync(ROOT + `fixtures/bzp/${name}.json`, "utf8"))[0], ...over };
  if (i !== null) r = { ...r, bzpNumber: `${r.bzpNumber}-${i}`, tenderId: `${r.tenderId}-${i}` };
  const [notice, lots, crit] = bzp.parseCn(r);
  await db.store(c, [[{ ...notice, page_path: "p" }, lots, crit]]);
  return r.bzpNumber;
}

/** Stores a NoticeUpdateNotice of `tender` that moves its deadline to `deadline`. */
async function update(c: Conn, tender: string, k: number, published: string, deadline: string) {
  await db.store(c, [[{ bzp_number: `U${k}`, notice_type: "NoticeUpdateNotice", tender_id: tender, object_id: "u",
    published_at: published, deadline_utc: deadline, description: "zmiana", parsed: 1, page_path: "p" }, [], []]]);
}

class FakeHttp {
  requests = 0;
  readonly past: boolean[] = [];
  readonly files: Record<string, Buffer>;
  readonly fail: Record<string, Error>;

  constructor(files: Record<string, Buffer> = {}, fail: Record<string, Error> = {}) {
    this.files = files;
    this.fail = fail;
  }

  gapOf: (url: string) => Promise<number> = async () => 2.0;

  async download(url: string, dest: string, hop: { pastRobots?: boolean; within?: readonly string[] | null } = {}) {
    this.past.push(!!hop.pastRobots);
    assert.deepEqual(hop.within, ["eb2b.com.pl"]); // the stub adapter's DOMAINS
    if (url in this.fail) throw this.fail[url];
    fs.writeFileSync(dest, this.files[url] ?? Buffer.from("%PDF " + url));
    return fs.statSync(dest).size;
  }

  async get(): Promise<never> {
    throw new Error("no page is read in these tests");
  }
}

class BadRobots extends FakeHttp {
  override gapOf = async (url: string) => {
    if (url.includes("eb2b")) throw new TooLarge(url);
    return 2.0;
  };
}

class SlowRobots extends FakeHttp {
  override gapOf = async (url: string) => (url.includes("eb2b") ? 900.0 : 2.0); // platformazakupowa's real Crawl-delay
}

/** An adapter on eb2b.com.pl answering from `answer` (a Found or an error), counting its calls. */
class Stub implements Adapter {
  DOMAINS: readonly string[] = ["eb2b.com.pl"];
  MODE: Mode = "auto";
  calls = 0;
  answer: Found | Error;
  log: string[];

  constructor(answer: Found | Error, log: string[] = []) {
    this.answer = answer;
    this.log = log;
  }

  find: Adapter["find"] = async () => {
    this.calls++;
    this.log.push(this.DOMAINS[0]);
    if (this.answer instanceof Error) throw this.answer;
    return this.answer;
  };
}

const FOUND = new Found("https://buyer.eb2b.com.pl/p/1", [
  { name: "SWZ.pdf", url: "https://buyer.eb2b.com.pl/a/1" },
  { name: "Umowa.docx", url: "https://buyer.eb2b.com.pl/a/2" },
]);
const ALL_DOCS = FOUND.docs.map((d) => d.url);

interface Fixture {
  b: string;
  tid: string;
  root: string;
  adapters: Adapter[];
  install(answer: Found | Error, mode?: Mode): Stub;
}

/** An open CN on the stub's platform, a fresh documents root, and `install` putting a stub adapter in place. */
async function tender(c: Conn): Promise<Fixture> {
  const b = await cn(c, EXPLORE, 1, OPEN);
  await c.query("UPDATE notice SET platform_url = $1 WHERE bzp_number = $2", [URL_, b]);
  const tid = (await db.one<any>(c, "SELECT tender_id FROM notice WHERE bzp_number = $1", [b])).tender_id;
  const f: Fixture = {
    b, tid, root: fs.mkdtempSync(path.join(os.tmpdir(), "docs-")), adapters: [],
    install(answer, mode = "auto") {
      const stub = new Stub(answer);
      stub.MODE = mode;
      f.adapters.splice(0, f.adapters.length, stub);
      return stub;
    },
  };
  return f;
}

/** docs.fetch on the fixture's root and adapters at NOW. */
const fetch = (c: Conn, f: Fixture, bzps: string[], http: docs.DocsHttp, o: Partial<docs.FetchOptions> = {}) =>
  docs.fetch(c, bzps, { root: f.root, http, now: NOW, adapters: f.adapters, ...o });

const fake = (files: Record<string, Buffer> = {}, fail: Record<string, Error> = {}) =>
  new FakeHttp(files, fail) as unknown as docs.DocsHttp;

async function row(c: Conn, tid: string) {
  return (await db.one(c, "SELECT status, reason, set_sha, docs, page_url FROM doc.tender WHERE tender_id = $1", [tid])) as {
    status: string; reason: string | null; set_sha: string | null; docs: docs.DocRow[]; page_url: string | null;
  };
}

const count = async (c: Conn, sql: string) => Number((await db.one<any>(c, sql)).n);

test("only selected cards are fetched (D1)", () =>
  withConn(async (c) => {
    // the fetch set is what cards.select puts on some stored profile's cards: an open in-profile tender of either
    // user; never a closed one, nor one no profile wants
    const openCore = await cn(c, CORE, 1, OPEN);
    await cn(c, CORE, 2, { orderObject: "Usługi doradcze w zakresie systemów IT, postępowanie zamknięte" }); // closed at NOW
    const explore = await cn(c, EXPLORE);
    const it = profile.example();
    await new store.UserStore(c, "u1", NOW).saveProfile({
      ...it, pools: { ...it.pools, explore: { ...it.pools.explore, cpv: ["99"], keywords: [] } },
    });
    assert.deepEqual(await docs.matches(c, NOW), [openCore]);
    await new store.UserStore(c, "u2", NOW).saveProfile(it);
    assert.deepEqual(new Set(await docs.matches(c, NOW)), new Set([openCore, explore]));
  }));

test("fetched documents and set_sha", () =>
  withConn(async (c) => {
    const f = await tender(c);
    f.install(FOUND);
    const stats = await fetch(c, f, [f.b], fake());
    const r = await row(c, f.tid);
    assert.deepEqual([r.status, r.page_url], ["fetched", FOUND.pageUrl]);
    assert.ok(Object.values(stats).reduce((a, n) => a + n, 0) >= 1);
    assert.deepEqual(r.docs.map((d) => d.fetched), [true, true]);
    assert.deepEqual(fs.readdirSync(path.join(f.root, f.tid, r.set_sha!, "in")).sort(), ["00-SWZ.pdf", "01-Umowa.docx"]);
  }));

test("error page instead of file is not a document", () =>
  withConn(async (c) => {
    // a platform answering 200 with an HTML error page (expired session token) must not become a "document"
    const f = await tender(c);
    f.install(FOUND);
    const page = Buffer.from("<!DOCTYPE html><html><body>Podany plik nie został znaleziony</body></html>");
    const limit = Buffer.from('{"success":false,"msg":"Przekroczono dozwolony limit pobierania plik\\u00f3w"}');
    await fetch(c, f, [f.b], fake({ [ALL_DOCS[0]]: page, [ALL_DOCS[1]]: limit }));
    assert.deepEqual((await row(c, f.tid)).docs.map((d) => d.fetched), [false, false]);
  }));

test("login recorded and not retried (D2)", () =>
  withConn(async (c) => {
    // a wall ends the tender; the next run sends nothing to that platform for it
    const f = await tender(c);
    const stub = f.install(new Unsupported("login", "x"));
    await fetch(c, f, [f.b], fake());
    await fetch(c, f, [f.b], fake());
    const r = await row(c, f.tid);
    assert.deepEqual([r.status, r.reason, stub.calls], ["unsupported", "login: x", 1]);
  }));

const outcomes: [string, () => Found | Error, Record<string, Error>, string, number, number][] = [
  ["fetched", () => FOUND, {}, "fetched", 1, 1],
  ["robots forbids every file (D11)", () => FOUND, Object.fromEntries(ALL_DOCS.map((u) => [u, new Disallowed(u)])), "listed", 1, 1],
  ["a wall is final (D2)", () => new Unsupported("login", "x"), {}, "unsupported", 1, 1],
  ["the listing page itself is disallowed", () => new Disallowed("listing"), {}, "unsupported", 1, 1],
  ["a page the adapter cannot parse", () => new TypeError("layout"), {}, "error", docs.MAX_ATTEMPTS, docs.MAX_ATTEMPTS],
  ["transient", () => new Transient("503"), {}, "failed", docs.MAX_ATTEMPTS, docs.MAX_ATTEMPTS],
  ["no file came", () => FOUND, Object.fromEntries(ALL_DOCS.map((u) => [u, new Transient("503")])), "failed", docs.MAX_ATTEMPTS,
    docs.MAX_ATTEMPTS],
  // nothing sent: never counts, never final
  ["deferred", () => new Deferred("eb2b.com.pl"), {}, "deferred", 0, docs.MAX_ATTEMPTS + 1],
];
for (const [what, answer, fail, status, attempts, calls] of outcomes) {
  test(`outcome table: ${what}`, () =>
    withConn(async (c) => {
      // which outcome is final and which is requested again on the next run, and how many runs that takes
      const f = await tender(c);
      const stub = f.install(answer());
      for (let i = 0; i <= docs.MAX_ATTEMPTS; i++) await fetch(c, f, [f.b], fake({}, fail));
      const got = await db.one<any>(c, "SELECT status, attempts FROM doc.tender WHERE tender_id = $1", [f.tid]);
      assert.deepEqual([got.status, got.attempts, stub.calls], [status, attempts, calls]);
    }));
}

for (const [id, Http] of [["bad robots", BadRobots], ["crawl delay", SlowRobots]] as const) {
  test(`slow and bad robots domains go last: ${id}`, () =>
    withConn(async (c) => {
      // a robots.txt that cannot be read (over MAX_PAGE) never ends the run, and neither it nor a long Crawl-delay
      // starves the rest: that domain's tenders go after every other domain's, whatever the input order
      const f = await tender(c);
      const order: string[] = [];
      const eb2b = new Stub(FOUND, order);
      const other = new Stub(new Found("https://x.logintrade.net/p/1", [{ name: "SWZ.pdf", url: "https://x.logintrade.net/a/1" }]), order);
      other.DOMAINS = ["logintrade.net"];
      f.adapters.push(eb2b, other);
      const b2 = await cn(c, EXPLORE, 2, OPEN);
      await c.query("UPDATE notice SET platform_url = 'https://x.logintrade.net/zapytania' WHERE bzp_number = $1", [b2]);
      const http = new Http();
      http.download = async (_u, dest) => (fs.writeFileSync(dest, "%PDF"), 4); // logintrade's files: any domain
      await fetch(c, f, [f.b, b2], http as unknown as docs.DocsHttp);
      assert.deepEqual(order, ["logintrade.net", "eb2b.com.pl"]);
    }));
}

test("disallowed downloads make the tender listed (D11)", () =>
  withConn(async (c) => {
    // robots.txt forbids the files; the tender keeps its list and link, nothing is downloaded
    const f = await tender(c);
    f.install(FOUND);
    await fetch(c, f, [f.b], fake({}, Object.fromEntries(ALL_DOCS.map((u) => [u, new Disallowed(u)]))));
    const r = await row(c, f.tid);
    assert.deepEqual([r.status, r.reason, r.set_sha, r.page_url], ["listed", "robots", null, FOUND.pageUrl]);
    assert.deepEqual(r.docs.map((d) => d.error), ["robots", "robots"]);
    const dir = path.join(f.root, f.tid);
    assert.ok(!fs.existsSync(dir) || fs.readdirSync(dir).length === 0);
  }));

/** The extract module's surface, counting paid calls. */
class FakeEx implements docs.Extractor {
  static FIELDS = { wadium: [{ tekst: "5 000 zł", cytat: "wadium 5 000 zł", plik: "SWZ.pdf", strona: 1 }] };
  SCHEMA_ID = "s1";
  ApiError = realEx.ApiError;
  KeyRefused = realEx.KeyRefused;
  calls = 0;
  status: string;
  usd: number;
  raises: Error | null;

  constructor({ status = "ok", usd = 0.01, raises = null }: { status?: string; usd?: number; raises?: Error | null } = {}) {
    this.status = status;
    this.usd = usd;
    this.raises = raises;
  }

  pack = (pages: realEx.Page[]): [realEx.Page[][], number] => [[pages], 0];
  worstCase = () => 0.5;
  extract = async (): Promise<realEx.Result> => {
    this.calls++;
    if (this.raises) throw this.raises;
    return {
      status: this.status as realEx.Result["status"], fields: this.status === "ok" ? (FakeEx.FIELDS as unknown as realEx.Fields) : null,
      dropped: 0, calls: 1, input_tokens: 1000, output_tokens: 100, usd: this.usd, truncated_pages: 0,
    };
  };
}

/** A converted page for the set. */
function pages(root: string, tid: string, sha: string, text = "Wadium: wadium 5 000 zł wnosi się przed upływem terminu") {
  fs.writeFileSync(path.join(root, tid, sha, "pages.jsonl.gz"), gzipSync(JSON.stringify({ file: "SWZ.pdf", page: 1, text }) + "\n"));
}

/** A fetched and converted set: [tender_id, set_sha]. */
async function fetched(c: Conn, f: Fixture): Promise<[string, string]> {
  f.install(FOUND);
  await fetch(c, f, [f.b], fake());
  const sha = (await row(c, f.tid)).set_sha!;
  pages(f.root, f.tid, sha);
  return [f.tid, sha];
}

const real = () => Temporal.Now.instant(); // the month of the rows' `at` (the database's now())
const extract = (c: Conn, f: Fixture, ex: docs.Extractor, o: Partial<docs.ExtractOptions> = {}) =>
  docs.extract(c, { model: "m", root: f.root, ex, now: real(), ...o });

test("failed refetch and failed extract keep the fields (D3)", () =>
  withConn(async (c) => {
    // a later transient failure keeps the documents and the extraction already known
    const f = await tender(c);
    const [tid, sha] = await fetched(c, f);
    const before = await row(c, tid);
    await extract(c, f, new FakeEx());
    f.install(new Transient("503"));
    await fetch(c, f, [f.b], fake(), { force: true });
    const after = await row(c, tid);
    assert.equal(after.status, "failed");
    assert.deepEqual([after.set_sha, after.docs, after.page_url], [sha, before.docs, before.page_url]);
    await extract(c, f, new FakeEx({ status: "invalid" })); // nothing new to extract: no call, no change
    assert.deepEqual((await docs.forTender(c, tid, "m"))!.fields, FakeEx.FIELDS);
  }));

test("unconverted set waits for its text (D10)", () =>
  withConn(async (c) => {
    // a set the converter has not reached yet is not stored as no_text (that row would be final)
    const f = await tender(c);
    f.install(FOUND);
    await fetch(c, f, [f.b], fake());
    const ex = new FakeEx();
    assert.equal((await extract(c, f, ex))["not converted yet"], 1);
    assert.equal(await count(c, "SELECT count(*) AS n FROM doc.extraction"), 0);
    pages(f.root, f.tid, (await row(c, f.tid)).set_sha!);
    await extract(c, f, ex);
    assert.equal(ex.calls, 1);
    assert.deepEqual((await docs.forTender(c, f.tid, "m"))!.fields, FakeEx.FIELDS);
  }));

test("second extract run pays nothing (D10)", () =>
  withConn(async (c) => {
    // one paid extraction per (tender, set, model); another model is one more call
    const f = await tender(c);
    const [tid] = await fetched(c, f);
    const ex = new FakeEx();
    await extract(c, f, ex);
    await extract(c, f, ex);
    assert.equal(ex.calls, 1);
    await extract(c, f, ex, { model: "other" });
    assert.equal(ex.calls, 2);
    const failed = new FakeEx({ status: "invalid" }); // a billed failure is stored and not paid again either
    await c.query("DELETE FROM doc.extraction");
    await extract(c, f, failed);
    await extract(c, f, failed);
    assert.equal(failed.calls, 1);
    assert.equal((await docs.forTender(c, tid, "m"))!.fields, null);
  }));

test("api_error row keeps its spend and is retried (B1)", () =>
  withConn(async (c) => {
    // a set cut short by an API error after a billed call counts in the month and is paid for again next run
    const f = await tender(c);
    const [tid] = await fetched(c, f);
    await extract(c, f, new FakeEx({ status: "api_error", usd: 0.02 }));
    assert.ok(Math.abs((await docs.monthUsd(c, real())) - 0.02) < 1e-9);
    assert.equal((await docs.forTender(c, tid, "m"))!.fields, null);
    const retry = new FakeEx();
    await extract(c, f, retry);
    assert.equal(retry.calls, 1);
    assert.ok(Math.abs((await docs.monthUsd(c, real())) - 0.03) < 1e-9);
    assert.deepEqual((await docs.forTender(c, tid, "m"))!.fields, FakeEx.FIELDS);
  }));

test("brief serves the configured model", (t) =>
  withConn(async (c) => {
    // one setting for the extracted and the served model: the brief shows what docs-extract paid for
    const f = await tender(c);
    const [tid] = await fetched(c, f);
    const was = process.env.PRZETARGI_EXTRACT_MODEL;
    t.after(() => (was === undefined ? delete process.env.PRZETARGI_EXTRACT_MODEL : (process.env.PRZETARGI_EXTRACT_MODEL = was)));
    process.env.PRZETARGI_EXTRACT_MODEL = "claude-sonnet-5-5";
    await docs.extract(c, { root: f.root, ex: new FakeEx(), now: real() });
    assert.deepEqual((await docs.forTender(c, tid))!.fields, FakeEx.FIELDS);
    delete process.env.PRZETARGI_EXTRACT_MODEL;
    assert.equal((await docs.forTender(c, tid))!.fields, null);
  }));

test("brief says why a fetched set has no extract", () =>
  withConn(async (c) => {
    // a scanned set (no text layer) will never get fields: the agent is told so, not "not ready yet"
    const f = await tender(c);
    const [tid, sha] = await fetched(c, f);
    assert.match(cards.documentsText(await docs.forTender(c, tid, "m")), /jeszcze nie gotowe/);
    pages(f.root, tid, sha, " ");
    await extract(c, f, new FakeEx());
    let d = (await docs.forTender(c, tid, "m"))!;
    assert.equal(d.extraction, "no_text");
    assert.match(cards.documentsText(d), /skany/);
    // an api_error row keeps the partial fields of its billed calls: they are never served
    await c.query("UPDATE doc.extraction SET status = 'api_error', fields = $1", [JSON.stringify(FakeEx.FIELDS)]);
    d = (await docs.forTender(c, tid, "m"))!;
    assert.equal(d.fields, null);
    assert.match(cards.documentsText(d), /ponowiony/);
  }));

test("unbilled errors write nothing and a refused key stops (S5)", () =>
  withConn(async (c) => {
    // only the SDK's API errors are transient; a refused key ends the step; a programming error propagates
    const f = await tender(c);
    await fetched(c, f);
    const stats = await extract(c, f, new FakeEx({ raises: new realEx.ApiError("OverloadedError status=529") }));
    assert.equal(stats["api error OverloadedError"], 1);
    assert.equal(await count(c, "SELECT count(*) AS n FROM doc.extraction"), 0);
    await assert.rejects(extract(c, f, new FakeEx({ raises: new realEx.KeyRefused("AuthenticationError status=401") })),
      (e: Error) => e instanceof docs.Stopped && /refused the key/.test(e.message));
    await assert.rejects(extract(c, f, new FakeEx({ raises: new RangeError("tekst") })), RangeError);
    assert.equal(await count(c, "SELECT count(*) AS n FROM doc.extraction"), 0);
  }));

test("extract stops at its deadline without a call", () =>
  withConn(async (c) => {
    // the daily unit's 6 h: a tender not started before docs-extract's deadline is not sent (a kill could land
    // between a billed call and its row)
    const f = await tender(c);
    await fetched(c, f);
    const ex = new FakeEx();
    assert.equal((await extract(c, f, ex, { runS: 0 })).deferred, 1);
    assert.equal(ex.calls, 0);
    assert.equal(await count(c, "SELECT count(*) AS n FROM doc.extraction"), 0);
  }));

test("the docs steps fit the daily unit", () => {
  // docs-fetch, docs-convert and docs-extract run one after another in the daily unit, after about an hour of fetch,
  // sync, ingest and reports; systemd kills the unit at its TimeoutStartSec (a span such as "6h" or "5h 30min")
  const unit = fs.readFileSync(ROOT + "deploy/przetargi-daily.service", "utf8");
  const span = /^TimeoutStartSec=(.+)$/m.exec(unit)![1];
  assert.match(span, /^(\s*\d+\s*(h|min|s))+\s*$/);
  const seconds: Record<string, number> = { h: 3600, min: 60, s: 1 };
  const limit = [...span.matchAll(/(\d+)\s*(h|min|s)\b/g)].reduce((a, m) => a + Number(m[1]) * seconds[m[2]], 0);
  assert.ok(docs.RUN_S + convert.RUN_S + docs.EXTRACT_S + 3600 < limit);
});

test("budget reached makes no call", () =>
  withConn(async (c) => {
    // the owner's 50 USD/month: this month's spend + the worst case of the next tender must fit; last month's spend
    // does not count
    const f = await tender(c);
    await fetched(c, f);
    const now = real();
    const lastMonth = now.toZonedDateTimeISO("UTC").with({ day: 1 }).subtract({ days: 1 }).toInstant();
    for (const [t, usd, at] of [["a", 30, lastMonth], ["b", 49.6, now]] as const) {
      await c.query("INSERT INTO doc.extraction (tender_id, set_sha, model, status, schema_id, usd, at) " +
        "VALUES ($1, 'x', 'm', 'ok', 's1', $2, $3)", [t, usd, at.toString()]);
    }
    const ex = new FakeEx();
    await assert.rejects(extract(c, f, ex, { budget: 50 }), docs.BudgetReached);
    assert.equal(ex.calls, 0);
    await extract(c, f, ex, { budget: 50.2 });
    assert.equal(ex.calls, 1);
  }));

test("other platform recorded without a request", () =>
  withConn(async (c) => {
    const b = await cn(c, EXPLORE, 2, OPEN);
    await c.query("UPDATE notice SET platform_url = 'https://bip.example.pl/przetargi' WHERE bzp_number = $1", [b]);
    const none = () => assert.fail("no request for another platform");
    const http = { requests: 0, gapOf: none, download: none, get: none } as unknown as docs.DocsHttp;
    const stats = await docs.fetch(c, [b], { root: fs.mkdtempSync(path.join(os.tmpdir(), "docs-")), http, now: NOW });
    assert.equal(stats.other_platform, 1);
    assert.equal(stats.requests, 0);
  }));

test("safe names stay one path component", () => {
  assert.equal(docs.safe("../../etc/passwd"), "_.._etc_passwd");
  assert.ok(!docs.safe("a/b\\c").includes("/"));
  assert.equal(docs.safe("..."), "plik");
  assert.equal(docs.safe("Załącznik nr 1 (wzór).pdf"), "Załącznik nr 1 (wzór).pdf"); // Polish letters are word characters
});

test("prune deletes files of closed tenders only", () =>
  withConn(async (c) => {
    // /privacy: document text is kept until the offer deadline; the doc rows stay
    const f = await tender(c);
    f.install(FOUND);
    await fetch(c, f, [f.b], fake());
    assert.equal(await docs.prune(c, NOW, f.root), 0);
    assert.ok(fs.existsSync(path.join(f.root, f.tid)));
    const later = Temporal.Instant.from("2026-12-01T00:00:00Z"); // past OPEN's 2026-11-20 deadline
    assert.equal(await docs.prune(c, later, f.root), 1);
    assert.ok(!fs.existsSync(path.join(f.root, f.tid)));
    assert.equal((await row(c, f.tid)).status, "fetched");
  }));

test("adapter gets the deadline after an extension (I1)", () =>
  withConn(async (c) => {
    // platforms show the current deadline; matching on the CN's original one fails for every extended tender
    const f = await tender(c);
    const stub = f.install(FOUND);
    const seen: (Temporal.Instant | null)[] = [];
    stub.find = async (t) => (seen.push(t.deadline), FOUND);
    await update(c, f.tid, 1, "2026-11-10T00:00:00Z", "2026-11-27T10:00:00Z");
    await fetch(c, f, [f.b], fake());
    assert.deepEqual(seen.map((d) => d?.toString()), ["2026-11-27T10:00:00Z"]);
  }));

test("every adapter declares the owner's access mode (D11, owner decision 2026-12-11)", () => {
  assert.deepEqual(Object.fromEntries(ADAPTERS.map((a) => [a.DOMAINS[0], a.MODE])), {
    "ezamowienia.gov.pl": "auto", "ezamawiajacy.pl": "auto", "eb2b.com.pl": "auto", "logintrade.net": "on_demand",
    "platformazakupowa.pl": "link",
  });
});

/** A Getter (and DocsHttp) that fails the test on any call: robots.txt, a page, a download. */
const NO_NETWORK = {
  requests: 0,
  gapOf: async (url: string): Promise<number> => assert.fail(`robots.txt requested: ${url}`),
  get: async (url: string): Promise<never> => assert.fail(`page requested: ${url}`),
  download: async (url: string): Promise<never> => assert.fail(`file requested: ${url}`),
} as unknown as docs.DocsHttp;

test("a platformazakupowa tender is recorded with its BZP link and no request at all (D11 link, 2026-12-18)", () =>
  withConn(async (c) => {
    // the real adapters: the operator refused any automated retrieval, so no run, requested or forced, reaches it
    const b = await cn(c, EXPLORE, 7, OPEN);
    const link = "https://platformazakupowa.pl/transakcja/1408541";
    await c.query("UPDATE notice SET platform_url = $1 WHERE bzp_number = $2", [link, b]);
    const tid = (await db.one<any>(c, "SELECT tender_id FROM notice WHERE bzp_number = $1", [b])).tender_id;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "docs-"));
    for (const o of [{}, { requested: true }, { force: true }, { requested: true, force: true }]) {
      const stats = await docs.fetch(c, [b], { root, http: NO_NETWORK, now: NOW, ...o });
      assert.equal(stats.requests, 0);
    }
    assert.equal(await docs.request(c, b, NOW), "link"); // fetch_documents: never queued
    assert.equal(await count(c, "SELECT count(*) AS n FROM doc.request"), 0);
    const r = await row(c, tid);
    assert.deepEqual([r.status, r.reason, r.page_url, r.docs, r.set_sha], ["listed", "link", link, [], null]);
    const d = await docs.forTender(c, tid);
    assert.ok(cards.documentsText(d).startsWith("Dokumenty i składanie ofert: platformazakupowa.pl. Strona postępowania " +
      `z ogłoszenia BZP: ${link}.`));
    assert.deepEqual(fs.readdirSync(root), []);
  }));

test("what platformazakupowa listed before its operator's refusal is dropped on migrate; a link row stays", () =>
  withConn(async (c) => {
    const put = (tid: string, status: string, reason: string) => c.query(
      `INSERT INTO doc.tender (tender_id, bzp_number, platform, status, reason, page_url, docs, checked_at)
       VALUES ($1, $1, 'platformazakupowa.pl', $2, $3, 'https://platformazakupowa.pl/transakcja/1', '[]', $4)`,
      [tid, status, reason, NOW.toString()]);
    await put("old-list", "listed", "list");
    await put("old-unsupported", "unsupported", "not_found");
    await put("now-link", "listed", "link");
    await c.query("COMMENT ON SCHEMA app IS 'before'"); // the deploy that brings this docs.sql
    await db.migrate(c);
    assert.deepEqual((await db.rows<any>(c, "SELECT tender_id FROM doc.tender")).map((x) => x.tender_id), ["now-link"]);
  }));

const modes: [Mode, boolean, string, boolean | null][] = [
  ["list", false, "listed", null], ["list", true, "listed", null], // never a download, even when asked
  ["on_demand", false, "listed", null], // the nightly run only lists
  ["on_demand", true, "fetched", true], // a user's request reads past robots.txt
  ["auto", true, "fetched", false], // an auto platform keeps robots.txt for a requested tender too
];
for (const [mode, requested, status, past] of modes) {
  test(`the mode decides what is downloaded: ${mode}${requested ? ", requested" : ""}`, () =>
    withConn(async (c) => {
      const f = await tender(c);
      f.install(FOUND, mode);
      const http = new FakeHttp();
      await fetch(c, f, [f.b], http as unknown as docs.DocsHttp, { requested });
      const r = await row(c, f.tid);
      assert.equal(r.status, status);
      if (status === "listed") assert.equal(r.reason, mode);
      else assert.notEqual(r.set_sha, null);
      assert.deepEqual(http.past, past === null ? [] : [past, past]);
      if (status === "listed") {
        assert.deepEqual(r.docs.map((d) => d.fetched), [false, false]);
        assert.equal(r.page_url, FOUND.pageUrl);
      }
    }));
}

test("a request reads a listed tender again and closes", () =>
  withConn(async (c) => {
    const f = await tender(c);
    f.install(FOUND, "on_demand");
    await fetch(c, f, [f.b], fake());
    assert.equal((await row(c, f.tid)).status, "listed");
    assert.equal(await docs.request(c, f.b, NOW, { adapters: f.adapters }), "queued");
    assert.deepEqual(await docs.requested(c, NOW), [f.b]);
    await fetch(c, f, await docs.requested(c, NOW), fake(), { requested: true });
    await docs.requestsDone(c, [f.b], NOW);
    assert.equal((await row(c, f.tid)).status, "fetched");
    assert.deepEqual(await docs.requested(c, NOW), []);
    assert.equal(await docs.request(c, f.b, NOW, { adapters: f.adapters }), "already");
  }));

test("a deferred request stays queued", () =>
  withConn(async (c) => {
    const f = await tender(c);
    f.install(new Deferred("quiet"), "on_demand");
    await docs.request(c, f.b, NOW, { adapters: f.adapters });
    await fetch(c, f, [f.b], fake(), { requested: true });
    await docs.requestsDone(c, [f.b], NOW);
    assert.deepEqual(await docs.requested(c, NOW), [f.b]);
    assert.deepEqual(await docs.requested(c, NOW.add(docs.REQUEST_TTL)), []); // not retried forever
  }));

test("requests refused for list platforms and past the daily limit", () =>
  withConn(async (c) => {
    const f = await tender(c);
    const o = { adapters: f.adapters, maxPerDay: 1 };
    f.install(FOUND, "list");
    assert.equal(await docs.request(c, f.b, NOW, o), "list");
    assert.deepEqual(await docs.requested(c, NOW), []);
    f.install(FOUND, "on_demand");
    assert.equal(await docs.request(c, f.b, NOW, o), "queued");
    assert.equal(await docs.request(c, f.b, NOW, o), "queued"); // asked again while waiting: still queued, not "limit"
    const b2 = await cn(c, EXPLORE, 2, OPEN);
    await c.query("UPDATE notice SET platform_url = $1 WHERE bzp_number = $2", [URL_, b2]);
    assert.equal(await docs.request(c, b2, NOW, o), "limit");
    assert.equal(await docs.request(c, b2, NOW.add({ hours: 24, minutes: 1 }), o), "queued");
    const b3 = await cn(c, EXPLORE, 3, OPEN);
    assert.equal(await docs.request(c, b3, NOW, o), "other");
  }));

test("brief dates the extract and names its file set (audit Q10)", () =>
  withConn(async (c) => {
    // an extract of an older file set is served while the new one waits, and the agent must be able to say so
    const f = await tender(c);
    const [tid] = await fetched(c, f);
    await extract(c, f, new FakeEx());
    let d = (await docs.forTender(c, tid, "m"))!;
    assert.ok(d.fields_current && d.fields_at);
    assert.equal(typeof d.fields_at, "string"); // JSON-safe (ADR 0004 § 3.13): bid_plan's reply carries it
    assert.match(d.fields_at, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
    assert.ok(cards.documentsText(d).startsWith(`(co mówią dokumenty przetargu, stan z ${d.fields_at.slice(0, 10)}, z bieżącego zestawu plików)\n`));
    await c.query("UPDATE doc.tender SET set_sha = 'newer' WHERE tender_id = $1", [tid]);
    d = (await docs.forTender(c, tid, "m"))!;
    assert.deepEqual(d.fields, FakeEx.FIELDS);
    assert.ok(!d.fields_current);
    assert.match(cards.documentsText(d), /ze starszego zestawu plików; bieżący jeszcze nie odczytany/);
  }));
