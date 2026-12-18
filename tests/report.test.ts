/// <reference lib="esnext.temporal" />
// report.ts over a seeded DB (rows inserted directly). Each test name says the regression it catches.
import assert from "node:assert/strict";
import { test } from "node:test";
import _ from "lodash";
import * as db from "../src/db.ts";
import * as market from "../src/market.ts";
import * as profile from "../src/profile.ts";
import * as report from "../src/report.ts";
import { withConn } from "./helpers/db.ts";
import { example } from "./helpers/profile.ts";

const CPV = "72260000-5";
const NOW = Temporal.Instant.from("2026-11-07T00:00:00Z");
type Conn = Parameters<Parameters<typeof withConn>[0]>[0];

interface Seed {
  cn?: boolean; estimate?: number | null; weight?: number | null; outcome?: string; offers?: number | null;
  lowest?: number; winning?: number; province?: string; buyer?: string; published?: string; reason?: string | null;
  orderType?: string; description?: string | null; criteria?: [string, number, number][];
}

async function insert(c: Conn, table: string, row: Record<string, unknown>) {
  const cols = Object.keys(row);
  await c.query(`INSERT INTO ${table}(${cols.join(",")}) VALUES (${cols.map((_x, i) => `$${i + 1}`).join(",")})`, Object.values(row));
}

/** One result lot (bzp R<i>), optionally with its CN (bzp C<i>) on the same tender. */
async function seed(c: Conn, i: number, o: Seed = {}) {
  const { cn = true, estimate = null, weight = 100, outcome = "award", offers = 3, lowest = 900, winning = 1000,
    province = "PL14", buyer = "B1", published = "2026-10-01T00:00:00Z", reason = null, orderType = "Services",
    description = null, criteria = [] } = o;
  const base = { tender_id: `t${i}`, object_id: String(i), order_type: orderType, main_cpv: CPV, cpvs: CPV,
    buyer_name: `Zamawiający ${buyer}`, buyer_id: buyer, province, title: "usługi", page_path: "p" };
  await insert(c, "notice", { ...base, bzp_number: `R${i}`, notice_type: "TenderResultNotice", published_at: published, cn_number: `C${i}` });
  if (cn) {
    await insert(c, "notice", { ...base, bzp_number: `C${i}`, notice_type: "ContractNotice", published_at: "2026-01-01T00:00:00Z",
      description });
    for (const [idx, [name, w, isPrice]] of criteria.entries())
      await c.query("INSERT INTO criterion VALUES ($1, 1, $2, $3, $4, $5)", [`C${i}`, idx, name, w, isPrice]);
    await c.query("INSERT INTO lot(bzp_number, part_no, estimate_pln, price_weight) VALUES ($1, 1, $2, $3)", [`C${i}`, estimate, weight]);
  }
  await c.query("INSERT INTO lot(bzp_number, part_no, outcome, cancel_reason, offers, lowest_pln, winning_pln, winner_id, " +
    "winner_name) VALUES ($1, 1, $2, $3, $4, $5, $6, 'W', 'Firma W')", [`R${i}`, outcome, reason, offers, lowest, winning]);
  await db.refresh(c);
}

async function seedMany(c: Conn, from: number, to: number, o: (i: number) => Seed = () => ({})) {
  for (let i = from; i < to; i++) await seed(c, i, o(i));
}

const lineOf = (lines: string[], topic: string) => lines.find((x) => x.startsWith(`- **${topic}`))!;

test("the win/estimate ratio uses n_est only", async () => {
  await withConn(async (c) => {
    await seedMany(c, 0, 6, (i) => ({ estimate: i < 5 ? 1000 : null, winning: i < 5 ? 800 : 50 }));
    const s = report.stats(await report.lots(c));
    assert.deepEqual([s.ratio_median, s.n_est, s.n_award], [0.8, 5, 6]); // the no-estimate lot is not a ratio of 0 or ∞
    assert.equal(report.cells(s)[6], "0,80 (5 z 6)");
  });
});

