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
  ["src/x.ts", `export const q = "SELECT doc FROM app.market_report";`, /schema app/],
  ["src/x.ts", `import pg from "pg"; export const p = pg;`, /only in src\/db.ts/],
  // ADR 0005: schema bk only in src/bk.ts, also where schema app may be written
  ["src/cards.ts", `export const q = "SELECT * FROM bk.notice WHERE status = 'listed'";`, /schema bk/],
  ["src/store.ts", "export const q = `DELETE FROM bk.part WHERE id = ${1}`;", /schema bk/],
  ["tools/x.ts", `export const q = "SELECT name FROM bk.criterion";`, /schema bk/],
  // ADR 0007: schema grants only in src/grants/calls.ts, a person's applications only in src/store.ts
  ["src/grants/service.ts", `export const q = "SELECT * FROM grants.call";`, /schema grants/],
  ["src/store.ts", "export const q = `DELETE FROM grants.document WHERE no = ${1}`;", /schema grants/],
  ["src/grants/calls.ts", `export const q = "SELECT * FROM app.grant_item";`, /schema app/],
  ["src/x.ts", `import { createServer } from "node:http"; export const s = createServer;`, /express/],
  ["src/x.ts", `export const f = fetch;`, /http.ts/],
  ["src/x.ts", `import A from "@anthropic-ai/sdk"; export const a = A;`, /extract.ts/],
  ["src/x.ts", `import { spawn } from "node:child_process"; export const s = spawn;`, /R3/],
  // review M4: a module's home lifts only its own import restriction
  ["src/db.ts", `import A from "@anthropic-ai/sdk"; export const a = A;`, /extract.ts/],
  ["src/extract.ts", `import pg from "pg"; export const p = pg;`, /only in src\/db.ts/],
  ["src/fetch.ts", `import { createServer } from "node:http"; export const s = createServer;`, /express/],
  ["src/convert.ts", `import A from "@anthropic-ai/sdk"; export const a = A;`, /extract.ts/],
  // tools/ and the auth service
  ["tools/x.ts", `export const f = fetch;`, /http.ts/],
  ["tools/x.ts", `import pg from "pg"; export const p = pg;`, /only in src\/db.ts/],
  ["tools/x.ts", `export const q = "DELETE FROM app.invite";`, /schema app/],
  ["src/server.ts", `export const q = "SELECT url FROM app.shared_conversation";`, /schema app/],
  ["auth/src/x.mjs", `export const f = fetch;`, /no network call/],
  ["auth/src/x.mjs", `import pg from "pg"; export const p = pg;`, /only in auth\/src\/auth.mjs/],
  ["auth/src/x.mjs", `import { createServer } from "node:http"; export const s = createServer;`, /only in auth\/src\/server.mjs/],
  ["auth/src/server.mjs", `import pg from "pg"; export const p = pg;`, /only in auth\/src\/auth.mjs/],
  ["auth/src/invite.mjs", `export const q = "UPDATE app.invite SET used_at = now()";`, /app.sql's functions/],
  ["auth/src/invite.mjs", `export const q = "INSERT INTO app.terms_acceptance VALUES ($1)";`, /app.sql's functions/],
  ["auth/src/x.mjs", "export const q = `INSERT INTO app.recording VALUES (${1})`;", /app.sql's functions/],
  // review M4 (eslint.config.js, M4), also where the clock may be read
  ["src/x.ts", `export const q = "INSERT INTO t(at) VALUES (now())";`, /no now\(\) in SQL/],
  ["src/x.ts", "export const q = `UPDATE t SET at = NOW() WHERE id = ${1}`;", /no now\(\) in SQL/],
  ["src/x.ts", `export const n = (x: string) => x as unknown as number;`, /as unknown as/],
  ["src/x.ts", `export const f = <T = any>(x: T) => x;`, /= any/],
  ["src/server.ts", `export const q = "UPDATE t SET at = now()";`, /no now\(\) in SQL/],
  ["src/store.ts", `export const q = "INSERT INTO t(at) VALUES (now())";`, /no now\(\) in SQL/],
];

for (const [file, code, want] of PLANTED) {
  test(`lint reports ${want} on ${JSON.stringify(code)}`, async () => {
    const [r] = await eslint.lintText(code, { filePath: ROOT + file });
    assert.ok(r.messages.some((m) => want.test(m.message)), JSON.stringify(r.messages.map((m) => m.message)));
  });
}

test("the tree is lint-clean", async () => {
  const results = await eslint.lintFiles(["src", "tests", "tools", "auth/src", "eslint.config.js"]);
  const errors = results.flatMap((r) => r.messages.map((m) => `${r.filePath}:${m.line} ${m.message}`));
  assert.deepEqual(errors, []);
});
