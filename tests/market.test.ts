/// <reference lib="esnext.temporal" />
// market.ts: the market report as data (ADR 0006 § 7), its questions computed from rows (no DB). Each test name says
// the regression it catches.
import assert from "node:assert/strict";
import { test } from "node:test";
import _ from "lodash";
import * as market from "../src/market.ts";

const NOW = Temporal.Instant.from("2026-12-18T09:00:00Z"); // the 12 months: 2025-12 .. 2026-11

const cn = (i: number, o: Partial<market.CnRow> = {}): market.CnRow => ({
  bzp_number: `C${i}`, published_at: "2026-06-15T10:00:00Z", deadline_utc: "2026-07-01T10:00:00Z", province: "PL14",
  buyer_id: "B1", buyer_name: "Gmina A", title: `Przetarg ${i}`, estimate_pln: 100_000, ...o,
});
const lot = (i: number, o: Partial<market.LotRow> = {}): market.LotRow => ({
  bzp_number: `R${i}`, part_no: 1, published_at: "2026-06-20T10:00:00Z", province: "PL14", buyer_id: "B1",
  buyer_name: "Gmina A", outcome: "award", offers: 3, cancel_reason: null, winning_pln: 98_400, estimate_pln: 100_000,
  price_weight: 60, winner_id: "W1", winner_name: "Firma W", ...o,
});
const seg = (cns: market.CnRow[], lots: market.LotRow[]) => market.segment("all", "Wszystkie przetargi", cns, lots, NOW);

