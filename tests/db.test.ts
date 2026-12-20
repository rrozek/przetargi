// db.ts: connections, and db.ingest over a tmp raw tree built from verbatim fixtures (gzipped pages). Each test name
// says the regression it catches. Ingest commits one transaction per page, so its tests run on a fresh database each
// (`fresh`), not inside `withConn`'s rolled-back transaction.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { gzipSync } from "node:zlib";
import pg from "pg";
import * as bzp from "../src/bzp.ts";
import * as db from "../src/db.ts";
import { ROOT } from "../src/paths.ts";
import { createDatabase, testDsn, withConn } from "./helpers/db.ts";

const FIX = ROOT + "fixtures/bzp/";
const CN = "contract_notice_it72_criteria_2026-BZP-00388815";
const RESULT = "tender_result_notice_it72_2026-BZP-00514730";
const MULTI_RESULT = "tender_result_notice_multipart_mixed_2026-BZP-00516446";
const SINGLE_CN = "contract_notice_value_wadium_2026-BZP-00515030";

const rec = (name: string, over: Record<string, string> = {}) => ({
  ...JSON.parse(fs.readFileSync(FIX + `${name}.json`, "utf8"))[0],
  ...over,
});

function page(root: string, ntype: string, day: string, recs: unknown[], done = true, no = 0): string {
  const d = path.join(root, ntype, day);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, `page-${String(no).padStart(3, "0")}.json.gz`), gzipSync(JSON.stringify(recs)));
  if (done) fs.writeFileSync(path.join(d, ".done"), String(recs.length));
  return d;
}

/** Rows of one statement as value arrays. */
const q = async (c: db.Queryable, sql: string, ...values: unknown[]) =>
  (await c.query({ text: sql, values, rowMode: "array" })).rows;

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "przetargi-db-"));

let n = 0;
const open: pg.Client[] = [];
afterEach(async () => {
  for (const c of open.splice(0)) await c.end().catch(() => {});
});

/** A fresh empty database for one test; returns its DSN. */
const database = (tag: string) => createDatabase(`_${tag}${n++}`);

/** A connection to a fresh empty database, closed when the test ends. */
async function fresh(tag = "t"): Promise<pg.Client> {
  return connect(await database(tag));
}

async function connect(dsn: string): Promise<pg.Client> {
  const c = await db.connect(dsn);
  open.push(c);
  return c;
}

test("schema applies and times keep microseconds", async () => {
  await withConn(async (c) => {
    const r = await db.one<any>(c, "SELECT '2026-08-12 10:15:30.123456+00'::timestamptz AS t, 449519.49::numeric AS m, count(*) AS n FROM notice");
    assert.equal(db.iso(r.t), "2026-08-12T10:15:30.123456Z");
    assert.equal(r.m, 449519.49);
    assert.equal(r.n, 0);
  });
});

test("a result joins its CN by tender_id", async () => {
  const root = tmp();
  const c = await fresh();
  page(root, "ContractNotice", "2026-08-12", [rec(CN)]);
  page(root, "TenderResultNotice", "2026-11-02", [rec(RESULT)]);
  await db.ingest(c, root);
  assert.deepEqual(await q(c, "SELECT bzp_number, cn_bzp_number, cn_number, price_weight, winning_pln FROM result_lot"), [
    ["2026/BZP 00514730", "2026/BZP 00388815", "2026/BZP 00388815", 45.0, 449519.49],
  ]);
});

test("multipart prices stay in their part (I9)", async () => {
  const root = tmp();
  const c = await fresh();
  const tid = rec(MULTI_RESULT).tenderId;
  page(root, "ContractNotice", "2026-03-01", [rec("contract_notice_part_estimate_2026-BZP-00239044", { tenderId: tid })]);
  page(root, "TenderResultNotice", "2026-11-03", [rec(MULTI_RESULT)]);
  await db.ingest(c, root);
  const sql = "SELECT part_no, outcome, offers, winning_pln, estimate_pln, estimate_src FROM result_lot ORDER BY part_no";
  assert.deepEqual(await q(c, sql), [
    [1, "cancelled", null, null, 40000.0, "cn"],
    [2, "award", 2, 82542.78, 25000.0, "cn"],
  ]);
  // a single-part CN (estimate 184700.05): its criteria apply to every result part, its estimate (a price) to none;
  // each part keeps the result's own 4.5.5 value
  page(root, "ContractNotice", "2026-09-01", [rec(SINGLE_CN, { tenderId: tid, publicationDate: "2026-09-01T00:00:00Z" })]);
  await db.ingest(c, root);
  assert.deepEqual(await q(c, "SELECT part_no, price_weight, estimate_pln, estimate_src FROM result_lot ORDER BY part_no"), [
    [1, 60.0, 53003.6, "result"],
    [2, 60.0, 80325.0, "result"],
  ]);
});

