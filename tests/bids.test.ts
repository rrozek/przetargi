// bids.ts: the plan of one bid. Each test name says the regression it catches.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as bids from "../src/bids.ts";
import * as cards from "../src/cards.ts";
import type { Dossier } from "../src/profile.ts";

test("question day counts Polish days", () => {
  for (const [deadline, day] of [
    ["2026-12-19T23:30:00Z", "2026-12-15T23:59:00+01:00"], // 20 Dec 00:30 in Warsaw
    ["2026-03-30T09:00:00Z", "2026-03-25T23:59:00+01:00"], // across the switch to summer time
    ["2026-06-19T22:30:00Z", "2026-06-15T23:59:00+02:00"], // 20 Jun 00:30 in Warsaw
  ])
    assert.equal(bids.questionDay(deadline), day);
});

const CN: bids.PlanNotice = {
  bzp_number: "2026/BZP 00000001", tender_id: "ocds-1", title: "t", buyer_name: "b", buyer_id: "1", main_cpv: "72000000-5",
  platform_url: null, deadline_utc: "2026-12-20T09:00:00Z", wadium_required: 1, wadium_text: "3000 zł", wadium_pln: 3000,
};
const DOSSIER: Dossier = { firma: { nazwa: "F", nip: "5270010985", regon: "241567740" }, podpis: ["zaufany"],
  wadium: { pieniadz: false, gwarancja: true } };
const WADIUM = "wadium wymagane, a „Twoja firma” nie przewiduje ani pieniądza, ani gwarancji";
const SIGNATURE = "w danych „Twoja firma” brak podpisu przyjmowanego przez art. 63 ust. 2";
const plan = (cn: bids.PlanNotice, dossier: Dossier | null, docs: cards.Documents | Record<string, never> = {}) =>
  bids.plan(cn, [cn.deadline_utc!, cn.bzp_number], [], docs, dossier, [], []);

test("plan gaps from the dossier", () => {
  const noWadium = { ...DOSSIER, wadium: { pieniadz: false, gwarancja: false } };
  const cases: [bids.PlanNotice, Dossier | null, string[]][] = [
    [CN, DOSSIER, []],
    [CN, noWadium, [WADIUM]],
    [{ ...CN, wadium_required: 0 }, noWadium, []],
    [CN, { ...DOSSIER, podpis: [] }, [SIGNATURE]],
    [CN, { firma: DOSSIER.firma, podpis: DOSSIER.podpis }, ["wadium wymagane, a „Twoja firma” nie mówi, jak je wniesiesz"]],
    [CN, { ...DOSSIER, firma: { nazwa: "F", nip: "5270010985" } }, ["brak REGON w danych „Twoja firma”: wynik z BZP podany REGON-em nie wskaże Twojej wygranej"]],
    [CN, null, ["brak danych „Twoja firma”: uzupełnij je (get_dossier), żeby plan sprawdził wadium, podpis i wynik z BZP"]],
  ];
  for (const [cn, dossier, todo] of cases) assert.deepEqual(plan(cn, dossier).do_zrobienia, todo);
});

test("plan dates after an update moved the deadline", () => {
  // The ust. 5 date only when the deadline moved later; wadium is due by the moved deadline; the question day is an
  // estimate.
  const moved = (days: number) => {
    const due = Temporal.Instant.from(CN.deadline_utc!).add({ hours: 24 * days }).toString();
    return bids.plan(CN, [due, "U"], [], {}, DOSSIER, [], []);
  };
  const [later, same, earlier] = [moved(7), moved(0), moved(-1)];
  assert.ok("pytania_od_pierwotnego_terminu" in later.terminy);
  assert.ok(!("pytania_od_pierwotnego_terminu" in same.terminy) && !("pytania_od_pierwotnego_terminu" in earlier.terminy));
  assert.equal((later.wadium as { wniesc_przed: cards.Num }).wniesc_przed.value, "2026-12-27T10:00:00+01:00");
  assert.equal((later.terminy.pytania_do_zamawiajacego as cards.Num).estimate, true);
});

