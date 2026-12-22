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

test("the addresses lose a trailing slash (else the issuer is `…//api/auth` and every token is refused) and the client hosts are lower case", () => {
  settings("https://przetargi.example.test/", "http://auth.example.test//", " Claude.AI ,client.example.test,");
  process.env.MCP_RESOURCE_URL = "https://przetargi.example.test/mcp/";
  const s = config.settings();
  assert.deepEqual([s.BASE_URL, s.MCP_RESOURCE_URL, s.AUTH_INTERNAL_URL, s.AUTH_ISSUER, s.ALLOWED_CLIENT_HOSTS],
    ["https://przetargi.example.test", "https://przetargi.example.test/mcp", "http://auth.example.test", "https://przetargi.example.test/api/auth", ["claude.ai", "client.example.test"]]);
  settings("https://przetargi.example.test", "http://auth.example.test");
});

test("OTHER_BASE_URL is the other site's origin or nothing: a path, another scheme or a typo stops the start", () => {
  settings("https://przetargi.example.test", "http://auth.example.test");
  for (const [value, is] of [["https://dotacje.example.test/", "https://dotacje.example.test"], ["http://localhost:3003", "http://localhost:3003"], ["", null],
    ["HTTP://Dotacje.Example.TEST", "http://dotacje.example.test"], ["https://dotacje.example.test:443", "https://dotacje.example.test"]] as const) {
    process.env.OTHER_BASE_URL = value;
    config.resetSettings();
    assert.equal(config.settings().OTHER_BASE_URL, is);
  }
  for (const value of ["dotacje.example.test", "https://dotacje.example.test/panel", "javascript:alert(1)", "https://dotacje.example.test?x=1", "ftp://dotacje.example.test"]) {
    process.env.OTHER_BASE_URL = value;
    config.resetSettings();
    assert.throws(() => config.settings(), /OTHER_BASE_URL must be the other site's http\(s\) origin/, value);
  }
  delete process.env.OTHER_BASE_URL;
  config.resetSettings();
});