test("a single-part CN estimate does not go onto result part 3", async () => {
  const root = tmp();
  const c = await fresh();
  const r = rec("tender_result_notice_section_v_subset_2026-BZP-00520918"); // one lot, part 3
  page(root, "ContractNotice", "2026-09-01", [rec(SINGLE_CN, { tenderId: r.tenderId })]);
  page(root, "TenderResultNotice", "2026-11-03", [r]);
  await db.ingest(c, root);
  assert.deepEqual(await q(c, "SELECT part_no, estimate_pln, estimate_src FROM result_lot"), [[3, 17564.42, "result"]]);
});

test("only the latest result notice per tender part", async () => {
  // Also within one second, for the result notice and the CN version it joins: the fraction decides, not the bzp
  // number (the earlier notice has the higher one).
  const root = tmp();
  const c = await fresh();
  const tid = rec(RESULT).tenderId;
  const cancelled = "tender_result_notice_cancelled_2026-BZP-00516880";
  page(root, "TenderResultNotice", "2026-10-01", [rec(cancelled, { tenderId: tid, publicationDate: "2026-10-01T00:00:00Z" })]);
  page(root, "TenderResultNotice", "2026-11-02", [rec(RESULT)]);
  await db.ingest(c, root);
  assert.deepEqual(await q(c, "SELECT bzp_number, outcome FROM result_lot"), [["2026/BZP 00514730", "award"]]);
  const stamp = "2026-11-05T10:00:00";
  page(root, "TenderResultNotice", "2026-11-05", [
    rec(cancelled, { tenderId: tid, publicationDate: `${stamp}Z`, bzpNumber: "2026/BZP 00600002" }),
    rec(RESULT, { publicationDate: `${stamp}.5Z`, bzpNumber: "2026/BZP 00600001" }),
  ]);
  page(root, "ContractNotice", "2026-11-05", [
    rec(CN, { tenderId: tid, publicationDate: `${stamp}Z`, bzpNumber: "2026/BZP 00388814" }),
    rec(CN, { tenderId: tid, publicationDate: `${stamp}.5Z`, bzpNumber: "2026/BZP 00388816" }),
  ]);
  await db.ingest(c, root);
  assert.deepEqual(await q(c, "SELECT bzp_number, outcome, cn_bzp_number FROM result_lot"), [
    ["2026/BZP 00600001", "award", "2026/BZP 00388816"],
  ]);
});

test("an older version of a notice is ignored", async () => {
  // Also within one second: BZP sends 0–7 fraction digits, and as text `…:00Z` sorted after `…:00.2371758Z`.
  const root = tmp();
  const c = await fresh();
  page(root, "ContractNotice", "2026-08-12", [rec(CN, { orderObject: "new" })]);
  page(root, "ContractNotice", "2026-08-13", [rec(CN, { orderObject: "old", publicationDate: "2026-01-01T00:00:00Z" })]);
  await db.ingest(c, root);
  assert.deepEqual(await q(c, "SELECT title FROM notice"), [["new"]]);
  page(root, "ContractNotice", "2026-09-01", [rec(CN, { orderObject: "later", publicationDate: "2026-09-01T10:00:00.2371758Z" })]);
  page(root, "ContractNotice", "2026-09-02", [rec(CN, { orderObject: "same second", publicationDate: "2026-09-01T10:00:00Z" })]);
  await db.ingest(c, root);
  assert.deepEqual(await q(c, "SELECT title FROM notice"), [["later"]]);
  // stored as Python stored it: the 7th fraction digit dropped
  assert.deepEqual(await q(c, "SELECT published_at FROM notice"), [["2026-09-01 10:00:00.237175+00"]]);
});

