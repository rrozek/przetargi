// fetch.ts on a curl stub; pages are the verbatim fixtures. Each test name says the regression it catches.
import assert from "node:assert/strict";
import cp from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { gunzipSync } from "node:zlib";
import * as fetch from "../src/fetch.ts";
import { ROOT } from "../src/paths.ts";

const FIX = ROOT + "fixtures/bzp/";
const PAGE1 = fs.readFileSync(FIX + "list_contract_notice_2026-11-02_pagesize2_page1.json");
const PAGE2 = fs.readFileSync(FIX + "list_contract_notice_2026-11-02_pagesize2_page2_searchafter.json");
const EMPTY = fs.readFileSync(FIX + "list_empty_bad_searchafter.json");
const PAST = Temporal.PlainDate.from("2026-11-02");
const CN = "ContractNotice";
const NOW = Temporal.Instant.from("2026-12-17T12:00:00Z");
const now = () => NOW;
const TODAY = Temporal.PlainDate.from("2026-12-17");

/** An answer: [http code (with " <retry-after>"), body, curl exit code?] or an Error the run throws. */
type Answer = [string | number, Buffer | string, number?] | Error;

/** Replaces curl and sleep: answers in order; records each request's query and every sleep. */
function curl(t: TestContext, ...answers: Answer[]) {
  const calls: Record<string, string>[] = [];
  const slept: number[] = [];
  t.mock.method(fetch.io, "run", async (argv: string[]) => {
    calls.push(Object.fromEntries(new globalThis.URL(argv.at(-1)!).searchParams));
    const a = answers.shift();
    if (a === undefined) throw new Error("no answer left");
    if (a instanceof Error) throw a;
    const [code, body, rc = 0] = a;
    return { status: rc, stdout: Buffer.concat([Buffer.from(body), Buffer.from(`${fetch.MARK}${code} `)]), stderr: Buffer.alloc(0) };
  });
  t.mock.method(fetch.io, "sleep", async (s: number) => {
    slept.push(s);
  });
  t.mock.method(fetch.io, "log", () => {});
  return { calls, slept };
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "przetargi-fetch-"));
const dayDir = (root: string, day = PAST) => path.join(root, CN, day.toString());
const opts = (root: string) => ({ root, pageSize: 2, now });

test("a done day makes no request (I5)", async (t) => {
  const root = tmp();
  fs.mkdirSync(dayDir(root), { recursive: true });
  fs.writeFileSync(path.join(dayDir(root), ".done"), "4");
  const stub = curl(t, new Error("re-download of a done day"));
  assert.equal(await fetch.fetchDay(PAST, CN, opts(root)), 0);
  assert.deepEqual(stub.calls, []);
});

test("SearchAfter is the last objectId, and a short page ends the day", async (t) => {
  const root = tmp();
  const short = Buffer.from(JSON.stringify(JSON.parse(PAGE2.toString()).slice(0, 1)));
  const stub = curl(t, [200, PAGE1], [200, short], new Error("request after a short page"));
  assert.equal(await fetch.fetchDay(PAST, CN, opts(root)), 3);
  assert.equal(stub.calls.length, 2); // short page ends the day: no third request
  assert.ok(!("SearchAfter" in stub.calls[0]));
  assert.equal(stub.calls[1].SearchAfter, JSON.parse(PAGE1.toString()).at(-1).objectId);
  const d = dayDir(root);
  assert.deepEqual(gunzipSync(fs.readFileSync(path.join(d, "page-000.json.gz"))), PAGE1); // verbatim, backfill layout
  assert.deepEqual(gunzipSync(fs.readFileSync(path.join(d, "page-001.json.gz"))), short);
  assert.equal(fs.readFileSync(path.join(d, ".done"), "utf8"), "3");
});

test("an empty page ends the day", async (t) => {
  const root = tmp();
  const stub = curl(t, [200, PAGE1], [200, PAGE2], [200, EMPTY]);
  assert.equal(await fetch.fetchDay(PAST, CN, opts(root)), 4);
  assert.equal(stub.calls.length, 3);
  assert.equal(fs.readFileSync(path.join(dayDir(root), ".done"), "utf8"), "4");
});

test("today is never done (I6)", async (t) => {
  const root = tmp();
  curl(t, [200, EMPTY]);
  await fetch.fetchDay(TODAY, CN, opts(root));
  assert.ok(fs.existsSync(path.join(dayDir(root, TODAY), "page-000.json.gz")));
  assert.ok(!fs.existsSync(path.join(dayDir(root, TODAY), ".done")));
});

