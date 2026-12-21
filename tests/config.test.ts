import assert from "node:assert/strict";
import { test } from "node:test";
import * as config from "../src/config.ts";
import { settings } from "./helpers/auth.ts";

for (const raw of ["abc", "-1", "nan"]) {
  test(`bad budget '${raw}' is a clear error`, () => {
    process.env.PRZETARGI_EXTRACT_BUDGET_USD = raw;
    assert.throws(() => config.extractBudgetUsd(), /PRZETARGI_EXTRACT_BUDGET_USD must be a number/);
  });
}

test("budget and model from env else defaults", () => {
  delete process.env.PRZETARGI_EXTRACT_BUDGET_USD;
  delete process.env.PRZETARGI_EXTRACT_MODEL;
  assert.deepEqual([config.extractBudgetUsd(), config.extractModel()], [50, config.EXTRACT_MODEL]);
  process.env.PRZETARGI_EXTRACT_BUDGET_USD = "12.5";
  process.env.PRZETARGI_EXTRACT_MODEL = "claude-sonnet-5-5";
  assert.deepEqual([config.extractBudgetUsd(), config.extractModel()], [12.5, "claude-sonnet-5-5"]);
});

test("a server without PRODUCT, or with an unknown one, does not start and says which values it takes (ADR 0008)", () => {
  settings("https://przetargi.example.test", "http://auth.example.test");
  assert.equal(config.settings().PRODUCT, "tenders");
  for (const [value, says] of [["", /missing environment: PRODUCT /], ["both", /PRODUCT must be tenders or grants, got 'both'/]] as const) {
    process.env.PRODUCT = value;
    config.resetSettings();
    assert.throws(() => config.settings(), says);
  }
});
