// eligibility.ts (ADR 0004 § 3.7, I16): which references count and the verdict on a card. Each test name says the
// regression it catches.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as elig from "../src/eligibility.ts";
import type { Condition, Reference } from "../src/eligibility.ts";

const NOW = Temporal.Instant.from("2026-11-25T00:00:00Z");
const REF: Reference = {
  przedmiot: "wdrożenie systemu", zamawiajacy: "Gmina", wartosc_pln: 120000, od: "2025-01", do: "2025-06", zakres: "całość",
  rodzaj: "zamowienie", protokol_odbioru: true,
};
const COND: Condition = { jest: "tak", cytat: "2 usługi o wartości ≥ 100 000 zł brutto każda", min_wartosc_pln: 100000, liczba: 2, referencje: [1, 2] };
const verdict = (refs: Reference[] | null, cond: Condition | null = COND, status: "none" | "pointer_only" | "stated" = "stated",
  orderType = "Services") => elig.eligibility(status, cond, refs, orderType, NOW);

test("only orders and subcontracts with a protocol or contract, a value and within the window count", () => {
  assert.equal(elig.whyNot(REF, "Services", NOW), null);
  assert.equal(elig.whyNot({ ...REF, rodzaj: "podwykonawstwo", protokol_odbioru: false, umowa: true }, "Services", NOW), null);
  assert.equal(elig.whyNot({ ...REF, rodzaj: "wlasny_produkt" }, "Services", NOW), "własny produkt");
  assert.equal(elig.whyNot({ ...REF, rodzaj: "pro_bono" }, "Services", NOW), "pro bono");
  assert.match(elig.whyNot({ ...REF, rodzaj: undefined }, "Services", NOW)!, /rodzaj nieznany/);
  assert.equal(elig.whyNot({ ...REF, protokol_odbioru: false }, "Services", NOW), "bez protokołu odbioru i bez umowy");
  assert.equal(elig.whyNot({ ...REF, wartosc_pln: undefined }, "Services", NOW), "bez wartości");
  // 3 years for services, 5 for works, counted back from the offer deadline (here 2026-11): 2023-11 counts, 2023-10 not
  assert.equal(elig.whyNot({ ...REF, do: "2023-11" }, "Services", NOW), null);
  assert.equal(elig.whyNot({ ...REF, do: "2023-10" }, "Delivery", NOW), "zakończona 2023-10, ponad 3 lata przed terminem składania ofert");
  assert.equal(elig.whyNot({ ...REF, do: "2023-10" }, "Works", NOW), null);
  assert.equal(elig.whyNot({ ...REF, do: "2021-10" }, "Works", NOW), "zakończona 2021-10, ponad 5 lat przed terminem składania ofert");
  assert.equal(elig.whyNot({ ...REF, od: "2019-01", do: undefined }, "Services", NOW), null); // still running
});

test("the window counts back from the offer deadline's month in Warsaw, not from today", () => {
  const ended = { ...REF, do: "2023-11" };
  // 30 Nov 23:30 Warsaw is still November: 2023-11 is inside the 3 years; half an hour later it is December, and not
  assert.equal(elig.whyNot(ended, "Services", Temporal.Instant.from("2026-11-30T22:30:00Z")), null);
  assert.match(elig.whyNot(ended, "Services", Temporal.Instant.from("2026-11-30T23:30:00Z"))!, /ponad 3 lata/);
  // a deadline a month away moves the window although today is the same: the card judges the deadline, not the call
  assert.match(verdictAt(Temporal.Instant.from("2026-12-15T10:00:00Z")).why, /nr 1: zakończona 2023-11/);
  assert.equal(verdictAt(Temporal.Instant.from("2026-11-15T10:00:00Z")).verdict, "spelniasz");
  function verdictAt(deadline: Temporal.Instant) {
    return elig.eligibility("stated", { ...COND, liczba: 1, referencje: [1] }, [ended], "Services", deadline);
  }
});

test("each variant of answer, dossier and conditions gives its own verdict", () => {
  const two = [REF, { ...REF, przedmiot: "drugie" }];
  const cases: [string, ReturnType<typeof verdict>, elig.Verdict, RegExp][] = [
    ["no conditions, no answer", verdict(null, null, "none"), "brak_warunku", /nie stawia warunków/],
    ["pointer-only, no answer (I11)", verdict(two, null, "pointer_only"), "niejasne", /tylko w SWZ/],
    ["stated, no answer", verdict(two, null, "stated"), "niejasne", /czeka na ocenę agenta/],
    ["no experience condition", verdict(two, { ...COND, jest: "nie", cytat: "" }), "brak_warunku", /brak warunku doświadczenia/],
    ["pointer-only, agent says none (I11)", verdict(two, { ...COND, jest: "nie" }, "pointer_only"), "niejasne", /niezweryfikowane/],
    ["agent unsure", verdict(two, { ...COND, jest: "niejasne" }), "niejasne", /nie rozstrzyga/],
    ["no dossier", verdict(null), "niejasne", /brak teczki/],
    ["two counting references", verdict(two), "spelniasz", /referencje nr 1, 2/],
    ["one of two below the minimum", verdict([REF, { ...REF, wartosc_pln: 50000 }]), "brakuje", /1 z 2 .*nr 2: wartość 50 000 zł < 100 000 zł/],
    ["none named", verdict(two, { ...COND, referencje: [] }), "brakuje", /agent nie wskazał/],
    ["a number past the dossier", verdict([REF], { ...COND, liczba: 1, referencje: [3] }), "brakuje", /brak w teczce referencji nr 3/],
  ];
  for (const [name, got, want, why] of cases) {
    assert.equal(got.verdict, want, name);
    assert.match(got.why, why, name);
  }
});

test("an own product or pro bono reference never makes spelniasz (I16)", () => {
  for (const rodzaj of ["wlasny_produkt", "pro_bono"] as const) {
    const got = verdict([{ ...REF, rodzaj }], { ...COND, liczba: 1, referencje: [1], min_wartosc_pln: null });
    assert.equal(got.verdict, "brakuje", rodzaj);
    assert.match(got.why, rodzaj === "pro_bono" ? /nr 1: pro bono/ : /nr 1: własny produkt/);
  }
});

test("a quoted condition the notice did not state is still checked, an unquoted one is not", () => {
  // the notice says „no conditions”; the agent quotes one from the SWZ extract
  assert.equal(verdict([REF], { ...COND, liczba: 1, referencje: [] }, "none").verdict, "brakuje");
  assert.equal(verdict([REF], { ...COND, jest: "niejasne" }, "none").verdict, "brak_warunku");
});

test("a reference cited twice counts once", () => {
  assert.equal(verdict([REF], { ...COND, referencje: [1, 1] }).verdict, "brakuje");
});
