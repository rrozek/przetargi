import assert from "node:assert/strict";
import { test } from "node:test";
import * as db from "../src/db.ts";
import { withConn } from "./helpers/db.ts";

test("schema applies and times keep microseconds", async () => {
  await withConn(async (c) => {
    const r = await db.one(c, "SELECT '2026-08-12 10:15:30.123456+00'::timestamptz AS t, 449519.49::numeric AS m, count(*) AS n FROM notice");
    assert.equal(db.iso(r.t), "2026-08-12T10:15:30.123456Z");
    assert.equal(r.m, 449519.49);
    assert.equal(r.n, 0);
  });
});
