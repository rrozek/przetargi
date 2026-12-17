// bzp.ts on verbatim BZP fixtures. Each test name says the regression it catches.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as bzp from "../src/bzp.ts";
import { ROOT } from "../src/paths.ts";

const FIX = ROOT + "fixtures/bzp/";
const load = (name: string) => JSON.parse(readFileSync(FIX + name, "utf8"));
const rec = (name: string) => load(`${name}.json`)[0];
const crits = (criteria: bzp.Criterion[], part = 1) =>
  criteria.filter((c) => c.part_no === part).map((c) => [c.name, c.weight, c.is_price]);
const same = (a: string | null | undefined, b: string) =>
  assert.ok(a && bzp.instant(a).equals(bzp.instant(b)), `${a} is not ${b}`);

test("criteria, link and deadline from JSON, not stale HTML", () => {
  const [notice, lots, criteria] = bzp.parseCn(rec("contract_notice_it72_criteria_2026-BZP-00388815"));
  assert.deepEqual(crits(criteria), [
    ["Cena", 45.0, 1],
    ["doświadczenie zawodowe osób skierowanych do realizacji zamówienia", 55.0, 0],
  ]);
  assert.deepEqual(lots, [
    {
      bzp_number: "2026/BZP 00388815", part_no: 1, estimate_pln: null, price_weight: 45.0,
      weight_mode: "Procentowo", criteria_kind: "Kryterium ceny oraz kryteria jakościowe",
    },
  ]);
  assert.equal(
    notice.platform_url,
    "https://ezamowienia.gov.pl/mp-client/search/list/ocds-148610-3fb2393d-2d0d-4606-95ee-51491eb54fea",
  );
  same(notice.deadline_utc, "2026-08-27T13:00:00Z"); // JSON tracks the extension
  assert.equal(notice.deadline_local, "2026-08-24 15:00"); // HTML 8.1 as first published
});

test("label anchored: 5.4 not taken from 1.5.4", () => {
  const [notice, , criteria] = bzp.parseCn(rec("contract_notice_cpv73_2026-BZP-00517340"));
  assert.deepEqual(crits(criteria), [["Cena", 40.0, 1], ["kwalifikacje zawodowe", 60.0, 0]]);
  assert.ok(notice.conditions_text!.startsWith("1. O udzielenie zamówienia mogą ubiegać się Wykonawcy"));
  const labels = bzp.linearize(rec("contract_notice_cpv73_2026-BZP-00517340").htmlBody).map(([, , l]) => l);
  assert.ok(labels.includes("Województwo"));
  // only the leading number goes: „1.5.6.) Lokalizacja NUTS 3”, „2.11.) … w art. 94 ustawy”
  assert.ok(labels.includes("Lokalizacja NUTS 3"));
  assert.ok(labels.includes("O udzielenie zamówienia mogą ubiegać się wyłącznie wykonawcy, o których mowa w art. 94 ustawy"));
});

test("padded estimate and wadium money with spaces", () => {
  const [notice, lots] = bzp.parseCn(rec("contract_notice_value_wadium_2026-BZP-00515030"));
  assert.equal(lots[0].estimate_pln, 184700.05);
  assert.equal(notice.wadium_required, 1);
  assert.equal(notice.wadium_pln, 2500.0);
});

test("parse_pln formats, and a foreign currency is null", () => {
  assert.equal(bzp.parsePln("449519,49 PLN"), 449519.49);
  assert.equal(bzp.parsePln("999999 PLN"), 999999.0);
  assert.equal(bzp.parsePln("pkt 3 2\u00a0500,00 zł"), 2500.0); // NBSP thousands, a preceding number not glued on
  assert.equal(bzp.parsePln("1 000,00 EUR"), null);
  assert.equal(bzp.parsePln(null), null);
});

