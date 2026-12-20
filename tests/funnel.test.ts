// funnel.ts: the owner's per-source (BZP vs Baza Konkurencyjności) funnel from what is already stored (card sets,
// assessments, feedback, the tool-call log and, where recording is on, the search replies), and `przetargi
// usage-by-source`. Each test name says the regression it catches.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mock, test } from "node:test";
import * as bk from "../src/bk.ts";
import * as cli from "../src/cli.ts";
import * as funnel from "../src/funnel.ts";
import { ROOT } from "../src/paths.ts";
import * as profile from "../src/profile.ts";
import * as service from "../src/service.ts";
import * as store from "../src/store.ts";
import * as telemetry from "../src/telemetry.ts";
import { withConn } from "./helpers/db.ts";

type Conn = Parameters<Parameters<typeof withConn>[0]>[0];

const NOW = Temporal.Instant.from("2026-11-10T12:00:00Z");
const SINCE = Temporal.PlainDate.from("2026-11-01");
const SERVICES = JSON.parse(readFileSync(ROOT + "fixtures/bk/announcement_detail_297392.json", "utf8")); // open until 2026-11-23

const card = (card_id: string, rank: number, judgement: string, decision: string) =>
  ({ card_id, rank, judgement, decision: { value: decision } });
const set = (runId: string, cards: unknown[]) => ({ schema: 2, run_id: runId, cards, judgements: {}, excluded_counts: {} });
/** A search_tenders reply as the server renders it (service.render): the results inside the dane_bzp block. */
const searchReply = (ids: string[]) =>
  service.render({ text: `Otwarte przetargi: ${ids.length}`, untrusted: ids.map((card_id) => ({ card_id, title: "<t>" })) });

/** Two accounts: user-a uses lists, details, documents and a search with recording on; user-b has recording off. */
async function seed(c: Conn): Promise<void> {
  const at = (iso: string) => new store.UserStore(c, "user-a", Temporal.Instant.from(iso));
  const call = (user: string, iso: string, tool: string, args: Record<string, unknown>, extra: Partial<telemetry.Call> = {}) =>
    telemetry.record(c, { user, at: iso, client: "claude-ai", tool, ms: 5, outcome: "ok", args: telemetry.argsOf(args), ...extra });
  await at("2026-10-20T08:00:00Z").saveCardSet("2026-10-20", set("2026-10-20", [card("bk:OLD", 1, "none", "do_oceny")]), {});
  await at("2026-11-09T08:00:00Z").saveCardSet("2026-11-09", set("2026-11-09", [card("bzp:B1", 1, "agent", "go"),
    card("bk:K1", 2, "agent", "no_go"), card("bzp:B2", 3, "none", "do_oceny")]), {});
  await at("2026-11-10T08:00:00Z").saveCardSet("2026-11-10", set("2026-11-10", [card("bk:K1", 1, "agent", "no_go"),
    card("bzp:B1", 2, "agent", "go")]), {});
  await new store.UserStore(c, "user-b", NOW).saveCardSet("2026-11-10", set("2026-11-10", [card("bzp:B5", 1, "none", "do_oceny")]), {});
  const answer = (fit: number, interest: number) => ({ fit, interest });
  await at("2026-11-09T10:00:00Z").saveAssessment("B1", "sha", "2026-11-01T00:00:00Z", answer(8, 6), "claude-ai", "s");
  await at("2026-11-09T11:00:00Z").saveAssessment("bk:K1", "sha", "2026-11-01T00:00:00Z", answer(2, 3), "claude-ai", "s");
  await at("2026-11-10T09:00:00Z").addFeedback(profile.checkFeedback({ card_id: "bk:K1", run_id: "2026-11-10", verdict: "bad",
    reason: "za daleko", at: "2026-11-10T09:00:00Z" }));
  await at("2026-11-10T09:01:00Z").addFeedback(profile.checkFeedback({ card_id: "bzp:B1", run_id: "2026-11-10", verdict: "good",
    can_bid: "tak", reason: "", at: "2026-11-10T09:01:00Z" }));
  await call("user-a", "2026-11-09T09:00:00Z", "tender_details", { bzp_number: "B1" });
  await call("user-a", "2026-11-09T09:05:00Z", "tender_details", { bzp_number: "bk:K1" });
  await call("user-a", "2026-11-09T09:06:00Z", "tender_details", { bzp_number: "bk:K1", z_zadaniem: true });
  await call("user-a", "2026-11-09T09:07:00Z", "fetch_documents", { bzp_number: "bk:K1" });
  await call("user-a", "2026-11-09T09:08:00Z", "track_bid", { bzp_number: "bk:K1", status: "rozwazana" },
    { outcome: "refused", refusal: "tylko dla przetargów z BZP" });
  await call("user-a", "2026-11-09T09:09:00Z", "bid_plan", { bzp_number: "bzp:B1" });
  await call("user-a", "2026-11-09T09:09:30Z", "track_bid", { bzp_number: "bzp:B1", pismo: { bajty: 60, klucze: ["kind", "text"] } }); // a letter
  await call("user-a", "2026-11-09T09:10:00Z", "tender_details", { bzp_number: "B9" }, { outcome: "refused", refusal: "zamknięte" });
  await call("user-a", "2026-11-10T08:00:00Z", "search_tenders", { query: "it" },
    { reply: searchReply(["bk:K2", "bzp:B3", "bk:K1"]), fullArgs: { query: "it" } });
  await call("user-a", "2026-11-10T08:10:00Z", "tender_details", { bzp_number: "bk:K2" });
  await call("user-a", "2026-10-25T08:10:00Z", "tender_details", { bzp_number: "bk:OLD" }); // before --since
  await new store.UserStore(c, "user-b", NOW).setRecording(false);
  await call("user-b", "2026-11-10T08:00:00Z", "search_tenders", { query: "x" }, { reply: searchReply(["bk:K3"]) });
}