test("a result without a CN stays in result_lot", async () => {
  const root = tmp();
  const c = await fresh();
  page(root, "TenderResultNotice", "2026-11-02", [rec(RESULT)]);
  await db.ingest(c, root);
  assert.deepEqual(await q(c, "SELECT main_cpv, offers, cn_bzp_number, price_weight FROM result_lot"), [
    ["72000000-5", 6, null, null],
  ]);
});

const COUNTS = ["notice", "lot", "criterion"];
const counts = async (c: db.Queryable, tables = COUNTS) => Promise.all(tables.map((t) => q(c, `SELECT count(*) FROM ${t}`)));

test("a second ingest of a done day reads nothing and the counts stay", async () => {
  const root = tmp();
  const c = await fresh();
  page(root, "ContractNotice", "2026-08-12", [rec(CN)]);
  page(root, "TenderResultNotice", "2026-11-02", [rec(RESULT)]);
  assert.equal((await db.ingest(c, root)).files, 2);
  const before = await counts(c);
  assert.equal((await db.ingest(c, root)).files, 0);
  assert.deepEqual(await counts(c), before);
});

test("every notice is parsed", async () => {
  // No profile decides what is parsed: a filter would starve other users' pools (ADR 0001 T6).
  const root = tmp();
  const c = await fresh();
  page(root, "ContractNotice", "2026-08-12", [rec(CN), rec("contract_notice_cpv73_2026-BZP-00517340")]);
  page(root, "TenderResultNotice", "2026-11-02", [rec(RESULT)]);
  page(root, "NoticeUpdateNotice", "2026-10-29", [
    rec("notice_update_notice_deadline_2026-BZP-00514628"),
    rec("notice_update_notice_wadium_2026-BZP-00148398"),
  ]);
  await db.ingest(c, root);
  assert.deepEqual(await q(c, "SELECT notice_type, count(*), sum(parsed) FROM notice GROUP BY 1 ORDER BY 1"), [
    ["ContractNotice", 2, 2],
    ["NoticeUpdateNotice", 2, 2],
    ["TenderResultNotice", 1, 1],
  ]);
  assert.deepEqual(await q(c, "SELECT count(DISTINCT bzp_number) FROM lot"), [[3]]);
});

test("ingest runs without a profile", async () => {
  // B2: ingest must not need a profile (ADR 0001 T25): no user has one in this database.
  const root = tmp();
  const c = await fresh();
  page(root, "ContractNotice", "2026-08-12", [rec(CN)]);
  const stats = await db.ingest(c, root);
  assert.deepEqual(await q(c, "SELECT count(*) FROM app.profile"), [[0]]);
  assert.deepEqual([stats.rows.ContractNotice, (await q(c, "SELECT sum(parsed) FROM notice"))[0][0]], [1, 1]);
});

test("a corrupt page is skipped in a non-done day and throws in a done day", async () => {
  const root = tmp();
  const c = await fresh();
  const d = page(root, "ContractNotice", "2026-11-07", [rec(CN)], false);
  fs.writeFileSync(path.join(d, "page-001.json.gz"), Buffer.from("\x1f\x8bnot gzip", "latin1"));
  const stats = await db.ingest(c, root);
  assert.ok(stats.skipped === 1 && stats.rows.ContractNotice === 1);
  assert.equal((await db.ingest(c, root)).files, 1); // non-done pages are re-read every ingest
  fs.writeFileSync(path.join(d, ".done"), "1");
  await assert.rejects(db.ingest(c, root));
});

/** Polls `probe` until `ok` holds or 30 s pass. */
async function until(ok: () => Promise<boolean>): Promise<void> {
  const deadline = performance.now() + 30_000;
  while (!(await ok()) && performance.now() < deadline) await new Promise((r) => setTimeout(r, 50));
}

/** A promise and whether it has settled. */
function track<T>(p: Promise<T>) {
  const s = { done: false, p };
  p.then(
    () => (s.done = true),
    () => (s.done = true),
  );
  return s;
}