test("n below 5 suppressed", async () => {
  await withConn(async (c) => {
    await seedMany(c, 0, 4);
    const found = report.niches(await report.lots(c), report.byProvince);
    assert.equal(found.length, 1);
    const [key, s] = found[0];
    assert.equal(key, "7226 × mazowieckie");
    assert.deepEqual(report.cells(s).slice(0, 2), ["4", report.TOO_FEW]);
    assert.deepEqual(new Set(report.cells(s).slice(2)), new Set([""]));
  });
});

test("a result without its CN is counted", async () => {
  await withConn(async (c) => {
    await seedMany(c, 0, 5, (i) => ({ cn: i < 3 }));
    const s = report.stats(await report.lots(c));
    assert.deepEqual([s.n, s.n_award, s.n_offers], [5, 5, 5]);
    assert.equal(_.sum(Object.values(s.lowest_wins).map(([, n]) => n)), 3); // only joined lots have a price weight
  });
});

test("the winner is the lowest, per price-weight bucket", async () => {
  await withConn(async (c) => {
    await seedMany(c, 0, 5, () => ({ weight: 100, lowest: 1000, winning: 1000 })); // price-only: the cheapest wins
    await seedMany(c, 5, 10, (i) => ({ weight: 60, lowest: 900, winning: i > 5 ? 1000 : 900 })); // 1 of 5
    assert.deepEqual(report.stats(await report.lots(c)).lowest_wins,
      { "100%": [5, 5], "80–99%": [0, 0], "60–79%": [1, 5], "<60%": [0, 0] });
  });
});

test("comparables: CPV4, then CPV2, none from another division", async () => {
  await withConn(async (c) => {
    await seedMany(c, 0, 5);
    await seed(c, 9, { published: "2024-01-01T00:00:00Z" }); // older than 24 months
    const comp = (await report.comparables(c, { main_cpv: "72261000-2", buyer_id: "B1" }, NOW))!;
    assert.deepEqual([comp.n, comp.n_buyer, comp.src], [5, 5, "comparables CPV 7226, n=5, 2026-10-01..2026-10-01"]);
    assert.match((await report.comparables(c, { main_cpv: "72000000-5", buyer_id: "B1" }, NOW))!.src, /^comparables CPV 72,/);
    assert.equal(await report.comparables(c, { main_cpv: "48000000-8", buyer_id: "B1" }, NOW), null);
  });
});

test("comparables keep the order type and take src from the found dates", async () => {
  await withConn(async (c) => {
    await seedMany(c, 0, 5, (i) => ({ published: `2026-0${i + 1}-15T00:00:00Z` }));
    await seedMany(c, 5, 10, () => ({ orderType: "Delivery" })); // deliveries must not feed a services CN's history
    const comp = (await report.comparables(c, { main_cpv: CPV, buyer_id: "B1", order_type: "Services" }, NOW))!;
    assert.deepEqual([comp.n, comp.src], [5, "comparables CPV 7226 Services, n=5, 2026-01-15..2026-05-15"]);
  });
});

