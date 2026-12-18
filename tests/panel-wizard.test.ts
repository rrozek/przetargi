// The panel's start guide (panel/src/lib/wizard.ts): when it opens instead of the tabs, and on which step. The sign-up
// sends a new account to /panel?start (tests/auth/accounts.test.ts pins that redirect). Each test name says the
// regression it catches.
import assert from "node:assert/strict";
import { test } from "node:test";
import { firstStep, START_PARAM, wizardOpens } from "../panel/src/lib/wizard.ts";

const fresh = { start: false, dismissed: false, connected: false, hasProfile: false };

test("the guide opens right after sign-up, also in a browser where it was skipped before", () => {
  assert.equal(START_PARAM, "start");
  assert.ok(wizardOpens({ ...fresh, start: true }));
  assert.ok(wizardOpens({ ...fresh, start: true, dismissed: true }));
  assert.ok(wizardOpens({ ...fresh, start: true, dismissed: true, connected: true, hasProfile: true }));
});

test("the guide is skippable: once skipped it does not come back on its own", () => {
  assert.ok(wizardOpens(fresh)); // not connected yet
  assert.ok(!wizardOpens({ ...fresh, dismissed: true }));
  assert.ok(!wizardOpens({ ...fresh, dismissed: true, connected: true }));
});

test("a set-up account opens on its tenders, not the guide", () => {
  assert.ok(!wizardOpens({ ...fresh, connected: true, hasProfile: true }));
  assert.ok(wizardOpens({ ...fresh, connected: true })); // connected, no first conversation yet
});

test("the guide opens on the step the person has not done yet", () => {
  assert.equal(firstStep({ connected: false, hasProfile: false }), 0);
  assert.equal(firstStep({ connected: false, hasProfile: true }), 0);
  assert.equal(firstStep({ connected: true, hasProfile: false }), 1);
  assert.equal(firstStep({ connected: true, hasProfile: true }), 2);
});