for (const code of [400, 401, 404]) {
  test(`${code} and other 4xx not retried`, async (t) => {
    const root = tmp();
    const stub = curl(t, [code, fs.readFileSync(FIX + "error_400_pagesize_over_500.json")], [200, EMPTY]);
    await assert.rejects(fetch.fetchDay(PAST, CN, opts(root)), (e: Error) => e instanceof fetch.FetchError && e.message.includes(`HTTP ${code}`));
    assert.equal(stub.calls.length, 1);
  });
}

test("5xx and 403 retried, then ok", async (t) => {
  const root = tmp();
  const stub = curl(t, [503, "busy"], [403, "<html>"], [200, EMPTY]);
  assert.equal(await fetch.fetchDay(PAST, CN, opts(root)), 0);
  assert.equal(stub.calls.length, 3);
  assert.equal(fs.readFileSync(path.join(dayDir(root), ".done"), "utf8"), "0");
});

test("gives up after ATTEMPTS", async (t) => {
  curl(t, ...Array.from({ length: fetch.ATTEMPTS }, (): Answer => [502, ""]));
  await assert.rejects(fetch.get({ NoticeType: CN, PageSize: 2 }), /giving up/);
});

test("a failure mid-day leaves no .done (I6)", async (t) => {
  const root = tmp();
  curl(t, [200, PAGE1], [400, '{"error":"x"}']);
  await assert.rejects(fetch.fetchDay(PAST, CN, opts(root)), fetch.FetchError);
  const d = dayDir(root);
  assert.deepEqual(fs.readdirSync(d).sort(), ["page-000.json.gz"]); // no .done, no .tmp, no page-001
});

test("the page write is atomic: no partial page on failure", async (t) => {
  // Test audit 9 (I6): writing page-NNN.json.gz directly left a truncated page after a kill mid-write.
  const root = tmp();
  curl(t, [200, PAGE1]);
  t.mock.method(fs, "renameSync", () => {
    throw new Error("killed mid-write");
  });
  await assert.rejects(fetch.fetchDay(PAST, CN, opts(root)), /killed mid-write/);
  assert.deepEqual(fs.readdirSync(dayDir(root)), []); // neither the page nor its .tmp
});

test("backoff is full jitter, capped", async (t) => {
  // Test audit 16: a fixed wait (no jitter) or an uncapped exponential backoff went unnoticed.
  const stub = curl(t, ...Array.from({ length: 8 }, (): Answer => [502, ""])); // 5 * 2**7 = 640 s > CAP_S
  t.mock.method(fetch.io, "uniform", (lo: number, hi: number) => lo + (hi - lo) / 2);
  await assert.rejects(fetch.get({ NoticeType: CN, PageSize: 2 }, 8), /giving up/);
  assert.deepEqual(
    stub.slept.filter((_s, i) => i % 2 === 1),
    Array.from({ length: 7 }, (_x, a) => Math.min(fetch.CAP_S, fetch.BASE_S * 2 ** a) / 2),
  );
});

test("a non-list body writes nothing", async (t) => {
  const root = tmp();
  curl(t, [200, '{"not": "a list"}']);
  await assert.rejects(fetch.fetchDay(PAST, CN, opts(root)), fetch.FetchError);
  assert.deepEqual(fs.readdirSync(dayDir(root)), []);
});

test("Retry-After honoured", async (t) => {
  const stub = curl(t, ["429 77", ""], [200, EMPTY]);
  assert.deepEqual(await fetch.get({ NoticeType: CN, PageSize: 2 }), EMPTY);
  assert.ok(stub.slept.includes(77)); // server-requested wait beats the jitter (≤ 5 s on attempt 0)
});

test("a curl timeout is retried, then ok", async (t) => {
  const stub = curl(t, ["000", "", 28], [200, EMPTY]); // curl prints http_code 000 on timeout/network failure
  assert.deepEqual(await fetch.get({ NoticeType: CN, PageSize: 2 }), EMPTY);
  assert.equal(stub.calls.length, 2);
});

test("a non-JSON 200 is retried, then ok", async (t) => {
  const stub = curl(t, [200, "<html>maintenance</html>"], [200, EMPTY]);
  assert.deepEqual(await fetch.get({ NoticeType: CN, PageSize: 2 }), EMPTY);
  assert.equal(stub.calls.length, 2);
});

