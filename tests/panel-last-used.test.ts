// The panel's wording of when an app was last used (panel/src/lib/last-used.ts). Each test name says the regression it catches.
import assert from "node:assert/strict";
import { test } from "node:test";
import { lastUsed } from "../panel/src/lib/last-used.ts";

test("when an app was last used reads as a person says it, in Warsaw time, never a tool's name", () => {
  const now = new Date("2026-12-18T15:00:00Z"); // 16:00 in Warsaw
  assert.equal(lastUsed("2026-12-18T08:12:00Z", now), "dziś 9:12");
  assert.equal(lastUsed("2026-12-17T17:03:00Z", now), "wczoraj 18:03");
  assert.equal(lastUsed("2026-12-03T13:00:00Z", now), "3 grudnia 14:00");
  // 23:30 UTC on the 17th is already the 18th in Warsaw
  assert.equal(lastUsed("2026-12-17T23:30:00Z", now), "dziś 0:30");
  assert.equal(lastUsed(null, now), "jeszcze nie");
});