test("wadium with dot thousands not read as zero", () => {
  const [notice] = bzp.parseCn(rec("contract_notice_wadium_dot_thousands_2026-BZP-00238482"));
  assert.equal(notice.wadium_pln, 18000.0); // "18.000,00 zł", was 0.0 from "000,00 zł"
  const cases: [string, number | null][] = [
    ["2.500,00 zł", 2500.0],
    // verbatim cuts: 00238649, 00239440
    ["wadium w wysokości: 2 000,00 ZŁ (słownie", 2000.0],
    ["w wysokości 9.000,00 złotych (słownie", 9000.0],
    ["w wysokości: 1 460.23 PLN", 1460.23], // 00240473
    ["w wysokości: 8 000, 00 zł (słownie", 8000.0], // 00345269, was 0.0
    // amount, then words, then the currency (verbatim cuts; were None or 100.0 from "00/100 złotych")
    ["w wysokości 4 000,00 (słownie: cztery tysiące złotych).", 4000.0], // 00463913
    ["w wysokości: 2.000,00 (dwa tysiące) złotych. 2.", 2000.0], // 00466106
    ["w wysokości: 2 000 (słownie: dwa tysiące 00/100 złotych); 2.", 2000.0], // 00497990
    ["w wysokości: 11 000,00 słownie jedenaście tysięcy złotych 2.", 11000.0], // 00464042
    ["6000,- (sześć tysięcy złotych)", 6000.0], // 00465063
    ["w wysokości 9 500 ,00 zł (słownie", 9500.0], // 00464867
    ["ZGODNIE Z PKT. 29 SWZ […] to: 45 000,00 złotych.", 45000.0], // 00463729, "29 SWZ" not money
    ["art. 45 (z 2021 r. poz. 1000 zł)", 1000.0], // digits inside the parenthetical: 45 not taken
    ["2,500,00 zł", null], // never a match starting mid-number (500.0)
    ["wadium 2 000,00 zł, zabezpieczenie 5 000,00 zł", 2000.0], // the first amount
  ];
  for (const [s, want] of cases) assert.equal(bzp.parsePln(s), want, s);
});

test("CN foreign-currency wadium and estimate counted in non_pln", () => {
  // Test audit 17: only the result side of non_pln was tested; a CN in EUR silently lost its amounts.
  const r = rec("contract_notice_value_wadium_2026-BZP-00515030");
  let k = 0;
  const html = (r.htmlBody as string).replaceAll("2 500,00 zł", "2 500,00 EUR").replace(/(184700,05\s+)PLN/g, (_m, a) => {
    k += 1;
    return a + "EUR";
  });
  assert.equal(k, 1);
  assert.equal(html.split("2 500,00 EUR").length - 1, 1);
  const [notice, [lot]] = bzp.parseCn({ ...r, htmlBody: html });
  assert.deepEqual([notice.wadium_pln, lot.estimate_pln, notice.non_pln], [null, null, 2]);
});

test("part estimate per part, not the notice value", () => {
  const [, lots] = bzp.parseCn(rec("contract_notice_part_estimate_2026-BZP-00239044"));
  assert.deepEqual(lots.map((l) => [l.part_no, l.estimate_pln]), [[1, 40000.0], [2, 25000.0]]);
});

test("price-only lot without Waga is 100", () => {
  const [, lots, criteria] = bzp.parseCn(rec("contract_notice_price_only_no_weight_2026-BZP-00239627"));
  assert.deepEqual(crits(criteria, 1), [["Cena", null, 1]]);
  assert.deepEqual(lots.map((l) => [l.part_no, l.price_weight]), [[1, 100.0], [2, 60.0], [3, 100.0]]);
});

test("price weight is the share of points, not the raw weight", () => {
  const [, [lot], criteria] = bzp.parseCn(rec("contract_notice_points_weights_2026-BZP-00238680"));
  assert.deepEqual(criteria.map((c) => c.weight), [0.6, 0.4]);
  assert.deepEqual([lot.weight_mode, lot.price_weight], ["Punktowo", 60.0]);
});

test("multipart criteria stay in their part", () => {
  const [, lots] = bzp.parseCn(rec("contract_notice_multipart_2026-BZP-00514600"));
  assert.deepEqual(lots.map((l) => l.part_no), [1, 2, 3]);
  const [, , criteria] = bzp.parseCn(rec("contract_notice_price_only_no_weight_2026-BZP-00239627")); // parts differ
  assert.deepEqual(crits(criteria, 1), [["Cena", null, 1]]);
  assert.deepEqual(crits(criteria, 3), [["Cena", null, 1]]);
  assert.deepEqual(crits(criteria, 2), [["Cena", 60.0, 1], ["Ocena jakościowa", 40.0, 0]]);
});

test("CPVs by regex, main first, not a comma split", () => {
  const page = load("list_contract_notice_2026-11-02_pagesize2_page2_searchafter.json");
  const meta = page.map(bzp.metadata);
  assert.equal(meta[1].main_cpv, "64110000-0");
  assert.equal(meta[1].cpvs, "64110000-0 64112000-4 64113000-1");
  // the name of 72000000-5 contains commas
  assert.equal(bzp.metadata(rec("contract_notice_it72_criteria_2026-BZP-00388815")).cpvs, "72000000-5");
});