test("a failed rebuild keeps the index", async () => {
  // ADR 0001 T24, on committed state: a rebuild that clears or swaps `bzp` before every page is read leaves a partial
  // index when a done-day page turns out corrupt; a DROP of the old index inside the swap leaves every new reader
  // waiting behind one long reader; a rebuild needs an existing `bzp`; a rebuild touches schema `app` (user data).
  const root = tmp();
  page(root, "ContractNotice", "2026-08-12", [rec(CN)]);
  page(root, "TenderResultNotice", "2026-11-02", [rec(RESULT)]);
  const dsn = await database("t24");
  const index =
    "SELECT (SELECT count(*) FROM ingested), (SELECT count(*) FROM notice), (SELECT count(*) FROM lot), " +
    "(SELECT count(*) FROM result_lot)";
  const dropping =
    "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' " +
    "AND query LIKE 'DROP SCHEMA%'";
  const writer = await connect(dsn);
  const reader = await connect(dsn);
  await db.ingest(writer, root, { rebuildAll: true }); // the first index of a fresh database
  await writer.query("INSERT INTO app.report VALUES ('u', 1, 'raport', now())");
  const before = await q(reader, index);
  assert.deepEqual(before, [[2, 2, 2, 1]]);
  const bad = page(root, "NoticeUpdateNotice", "2026-11-03", []); // read after the CN page, before the result page
  fs.writeFileSync(path.join(bad, "page-000.json.gz"), Buffer.from("\x1f\x8bnot gzip", "latin1"));
  await assert.rejects(db.ingest(writer, root, { rebuildAll: true }));
  assert.deepEqual(await q(reader, index), before);
  assert.deepEqual(await q(writer, "SHOW search_path"), [["bzp"]]);
  page(root, "NoticeUpdateNotice", "2026-11-03", [rec("notice_update_notice_deadline_2026-BZP-00514628")]);
  await reader.query("BEGIN"); // a long reader holds the old index through the swap
  assert.deepEqual(await q(reader, "SELECT count(*) FROM lot"), [[2]]);
  const rebuild = track(db.ingest(writer, root, { rebuildAll: true }));
  const probe = await connect(dsn);
  await until(async () => rebuild.done || (await q(probe, dropping))[0][0] > 0);
  assert.deepEqual(await q(probe, dropping), [[1]]); // the writer waits on the reader's old tables
  await probe.query("SET statement_timeout = '2s'");
  assert.deepEqual(await q(probe, index), [[3, 3, 2, 1]]); // a new reader does not queue behind the DROP
  assert.ok(!rebuild.done);
  await reader.query("COMMIT");
  assert.equal((await rebuild.p).files, 3);
  assert.deepEqual(await q(writer, "SELECT nspname FROM pg_namespace WHERE nspname LIKE 'bzp%' ORDER BY 1"), [["bzp"]]);
  assert.deepEqual(await q(writer, "SELECT md FROM app.report"), [["raport"]]);
});

test("a non-PLN amount is counted, not dropped", async () => {
  const root = tmp();
  const c = await fresh();
  const r = rec(RESULT);
  r.htmlBody = r.htmlBody.replaceAll("449519,49 PLN", "449519,49 EUR");
  page(root, "TenderResultNotice", "2026-11-02", [r]);
  await db.ingest(c, root);
  assert.deepEqual(await q(c, "SELECT non_pln FROM notice"), [[3]]); // highest, winning and contract value carry the EUR amount
  assert.deepEqual(await q(c, "SELECT winning_pln FROM result_lot"), [[null]]);
  assert.equal(bzp.nonPln("Zgodnie z pkt 13 SWZ", "art. 255 PZP", "1 000,00 zł"), 0); // not currencies
});

