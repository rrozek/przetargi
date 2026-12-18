// setup.sh: the .env it writes from .env.example, and the Node it insists on. Each test name says the regression it
// catches.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ROOT } from "../src/paths.ts";

const SCRIPT = fs.readFileSync(path.join(ROOT, "setup.sh"), "utf8");

const parse = (text: string) =>
  Object.fromEntries(
    text.split("\n").filter((l) => l.includes("=") && !l.startsWith("#")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );

test("setup.sh gives each secret its own value and the DSNs the db password (one hex was shared by every change-me)", (t) => {
  const step = /^\[\[ -f \.env \]\] \|\| node .*?^JS$/msu.exec(SCRIPT)?.[0]; // the step that writes .env
  assert.ok(step, "setup.sh has no .env step");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "setup-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.copyFileSync(path.join(ROOT, ".env.example"), path.join(tmp, ".env.example"));
  execFileSync("bash", ["-c", step], {
    cwd: tmp,
    env: { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}` },
  });
  const env = parse(fs.readFileSync(path.join(tmp, ".env"), "utf8"));
  const example = parse(fs.readFileSync(path.join(ROOT, ".env.example"), "utf8"));
  const keys = Object.keys(example).filter((k) => /^change-me[-\w]*$/u.test(example[k]));
  assert.ok(keys.includes("POSTGRES_PASSWORD"));
  assert.deepEqual(Object.keys(env), Object.keys(example)); // every key kept, in order
  assert.ok(!Object.values(env).some((v) => v.includes("change-me")));
  const secrets = keys.map((k) => env[k]);
  assert.equal(new Set(secrets).size, secrets.length);
  assert.ok(secrets.every((s) => s.length >= 32));
  for (const dsn of ["PRZETARGI_DSN", "PRZETARGI_TEST_DSN"]) assert.ok(env[dsn].includes(`przetargi:${env.POSTGRES_PASSWORD}@`), dsn);
});

test("setup.sh, .nvmrc, package.json and the Dockerfiles name one Node version (local, CI and prod drifted apart)", () => {
  const version = fs.readFileSync(path.join(ROOT, ".nvmrc"), "utf8").trim();
  assert.match(SCRIPT, /NODE_VERSION="\$\(cat \.nvmrc\)"/u);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).engines.node, version);
  for (const f of ["Dockerfile", "auth/Dockerfile"]) {
    assert.match(fs.readFileSync(path.join(ROOT, f), "utf8"), new RegExp(`^FROM node:${RegExp.escape(version)}-`, "mu"), f);
  }
});