for (const key of ["publicationDate", "submittingOffersDate"]) {
  for (const stamp of ["2026-08-27T13:00:00", "2026-08-27"]) {
    test(`timestamp without offset stops the parse (${key} ${stamp})`, () => {
      // Python's fromisoformat took naive and date-only stamps; Warsaw local time would be stored as UTC, 1-2 h off.
      const r = { ...rec("contract_notice_it72_criteria_2026-BZP-00388815"), [key]: stamp };
      assert.throws(() => bzp.metadata(r), /offset/);
    });
  }
}

test("a 7-digit BZP fraction is cut to microseconds, as Python stored it", () => {
  assert.equal(bzp.stamp("2026-09-01T10:00:00.2371758Z"), "2026-09-01T10:00:00.237175Z");
  assert.equal(bzp.stamp("2026-09-01T10:00:00Z"), "2026-09-01T10:00:00Z");
});

test("CPV names keep commas and nested parentheses", () => {
  const page = load("list_contract_notice_2026-11-02_pagesize2_page2_searchafter.json");
  assert.deepEqual(bzp.metadata(page[1]).cpv_names, {
    "64110000-0": "Usługi pocztowe",
    "64112000-4": "Usługi pocztowe dotyczące listów",
    "64113000-1": "Usługi pocztowe dotyczące paczek",
  });
  assert.deepEqual(bzp.metadata(rec("contract_notice_it72_criteria_2026-BZP-00388815")).cpv_names, {
    "72000000-5": "Usługi informatyczne: konsultacyjne, opracowywania oprogramowania, internetowe i wsparcia",
  });
  // verbatim live cpvCode (CN page 2026-11): the name itself ends in a parenthesis
  const live =
    "33696500-0 (Odczynniki laboratoryjne),38000000-5 (Sprzęt laboratoryjny, optyczny i\xa0precyzyjny (z\xa0wyjątkiem szklanego))";
  assert.deepEqual(bzp.cpvNames(live), {
    "33696500-0": "Odczynniki laboratoryjne",
    "38000000-5": "Sprzęt laboratoryjny, optyczny i precyzyjny (z wyjątkiem szklanego)",
  });
});

test("update notice metadata without CPV", () => {
  const m = bzp.parseUpdate(rec("notice_update_notice_deadline_2026-BZP-00514628"));
  assert.equal(m.notice_type, "NoticeUpdateNotice");
  assert.equal(m.tender_id, "ocds-148610-99583298-31f1-414c-9585-4dbc71cfb000");
  assert.deepEqual([m.cpvs, m.main_cpv, m.order_type], ["", null, null]);
  assert.equal(m.parsed, 1);
});

test("update notice deadline is 8.1 in UTC", () => {
  // 8.1 „Po zmianie: 2026-11-04 10:00” is CET; the 8.3 opening row (10:30) follows it in the same notice.
  const u = bzp.parseUpdate(rec("notice_update_notice_deadline_2026-BZP-00514628"));
  assert.equal(u.deadline_utc, "2026-11-04T09:00:00Z");
  assert.ok(u.description!.startsWith("8.1. Termin składania ofert Przed zmianą: 2026-11-02 10:00"));
});

test("update without section 3.1 still parsed", () => {
  // Pre-2026 template: no „Nazwa zmienianego ogłoszenia” row; 8.1 „2024-10-23 09:00” is CEST.
  const u = bzp.parseUpdate(rec("notice_update_notice_old_template_2024-BZP-00546502"));
  assert.equal(u.deadline_utc, "2024-10-23T07:00:00Z");
});

test("update of another section sets no deadline", () => {
  // Wadium change that mentions „terminu składania ofert”, plus an 8.3 opening-time row with a date.
  const u = bzp.parseUpdate(rec("notice_update_notice_wadium_2026-BZP-00148398"));
  assert.equal(u.deadline_utc, null);
  assert.ok(u.description!.includes("terminu składania ofert") && u.description!.includes("Po zmianie: 2026-03-18 09:30"));
});