test("no sleep after the final attempt", async (t) => {
  const stub = curl(t, ...Array.from({ length: fetch.ATTEMPTS }, (): Answer => [502, ""]));
  await assert.rejects(fetch.get({ NoticeType: CN, PageSize: 2 }), /giving up/);
  assert.equal(stub.slept.length, 2 * fetch.ATTEMPTS - 1); // a gap per attempt, a backoff between attempts only
});

test("a fetch crossing midnight does not seal today", async (t) => {
  const root = tmp();
  const day = Temporal.PlainDate.from("2026-11-06");
  let clock = Temporal.Instant.from("2026-11-06T23:59:59Z");
  curl(t, [200, EMPTY]);
  const run = fetch.io.run;
  t.mock.method(fetch.io, "run", async (argv: string[]) => {
    const out = await run(argv);
    clock = Temporal.Instant.from("2026-11-07T00:00:01Z");
    return out;
  });
  await fetch.fetchDay(day, CN, { root, pageSize: 2, now: () => clock });
  assert.ok(!fs.existsSync(path.join(dayDir(root, day), ".done")));
});

test("the default root is repo-anchored, not cwd", () => {
  assert.equal(fetch.ROOT, path.join(ROOT, "data", "raw", "bzp"));
});

/** Holds `file` the way deploy/sync_raw.sh does (fcntl.flock on fd 9) until the returned release is called. */
async function syncRawHolds(file: string): Promise<() => void> {
  const script = `exec 9>"$1"; python3 -c 'import fcntl; fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)' && echo held && exec sleep 60`; // exec: the killed pid is the one holding fd 9
  const child = cp.spawn("bash", ["-c", script, "_", file], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => child.stdout.once("data", (b) => resolve([String(b)])));
  assert.equal(line.trim(), "held");
  return () => child.kill("SIGKILL");
}

/** Exit code of deploy/sync_raw.sh's lock step on `file` (0 = it got the lock). */
const syncRawTries = (file: string) =>
  cp.spawnSync("bash", ["-c", `exec 9>"$1"; python3 -c 'import fcntl; fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)'`, "_", file], {
    stdio: "ignore",
  }).status;

test("the lock is derived from the root, so two checkouts and sync_raw.sh share it", async (t) => {
  const base = tmp();
  const root = path.join(base, "raw", "bzp"); // any checkout passing --root here locks the same file
  fs.mkdirSync(root, { recursive: true });
  const lock = path.join(base, "raw", "fetch.lock");
  const release = await syncRawHolds(lock);
  try {
    await assert.rejects(fetch.fetch({ since: PAST, root, now }), /another fetch/);
  } finally {
    release();
  }
  await new Promise((r) => setTimeout(r, 200)); // the killed holder's descriptor is closed
  await fetch.fetch({ since: PAST.add({ days: 36500 }), root, now }); // released: the next fetch runs (empty range)
  // and while a fetch runs, sync_raw.sh is refused; after it, sync_raw.sh gets the lock
  const during: (number | null)[] = [];
  curl(t, [200, EMPTY], [200, EMPTY], [200, EMPTY]);
  const run = fetch.io.run;
  t.mock.method(fetch.io, "run", async (argv: string[]) => {
    during.push(syncRawTries(lock));
    return run(argv);
  });
  await fetch.fetch({ since: TODAY, root, now });
  assert.deepEqual(during, [1, 1, 1]);
  assert.equal(syncRawTries(lock), 0);
});

/** A curl stub answering every request with an empty page; returns the days each fetch requested. */
function emptyPages(t: TestContext, floor?: Temporal.PlainDate) {
  const days: Temporal.PlainDate[] = [];
  t.mock.method(fetch.io, "run", async (argv: string[]) => {
    const day = Temporal.PlainDate.from(new globalThis.URL(argv.at(-1)!).searchParams.get("PublicationDateFrom")!);
    if (floor && Temporal.PlainDate.compare(day, floor) < 0) throw new Error(`walked back to ${day}`);
    days.push(day);
    return { status: 0, stdout: Buffer.concat([EMPTY, Buffer.from(`${fetch.MARK}200 `)]), stderr: Buffer.alloc(0) };
  });
  t.mock.method(fetch.io, "sleep", async () => {});
  t.mock.method(fetch.io, "log", () => {});
  return days;
}

const oldest = (days: Temporal.PlainDate[]) => days.reduce((a, b) => (Temporal.PlainDate.compare(a, b) <= 0 ? a : b));