test("money round-trips exactly", async () => {
  // ADR 0001 T7: money in real/float4 turned 449519.49 into 449519.5; numeric(15,2) keeps the grosze.
  await withConn(async (c) => {
    const amounts = [449519.49, 9542311706.12, 0.01];
    const notice = (b: string, wadium: number): db.StoredNotice => ({
      bzp_number: b, notice_type: "TenderResultNotice", tender_id: "t" + b, object_id: "o",
      published_at: "2026-11-02T00:00:00Z", page_path: "p", wadium_pln: wadium,
    });
    const lots = (b: string, xs: number[]) =>
      xs.map((a, i) => ({ bzp_number: b, part_no: i + 1, outcome: "award" as const, estimate_pln: a, lowest_pln: a, winning_pln: a, contract_pln: a }));
    await db.store(c, [[notice("R1", amounts[0]), lots("R1", amounts), []]]);
    await db.refresh(c);
    assert.deepEqual(await q(c, "SELECT wadium_pln::text FROM notice"), [["449519.49"]]);
    assert.deepEqual(
      await q(c, "SELECT estimate_pln::text, lowest_pln::text, winning_pln::text, contract_pln::text FROM lot ORDER BY part_no"),
      ["449519.49", "9542311706.12", "0.01"].map((t) => [t, t, t, t]),
    );
    assert.deepEqual(await q(c, "SELECT winning_pln, estimate_pln FROM result_lot ORDER BY part_no"), amounts.map((a) => [a, a]));
    await db.store(c, [[notice("R2", 0.1), lots("R2", [0.1, 0.2]), []]]);
    // double precision sums to 0.30000000000000004 (and float4 rounds 449519.49 above): only numeric(15,2) is exact
    assert.deepEqual(
      await q(
        c,
        "SELECT sum(estimate_pln)::text, sum(lowest_pln)::text, sum(winning_pln)::text, sum(contract_pln)::text, " +
          "sum(estimate_pln + wadium_pln)::text FROM lot JOIN notice USING (bzp_number) WHERE bzp_number = 'R2'",
      ),
      [["0.30", "0.30", "0.30", "0.30", "0.50"]],
    );
  });
});

test("the same number twice in one page keeps the last", async () => {
  // ADR 0001 T8: a page-batched writer inserted both versions of one notice (or failed on the duplicate key).
  const root = tmp();
  const c = await fresh();
  page(root, "ContractNotice", "2026-08-12", [
    rec(CN, { orderObject: "first" }),
    rec(CN, { orderObject: "second" }),
    rec(CN, { orderObject: "older", publicationDate: "2026-01-01T00:00:00Z" }),
  ]);
  await db.ingest(c, root);
  assert.deepEqual(await q(c, "SELECT title FROM notice"), [["second"]]);
  const stamp = "2026-09-01T10:00:00"; // one second: a fraction is later than none
  page(root, "ContractNotice", "2026-09-01", [
    rec(CN, { orderObject: "later", publicationDate: `${stamp}.2371758Z` }),
    rec(CN, { orderObject: "same second", publicationDate: `${stamp}Z` }),
  ]);
  await db.ingest(c, root);
  assert.deepEqual(await q(c, "SELECT title FROM notice"), [["later"]]);
  const [, lots, crit] = bzp.parseCn(rec(CN));
  assert.deepEqual(await q(c, "SELECT count(*) FROM lot"), [[lots.length]]);
  assert.deepEqual(await q(c, "SELECT count(*) FROM criterion"), [[crit.length]]);
});

/** Sessions waiting for db.LOCK in this database (pg_locks is cluster-wide). */
const waitingOnLock = async (c: db.Queryable) =>
  (
    await q(
      c,
      "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid = $1 " +
        "AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
      db.LOCK,
    )
  )[0][0];

/** `db.ingest` of `raw` in its own node process on `dsn`. */
async function ingestProcess(dsn: string, raw: string): Promise<{ code: number | null; err: string }> {
  const script =
    `import * as db from ${JSON.stringify(ROOT + "src/db.ts")}; const c = await db.connect(); ` +
    "try { await db.ingest(c, process.env.RAW); } finally { await c.end(); }";
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, PRZETARGI_DSN: dsn, RAW: raw },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let err = "";
  child.stderr.on("data", (b) => (err += b));
  const [code] = await once(child, "exit");
  return { code, err };
}