test("comparablesMany answers every key of a set in one statement, equal to comparables per key (ADR 0004 § 3.14)", async () => {
  await withConn(async (c) => {
    await seedMany(c, 0, 5, (i) => ({ published: `2026-0${i + 1}-15T00:00:00Z`, buyer: i % 2 ? "B1" : "B2" }));
    await seedMany(c, 5, 11, (i) => ({ orderType: "Delivery", offers: i }));
    await seedMany(c, 11, 14, (i) => ({ outcome: i === 11 ? "cancelled" : "award" }));
    for (const [n, cpv] of [[20, "72310000-1"], [21, "72310000-1"], [22, "48000000-8"]] as const) { // CPV2 only via 72
      await seed(c, n);
      await c.query("UPDATE notice SET main_cpv = $1 WHERE bzp_number = $2", [cpv, `R${n}`]);
    }
    await db.refresh(c);
    const keys: report.ComparableKey[] = [
      { main_cpv: CPV, buyer_id: "B1", order_type: "Services" }, { main_cpv: CPV, buyer_id: "B2", order_type: "Services" },
      { main_cpv: "72261000-2", buyer_id: "B1", order_type: "Delivery" }, { main_cpv: "72310000-1", buyer_id: "B1" },
      { main_cpv: "72310000-1", buyer_id: "B9", order_type: "Works" }, { main_cpv: "48000000-8", buyer_id: "B1" },
      { main_cpv: "723", buyer_id: "B1" }, { main_cpv: null, buyer_id: null },
    ];
    for (const awarded of [true, false]) {
      const one = [];
      for (const k of keys) one.push(await report.comparables(c, k, NOW, awarded));
      let statements = 0;
      const counted = { query: (...a: Parameters<Conn["query"]>) => (statements++, c.query(...a)) } as db.Queryable;
      assert.deepEqual(await report.comparablesMany(counted, keys, NOW, awarded), one);
      assert.equal(statements, 1);
      assert.ok(one.filter(Boolean).length >= 3, "the fixtures exercise CPV4, CPV2 and no history");
    }
    assert.deepEqual(await report.comparablesMany(c, [{ main_cpv: "7", buyer_id: null }], NOW), [null]);
  });
});

test("the cheapest-wins share ignores single-offer lots", async () => {
  await withConn(async (c) => {
    await seedMany(c, 0, 5, () => ({ weight: 60, offers: 1, lowest: 1000, winning: 1000 })); // a lone bidder is the cheapest
    await seedMany(c, 5, 10, (i) => ({ weight: 60, offers: 3, lowest: 900, winning: i > 5 ? 1000 : 900 }));
    assert.deepEqual(report.stats(await report.lots(c)).lowest_wins["60–79%"], [1, 5]);
  });
});

test("a unit-price ratio outside 0,3–3 is excluded and counted", async () => {
  await withConn(async (c) => {
    await seedMany(c, 0, 6, (i) => ({ estimate: 1000, winning: i < 5 ? 1100 : 100 })); // 0,10 = a unit price vs a total
    const s = report.stats(await report.lots(c));
    assert.deepEqual([s.ratio_median, s.n_est, s.n_ratio_out], [1.1, 5, 1]);
    assert.equal(report.cells(s)[6], "1,10 (5 z 6; 1 poza 0,3–3 pominięte)");
  });
});

const REASONS: [string, number | null, report.CancelKind][] = [ // verbatim reasons from the index, 2026-12-12
  ["nie złożono żadnej oferty", null, "brak_ofert"],
  ["Brak ofert", null, "brak_ofert"],
  ["Nie wpłynęła żadna oferta", null, "brak_ofert"],
  ["nie złożono żadnego wniosku o dopuszczenie do udziału w postępowaniu albo żadnej oferty", null, "brak_ofert"],
  ["Unieważnienie części postępowania zgodnie z art. 255 pkt 1 ustawy PZP.", 0, "brak_ofert"],
  ["Brak złożonych ofert.", null, "brak_ofert"],
  ["Nie złożono żadnej oferty.", 2, "inne"],
  ["Cena najkorzystniejszej oferty przewyższa kwotę, którą zamawiający zamierza przeznaczyć na sfinansowanie zamówienia.",
    null, "cena_ponad_budzet"],
  ["Oferta z najniższą ceną przewyższa kwotę, którą Zamawiający zamierza przeznaczyć na sfinansowanie zamówienia.", 2,
    "cena_ponad_budzet"],
  ["Cena najkorzystniejszej oferty niepodlegającej odrzuceniu znacznie przewyższa kwotę jaką Zamawiający planował " +
    "przeznaczyć na sfinansowanie zamówienia.", 3, "cena_ponad_budzet"],
  ["Cena najkorzystniejszej oferty przekracza kwotę przeznaczoną na sfinansowanie zamówienia.", 1, "cena_ponad_budzet"],
  ["Wszystkie złożone oferty podlegały odrzuceniu.", null, "wszystkie_odrzucone"],
  ["brak ważnych ofert", null, "inne"],
  ["nie złożono żadnej oferty niepodlegającej odrzuceniu", null, "wszystkie_odrzucone"],
  ["Postępowanie obarczone jest niemożliwą do usunięcia wadą uniemożliwiającą zawarcie niepodlegającej unieważnieniu " +
    "umowy w sprawie zamówienia publicznego.", null, "inne"],
  ["Wykonawca uchylił się od zawarcia umowy w sprawie zamówienia publicznego.", 3, "inne"],
];
for (const [reason, offers, kind] of REASONS) {
  test(`cancel kind on a captured reason: ${kind} ← ${reason.slice(0, 50)}`, () => {
    assert.equal(report.cancelKind({ outcome: "cancelled", offers, cancel_reason: reason }), kind);
    assert.equal(report.cancelKind({ outcome: "award", offers, cancel_reason: reason }), null);
  });
}

