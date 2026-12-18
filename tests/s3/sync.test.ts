// deploy/sync_raw.sh against the real S3 test prefix (`npm run test:s3`; `npm test` leaves this folder out). Without
// PRZETARGI_TEST_S3 it fails, never skips. Each run writes under its own sub-prefix and removes it.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { ROOT } from "../../src/paths.ts";
import { setting } from "../helpers/db.ts";

const SYNC = path.join(ROOT, "deploy", "sync_raw.sh");

const sync = (s3: string, raw: string) =>
  spawnSync("bash", [SYNC, "up", raw], { env: { ...process.env, PRZETARGI_S3: s3 }, encoding: "utf8", timeout: 300_000 });

function keys(s3: string): Set<string> {
  const [bucket, ...rest] = s3.replace(/^s3:\/\//u, "").split("/");
  const prefix = rest.join("/") + "/";
  const out = execFileSync("aws", ["s3api", "list-objects-v2", "--bucket", bucket, "--prefix", prefix, "--query",
    "Contents[].Key", "--output", "json"], { encoding: "utf8" });
  return new Set(((JSON.parse(out) ?? []) as string[]).map((k) => k.slice(prefix.length)));
}

/** Holds flock(2) on `file` from another process, as a running `przetargi fetch` does, until the returned stop. */
async function holdLock(file: string): Promise<() => void> {
  // its own process group: the lock is held by flock(1)'s child (sleep) too, so both are stopped
  const holder = spawn("flock", ["-x", file, "sleep", "300"], { stdio: "ignore", detached: true });
  const stop = () => process.kill(-holder.pid!, "SIGKILL");
  for (let i = 0; i < 100; i++) {
    if (spawnSync("flock", ["-x", "-n", file, "true"]).status !== 0) return stop;
    await sleep(50);
  }
  stop();
  throw new Error("the lock holder never took the lock");
}

test("ADR 0001 T17: .done is uploaded after its pages, never beside a running fetch, and a failed page pass sends no .done", async (t) => {
  const s3 = setting("PRZETARGI_TEST_S3", "s3://<bucket>/test in .env (npm run test:s3 was run)").replace(/\/+$/u, "") +
    `/${randomUUID().replaceAll("-", "")}`;
  t.after(() => execFileSync("aws", ["s3", "rm", "--recursive", "--only-show-errors", s3 + "/"]));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sync-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const raw = path.join(tmp, "raw");
  const day = path.join(raw, "ContractNotice", "2026-11-02");
  fs.mkdirSync(day, { recursive: true });
  for (const name of ["page-000.json.gz", "page-001.json.gz", "page-002.json.gz.tmp"]) {
    fs.writeFileSync(path.join(day, name), Buffer.concat([Buffer.from([0x1f, 0x8b]), Buffer.from(name)]));
  }
  fs.writeFileSync(path.join(day, ".done"), "2");

  const stop = await holdLock(path.join(tmp, "fetch.lock")); // what `przetargi fetch` holds while it runs
  let held;
  try {
    held = sync(s3, raw);
  } finally {
    stop();
  }
  assert.notEqual(held.status, 0);
  assert.match(held.stderr, /a fetch is running/u);
  assert.deepEqual(keys(s3), new Set());

  fs.chmodSync(path.join(day, "page-001.json.gz"), 0); // this page cannot be read, so the page pass fails
  let failed;
  try {
    failed = sync(s3, raw);
  } finally {
    fs.chmodSync(path.join(day, "page-001.json.gz"), 0o644);
  }
  assert.notEqual(failed.status, 0, failed.stdout);
  assert.deepEqual(keys(s3), new Set(["ContractNotice/2026-11-02/page-000.json.gz"]));

  const ok = sync(s3, raw);
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(keys(s3), new Set(["page-000.json.gz", "page-001.json.gz", ".done"].map((n) => `ContractNotice/2026-11-02/${n}`)));
  const again = sync(s3, raw); // incremental: nothing new, nothing sent
  assert.equal(again.status, 0);
  assert.ok(!again.stdout.includes("upload:"), again.stdout);
});
