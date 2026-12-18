// The panel's tender inbox (panel/src/lib/inbox.ts): groups, filters, the move after a rating, the signals' colours.
// Each test name says the regression it catches.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PanelState } from "../src/panel-api.ts";
import { DECISION_TONE, ELIGIBILITY_TONE, deadlineTile, displayTitle, groups, nextUnrated, opinionSummary, step, tone } from "../panel/src/lib/inbox.ts";

type PanelCard = NonNullable<PanelState["card_set"]>["cards"][number];

const card = (id: string, ocena: Partial<NonNullable<PanelCard["ocena"]>> | null = null) =>
  ({ card_id: id, ocena: ocena && { verdict: null, can_bid: null, reason: "", at: "2026-12-18T10:00:00Z", ...ocena } }) as unknown as PanelCard;

const ids = (cs: PanelCard[]) => cs.map((c) => c.card_id);

test("cards waiting for an opinion come first, each group in the set's order; a filter keeps only its cards", () => {
  const set = [card("a", { verdict: "good" }), card("b"), card("c", { can_bid: "tak" }), card("d")];
  assert.deepEqual(ids(groups(set, "all").todo), ["b", "d"]);
  assert.deepEqual(ids(groups(set, "all").done), ["a", "c"]);
  assert.deepEqual(ids([...groups(set, "todo").todo, ...groups(set, "todo").done]), ["b", "d"]);
  assert.deepEqual(ids(groups(set, "good").done), ["a"]);
  assert.deepEqual(ids(groups(set, "can").done), ["c"]);
});

test("after a rating the inbox moves to the next card without an opinion, wrapping, never staying on the rated one", () => {
  const order = [card("a"), card("b", { verdict: "bad" }), card("c"), card("d")];
  assert.equal(nextUnrated(order, "c"), "d");
  assert.equal(nextUnrated(order, "d"), "a"); // wraps
  assert.equal(nextUnrated([card("a"), card("b", { verdict: "good" })], "a"), null); // the rated one itself is skipped
  assert.equal(nextUnrated(order, "gone"), "a");
});

test("arrow keys stop at either end of the list", () => {
  const order = [card("a"), card("b")];
  assert.equal(step(order, "a", -1), "a");
  assert.equal(step(order, "a", 1), "b");
  assert.equal(step(order, "b", 1), "b");
  assert.equal(step(order, null, 1), "a");
  assert.equal(step([], "a", 1), null);
});

test("an unknown eligibility or decision code reads as „sprawdź”, never as „spełniasz”", () => {
  assert.equal(tone(ELIGIBILITY_TONE, "spelniasz"), "ok");
  assert.equal(tone(ELIGIBILITY_TONE, "brakuje"), "bad");
  assert.equal(tone(ELIGIBILITY_TONE, "cos_nowego"), "warn");
  assert.equal(tone(ELIGIBILITY_TONE, undefined), "warn"); // a card stored before kwalifikacja
  assert.equal(tone(DECISION_TONE, "do_oceny"), "muted");
});

test("the deadline tile turns orange at five days, says „po terminie” after it and never invents a number", () => {
  assert.deepEqual(deadlineTile(5), { big: "5", small: "dni", urgent: true });
  assert.deepEqual(deadlineTile(6), { big: "6", small: "dni", urgent: false });
  assert.deepEqual(deadlineTile(1), { big: "1", small: "dzień", urgent: true });
  assert.equal(deadlineTile(-1).small, "po terminie");
  assert.equal(deadlineTile(undefined).big, "—");
});

test("the opinion's summary names both ratings in words and is empty without an opinion", () => {
  assert.equal(opinionSummary(card("a", { verdict: "good", can_bid: "nie_wiem" }).ocena), "Interesuje mnie · Nie wiem, czy mogę");
  assert.equal(opinionSummary(null), "");
});

test("an ALL-CAPS BZP title is shown in sentence case with its acronyms, Polish letters and numbers kept", () => {
  assert.equal(
    displayTitle("SZKOLENIE - WYKORZYSTANIE GENERATYWNEJ SZTUCZNEJ INTELIGENCJI W DYDAKTYCE AKADEMICKIEJ DLA 60 OSÓB"),
    "Szkolenie - wykorzystanie generatywnej sztucznej inteligencji w dydaktyce akademickiej dla 60 osób",
  );
  assert.equal(displayTitle("BUDOWA PORTALU BIP I SYSTEMU CMS ZGODNEGO Z WCAG DLA IT ORAZ AI – CZĘŚĆ II"), "Budowa portalu BIP i systemu CMS zgodnego z WCAG dla IT oraz AI – część II");
  assert.equal(displayTitle("KR-01/16/26, DOSTAWA ODCZYNNIKÓW ŻRĄCYCH"), "KR-01/16/26, dostawa odczynników żrących");
  assert.equal(displayTitle("„REMONT BUDYNKU PRZY UL. MIEJSKIEJ 10D/12”. CZĘŚĆ 2"), "„Remont budynku przy ul. miejskiej 10D/12”. Część 2");
  assert.equal(displayTitle("DOSTAWA 20 SZT. LAPTOPÓW, NP. DO 5000 ZŁ, DLA SZPITALA ŚW. RODZINY NR 2"), "Dostawa 20 szt. laptopów, np. do 5000 zł, dla szpitala św. rodziny nr 2");
  assert.equal(displayTitle("MODERNIZACJA SIECI PWiK W GMINIE"), "Modernizacja sieci PWiK w gminie");
});

test("a title already in mixed case, or a short one, is shown as written", () => {
  const mixed = "Usługa wsparcia IT dla systemów SWD PRM Karny/Oskarżyciel Publiczny";
  assert.equal(displayTitle(mixed), mixed);
  assert.equal(displayTitle("BIP UM"), "BIP UM");
  assert.equal(displayTitle(""), "");
});