test("criteria ties rank in order of appearance", () => {
  // Python counted through a set (ties followed the string hash); a plain object would hoist "7226" to the front
  const labels = ["gwarancja / rękojmia", "doświadczenie", "termin", "jakość", "aspekty społeczne", "serwis", "7226"];
  const row = { outcome: "award", offers: null, winning_pln: null, lowest_pln: null, price_weight: null, estimate_pln: null,
    winner_id: null, winner_name: null, criteria: labels.map((k) => [k, null] as [string, null]) };
  assert.deepEqual(report.stats([row]).criteria.map(([k]) => k), labels.slice(0, 3));
});

test("criteria grouped by kind; weight is a share; a declaration criterion is flagged", async () => {
  await withConn(async (c) => {
    await seedMany(c, 0, 5, (i) => ({ weight: 60, criteria: [["Cena", 6, 1], [i % 2 ? "Okres gwarancji" : "Długość okresu rękojmi", 3, 0],
      ["Doświadczenie kierownika projektu", 1, 0]] })); // Punktowo-style weights 6/3/1 → shares 60/30/10
    const [tab, n] = report.criteriaTable(await report.lots(c));
    assert.equal(n, 5);
    assert.deepEqual(tab, [["gwarancja / rękojmia", 5, 30, true], ["doświadczenie", 5, 10, false]]);
  });
});

test("criterion labels: kind first, else the name without its numbering, cut at 60", () => {
  assert.equal(report.criterionLabel("Skrócenie terminu usunięcia awarii"), "czas reakcji / usunięcia awarii");
  assert.equal(report.criterionLabel("  b)  Jakość   wykonania. "), "jakość wykonania");
  assert.equal(report.criterionLabel("Czasów dostawy sprzętu"), "termin realizacji / dostawy"); // Python's \w reaches over „ó”
  assert.equal(report.criterionLabel("ż".repeat(61)), "ż".repeat(60) + "…");
  assert.equal(report.criterionLabel(null), "");
});

test("the report's pool screen reads the joined CN's description", async () => {
  await withConn(async (c) => {
    const p = example();
    await seed(c, 1, { description: "Wykonawca musi dysponować osobą z uprawnieniami budowlanymi w specjalności drogowej" });
    await seed(c, 2, { cn: false });
    const [a, b] = _.sortBy(await report.lots(c), "bzp_number");
    assert.deepEqual(profile.screen(a, p), [null, "uprawnienia: uprawnienia budowlane"]);
    assert.deepEqual(profile.screen(b, p), ["core", null]);
  });
});