test("card ids are told apart by source and the search results are read from a recorded reply", () => {
  assert.deepEqual(["bk:1", "bzp:2026/BZP 1", "2026/BZP 1"].map(funnel.sourceOf), ["bk", "bzp", "bzp"]);
  assert.deepEqual(["2026/BZP 1", " bzp:2026/BZP 1", "bk:9"].map(funnel.cardOf), ["bzp:2026/BZP 1", "bzp:2026/BZP 1", "bk:9"]);
  assert.deepEqual(funnel.resultIds(searchReply(["bk:1", "bzp:X"])), ["bk:1", "bzp:X"]);
  assert.equal(funnel.resultIds(null), null); // recording off: unknown, not empty
  assert.deepEqual(funnel.resultIds("Otwarte przetargi: 0"), []);
});

test("the funnel per source counts lists, assessments, details, feedback, next steps and searches since the day", async () => {
  await withConn(async (c) => {
    await seed(c);
    const r = await funnel.collect(c, { now: NOW, since: SINCE, by: "day", supply: false });
    const { bzp, bk: b } = r.razem;
    assert.deepEqual([bzp.lista_karty, bzp.lista_wystapienia, bzp.sr_miejsce, bzp.udzial_proc], [3, 4, 1.8, 66.7]);
    assert.deepEqual([b.lista_karty, b.lista_wystapienia, b.sr_miejsce, b.udzial_proc, b.top5], [1, 2, 1.5, 33.3, 2]);
    assert.deepEqual([bzp.ocenione, bzp.decyzje, bzp.sr_fit], [1, { go: 1, rozwaz: 0, no_go: 0 }, 8]);
    assert.deepEqual([b.ocenione, b.decyzje, b.sr_fit, b.sr_interest], [1, { go: 0, rozwaz: 0, no_go: 1 }, 2, 3]);
    assert.deepEqual([bzp.otwarte, b.otwarte], [1, 2]); // distinct tenders: K1 twice counts once, a refusal not, OLD before --since
    assert.deepEqual(b.opinie, { interesuje: 0, nie_interesuje: 1, moge_tak: 0, moge_nie: 0, moge_nie_wiem: 0, z_powodem: 1 });
    assert.deepEqual(bzp.opinie, { interesuje: 1, nie_interesuje: 0, moge_tak: 1, moge_nie: 0, moge_nie_wiem: 0, z_powodem: 0 });
    assert.deepEqual([b.dokumenty, b.plan, b.sledzenie, b.odmowy], [1, 0, 0, 1]);
    assert.deepEqual([bzp.dokumenty, bzp.plan, bzp.sledzenie, bzp.pisma, bzp.odmowy], [0, 1, 0, 1, 1]);
    // K2 opened after the search that found it; K1 was opened the day before it: not counted as after
    assert.deepEqual([b.wyniki_wyszukiwania, b.wyszukiwania_z_wynikiem, b.otwarte_po_wyszukaniu], [2, 1, 1]);
    assert.deepEqual([bzp.wyniki_wyszukiwania, bzp.wyszukiwania_z_wynikiem, bzp.otwarte_po_wyszukaniu], [1, 1, 0]);
    assert.deepEqual(r.pokrycie, { wyszukiwania: 2, wyszukiwania_z_zapisem: 1 }); // user-b's search: recording off
    assert.deepEqual(b.z_listy, { otwarte: 1, ocenione: 1, opinia: 1 });
    assert.deepEqual(bzp.z_listy, { otwarte: 1, ocenione: 1, opinia: 1 });
    assert.deepEqual(r.okresy.map((o) => [o.okres, o.bzp.lista_karty, o.bk.lista_karty, o.bk.otwarte]),
      [["2026-11-09", 2, 1, 1], ["2026-11-10", 2, 1, 1]]);
    assert.deepEqual(r.konta.map((k) => [k.konto, k.bzp.lista_karty, k.bk.lista_karty, k.bk.wyniki_wyszukiwania]),
      [["user-a", 2, 1, 2], ["user-b", 1, 0, 0]]);
    assert.deepEqual(r.powody, [{ konto: "user-a", karta: "bk:K1", zrodlo: "bk", interesuje: "bad", moge: null, powod: "za daleko",
      dzien: "2026-11-10" }]);
    const weeks = await funnel.collect(c, { now: NOW, since: SINCE, by: "week", supply: false });
    assert.deepEqual(weeks.okresy.map((o) => o.okres), ["2026-11-09"]); // Monday of the ISO week
  });
});

