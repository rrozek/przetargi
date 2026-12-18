// The panel's lint rules (panel/.oxlintrc.json) each report a planted violation (a vacuous rule fails here), and the
// panel's sources are clean. Needs the panel's dependencies (`npm ci` in panel/, setup.sh).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { ROOT } from "../src/paths.ts";

const run = promisify(execFile);
const OXLINT = join(ROOT, "panel/node_modules/.bin/oxlint");
const CONFIG = join(ROOT, "panel/.oxlintrc.json");
const dir = mkdtempSync(join(tmpdir(), "panel-lint-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** The error messages oxlint reports on `files` with the panel's config. */
async function errors(...files: string[]): Promise<string[]> {
  const out = await run(OXLINT, ["-c", CONFIG, "--format=json", ...files], { cwd: join(ROOT, "panel") })
    .catch((e: { stdout?: string }) => ({ stdout: e.stdout ?? "" })); // exit 1 on errors, the report on stdout
  const report = JSON.parse(out.stdout) as { diagnostics: { message: string; help?: string; severity: string; filename: string }[] };
  return report.diagnostics.filter((d) => d.severity === "error").map((d) => `${d.filename}: ${d.message} ${d.help ?? ""}`); // a rule's own text is its message or its help
}

const PLANTED: [string, RegExp][] = [
  [`export const a = () => fetch("/panel/api/state");`, /src\/lib\/api.ts/],
  [`export const A = ({ h }: { h: string }) => <div dangerouslySetInnerHTML={{ __html: h }} />;`, /dangerouslySetInnerHTML/],
  [`import raw from "rehype-raw"; export const r = raw;`, /without raw HTML/],
  [`import { readFileSync } from "node:fs"; export const r = readFileSync;`, /no Node modules/],
  [`import { PanelState } from "../../src/panel-api.ts"; export const s = PanelState;`, /as types only/],
  [`export const A = () => <a href="javascript:void 0">x</a>;`, /javascript:/],
  [`export const A = () => <a href="https://example.test" target="_blank">x</a>;`, /noreferrer/],
];

PLANTED.forEach(([code, want], i) => {
  test(`panel lint reports ${want} on ${JSON.stringify(code)}`, async () => {
    const file = join(dir, `planted-${i}.tsx`);
    writeFileSync(file, code + "\n");
    const got = await errors(file);
    assert.ok(got.some((m) => want.test(m)), JSON.stringify(got));
  });
});

test("a type-only import of the contract passes", async () => {
  const file = join(dir, "type-only.tsx");
  writeFileSync(file, `import type { PanelState } from "../../src/panel-api.ts";\nexport type S = PanelState;\n`);
  assert.deepEqual(await errors(file), []);
});

test("the panel's sources are lint-clean", async () => {
  assert.deepEqual(await errors("src"), []);
});