test("in scale: the estimate is netto against the cap; the winning price only without an estimate", () => {
  const row = { estimate_pln: null, winning_pln: null };
  assert.ok(report.inScale({ estimate_pln: 100_000, winning_pln: 900_000 }, 100_000)); // the estimate decides
  assert.ok(!report.inScale({ estimate_pln: 100_001, winning_pln: 1 }, 100_000));
  assert.ok(report.inScale({ ...row, winning_pln: 123_000 }, 100_000)); // brutto price vs netto cap
  assert.ok(!report.inScale({ ...row, winning_pln: 123_001 }, 100_000));
  assert.ok(!report.inScale(row, 100_000)); // nothing known: not counted as small
});

test("Wnioski: scale numbers from the scale segment, not the whole pool; the tip follows the last segment", async () => {
  await withConn(async (c) => {
    await seedMany(c, 0, 5, () => ({ estimate: 1000, offers: 1, lowest: 1000 }));
    await seedMany(c, 5, 10, () => ({ estimate: 500_000, offers: 5 }));
    const rows = await report.lots(c);
    const small = rows.filter((r) => report.inScale(r, 100_000));
    const line = lineOf(report.conclusions([["pula", rows], ["skala", small]]), "Konkurencja");
    assert.ok(line.includes("pula: mediana ofert 3 (n=10), dokładnie 1 oferta w 50% (5 z 10)"), line);
    assert.ok(line.includes("skala: mediana ofert 1 (n=5), dokładnie 1 oferta w 100% (5 z 5)"), line);
    assert.ok(line.endsWith("→ często wystarczy złożyć poprawną ofertę."));
    const big = rows.filter((r) => !small.includes(r)); // advice follows the last segment's numbers
    assert.ok(!lineOf(report.conclusions([["skala", small], ["duże", big]]), "Konkurencja").includes("→"));
  });
});

test("Wnioski below 5: too few and no advice", async () => {
  await withConn(async (c) => {
    await seedMany(c, 0, 4, () => ({ estimate: 1000, offers: 1 }));
    const lines = report.conclusions([["skala", await report.lots(c)]]);
    assert.ok(lineOf(lines, "Konkurencja").includes("skala: za mało danych (n=4)"));
    assert.ok(lineOf(lines, "Wygrana / szacunek").includes("skala: za mało danych (n=4)"));
    assert.ok(!lines.some((x) => x.includes("→")));
  });
});

test("Wnioski: cheapest bucket and ratio use multi-offer lots", async () => {
  await withConn(async (c) => {
    await seedMany(c, 0, 5, () => ({ weight: 100, offers: 3, lowest: 1000, winning: 1000, estimate: 1000 }));
    await seedMany(c, 5, 10, () => ({ weight: 60, offers: 1, lowest: 1000, winning: 1000, estimate: 1000 })); // lone bidders
    const lines = report.conclusions([["skala", await report.lots(c)]]);
    const line = lineOf(lines, "Czy wygrywa najtańsza");
    assert.ok(line.includes("cena 100% → 100% (5 z 5)") && !line.includes("60–79%"), line);
    assert.ok(line.includes("przy wadze ceny 100% decyduje cena"));
    assert.ok(lineOf(lines, "Wygrana / szacunek").includes("skala: 1,00 (z 10 rozstrzygnięć)"));
  });
});

test("Wnioski: declared criteria ranked by points, n at least 5", async () => {
  await withConn(async (c) => {
    await seedMany(c, 0, 5, (i) => ({ weight: 60, criteria: [["Cena", 60, 1], ["Okres gwarancji", 30, 0],
      i < 4 ? ["Termin płatności", 10, 0] : ["Doświadczenie", 10, 0]] }));
    const line = lineOf(report.conclusions([["skala", await report.lots(c)]]), "Punkty za samą deklarację");
    assert.ok(line.includes("skala: gwarancja / rękojmia — mediana 30 pkt (w 5 z 5 części)."), line); // płatności n=4
    assert.ok(!line.includes("płatnoś") && !line.includes("doświadcz"));
  });
});