test("concurrent ingests serialise", async () => {
  // ADR 0001 T18: two ingests at once on committed state (a daily job during the boot ingest) hit a unique violation
  // or a deadlock on lot without the lock; a refresh of the populated view blocked every reader (plain, not
  // CONCURRENTLY).
  const raw = path.join(tmp(), "raw");
  page(raw, "ContractNotice", "2026-08-12", [rec(CN)]);
  page(raw, "TenderResultNotice", "2026-11-02", [rec(RESULT)], false); // re-read by both, so both refresh
  const dsn = await database("t18");
  const holder = await connect(dsn);
  let procs: Promise<{ code: number | null; err: string }>[] = [];
  await db.exclusive(holder, async () => {
    // both start while the lock is held, so they really run at once
    procs = [ingestProcess(dsn, raw), ingestProcess(dsn, raw)];
    await until(async () => (await waitingOnLock(holder)) >= 2);
    assert.equal(await waitingOnLock(holder), 2);
  });
  const outs = await Promise.all(procs);
  assert.deepEqual(outs.map((o) => o.code), [0, 0], JSON.stringify(outs));
  const one = await fresh("t18one");
  await db.ingest(one, raw); // one ingest of the same store
  const tables = ["ingested", "notice", "lot", "criterion", "cpv", "result_lot"];
  assert.deepEqual(await counts(holder, tables), await counts(one, tables));
  // the populated view is refreshed while a reader holds it: a plain refresh waits for the reader and times out
  const reader = await connect(dsn);
  const writer = await connect(dsn);
  await reader.query("BEGIN");
  await reader.query("SELECT count(*) FROM result_lot");
  await writer.query("SET lock_timeout = '2s'");
  assert.equal((await db.ingest(writer, raw)).files, 1); // the non-done page again, so result_lot is refreshed
  await reader.query("COMMIT");
});

test("the fingerprint read and the swap happen under the writer lock", async () => {
  // Two ingests started after a schema.sql change (the boot ingest and the daily timer) both read the old fingerprint
  // before the lock and both rebuilt the index, ~40 min each (review round 2, A6); a swap outside the lock let a plain
  // ingest queued behind the rebuild write into the old index during the DROP (round 2, C7).
  const root = tmp();
  page(root, "ContractNotice", "2026-08-12", [rec(CN)]);
  const dsn = await database("a6");
  const holder = await connect(dsn);
  const writer = await connect(dsn);
  await db.ingest(holder, root, { rebuildAll: true });
  await holder.query("COMMENT ON SCHEMA bzp IS 'an older schema.sql'");
  let late: Promise<db.IngestStats> | undefined;
  await db.exclusive(holder, async () => {
    // a rebuild runs
    late = db.ingest(writer, root);
    await until(async () => (await waitingOnLock(holder)) >= 1);
    assert.equal(await waitingOnLock(holder), 1);
    await holder.query(`COMMENT ON SCHEMA bzp IS '${db.fingerprint()}'`); // the rebuild is done
  });
  assert.equal((await late!).rebuild, false);
  await withConn(async (c) => {
    await assert.rejects(db.swap(c), /writer lock/);
  });
});

test("the refresh catches up after a run that died before it", async () => {
  // Review of ADR 0001 commit 3: a run that committed pages and died before its refresh left result_lot behind the
  // tables for good, because the next run read no page and skipped the refresh; and an ingest of an empty store left
  // the view unpopulated, so reading it failed.
  const root = tmp();
  const c = await fresh();
  assert.equal((await db.ingest(c, path.join(root, "empty"))).files, 0);
  assert.deepEqual(await q(c, "SELECT count(*) FROM result_lot"), [[0]]);
  page(root, "ContractNotice", "2026-08-12", [rec(CN)]);
  await db.ingest(c, root);
  page(root, "TenderResultNotice", "2026-11-02", [rec(RESULT)]);
  // the run dies at its refresh: an event trigger fails every REFRESH MATERIALIZED VIEW in this database
  await c.query(
    "CREATE FUNCTION public.dies() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'died'; END $$; " +
      "CREATE EVENT TRIGGER dies ON ddl_command_start WHEN TAG IN ('REFRESH MATERIALIZED VIEW') EXECUTE FUNCTION public.dies()",
  );
  await assert.rejects(db.ingest(c, root), /died/); // the page is committed, the refresh never ran
  await c.query("DROP EVENT TRIGGER dies");
  assert.equal((await db.ingest(c, root)).files, 0);
  assert.deepEqual(await q(c, "SELECT bzp_number FROM result_lot"), [["2026/BZP 00514730"]]);
});

