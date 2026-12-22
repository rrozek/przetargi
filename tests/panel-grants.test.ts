// What the panels say about calls and connected apps (panel/src/lib/grants.ts, consent.ts; no DOM). Each test name says
// the regression it catches.
import assert from "node:assert/strict";
import { test } from "node:test";
import { allowedHere, loses, recordingCovers } from "../panel/src/lib/consent.ts";
import { COMPANY, KIND, amountOf, retryBusy } from "../panel/src/lib/grants.ts";
import { GRANTS, TENDERS } from "../panel/src/lib/site.ts";

const app = (client_id: string, here: boolean) => ({ client_id, name: "Claude", consented_at: null, last_token_at: null, here, last_call: null });

test("a consent given only on the other site is not claimed as given here", () => {
  assert.deepEqual(allowedHere([app("a", false), app("b", true)]).map((c) => c.client_id), ["b"]);
  assert.deepEqual(allowedHere([app("a", false)]), []);
});

test("„Odłącz” says on either site that it ends both for an account of both, else only this one", () => {
  for (const site of [TENDERS, GRANTS]) {
    assert.equal(loses(site.connect, null), site.connect.loses, site.brand);
    assert.equal(loses(site.connect, "http://localhost:3003/panel"), site.connect.losesBoth, site.brand);
    assert.match(site.connect.losesBoth, /^Zgoda jest wspólna dla obu serwisów: (?=.*przetargi)(?=.*dotacje)/, site.brand);
  }
});

test("busy filters: a 429 is asked again once, nothing else", () => {
  const busy = Object.assign(new Error("busy"), { status: 429 });
  assert.equal(retryBusy(0, busy), true);
  assert.equal(retryBusy(1, busy), false);
  assert.equal(retryBusy(0, Object.assign(new Error("bad"), { status: 400 })), false);
  assert.equal(retryBusy(0, Object.assign(new Error("down"), { status: 503 })), false);
  assert.equal(retryBusy(0, new Error("network")), false);
});

test("a card says plainly whether a company may apply, and a credit, a loan or a guarantee is never called a grant", () => {
  assert.equal(COMPANY.yes, "Tak, firmy są wśród wnioskodawców.");
  assert.match(COMPANY.check, /^Nie wiadomo/);
  assert.equal(KIND.grant, "Dotacja");
  for (const kind of ["credit", "loan", "guarantee"] as const) assert.doesNotMatch(KIND[kind], /Dotacj/, kind);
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
