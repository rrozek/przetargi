#!/usr/bin/env node
// Fails when a tree about to leave this machine holds private data: a word from the denylist (content or path) or a
// private path (private/, data/, out/, .env, a leftover profile.toml). Used by tools/hooks/pre-commit and pre-push.
//
// Usage: node tools/privacy-scan.ts DENYLIST DIR    exit 0 clean, 3 private data found, 2 cannot check (fail closed)
// Denylist: one word or phrase per line, '#' comments. A line matches as a word beginning, case-insensitive
// („Kowalsk” also catches „Kowalskiego”); a stem that changes under inflection needs its own line. `+PATH PHRASE` lets that
// exact phrase through in that one file (the public sites' addresses in README.md, owner 2026-12-23).
//
// Node built-ins only: the hooks run it before `npm ci` and in a checkout without node_modules.
import fs from "node:fs";
import path from "node:path";

const PRIVATE = ["profile.toml", "private", "data", "out", ".env"];
// Python's str.splitlines boundaries but the ASCII separators 0x1c-0x1e, so a hit's line number is the one an editor shows
const LINES = /\r\n|[\n\r\v\f\x85\u2028\u2029]/u;
// An escape ends in a letter that hides the word start after it ("\nWord", "%2FWord"); a space in its place restores it.
const ESC = /\\(?:u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|x[0-9A-Fa-f]{2}|[abfnrtv0])|%[0-9A-Fa-f]{2}/gu;

function fail(message: string, code: number): never {
  process.stderr.write(message + "\n");
  process.exit(code);
}

const [deny, root] = process.argv.slice(2);
let listed: string;
try {
  if (!deny || !root) throw new Error("usage: node tools/privacy-scan.ts DENYLIST DIR");
  listed = fs.readFileSync(deny, "utf8");
} catch (e) {
  fail(`privacy_scan: cannot read the denylist: ${(e as Error).message}`, 2);
}
const entries = listed.split(LINES).map((w) => w.trim()).filter((w) => w && !w.startsWith("#"));
const words = entries.filter((w) => !w.startsWith("+"));
const allowed = entries.filter((w) => w.startsWith("+")).map((w) => /^\+(\S+)\s+(.+)$/u.exec(w)?.slice(1) ?? fail(`privacy_scan: bad line: ${w}`, 2));
if (!words.length) fail("privacy_scan: the denylist has no words", 2);
// a word begins where no letter precedes it
const rx = new RegExp(`(?<!\\p{L})(?:${words.map((w) => RegExp.escape(w)).join("|")})`, "iu");
const hit = (text: string) => rx.test(text) || rx.test(text.replace(ESC, " "));

const hits = PRIVATE.filter((p) => fs.existsSync(path.join(root, p)) || isLink(path.join(root, p))).map(
  (p) => `${p}: private path`,
);

function isLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function walk(dir: string): void {
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== ".git") walk(full);
      continue;
    }
    const rel = path.relative(root, full);
    if (hit(rel)) hits.push(`${rel}: (file name)`);
    if (!e.isFile()) continue; // a link is checked by its name only
    const lines = fs.readFileSync(full).toString("utf8").split(LINES);
    lines.forEach((line, i) => {
      const rest = allowed.reduce((s, [file, phrase]) => (file === rel ? s.replaceAll(phrase, " ") : s), line);
      if (hit(rest)) hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, 160)}`);
    });
  }
}

try {
  walk(root);
} catch (e) {
  fail(`privacy_scan: cannot read the tree: ${(e as Error).message}`, 2);
}
if (hits.length) fail(["privacy_scan: private data:", ...hits].join("\n"), 3);