test("Wnioski: niches need n 10, fewest offers first", async () => {
  await withConn(async (c) => {
    await seedMany(c, 0, 10, (i) => ({ province: "PL02", offers: 4, buyer: `B${i}` }));
    await seedMany(c, 10, 20, (i) => ({ province: "PL14", offers: 1, lowest: 1000, buyer: `B${i}` }));
    await seedMany(c, 20, 29, (i) => ({ province: "PL12", offers: 1, buyer: `B${i}` })); // n = 9: below MIN_NICHE_TIP
    const line = lineOf(report.conclusions([["skala", await report.lots(c)]]), "Obszary z najmniejszą");
    assert.ok(line.indexOf("mazowieckie") < line.indexOf("dolnośląskie") && !line.includes("małopolskie"), line);
    assert.ok(line.includes("7226 × mazowieckie: mediana ofert 1, 1 oferta w 100% (10 z 10), n=10"));
  });
});

test("Wnioski: concentration is a share of awarded lots", async () => {
  await withConn(async (c) => {
    await seedMany(c, 0, 5);
    await seed(c, 9, { outcome: "cancelled", offers: 0 });
    const line = lineOf(report.conclusions([["skala", await report.lots(c)]]), "Koncentracja");
    assert.ok(line.includes("Firma W wygrał 100% (5 z 5)") && line.includes("jeden gracz"), line); // cancelled not counted
  });
});

test("the report: Wnioski first, the scale section from the profile's cap, no reasons or bucket table", async () => {
  await withConn(async (c) => {
    const p = example();
    p.limits = { ...p.limits, max_contract_pln: 2000 };
    await seedMany(c, 0, 6, (i) => ({ estimate: i < 5 ? 1000 : 5000 }));
    const md = (await report.render(c, { u: p })).u;
    assert.ok(md.indexOf("## Wnioski") < md.indexOf("## Zakres danych") && md.indexOf("## Zakres danych") < md.indexOf("## Jak czytać"));
    assert.ok(md.includes("## Twoja specjalność — usługi (6 części)"));
    assert.ok(md.includes("## Twoja specjalność — usługi, w Twojej skali (≤ 2 000 zł) (5 części)"));
    assert.ok(!md.includes("odpada:") && !md.includes("| waga ceny |"));
  });
});

test("the report without a contract limit: no „w Twojej skali” segment, never a minimum", async () => {
  await withConn(async (c) => {
    const p = example();
    p.limits = _.omit(p.limits, "max_contract_pln");
    await seedMany(c, 0, 6, (i) => ({ estimate: i < 5 ? 1000 : 5000 }));
    const md = (await report.render(c, { u: p })).u;
    assert.ok(md.includes("## Twoja specjalność — usługi (6 części)"));
    assert.ok(!md.includes("w Twojej skali"));
    assert.ok(md.includes("nie masz limitu wartości kontraktu"));
  });
});

test("one profile that throws while screening loses only its own report (review M-b)", async (t) => {
  const errors = t.mock.method(console, "error", () => {});
  await withConn(async (c) => {
    await seedMany(c, 0, 6, (i) => ({ estimate: 1000 * i }));
    const p = example();
    const broken = { ...p, pools: {} } as unknown as typeof p; // no pool section: screen throws on every lot
    const out = await report.render(c, { a: p, broken, z: p });
    assert.deepEqual(Object.keys(out).sort(), ["a", "z"]);
    assert.equal(out.a, out.z);
    assert.equal(errors.mock.callCount(), 1); // logged once, then skipped
    assert.match(String(errors.mock.calls[0].arguments[0]), /^report of one user failed: TypeError$/);
  });
});

test("rendering in chunks equals each profile alone (risk 2)", async () => {
  await withConn(async (c) => {
    const ps = Object.fromEntries([500, 2000, 5000].map((cap) => {
      const p = example();
      return [`u${cap}`, { ...p, limits: { ...p.limits, max_contract_pln: cap } }];
    }));
    await seedMany(c, 0, 6, (i) => ({ estimate: 1000 * i }));
    assert.ok(Object.keys(ps).length > report.CHUNK);
    const alone: Record<string, string> = {};
    for (const [k, p] of Object.entries(ps)) alone[k] = (await report.render(c, { [k]: p }))[k];
    assert.deepEqual(await report.render(c, ps), alone);
  });
});