test("conditions pointer only (I11)", () => {
  // a pointer to the SWZ is never 'none' (nor 'stated')
  assert.equal(bzp.parseCn(rec("contract_notice_it72_criteria_2026-BZP-00388815"))[0].conditions_status, "pointer_only");
  assert.equal(bzp.parseCn(rec("contract_notice_value_wadium_2026-BZP-00515030"))[0].conditions_status, "stated");
  assert.equal(bzp.conditionsStatus("Nie", null), "none");
  // whole text says "no conditions" → none; the same phrase per scope inside real conditions stays stated
  assert.equal(bzp.parseCn(rec("contract_notice_multipart_2026-BZP-00514600"))[0].conditions_status, "none");
  assert.equal(bzp.conditionsStatus("Tak", "Zamawiający nie stawia żadnych warunków udziału w postępowaniu."), "none");
  assert.equal(
    bzp.conditionsStatus(
      "Tak",
      "1) zdolności do występowania w obrocie gospodarczym: Zamawiający nie wskazuje " +
        "warunku w tym zakresie. 2) zdolności technicznej: wykonał 2 usługi",
    ),
    "stated",
  );
});

test("result prices not mixed between 6.2/6.3/6.4, and the winner NIP is not the buyer REGON", () => {
  const [notice, lots] = bzp.parseResult(rec("tender_result_notice_it72_2026-BZP-00514730"));
  assert.equal(notice.cn_number, "2026/BZP 00388815"); // 2.14, not 2.5 (own number)
  assert.deepEqual(lots, [
    {
      bzp_number: "2026/BZP 00514730", part_no: 1, estimate_pln: null, outcome: "award", cancel_reason: null,
      offers: 6, lowest_pln: 280000.0, highest_pln: 449519.49, winning_pln: 449519.49,
      winner_name: "GMS Projekty Sp.z o.o", winner_id: "5242832698",
      winner_size: "Mikro przedsiębiorca", contract_pln: 449519.49,
    },
  ]);
});

test("result multipart: parts aligned, the cancelled part has no offers", () => {
  const [, [p1, p2]] = bzp.parseResult(rec("tender_result_notice_multipart_mixed_2026-BZP-00516446"));
  assert.deepEqual([p1.part_no, p1.outcome, p1.cancel_reason], [1, "cancelled", "nie złożono żadnej oferty"]);
  assert.deepEqual([p1.offers, p1.winning_pln, p1.winner_name], [null, null, null]); // not 0, not part 2's
  assert.deepEqual([p2.part_no, p2.outcome, p2.offers, p2.winning_pln], [2, "award", 2, 82542.78]);
  assert.deepEqual([p2.winner_name, p2.winner_id], ['"Farmacol-Logistyka" Sp. z o.o.', "REGON 141107266"]);
});

test("result cancelled: outcome and reason", () => {
  const [, [lot]] = bzp.parseResult(rec("tender_result_notice_cancelled_2026-BZP-00516880"));
  assert.deepEqual([lot.outcome, lot.offers, lot.winner_name], ["cancelled", null, null]);
  assert.ok(lot.cancel_reason!.startsWith("cena najkorzystniejszej oferty przewyższa kwotę"));
});

test("result joint-bid winner label variant not missed", () => {
  const [, [lot]] = bzp.parseResult(rec("tender_result_notice_joint_bid_2026-BZP-00523417"));
  assert.deepEqual([lot.winner_name, lot.winning_pln], ["DROGOMEL SP. Z O.O.", 509854.2]);
  assert.equal(lot.winner_id, "6991025279");
});

test("result spaced NIP normalised to digits, REGON kept", () => {
  const [, [lot]] = bzp.parseResult(rec("tender_result_notice_spaced_nip_2026-BZP-00521236"));
  assert.deepEqual([lot.winner_name, lot.winner_id], ["Messer Polska Sp. z o.o.", "8510109326"]); // "851 010 93 26"
  assert.equal(bzp.winnerId("PL 7371202150"), "7371202150");
  assert.equal(bzp.winnerId("357192885"), "357192885"); // 9-digit REGON is not a NIP
  assert.equal(bzp.winnerId("nie dotyczy"), "nie dotyczy");
});

test("result contract value is not the winning price", () => {
  const [, [p1, p2]] = bzp.parseResult(rec("tender_result_notice_contract_ne_winning_2026-BZP-00520621"));
  assert.deepEqual([p1.winning_pln, p1.contract_pln], [173614.5, 51660.0]); // BZP data as published, per part
  assert.deepEqual([p2.winning_pln, p2.contract_pln], [51660.0, 173614.5]);
});

test("result lots only for parts with section V, and the CN number without its suffix", () => {
  const [notice, lots] = bzp.parseResult(rec("tender_result_notice_section_v_subset_2026-BZP-00520918"));
  assert.deepEqual(lots.map((l) => [l.part_no, l.outcome, l.winning_pln]), [[3, "award", 22755.0]]); // IV has 1,2,3
  assert.equal(notice.cn_number, "2026/BZP 00435148"); // 2.14 reads "2026/BZP 00435148/01"
});

