// The panel's addresses (panel/src/lib/deep-link.ts): each view's path, the tender's path the agent's `panel_url`
// carries, and the hash links given before the paths. Each test name says the regression it catches.
import assert from "node:assert/strict";
import { test } from "node:test";
import { cardPath, legacyLink, viewOf } from "../panel/src/lib/deep-link.ts";

const ID = "bzp:2026/BZP 00388815/01";

test("a tender's path reads back its id exactly, encoded or not, slashes and spaces included", () => {
  assert.equal(cardPath(ID), "/tenders/bzp%3A2026%2FBZP%2000388815%2F01");
  assert.deepEqual(viewOf(cardPath(ID)), { tab: "karty", card: ID });
  assert.deepEqual(viewOf("/tenders/" + ID), { tab: "karty", card: ID }); // a router that decoded the path first
  assert.deepEqual(viewOf("/tenders/bk:12345"), { tab: "karty", card: "bk:12345" });
  assert.deepEqual(viewOf("/tenders/%E0%A4%A"), { tab: "karty", card: null });
});

test("each tab has its own path in English; the root and anything unknown pick none", () => {
  const paths = { "/connect": "polacz", "/tenders": "karty", "/tenders/": "karty", "/profile": "profil", "/market": "raport", "/share": "rozmowa" };
  for (const [path, tab] of Object.entries(paths)) assert.deepEqual(viewOf(path), { tab, card: null }, path);
  for (const path of ["/", "", "/karty", "/przetargi", "/profil", "/profile/x"]) assert.equal(viewOf(path).tab, null, path);
});

test("the hash links the agent gave before the paths still open the list or the tender", () => {
  assert.equal(legacyLink("#card=" + encodeURIComponent(ID)), cardPath(ID));
  assert.equal(legacyLink("#card=bk:12345"), cardPath("bk:12345"));
  assert.equal(legacyLink("#karty"), "/tenders");
  for (const hash of ["", "#", "#card=", "#card=%E0%A4%A", "#profil", "#cardx=1"]) assert.equal(legacyLink(hash), null, hash);
});
