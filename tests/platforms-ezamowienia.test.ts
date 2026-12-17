// e-Zamówienia adapter: what the replay cases do not reach (the OCDS id from the URL; the replay case `deleted`
// covers non-Published documents).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Tender } from "../src/platforms/index.ts";
import { ocdsId } from "../src/platforms/ezamowienia.ts";

const OCDS = "ocds-148610-f56dd729-c7a8-4f18-99c1-f527654793e5";
const BASE = new URL(`/mp-client/search/list/${OCDS}`, "https://ezamowienia.gov.pl").href;

const tender = (tenderId: string, url: string): Tender => ({
  tenderId,
  bzpNumber: "2026/BZP 00000001",
  url,
  title: "t",
  publishedAt: Temporal.Instant.from("2026-12-01T00:00:00Z"),
  deadline: null,
});

test("the OCDS id falls back to the URL's last segment", () => {
  assert.equal(ocdsId(tender("", BASE + "/")), OCDS);
  assert.equal(ocdsId(tender("", new URL("/mp-client/", BASE).href)), null);
});