test("the windows are the 12 (and 24) full calendar months before the report's month", () => {
  const s = seg([cn(1, { published_at: "2025-12-01T00:30:00Z" }), cn(2, { published_at: "2026-11-30T23:30:00Z" }),
    cn(3, { published_at: "2026-12-01T00:30:00Z" }), cn(4, { published_at: "2025-11-30T12:00:00Z" })], []);
  assert.deepEqual(s.work.months, ["2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07",
    "2026-08", "2026-09", "2026-10", "2026-11"]);
  assert.deepEqual(s.work.per_month.window, { from: "2025-12-01", to: "2026-12-01" });
  // Warsaw time: 2026-11-30 23:30 UTC is already December there; 2025-11-30 is the previous year's window
  assert.deepEqual(s.work.per_month.value, [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(s.work.per_month.n, 1);
  assert.deepEqual(s.trend.previous.window, { from: "2024-12-01", to: "2025-12-01" });
  assert.deepEqual(s.trend.previous.value, [0, 0, 0, 1]);
});

test("below 5 cases a number is null and its source says „za mało danych”; every fact has a source, window and n", () => {
  const s = seg([cn(1), cn(2)], [lot(1)]);
  assert.equal(s.work.value_median.value, null);
  assert.match(s.work.value_median.src, /^za mało danych \(n=2\)/);
  assert.equal(s.price.ratio_median.value, null);
  for (const f of [s.open, s.work.per_month, s.work.per_week, s.work.value_median, s.trend.current, s.trend.change_pct,
    s.price.shares, s.price.ratio_median, s.competition.shares, s.competition.offers_median, s.winners.top5_share]) {
    assert.ok(f.src.length > 0 && f.window.from && f.window.to && Number.isInteger(f.n));
  }
  market.Segment.parse(s);
});

test("price vs estimate: the winning price less 23% VAT over the netto estimate, an estimate; unit prices left out", () => {
  const lots = [..._.range(6).map((i) => lot(i, { winning_pln: 0.82 * 1.23 * 100_000 })), lot(9, { winning_pln: 10 })];
  const s = seg([], lots);
  assert.equal(s.price.ratio_median.value, 82);
  assert.equal(s.price.ratio_median.estimate, true);
  assert.equal(s.price.ratio_median.n, 6); // the 0,0001 ratio is a unit price
  assert.deepEqual(s.price.shares.value, [0, 0, 0, 100, 0, 0]);
  assert.match(s.price.answer, /82%/);
});

test("competition: offer counts as shares 1..5 and 6+, median, one-offer share, cancellations and their no-offer part", () => {
  const lots = [lot(1, { offers: 1 }), lot(2, { offers: 1 }), lot(3, { offers: 2 }), lot(4, { offers: 3 }), lot(5, { offers: 7 }),
    lot(6, { outcome: "cancelled", offers: 0, winning_pln: null }), lot(7, { outcome: "cancelled", offers: 2, winning_pln: null,
      cancel_reason: "cena przewyższa kwotę" })];
  const s = seg([], lots);
  assert.deepEqual(s.competition.shares.value, [33, 33, 17, 0, 0, 17]); // of the 6 lots with an offer
  assert.equal(s.competition.offers_median.value, 2);
  assert.equal(s.competition.one_offer_share.value, 33);
  assert.equal(s.competition.cancelled_share.value, 29); // 2 of 7
  assert.equal(s.competition.no_offer_share.n, 2);
});

test("buyers: the five with most notices, their typical value and offers, and their open notices with card ids", () => {
  const cns = [..._.range(4).map((i) => cn(i, { buyer_id: "B2", buyer_name: "Szpital", estimate_pln: 50_000 })),
    ..._.range(4).map((i) => cn(10 + i)), cn(20, { buyer_id: "B2", buyer_name: "Szpital", deadline_utc: "2027-01-10T10:00:00Z",
      title: "Otwarty" })];
  const s = seg(cns, [lot(1), lot(2, { buyer_id: "B2", offers: 1 })]);
  assert.deepEqual(s.buyers.rows.map((b) => [b.id, b.notices]), [["B2", 5], ["B1", 4]]);
  const b2 = s.buyers.rows[0];
  assert.equal(b2.value_median, 50_000);
  assert.equal(b2.offers_median, 1);
  assert.deepEqual(b2.open, [{ bzp_number: "C20", card_id: "bzp:C20", title: "Otwarty", deadline_utc: "2027-01-10T10:00:00Z" }]);
  assert.equal(s.open.value, 1);
});

test("winners: the top five by wins with their share of awarded lots, and the five's share together", () => {
  const lots = _.range(20).map((i) => lot(i, { winner_id: `W${i % 10}`, winner_name: `Firma ${i % 10}` }));
  const s = seg([], lots);
  assert.equal(s.winners.rows.length, 5);
  assert.deepEqual(s.winners.rows[0], { nip: "W0", name: "Firma 0", wins: 2, share: 10 });
  assert.equal(s.winners.top5_share.value, 50);
  assert.match(s.winners.answer, /10%/);
});

test("trend: this year's quarters against last year's, the change in %", () => {
  const now = _.range(12).map((i) => cn(i, { published_at: "2026-03-10T10:00:00Z" }));
  const before = _.range(10).map((i) => cn(100 + i, { published_at: "2025-03-10T10:00:00Z" }));
  const s = seg([...now, ...before], []);
  assert.deepEqual(s.trend.quarters, ["gru–lut", "mar–maj", "cze–sie", "wrz–lis"]);
  assert.deepEqual(s.trend.current.value, [0, 12, 0, 0]);
  assert.deepEqual(s.trend.previous.value, [0, 10, 0, 0]);
  assert.equal(s.trend.change_pct.value, 20);
  assert.match(s.trend.answer, /\+20%/);
});

test("the schema is versioned and refuses a report of another version", () => {
  const doc = market.report({ generatedAt: NOW, dataAsOf: null, profileVersion: 3, segments: [seg([cn(1)], [])], tables: {} as never });
  assert.equal(market.MARKET.parse(doc).schema, market.MARKET_SCHEMA);
  assert.throws(() => market.MARKET.parse({ ...doc, schema: 0 }));
  assert.ok(market.summary(doc, "all").startsWith("Rynek w Twojej specjalności"));
});