test("outcome says why a REGON winner is not compared", () => {
  const result = { bzp_number: "R", part_no: 1, outcome: "award", winner_name: "w", winner_id: "REGON: 527 427 667" };
  const [part] = bids.plan(CN, null, [], {}, { ...DOSSIER, firma: { nazwa: "F", nip: "5270010985" } }, [], [result]).oferta.wynik_bzp.czesci;
  assert.deepEqual([part.to_ty, part.dlaczego], [null, "brak REGON w teczce"]);
});

test("a required wadium is served with art. 97, 98 and 281 ust. 4 verbatim and the 1,5 % cap (ADR 0004 § 3.12)", () => {
  // The agent web-searched the wadium law (art. 98) because the plan only named three of its provisions.
  const law = JSON.parse(readFileSync(new URL("./fixtures/wadium-law.json", import.meta.url), "utf8")) as Record<string, { przepis: string; tekst: string }>;
  for (const [k, v] of Object.entries(law)) {
    assert.equal(bids.PZP[k].przepis, v.przepis, k);
    assert.equal(bids.PZP[k].tekst, v.tekst, k);
    assert.equal(bids.PZP[k].zrodlo, bids.PZP_SRC, k);
  }
  const w = plan(CN, DOSSIER).wadium as { przepisy: bids.Provision[]; limit: string };
  assert.deepEqual(w.przepisy.map((p) => p.przepis), [
    ...Array.from({ length: 10 }, (_x, i) => `art. 97 ust. ${i + 1} Pzp`),
    ...Array.from({ length: 6 }, (_x, i) => `art. 98 ust. ${i + 1} Pzp`),
    "art. 281 ust. 4 Pzp",
    "art. 266 Pzp",
  ]);
  assert.match(w.limit, /1,5 % .*art\. 281 ust\. 4.*art\. 97 ust\. 2.*art\. 266/);
  assert.ok(bids.PZP.art_266.tekst.includes("art. 97 ust. 2"));
  const none = plan({ ...CN, wadium_required: 0 }, DOSSIER).wadium;
  assert.ok(!("przepisy" in none) && !("limit" in none));
});

test("plan with extracted document fields stamped with a time serializes (ADR 0004 § 3.13)", () => {
  // bid_plan failed for every tender with extracted documents: `fields_at` was a datetime that json.dumps refused.
  const docs: cards.Documents = { status: "fetched", reason: null, page_url: "p", docs: [{ name: "SWZ.pdf", fetched: true }],
    fields: { wadium: [{ tekst: "3 000 zł", cytat: "Wadium: 3 000 zł", plik: "SWZ.pdf", strona: 2 }] }, extraction: "ok",
    fields_at: "2026-11-20 10:00:00.123456+00", fields_current: true };
  const p = plan(CN, DOSSIER, docs);
  const back = JSON.parse(cards.fenceJson(p));
  assert.equal(back.dokumenty.fields_at, "2026-11-20 10:00:00.123456+00");
  assert.equal(back.wadium.kwota.value, 3000);
});

test("nearest date is the earliest one not past", () => {
  const p = plan(CN, DOSSIER);
  const now = Temporal.Instant.from("2026-12-16T00:00:00Z"); // after the question day (12-15), before the offers
  assert.equal(bids.nearest(p.terminy, now)!.value, "2026-12-20T10:00:00+01:00");
  assert.equal(bids.nearest(p.terminy, Temporal.Instant.from("2026-12-21T00:00:00Z")), null);
});

test("a bid line is a status or a letter, nothing else", () => {
  assert.ok(bids.LINE.safeParse({ rodzaj: "status", status: "zlozona" }).success);
  assert.ok(bids.LINE.safeParse({ rodzaj: "pismo", typ: "inne", otrzymane: "2026-12-01", tekst: "x", termin: "2026-12-05T23:59:00+01:00" }).success);
  assert.ok(!bids.LINE.safeParse({ rodzaj: "status", status: "wygrana", x: 1 }).success);
  assert.ok(!bids.LINE.safeParse({ rodzaj: "pismo", typ: "inne", otrzymane: "1.12.2026", tekst: "x" }).success);
});
