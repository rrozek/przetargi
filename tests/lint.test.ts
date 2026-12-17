// Each architecture lint rule reports a planted violation (a vacuous rule fails here), and the tree is clean.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ESLint } from "eslint";
import { ROOT } from "../src/paths.ts";

const eslint = new ESLint({ cwd: ROOT });
const PLANTED: [string, string, RegExp][] = [
  ["src/x.ts", `export const u = "https://example.org/a";`, /R2/],
  ["src/x.ts", "export const u = `https://${'h'}/a`;", /R2/],
  ["src/x.ts", `export const c = "7220";`, /R6/],
  ["src/x.ts", `export const SQLSTATE_X = "7220";`, /R6/], // a SQLSTATE has five characters
  ["src/x.ts", `const x = { SQLSTATE_X: "72200" }; export default x;`, /R6/], // only a const of that name
  ["src/x.ts", `export const t = new Date();`, /take `now`/],
  ["src/x.ts", `export const t = Date.now();`, /take `now`/],
  ["src/x.ts", `export const t = Temporal.Now.instant();`, /take `now`/],
  ["src/x.ts", `export const e = (s: string) => s.replace(/[&<>]/g, "");`, /lodash `escape`/],
  ["src/x.ts", `export const q = "SELECT * FROM app.profile";`, /schema app/],
  ["src/x.ts", "export const q = `DELETE FROM app.mail_outbox WHERE id = ${1}`;", /schema app/],
  ["src/x.ts", `export const q = "SELECT count(*) FROM app.tool_call";`, /schema app/],
  ["src/x.ts", `import pg from "pg"; export const p = pg;`, /only in src\/db.ts/],
  ["src/x.ts", `import { createServer } from "node:http"; export const s = createServer;`, /express/],
  ["src/x.ts", `export const f = fetch;`, /http.ts/],
  ["src/x.ts", `import A from "@anthropic-ai/sdk"; export const a = A;`, /extract.ts/],
  ["src/x.ts", `import { spawn } from "node:child_process"; export const s = spawn;`, /R3/],
];

for (const [file, code, want] of PLANTED) {
  test(`lint reports ${want} on ${JSON.stringify(code)}`, async () => {
    const [r] = await eslint.lintText(code, { filePath: ROOT + file });
    assert.ok(r.messages.some((m) => want.test(m.message)), JSON.stringify(r.messages.map((m) => m.message)));
  });
}

test("the tree is lint-clean", async () => {
  const results = await eslint.lintFiles(["src", "tests"]);
  const errors = results.flatMap((r) => r.messages.filter((m) => m.severity === 2).map((m) => `${r.filePath}:${m.line} ${m.message}`));
  assert.deepEqual(errors, []);
});
