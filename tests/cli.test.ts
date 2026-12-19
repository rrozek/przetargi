// cli.ts wiring (ADR 0002 steps, the mail outbox contract): which tenders docs-fetch takes, that it prunes first, the
// budget docs-extract gets, what mail-outbox prints. The steps themselves are docs.test's and store.test's. Each test
// name says the regression it catches.
import assert from "node:assert/strict";
import fs from "node:fs";
import { mock, test } from "node:test";
import _ from "lodash";
import * as bzp from "../src/bzp.ts";
import * as cli from "../src/cli.ts";
import * as db from "../src/db.ts";
import * as docs from "../src/docs.ts";
import { ROOT } from "../src/paths.ts";
import * as profile from "../src/profile.ts";
import * as store from "../src/store.ts";
import { withConn } from "./helpers/db.ts";
import { SOURCES } from "../src/grants/calls.ts";
import { response, scripted } from "./helpers/platforms.ts";

type Conn = Parameters<Parameters<typeof withConn>[0]>[0];

const CORE = "contract_notice_it72_criteria_2026-BZP-00388815"; // 72*, closed
const EXPLORE = "contract_notice_cpv73_2026-BZP-00517340"; // 73*
const FUTURE = { submittingOffersDate: "2099-01-02T10:00:00Z" }; // open whenever the suite runs: the CLI reads the clock

/** Stores a fixture CN; `i` gives it its own bzp number and tender (a copy). */
async function cn(c: Conn, name: string, i: number, over: Record<string, unknown> = {}): Promise<string> {
  let r = { ...JSON.parse(fs.readFileSync(ROOT + `fixtures/bzp/${name}.json`, "utf8"))[0], ...over };
  r = { ...r, bzpNumber: `${r.bzpNumber}-${i}`, tenderId: `${r.tenderId}-${i}` };
  const [notice, lots, crit] = bzp.parseCn(r);
  await db.store(c, [[{ ...notice, page_path: "p" }, lots, crit]]);
  return r.bzpNumber;
}

/** The CLI on the test's connection (left open: the test rolls it back), its stdout lines collected. */
function onConn(c: Conn): string[] {
  const out: string[] = [];
  mock.method(cli.io, "connect", async () => c);
  mock.method(cli.io, "close", async () => {});
  mock.method(cli.io, "out", (line: string) => out.push(line));
  return out;
}

test("docs-fetch prunes first, then fetches the matches; --requested takes the queue and closes it", async (t) => {
  t.after(() => mock.restoreAll());
  await withConn(async (c) => {
    const wanted = await cn(c, EXPLORE, 1, FUTURE);
    await cn(c, CORE, 2, { orderObject: "Postępowanie zamknięte, poza kartami" }); // closed: never fetched
    await new store.UserStore(c, "u1", Temporal.Now.instant()).saveProfile(_.omit(profile.example(), "feedback"));
    const calls: unknown[] = [];
    onConn(c);
    mock.method(cli.io, "docsPrune", async () => {
      calls.push("prune");
      return 0;
    });
    mock.method(cli.io, "docsFetch", async (_c: unknown, todo: string[], o: docs.FetchOptions) => {
      calls.push(["fetch", todo, o.requested]);
      return {};
    });
    await cli.main(["docs-fetch"]);
    assert.deepEqual(calls, ["prune", ["fetch", [wanted], false]]);
    // --requested: the fetch_documents queue instead of the matches, closed after the run
    const asked = await cn(c, EXPLORE, 3, FUTURE);
    await c.query(
      "INSERT INTO doc.request (tender_id, bzp_number, requested_at) SELECT tender_id, bzp_number, now() " +
        "FROM bzp.notice WHERE bzp_number = $1 ON CONFLICT DO NOTHING",
      [asked],
    );
    await cli.main(["docs-fetch", "--requested"]);
    assert.deepEqual(calls.at(-1), ["fetch", [asked], true]);
    assert.deepEqual(await docs.requested(c, Temporal.Now.instant()), []);
  });
});

test("docs-extract gets the budget and the model from the environment", async (t) => {
  t.after(() => mock.restoreAll());
  const env = _.pick(process.env, ["PRZETARGI_EXTRACT_BUDGET_USD", "PRZETARGI_EXTRACT_MODEL"]);
  t.after(() => Object.assign(process.env, env));
  process.env.PRZETARGI_EXTRACT_BUDGET_USD = "0.25";
  process.env.PRZETARGI_EXTRACT_MODEL = "claude-sonnet-5-5";
  const got: docs.ExtractOptions[] = [];
  mock.method(cli.io, "connect", async () => ({}) as never);
  mock.method(cli.io, "close", async () => {});
  mock.method(cli.io, "out", () => {});
  mock.method(cli.io, "docsExtract", async (_c: unknown, o: docs.ExtractOptions) => {
    got.push(o);
    return {};
  });
  await cli.main(["docs-extract"]);
  assert.deepEqual(_.pick(got[0], ["model", "budget"]), { model: "claude-sonnet-5-5", budget: 0.25 });
  await cli.main(["docs-extract", "--model", "claude-haiku-5-5", "--bzp", "A", "B"]);
  assert.deepEqual(_.pick(got[1], ["model", "bzpNumbers"]), { model: "claude-haiku-5-5", bzpNumbers: ["A", "B"] });
});

test("docs-extract over the budget refuses with the budget message, not a stack trace", async (t) => {
  t.after(() => mock.restoreAll());
  mock.method(cli.io, "connect", async () => ({}) as never);
  mock.method(cli.io, "close", async () => {});
  mock.method(cli.io, "docsExtract", async () => {
    throw new docs.BudgetReached("0.40 + 0.20 > 0.50");
  });
  await assert.rejects(cli.main(["docs-extract"]), (e: Error) =>
    e instanceof cli.Exit && e.message === "docs-extract: budget reached, nothing more sent this month: 0.40 + 0.20 > 0.50");
});