test("a changed schema rebuilds the index", async () => {
  // CREATE … IF NOT EXISTS never replaced a changed view, table or CHECK, so a deployed index silently kept the old
  // definition (review round 1, X4); an index from before the fingerprint was never rebuilt either.
  const root = tmp();
  const c = await fresh();
  page(root, "ContractNotice", "2026-08-12", [rec(CN)]);
  page(root, "TenderResultNotice", "2026-11-02", [rec(RESULT)]);
  assert.equal((await db.ingest(c, root)).rebuild, false);
  const before = await db.rows<any>(c, "SELECT * FROM result_lot");
  const changed = path.join(root, "schema.sql");
  const sql = fs.readFileSync(db.SCHEMA_FILE, "utf8");
  assert.ok(sql.includes("SELECT r.bzp_number, r.tender_id,"));
  fs.writeFileSync(changed, sql.replace("SELECT r.bzp_number, r.tender_id,", "SELECT r.bzp_number, r.tender_id, 1 AS changed_column,"));
  const files = { ...db.FILES, schema: changed };
  const stats = await db.ingest(c, root, { files });
  assert.ok(stats.rebuild && stats.files === 2);
  assert.match((await q(c, "SELECT pg_get_viewdef('result_lot')"))[0][0], /changed_column/);
  const after = await db.rows<any>(c, "SELECT * FROM result_lot");
  assert.deepEqual(after.map(({ changed_column, ...r }) => (assert.equal(changed_column, 1), r)), before);
  assert.equal((await db.ingest(c, root, { files })).rebuild, false);
  await c.query("COMMENT ON SCHEMA bzp IS NULL");
  assert.equal((await db.ingest(c, root, { files })).rebuild, true);
});

test("the session timezone is UTC whatever the server default", async () => {
  // Reports print and cast dates in the session zone; on a Europe/Warsaw server a 23:30Z notice moved to the next day
  // and the comparables window shifted by 1-2 h (review round 2, F4).
  const dsn = await database("tz");
  const admin = new pg.Client({ connectionString: dsn });
  await admin.connect();
  await admin.query("DO $$ BEGIN EXECUTE format('ALTER DATABASE %I SET timezone = ''Europe/Warsaw''', current_database()); END $$");
  await admin.end();
  const plain = new pg.Client({ connectionString: dsn });
  await plain.connect();
  assert.deepEqual(await q(plain, "SHOW timezone"), [["Europe/Warsaw"]]);
  await plain.end();
  const c = await connect(dsn);
  assert.deepEqual(await q(c, "SHOW timezone"), [["UTC"]]);
  assert.deepEqual(await q(c, "SELECT '2026-01-01T23:30:00Z'::timestamptz::date"), [["2026-01-01"]]);
});

test("a changed app.sql is applied without a rebuild", async () => {
  // The `app` DDL sat in the fingerprinted schema.sql: an additive `app` change cost a ~40 min index rebuild and took
  // the service down for it (review commits 7-8, M1).
  const root = tmp();
  const c = await fresh();
  page(root, "ContractNotice", "2026-08-12", [rec(CN)]);
  assert.equal((await db.ingest(c, root)).rebuild, false);
  const changed = path.join(root, "app.sql");
  fs.writeFileSync(changed, fs.readFileSync(db.FILES.app, "utf8") + "ALTER TABLE app.report ADD COLUMN IF NOT EXISTS probe int;\n");
  assert.equal((await db.ingest(c, root, { files: { ...db.FILES, app: changed } })).rebuild, false);
  assert.deepEqual(
    await q(
      c,
      "SELECT count(*) FROM information_schema.columns WHERE table_schema = 'app' AND table_name = 'report' AND column_name = 'probe'",
    ),
    [[1]],
  );
});

test("a new read index is added to the stored index by migrate, without a rebuild", async () => {
  const c = await fresh();
  const names = async () => (await q(c, "SELECT indexname FROM pg_indexes WHERE schemaname = 'bzp'")).flat();
  assert.deepEqual(await db.migrate(c), { rebuildPending: false });
  await c.query("DROP INDEX bzp.notice_published, bzp.result_lot_award_read");
  await c.query("COMMENT ON SCHEMA app IS 'before indexes.sql'");
  assert.deepEqual(await db.migrate(c), { rebuildPending: false });
  assert.ok((await names()).includes("notice_published") && (await names()).includes("result_lot_award_read"));
});

