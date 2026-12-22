// What the panels say about calls and connected apps (panel/src/lib/grants.ts, consent.ts; no DOM). Each test name says
// the regression it catches.
import assert from "node:assert/strict";
import { test } from "node:test";
import { allowedHere, recordingCovers } from "../panel/src/lib/consent.ts";
import { amountOf } from "../panel/src/lib/grants.ts";

const app = (client_id: string, here: boolean) => ({ client_id, name: "Claude", consented_at: null, last_token_at: null, here, last_call: null });

test("a consent given only on the other site is not claimed as given here", () => {
  assert.deepEqual(allowedHere([app("a", false), app("b", true)]).map((c) => c.client_id), ["b"]);
  assert.deepEqual(allowedHere([app("a", false)]), []);
});

test("an account of both sites is told under the recording switch that it covers both, in the approved words", () => {
  assert.equal(recordingCovers("http://localhost:3003/panel"), "Ustawienie działa dla obu serwisów: przetargi i dotacje.");
  assert.equal(recordingCovers(null), null);
});

test("„Ile można otrzymać” says the source gives none rather than a number, and names the pool as the whole call's", () => {
  assert.equal(amountOf({ amount: null, pool: null }), "źródło nie podaje");
  assert.equal(amountOf({ amount: "do 2 mln zł", pool: "40 mln zł" }), "do 2 mln zł. Pula na cały nabór, nie dla jednej firmy: 40 mln zł");
  // the source's sentence ends with its own period: one period before the pool, not two (walk 2026-12-22)
  assert.equal(amountOf({ amount: "do 50% kosztów.", pool: "120 mln zł" }), "do 50% kosztów. Pula na cały nabór, nie dla jednej firmy: 120 mln zł");
  assert.equal(amountOf({ amount: null, pool: "40 mln zł" }), "źródło nie podaje. Pula na cały nabór, nie dla jednej firmy: 40 mln zł");
});