test("an explicit since is remembered, so the daily run does not walk back to 2021", async (t) => {
  // Onboarding fetches two years with --since; the daily `run` (no --since) then fetched back to 2021 (hours, GBs).
  const root = path.join(tmp(), "raw", "bzp");
  const since = TODAY.subtract({ days: 5 });
  const days = emptyPages(t, since);
  await fetch.fetch({ since, root, now });
  assert.ok(oldest(days).equals(since));
  days.length = 0;
  await fetch.fetch({ root, now }); // done days make no request; any day before `since` throws in the stub
  assert.ok(oldest(days).equals(TODAY));
});

test("a copied store without a since file starts at its oldest day", async (t) => {
  // A store copied from someone else has no fetch.since; the first run fetched back to 2021.
  const root = path.join(tmp(), "raw", "bzp");
  const first = TODAY.subtract({ days: 4 });
  fs.mkdirSync(path.join(root, CN, first.toString()), { recursive: true });
  const days = emptyPages(t);
  await fetch.fetch({ root, now });
  assert.ok(oldest(days).equals(first));
});

test("a refused fetch does not change the remembered since", async () => {
  // --since was written before the lock, so a refused (or mistyped and aborted) fetch moved the range for good.
  const root = path.join(tmp(), "raw", "bzp");
  fs.mkdirSync(path.dirname(root), { recursive: true });
  const release = await syncRawHolds(path.join(path.dirname(root), "fetch.lock"));
  try {
    await assert.rejects(fetch.fetch({ since: Temporal.PlainDate.from("2015-01-01"), root, now }), fetch.FetchError);
  } finally {
    release();
  }
  assert.ok(!fs.existsSync(path.join(path.dirname(root), "fetch.since")));
});

// R3 (docs/architecture.md): the curl argv is GET-only to the BZP endpoint. A runtime check: the argv is built at run
// time, so lint cannot see it.
const BZP_URL = "https://ezamowienia.gov.pl/mo-board/api/v1/notice";
const WRITE_SHORT = new Set("XdFTK"); // -K/--config reads more options from a file
const WRITE_LONG = new Set([
  "--request", "--data", "--data-raw", "--data-binary", "--data-urlencode", "--data-ascii", "--json", "--form",
  "--upload-file", "--config",
]);

function checkR3(argv: string[], url: string): string[] {
  // curl joins short flags and values (-XPOST, -sd@f), so any write letter in a single-dash token counts
  const out = argv
    .filter((a) => WRITE_LONG.has(a.split("=")[0]) || (a[0] === "-" && a[1] !== "-" && [...a.slice(1)].some((c) => WRITE_SHORT.has(c))))
    .map((a) => `write flag ${a}`);
  if (argv[1] !== "-q") out.push("argv[1] is not -q"); // curl reads ~/.curlrc unless -q is the very first argument
  const urls = argv.filter((a) => a.startsWith("http://") || a.startsWith("https://"));
  if (urls.length !== 1 || !urls[0].startsWith(url + "?")) out.push(`url args ${urls} not exactly one starting with ${url}?`);
  return out;
}

test("R2: fetch.URL is the BZP endpoint", () => {
  assert.equal(fetch.URL, BZP_URL);
});

test("R3: the curl argv is GET-only", () => {
  assert.deepEqual(checkR3(fetch.curlArgv({ NoticeType: "ContractNotice", PageSize: 2 }), fetch.URL), []);
});

test("R3 check catches planted write flags", () => {
  const ok = ["curl", "-q", "-sS", BZP_URL + "?NoticeType=ContractNotice"];
  assert.deepEqual(checkR3(ok, BZP_URL), []);
  for (const extra of [["-X", "POST"], ["--data=x"], ["-XPOST"], ["-dfoo"], ["-sd@body"], ["--json", "{}"],
    ["--data-urlencode", "a=b"], ["--data-ascii", "a"], ["-K", "cfg"], ["--config=cfg"]]) {
    assert.ok(checkR3([...ok, ...extra], BZP_URL).length, extra.join(" "));
  }
  assert.ok(checkR3(["curl", "-sS", "-q", BZP_URL + "?a"], BZP_URL).length); // -q not first: ~/.curlrc still read
  assert.ok(checkR3(["curl", "-q", "https://evil.example/?a"], BZP_URL).length);
  assert.ok(checkR3(["curl", BZP_URL], BZP_URL).length); // no query string
});