test("comparables need 5 awarded lots; cancelled ones do not count (test audit 4)", async () => {
  await withConn(async (c) => {
    await seedMany(c, 0, 7, (i) => ({ outcome: i < 4 ? "award" : "cancelled" }));
    assert.equal(await report.comparables(c, { main_cpv: CPV, buyer_id: "B1" }, NOW), null);
  });
});

test("the join check is the same tender, not string equality (test audit 18)", async () => {
  await withConn(async (c) => {
    await seedMany(c, 0, 3);
    await c.query("INSERT INTO notice(bzp_number, notice_type, tender_id, object_id, published_at, page_path) " +
      "VALUES ('U1', 'NoticeUpdateNotice', 't1', 'u', '2026-02-01T00:00:00.0000000Z', 'p')");
    await c.query("UPDATE notice SET cn_number = 'U1' WHERE bzp_number = 'R1'"); // the CN's update: same tender
    await c.query("UPDATE notice SET cn_number = 'C0' WHERE bzp_number = 'R2'"); // another tender's CN
    await db.refresh(c);
    const md = (await report.coverage(c, report.totals(await report.lots(c)))).join("\n");
    assert.ok(md.includes("Kontrola połączenia: w 2 z 3 (67%)"), md);
  });
});

test("wadium Tak without a PLN amount is counted (test audit 17)", async () => {
  await withConn(async (c) => {
    for (const [i, [req, pln, nonPln]] of ([[1, 2500, 0], [1, 1000, 0], [1, null, 0], [1, null, 1], [0, null, 0]] as const).entries())
      await insert(c, "notice", { bzp_number: `C${i}`, notice_type: "ContractNotice", tender_id: `t${i}`, object_id: "o",
        published_at: "2026-01-01T00:00:00.0000000Z", page_path: "p", wadium_required: req, wadium_pln: pln, non_pln: nonPln });
    await db.refresh(c);
    const md = (await report.coverage(c, report.totals(await report.lots(c)))).join("\n");
    assert.ok(md.includes("Wadium „Tak” bez kwoty w PLN: 1 z 4 ogłoszeń"), md); // the EUR one is a foreign currency
  });
});

test("Wnioski tip: non-price criteria decide when the cheapest wins half or less", async () => {
  await withConn(async (c) => {
    await seedMany(c, 0, 10, (i) => ({ weight: 60, offers: 3, lowest: 900, winning: i < 5 ? 900 : 1000 })); // 5 of 10
    const line = lineOf(report.conclusions([["skala", await report.lots(c)]]), "Czy wygrywa najtańsza");
    assert.ok(line.includes("→ przy wadze ceny 60–79% kryteria pozacenowe realnie decydują."), line);
  });
});

async function winners(c: Conn, names: string[]) {
  for (const [i, w] of names.entries()) {
    await seed(c, i);
    await c.query("UPDATE lot SET winner_id = $1, winner_name = $1 WHERE bzp_number = $2", [w, `R${i}`]);
  }
  await db.refresh(c);
  return lineOf(report.conclusions([["skala", await report.lots(c)]]), "Koncentracja");
}

test("Wnioski concentration tip at 25%", async () => {
  await withConn(async (c) => {
    const line = await winners(c, [...Array(5).fill("A"), ...Array.from({ length: 15 }, (_x, i) => `W${i}`)]); // 5/20
    assert.ok(line.includes("→ jeden gracz bierze dużą część"), line);
  });
});

test("Wnioski concentration tip: fragmented below 10%", async () => {
  await withConn(async (c) => {
    const line = await winners(c, Array.from({ length: 11 }, (_x, i) => `W${i}`)); // 1/11
    assert.ok(line.includes("→ rynek rozdrobniony: nikt nie blokuje wejścia."), line);
  });
});