test("mail-outbox prints exactly one JSON object per due mail and nothing else, and leaves the outbox empty", async (t) => {
  t.after(() => mock.restoreAll());
  await withConn(async (c) => {
    const at = Temporal.Now.instant();
    const add = (to: string, ago: number) =>
      c.query("INSERT INTO app.mail_outbox(address, subject, text, html, at) VALUES ($1, 'Reset', $2, '<p>„h”</p>', $3)",
        [to, `link\n${to}`, at.subtract({ minutes: ago }).toString()]);
    await add("b@example.com", 5);
    await add("old@example.com", 61); // its reset link has expired: dropped unsent
    await add("a@example.com", 1);
    const out = onConn(c);
    await cli.main(["mail-outbox"]);
    assert.deepEqual(out.map((l) => JSON.parse(l)), [
      { to: "b@example.com", subject: "Reset", text: "link\nb@example.com", html: "<p>„h”</p>" },
      { to: "a@example.com", subject: "Reset", text: "link\na@example.com", html: "<p>„h”</p>" },
    ]);
    assert.ok(out.every((l) => !l.includes("\n")), "one line per mail");
    assert.deepEqual(await db.rows(c, "SELECT * FROM app.mail_outbox"), []);
    out.length = 0;
    await cli.main(["mail-outbox"]);
    assert.deepEqual(out, []); // nothing due: no output at all
  });
});

test("invite-revoke refuses a code given as an argument (it would sit in the process list)", async (t) => {
  t.after(() => mock.restoreAll());
  const connect = mock.method(cli.io, "connect", async () => ({}) as never);
  await assert.rejects(cli.main(["invite-revoke", "Abc123def456ghi789"]), (e: Error) =>
    e instanceof cli.Exit && e.message.includes("give an email address"));
  assert.equal(connect.mock.callCount(), 0);
});

test("invite prints the code alone on its last line, and invite-revoke by address revokes it unused", async (t) => {
  t.after(() => mock.restoreAll());
  await withConn(async (c) => {
    const out = onConn(c);
    await cli.main(["invite", "Ola@Example.com"]);
    assert.match(out.at(-1)!, /^[A-Za-z0-9_-]{16,}$/u); // deploy/invite.sh takes the last line as the code
    await cli.main(["invite-revoke", "ola@example.com"]);
    assert.equal(out.at(-1), "invite-revoke: 1 unused code(s) of this address revoked");
    mock.method(cli.io, "stdin", async () => out[0] + "\n");
    await cli.main(["invite-revoke"]);
    assert.equal(out.at(-1), "invite-revoke: no unused invite with this code");
  });
});

test("check-phrases lists the stored phrases RE2 refuses and exits 1; reports runs past them (review M-b)", async (t) => {
  t.after(() => mock.restoreAll());
  mock.method(console, "error", () => {});
  await withConn(async (c) => {
    const out = onConn(c);
    const now = Temporal.Instant.from("2026-11-07T18:00:00Z");
    const good = profile.example();
    const old = profile.example(); // saved before validate checked RE2
    old.exclude.phrases = { ...old.exclude.phrases, stara: "SEP(?=\\s)" };
    await new store.UserStore(c, "user-good", now).saveProfile(good);
    await new store.UserStore(c, "user-old", now).saveProfile(old);
    await new store.UserStore(c, "user-broken", now).saveProfile({ exclude: "x" }); // no longer screens
    await assert.rejects(cli.main(["check-phrases"]), (e: Error) => e instanceof cli.Exit && /1 stored phrases RE2 refuses/.test(e.message));
    assert.deepEqual(out.filter((l) => l.includes("\t")).map((l) => l.split("\t").slice(0, 2)), [["user-old", "stara"]]);
    out.length = 0;
    await db.refresh(c);
    await cli.main(["reports"]);
    assert.match(out.at(-1)!, /^reports: 2 of 3 users, 1 failed \(stderr\), /); // the broken one alone
    const saved = await db.rows<{ user_id: string; schema: number }>(c, "SELECT user_id, schema FROM app.market_report ORDER BY 1");
    assert.deepEqual(saved, [{ user_id: "user-good", schema: 1 }, { user_id: "user-old", schema: 1 }]); // the data, ADR 0006 § 7
    await new store.UserStore(c, "user-old", now).saveProfile(good);
    await cli.main(["check-phrases"]);
    assert.equal(out.at(-1), "check-phrases: every stored phrase compiles");
  });
});

test("grants-fetch exits with an error for a page off its template and for an incomplete list, after storing the rest", async () => {
  const list = fs.readFileSync(ROOT + "fixtures/grants/ncbr-list.json", "utf8");
  for (const [body, page] of [[list, 404], [list.replace(/"totalElements":\s*3/, '"totalElements": 4'), 200]] as const) {
    await withConn(async (c) => {
      onConn(c);
      mock.method(cli.io, "now", () => Temporal.Instant.from("2026-12-19T12:00:00Z"));
      mock.method(cli.io, "grantsHttp", () => scripted(async (url) => (url.endsWith("/robots.txt") ? response(404) : url.includes("/api/") ? response(200, body) : response(page)), ["www.gov.pl"]).http);
      await assert.rejects(cli.main(["grants-fetch", "--source", "ncbr"]), /incomplete: ncbr/);
    }).finally(() => mock.restoreAll());
  }
});

test("grants-fetch may ask each source's own search address", () => {
  for (const s of SOURCES) assert.deepEqual((cli.io.grantsHttp(s) as any).searches, s.SEARCHES);
});