test("result estimate per part, never the whole order value", () => {
  const [, lots] = bzp.parseResult(rec("tender_result_notice_multipart_mixed_2026-BZP-00516446"));
  assert.deepEqual(lots.map((l) => l.estimate_pln), [53003.6, 80325.0]); // 4.5.5 per part, not 4.3 133328,60
  const [, [lot]] = bzp.parseResult(rec("tender_result_notice_section_v_subset_2026-BZP-00520918"));
  assert.equal(lot.estimate_pln, 17564.42); // part 3's own 4.5.5, not part 1's
  assert.equal(bzp.parseResult(rec("tender_result_notice_joint_bid_2026-BZP-00523417"))[1][0].estimate_pln, 664059.0); // 4.3.1
  assert.equal(bzp.parseResult(rec("tender_result_notice_spaced_nip_2026-BZP-00521236"))[1][0].estimate_pln, 206910.0); // 4.3
});

test("result part without its own estimate gets null, not the order value", () => {
  // Test audit 3 (I9): a part without 4.5.5 took the whole order's 4.3 (133328,60).
  const r = rec("tender_result_notice_multipart_mixed_2026-BZP-00516446");
  const cut = /<h3 class="mb-0">4\.5\.5\.\) Wartość części:\s*<span class="normal">\s*80325,00\s*PLN\s*<\/span>\s*<\/h3>/g;
  const html = (r.htmlBody as string).replace(cut, ""); // verbatim notice with part 2's 4.5.5 cut out
  assert.equal((r.htmlBody as string).match(cut)!.length, 1);
  assert.deepEqual(bzp.parseResult({ ...r, htmlBody: html })[1].map((l) => l.estimate_pln), [53003.6, null]);
});

test("contract duration: all live forms, not hours per contract", () => {
  // Review 9 item 3: without 4.2.10 the hours check compared hours per contract with hours per month.
  const days = [
    "contract_notice_multipart_2026-BZP-00514600", // "30 dni"
    "contract_notice_points_weights_2026-BZP-00238680", // "6 miesiące"
    "contract_notice_value_wadium_2026-BZP-00515030", // "od 2027-01-01 do 2028-12-31"
    "contract_notice_cpv73_2026-BZP-00517340", // "do 2027-12-31", deadline 2026-11-12
  ].map((name) => bzp.parseCn(rec(name))[0].duration_days);
  assert.deepEqual(days, [30, 180, 730, 414]);
  assert.equal(bzp.durationDays("do 2026-01-01", "2026-11-12T10:00:00Z"), null);
  assert.equal(bzp.durationDays("brak", "x"), null);
});

const NAMED: [string, string | null, string | null, [boolean | null, string]][] = [
  // winner ids as BZP carries them, 2026-12-12
  ["5270010985", "5270010985", null, [true, "NIP z teczki"]],
  ["NIP : 6832114680, Regon: 388852797", "6832114680", null, [true, "NIP z teczki"]],
  ["NIP : 6832114680, Regon: 388852797", "5270010985", "388852797", [true, "REGON z teczki"]],
  ["REGON: 527 427 667", null, "527427667", [true, "REGON z teczki"]],
  ["REGON: 14250382800000", null, "142503828", [true, "REGON z teczki"]], // a unit's 14-digit REGON names its company
  ["REGON: 142503828", null, "14250382800000", [true, "REGON z teczki"]], // and a dossier's 14-digit one its company's
  ["5527427667", "5270010985", "527427667", [false, "NIP z teczki"]], // another NIP ending in the REGON: whole runs only
  ["5270010985", "5732395101", null, [false, "NIP z teczki"]],
  ["REGON: 241567740", "5270010985", "142503828", [false, "REGON z teczki"]],
  ["Regon. 241567740", "5270010985", null, [null, "brak REGON w teczce"]], // a REGON, the dossier has only a NIP
  ["69111502120", "5270010985", "142503828", [null, "identyfikator nie jest NIP ani REGON"]], // PESEL-shaped
  ["CHE-106.032.128", "5270010985", "142503828", [null, "identyfikator nie jest NIP ani REGON"]],
  ["nie dotyczy", "5270010985", "142503828", [null, "identyfikator nie jest NIP ani REGON"]],
];
for (const [winner, nip, regon, named] of NAMED) {
  test(`names_company on captured winner id ${JSON.stringify([winner, nip, regon])} (I12)`, () => {
    assert.deepEqual(bzp.namesCompany(winner, nip, regon), named);
  });
}
