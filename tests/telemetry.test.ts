// telemetry.ts on the compose Postgres (the server-level tests of which calls are recorded come with server.ts). Each
// test name says the regression it catches.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as db from "../src/db.ts";
import * as store from "../src/store.ts";
import * as telemetry from "../src/telemetry.ts";
import { withConn } from "./helpers/db.ts";

const call = (user: string, extra: Partial<telemetry.Call> = {}): telemetry.Call => ({
  user, client: "claude-ai", tool: "search_tenders", ms: 12, outcome: "ok", replyChars: 100, args: {}, ...extra,
});
const content = (c: db.Queryable, user: string) =>
  db.rows<any>(c, "SELECT tool, full_args, reply, context FROM app.tool_call WHERE user_id = $1 ORDER BY id", [user]);

test("arguments are stored without the person's words or documents (audit Q7)", () => {
  const dossier = { firma: { nazwa: "F" }, referencje: [] };
  assert.deepEqual(
    telemetry.argsOf({ query: "usług doradcz", cpv: "73", limit: 5, z_zadaniem: true, reason: "tajny powód 7Q", left: null,
      kontekst: "k".repeat(300), dossier, list: [1, 2] }),
    { query: "usług doradcz", cpv: "73", limit: 5, z_zadaniem: true, reason: { znaki: 14 }, kontekst: "k".repeat(200),
      dossier: { bajty: Buffer.byteLength(JSON.stringify(dossier)), klucze: ["firma", "referencje"] },
      list: { bajty: 5 } },
  );
});

test("full content is kept only with the person's consent, and withdrawing it erases it", async () => {
  await withConn(async (c) => {
    const [a, b] = [new store.UserStore(c, "user-a"), new store.UserStore(c, "user-b")];
    const full = { fullArgs: { reason: "powód łódź" }, reply: "Zapisano ocenę", context: "osoba: „biorę”\0" };
    await telemetry.record(c, call("user-a", full)); // not asked yet
    await a.setRecording(false);
    await telemetry.record(c, call("user-a", full)); // refused
    await b.setRecording(true); // another person's yes records nothing of user-a
    await telemetry.record(c, call("user-a", full));
    assert.deepEqual((await content(c, "user-a")).map((r) => [r.full_args, r.reply, r.context]), Array(3).fill([null, null, null]));
    await a.setRecording(true);
    await telemetry.record(c, call("user-a", { ...full, tool: "record_feedback" })); // a NUL must not lose the row
    await telemetry.record(c, call("user-a", { tool: "tender_details", outcome: "refused", refusal: "x".repeat(400),
      context: "k".repeat(5000), reply: null }));
    const [rated, refused] = (await content(c, "user-a")).slice(3);
    assert.deepEqual(JSON.parse(rated.full_args), { reason: "powód łódź" });
    assert.deepEqual([rated.reply, rated.context], ["Zapisano ocenę", "osoba: „biorę”"]);
    assert.deepEqual([refused.reply, refused.context], [null, "k".repeat(telemetry.MAX_CONTEXT)]);
    const r = await db.one<any>(c, "SELECT refusal FROM app.tool_call WHERE tool = 'tender_details'");
    assert.equal(r.refusal.length, telemetry.MAX_REFUSAL);
    await a.setRecording(false);
    assert.ok((await content(c, "user-a")).every((x) => x.full_args === null && x.reply === null && x.context === null));
    assert.equal((await content(c, "user-a")).length, 5); // the calls stay as metadata
  });
});

test("transcript lists only consented calls of the last days, per user, oldest first", async () => {
  await withConn(async (c) => {
    await new store.UserStore(c, "user-a").setRecording(true);
    await telemetry.record(c, call("user-a", { tool: "get_profile", fullArgs: {}, reply: "Konto", context: "start" }));
    await telemetry.record(c, call("user-a", { tool: "session_note", fullArgs: { text: "czegoś zabrakło" }, reply: "Dziękujemy" }));
    await telemetry.record(c, call("user-b", { tool: "get_profile", fullArgs: {} })); // no consent
    const now = (await db.one<any>(c, "SELECT now()::text AS t")).t;
    const lines = (await telemetry.transcript(c, now)).map((x) => JSON.parse(x));
    assert.deepEqual(lines.map((x) => [x.user, x.tool, x.kontekst]), [["user-a", "get_profile", "start"],
      ["user-a", "session_note", null]]);
    assert.deepEqual(JSON.parse(lines[1].args), { text: "czegoś zabrakło" });
    assert.match(lines[0].at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$/);
    assert.deepEqual(await telemetry.transcript(c, now, 7, "user-b"), []);
    assert.deepEqual(await telemetry.transcript(c, "2099-01-01T00:00:00Z"), []); // older than `days`
  });
});

test("a deleted user's call is not recorded", async () => {
  await withConn(async (c) => {
    await new store.UserStore(c, "user-a").delete();
    await telemetry.record(c, call("user-a"));
    assert.deepEqual(await content(c, "user-a"), []);
  });
});

test("usage summarises tools, refusals and steps; prune drops rows past the retention", async () => {
  await withConn(async (c) => {
    for (const ms of [10, 20, 30, 40]) await telemetry.record(c, call("user-a", { ms }));
    await telemetry.record(c, call("user-a", { tool: "tender_details", outcome: "refused", refusal: "nie jest otwartym" }));
    const now = (await db.one<any>(c, "SELECT now()::text AS t")).t;
    const out = await telemetry.usage(c, now);
    assert.match(out, /^tool calls, last 7 days: 5 by 1 users$/m);
    // p50 of 10..40 is 25 (Python's inclusive quantiles), p95 38.5 → 38 (round half to even)
    assert.match(out, /^search_tenders\s+4\s+1\s+4\s+0\s+0\s+0\s+25\s+38\s+100\s+100$/m);
    assert.match(out, /^\s+1 tender_details: nie jest otwartym$/m);
    assert.match(out, /^\s+3 search_tenders -> search_tenders$/m);
    await c.query("UPDATE app.tool_call SET at = at - interval '91 days' WHERE tool = 'tender_details'");
    assert.equal(await telemetry.prune(c, now), 1);
    assert.equal(await telemetry.prune(c, now), 0);
  });
});

test("a failed call is logged by class, code and place only: a pg error's message and detail quote row values (M7)", (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const e = Object.assign(new Error('duplicate key value violates unique constraint "x"'), {
    code: "23505", detail: "Key (email)=(osoba@example.test) already exists.",
  });
  telemetry.logFailure("tool update_profile", e);
  telemetry.logFailure("request", "napis z wartością");
  assert.deepEqual(logged.mock.calls.map((c) => c.arguments), [["tool update_profile failed: Error (23505)"], ["request failed: string"]]);
});