test("Wnioski: a niche without 5 offer counts is skipped, no crash", async () => {
  await withConn(async (c) => {
    await seedMany(c, 0, 10, (i) => ({ province: "PL02", offers: null, buyer: `B${i}` }));
    await seedMany(c, 10, 20, (i) => ({ province: "PL14", offers: 1, buyer: `B${i}` }));
    const line = lineOf(report.conclusions([["skala", await report.lots(c)]]), "Obszary z najmniejszą");
    assert.ok(line.includes("mazowieckie") && !line.includes("dolnośląskie"), line);
  });
});

test("the report's Wnioski and tables split services from deliveries", async () => {
  await withConn(async (c) => {
    await seedMany(c, 0, 5, () => ({ offers: 3 }));
    await seedMany(c, 5, 11, () => ({ offers: 1, orderType: "Delivery" })); // main CPV 72*: kept by screen
    const md = (await report.render(c, { u: example() })).u;
    assert.ok(md.includes("## Twoja specjalność — usługi (5 części)") && md.includes("## Twoja specjalność — dostawy (6 części)"));
    assert.ok(lineOf(md.split("\n"), "Konkurencja").includes("Twoja specjalność — usługi: mediana ofert 3 (n=5)"));
  });
});

test("numbers round as Python printed them: half to even", () => {
  assert.equal(report.num(62.5, 0), "62"); // a median price weight of 60 and 65
  assert.equal(report.num(63.5, 0), "64");
  assert.equal(report.num(2.25, 1), "2,2");
  assert.equal(report.num(2.0), "2");
  assert.equal(report.num(1, 2), "1,00");
  assert.equal(report.pln(123_000.00000000001), "123 000");
  assert.equal(report.pln(2500.5), "2 500");
});

// --- the report as data (ADR 0006 § 7) ---

test("build: one document per profile, valid against market.MARKET, its markdown equals render's, inputs keyed", async () => {
  await withConn(async (c) => {
    const p = example();
    p.limits = { ...p.limits, max_contract_pln: 2000 };
    await seedMany(c, 0, 6, (i) => ({ estimate: i < 5 ? 1000 : 5000, published: "2026-10-01T00:00:00Z" }));
    const now = Temporal.Instant.from("2026-12-18T09:00:00Z");
    const built = (await report.build(c, { u: p }, now, { u: 4 })).u;
    const doc = market.MARKET.parse(JSON.parse(JSON.stringify(built.doc))); // what the database gives back
    assert.equal(doc.profile_version, 4);
    assert.deepEqual(doc.segments.map((s) => s.key), ["all", "scale"]); // no region in the profile: no region segment
    const all = doc.segments[0];
    assert.equal(all.work.per_month.n, 6); // the six contract notices of 2026-01, inside the 12 months
    assert.equal(all.competition.offers_median.value, 3);
    assert.equal(doc.segments[1].competition.offers_median.n, 5); // ≤ 2 000 zł: five lots
    assert.deepEqual(built.inputs.all.cn.length, 6);
    assert.deepEqual(built.inputs.scale.lots.length, 5);
    assert.equal(report.toMarkdown(doc.tables), (await report.render(c, { u: p })).u);
  });
});

test("build: the region segment names the person's provinces and counts only them", async () => {
  await withConn(async (c) => {
    const p = { ...example(), region: { provinces: ["PL14"], outside: "lower" as const } };
    await seedMany(c, 0, 6, (i) => ({ province: i < 4 ? "PL14" : "PL02" }));
    const doc = (await report.build(c, { u: p }, Temporal.Instant.from("2026-12-18T09:00:00Z"))).u.doc;
    const region = doc.segments.find((s) => s.key === "region")!;
    assert.equal(region.label, "Twój region: mazowieckie");
    assert.equal(region.competition.offers_median.n, 4);
    assert.equal(region.competition.offers_median.value, null); // below MIN_N
  });
});
