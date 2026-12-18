// The panel's deep link from a conversation (panel/src/lib/deep-link.ts): the hash the agent's `panel_url` carries.
// Each test name says the regression it catches.
import assert from "node:assert/strict";
import { test } from "node:test";
import { deepLink } from "../panel/src/lib/deep-link.ts";

test("a card's link opens the list on that card, its id read back exactly as the server encoded it", () => {
  const id = "bzp:2026/BZP 00388815/01";
  assert.deepEqual(deepLink("#card=" + encodeURIComponent(id)), { tab: "karty", card: id });
  assert.deepEqual(deepLink("#card=bk:12345"), { tab: "karty", card: "bk:12345" });
});

test("the list's link opens the list; anything else opens the panel as before", () => {
  assert.deepEqual(deepLink("#karty"), { tab: "karty", card: null });
  for (const hash of ["", "#", "#card=", "#card=%E0%A4%A", "#profil", "#cardx=1"]) assert.equal(deepLink(hash), null, hash);
});