test("migrate applies app.sql without reading a page, and leaves a changed schema.sql to ingest's rebuild (review m1)", async () => {
  // The auth service calls app.sql's functions: a new auth image started before the slow ingest applied them failed
  // every sign-up until it did.
  const root = tmp();
  const c = await fresh();
  assert.deepEqual(await db.migrate(c), { rebuildPending: false }); // a fresh volume: the whole schema, no pages
  assert.deepEqual(await q(c, "SELECT count(*) FROM notice"), [[0]]);
  page(root, "ContractNotice", "2026-08-12", [rec(CN)]);
  assert.equal((await db.ingest(c, root)).rebuild, false);
  const app = path.join(root, "app.sql");
  fs.writeFileSync(app, fs.readFileSync(db.FILES.app, "utf8") + "ALTER TABLE app.report ADD COLUMN IF NOT EXISTS probe int;\n");
  const schema = path.join(root, "schema.sql");
  fs.writeFileSync(schema, fs.readFileSync(db.SCHEMA_FILE, "utf8") + "\n-- changed\n");
  const indexes = path.join(root, "indexes.sql");
  fs.writeFileSync(indexes, fs.readFileSync(db.FILES.indexes, "utf8") + "CREATE INDEX IF NOT EXISTS probe ON notice(column_of_the_rebuild);\n");
  const files = { ...db.FILES, app, schema, indexes };
  const comment = await q(c, "SELECT obj_description('bzp'::regnamespace, 'pg_namespace')");
  assert.deepEqual(await db.migrate(c, files), { rebuildPending: true });
  assert.deepEqual(
    await q(c, "SELECT count(*) FROM information_schema.columns WHERE table_schema = 'app' AND table_name = 'report' AND column_name = 'probe'"),
    [[1]],
  );
  assert.deepEqual(await q(c, "SELECT obj_description('bzp'::regnamespace, 'pg_namespace')"), comment); // still the old index
  assert.equal((await db.ingest(c, root, { files: { ...files, indexes: db.FILES.indexes } })).rebuild, true);
});

test("a connection or an idle pooled one the server terminates does not end the process", async () => {
  const dsn = await testDsn();
  const c = await db.connect(dsn);
  const p = db.pool(1, dsn);
  const idle = await p.connect();
  const pids = [(await c.query("SELECT pg_backend_pid() AS pid")).rows[0].pid, (await idle.query("SELECT pg_backend_pid() AS pid")).rows[0].pid];
  idle.release();
  const admin = await db.connect(dsn);
  await admin.query("SELECT pg_terminate_backend(pid) FROM unnest($1::int[]) AS pid", [pids]);
  await new Promise((r) => setTimeout(r, 300)); // the "error" events arrive; without listeners they would be uncaught
  await assert.rejects(c.query("SELECT 1"));
  assert.equal((await p.query("SELECT 1 AS one")).rows[0].one, 1); // the pool opened a fresh connection
  await p.end();
  await admin.end();
});

test("migrate on a current index does not wait for the ingest lock (a compose up during the daily ingest)", async () => {
  const dsn = await testDsn();
  const holder = await db.connect(dsn);
  const c = await db.connect(dsn);
  try {
    await db.migrate(c); // the SQL applied once, as after the previous deploy
    await holder.query("SELECT pg_advisory_lock($1)", [db.LOCK]); // an ingest refreshing result_lot,
    // inside its transaction, holding the catalog rows app.sql's grants update (as REFRESH ... CONCURRENTLY does)
    await holder.query("BEGIN; GRANT SELECT ON bzp.notice TO serve; GRANT SELECT ON bzp.lot TO serve");
    const r = await Promise.race([
      db.migrate(c).then(() => "done"),
      new Promise((res) => setTimeout(() => res("blocked"), 5000)),
    ]);
    assert.equal(r, "done");
  } finally {
    await holder.query("ROLLBACK");
    await holder.query("SELECT pg_advisory_unlock($1)", [db.LOCK]);
    await holder.end();
    await c.end();
  }
});

test("migrate applies changed app.sql on a current index and records it in schema app's comment", async () => {
  const dsn = await testDsn();
  const c = await db.connect(dsn);
  try {
    await db.migrate(c);
    await c.query("COMMENT ON SCHEMA app IS 'stale'"); // the SQL of an older deploy
    await db.migrate(c);
    const r = await c.query<{ d: string }>("SELECT obj_description(oid, 'pg_namespace') AS d FROM pg_namespace WHERE nspname = 'app'");
    assert.equal(r.rows[0]?.d, db.sqlFingerprint());
  } finally {
    await c.end();
  }
});