test("supply counts the open BZP and BK notices each profile matches, per account", async () => {
  await withConn(async (c) => {
    await bk.save(c, bk.parse(SERVICES), NOW);
    await new store.UserStore(c, "user-a", NOW).saveProfile(profile.example());
    const r = await funnel.collect(c, { now: NOW, since: SINCE, by: "week", supply: true });
    assert.deepEqual(r.podaz, { otwarte: { bzp: 0, bk: 1 }, konta: [{ konto: "user-a", w_profilu: { bzp: 0, bk: 1 } }] });
    assert.ok(r.podaz!.konta.every((k) => !("email" in k)));
  });
});

test("usage-by-source prints a Polish table and --json the same numbers; usage gets one line per source", async (t) => {
  t.after(() => mock.restoreAll());
  await withConn(async (c) => {
    await seed(c);
    const out: string[] = [];
    mock.method(cli.io, "connect", async () => c);
    mock.method(cli.io, "close", async () => {});
    mock.method(cli.io, "out", (line: string) => out.push(line));
    mock.method(cli.io, "now", () => NOW);
    await cli.main(["usage-by-source", "--since", "2026-11-01", "--json"]);
    const json = JSON.parse(out.join("\n"));
    assert.equal(json.razem.bk.lista_wystapienia, 2);
    assert.equal(json.od, "2026-11-01");
    out.length = 0;
    await cli.main(["usage-by-source", "--since", "2026-11-01"]);
    const text = out.join("\n");
    assert.match(text, /Źródła ofert od 2026-11-01/);
    assert.match(text, /^wystąpienia na listach\s+4\s+2$/m);
    assert.match(text, /^udział w listach %\s+66\.7\s+33\.3$/m);
    assert.match(text, /^otwarte \(tender_details\)\s+1\s+2$/m);
    assert.match(text, /user-a/);
    assert.ok(!text.includes("@"));
    out.length = 0;
    await cli.main(["usage", "--days", "7"]);
    assert.match(out.join("\n"), /^źródła, ostatnie 7 dni: listy BZP 4, BK 2 \(BK 33\.3%\); otwarte BZP 1, BK 2; ocenione AI BZP 1, BK 1; opinie \+\/− BZP 1\/0, BK 0\/1$/m);
  });
});
