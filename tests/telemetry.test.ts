// telemetry.ts on the compose Postgres (the server-level tests of which calls are recorded come with server.ts). Each
// test name says the regression it catches.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as db from "../src/db.ts";
import * as store from "../src/store.ts";
import * as telemetry from "../src/telemetry.ts";
import { withConn } from "./helpers/db.ts";

const NOW = "2026-12-17T10:00:00Z";
const AT = Temporal.Instant.from(NOW);
const call = (user: string, extra: Partial<telemetry.Call> = {}): telemetry.Call => ({
  user, at: NOW, client: "claude-ai", tool: "search_tenders", ms: 12, outcome: "ok", replyChars: 100, args: {}, ...extra,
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

test("full content is kept by default, not once the person switched it off, and switching off erases it", async () => {
  await withConn(async (c) => {
    const [a, b] = [new store.UserStore(c, "user-a", AT), new store.UserStore(c, "user-b", AT)];
    const full = { fullArgs: { reason: "powód łódź" }, reply: "Zapisano ocenę", context: "osoba: „biorę”\0" };
    await telemetry.record(c, call("user-a", full)); // no app.recording row: on (owner decision 2026-12-18)
    assert.deepEqual((await content(c, "user-a")).map((r) => [r.reply, r.context]), [["Zapisano ocenę", "osoba: „biorę”"]]);
    await a.setRecording(false); // erases the content recorded so far
    await telemetry.record(c, call("user-a", full)); // off
    await b.setRecording(true); // another person's switch changes nothing of user-a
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

test("transcript lists only calls recorded in full of the last days, per user, oldest first", async () => {
  await withConn(async (c) => {
    await new store.UserStore(c, "user-b", AT).setRecording(false);
    await telemetry.record(c, call("user-a", { tool: "get_profile", fullArgs: {}, reply: "Konto", context: "start" }));
    await telemetry.record(c, call("user-a", { tool: "session_note", fullArgs: { text: "czegoś zabrakło" }, reply: "Dziękujemy" }));
    await telemetry.record(c, call("user-b", { tool: "get_profile", fullArgs: {} })); // switched off
    const lines = (await telemetry.transcript(c, NOW)).map((x) => JSON.parse(x));
    assert.deepEqual(lines.map((x) => [x.user, x.tool, x.kontekst]), [["user-a", "get_profile", "start"],
      ["user-a", "session_note", null]]);
    assert.deepEqual(JSON.parse(lines[1].args), { text: "czegoś zabrakło" });
    assert.match(lines[0].at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$/);
    assert.deepEqual(await telemetry.transcript(c, NOW, 7, "user-b"), []);
    assert.deepEqual(await telemetry.transcript(c, "2099-01-01T00:00:00Z"), []); // older than `days`
  });
});

test("a deleted user's call is not recorded", async () => {
  await withConn(async (c) => {
    await new store.UserStore(c, "user-a", AT).delete();
    await telemetry.record(c, call("user-a"));
    assert.deepEqual(await content(c, "user-a"), []);
  });
});

test("usage summarises tools, refusals and steps; prune drops rows past the retention", async () => {
  await withConn(async (c) => {
    for (const ms of [10, 20, 30, 40]) await telemetry.record(c, call("user-a", { ms }));
    await telemetry.record(c, call("user-a", { tool: "tender_details", outcome: "refused", refusal: "nie jest otwartym" }));
    const out = await telemetry.usage(c, NOW);
    assert.match(out, /^tool calls, last 7 days: 5 by 1 users$/m);
    // p50 of 10..40 is 25 (Python's inclusive quantiles), p95 38.5 → 38 (round half to even)
    assert.match(out, /^search_tenders\s+4\s+1\s+4\s+0\s+0\s+0\s+25\s+38\s+100\s+100$/m);
    assert.match(out, /^\s+1 tender_details: nie jest otwartym$/m);
    assert.match(out, /^\s+3 search_tenders -> search_tenders$/m);
    await c.query("UPDATE app.tool_call SET at = at - interval '91 days' WHERE tool = 'tender_details'");
    const a = new store.UserStore(c, "user-a", Temporal.Instant.from(NOW).subtract({ hours: 24 * 91 }));
    await a.shareConversation("https://claude.ai/share/old-0000", null);
    await new store.UserStore(c, "user-a", Temporal.Instant.from(NOW)).shareConversation("https://claude.ai/share/new-0000", "k");
    assert.equal(await telemetry.prune(c, NOW), 1);
    assert.equal(await telemetry.prune(c, NOW), 0);
    // the conversation links people sent keep the same retention
    assert.deepEqual((await db.rows<any>(c, "SELECT url FROM app.shared_conversation")).map((r) => r.url), ["https://claude.ai/share/new-0000"]);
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
