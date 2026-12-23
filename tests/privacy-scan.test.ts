// tools/privacy-scan.ts and the hooks in tools/hooks on a throwaway repo. Each test name says the regression it catches.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ROOT } from "../src/paths.ts";

const TOOLS = path.join(ROOT, "tools");
const which = (bin: string) => spawnSync("sh", ["-c", `command -v ${bin}`], { encoding: "utf8" }).stdout.trim() || null;
const GITLEAKS = which("gitleaks");

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" });

/** A fresh temporary directory, removed when the test ends. */
function tmpDir(t: { after: (fn: () => void) => void }): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "privacy-scan-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

/** A repo with the scan and the hooks, one commit („old history”), and private/denylist.txt (Acme, targ). */
function repo(tmp: string): string {
  const r = path.join(tmp, "repo");
  for (const f of ["privacy-scan.ts", "hooks/pre-commit", "hooks/pre-push"]) {
    fs.mkdirSync(path.dirname(path.join(r, "tools", f)), { recursive: true });
    fs.copyFileSync(path.join(TOOLS, f), path.join(r, "tools", f));
  }
  // whole words only: „przetargów” must not hit a denylisted word inside it
  fs.writeFileSync(path.join(r, "README.md"), "Narzędzie do projektów i przetargów.\n");
  fs.writeFileSync(path.join(r, ".gitignore"), "private/\n");
  git(r, "init", "-q", "-b", "main");
  git(r, "add", "-A");
  git(r, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "old history");
  fs.mkdirSync(path.join(r, "private"));
  fs.writeFileSync(path.join(r, "private", "denylist.txt"), "# comment\nAcme\ntarg\n");
  return r;
}

/** Hook tests about the privacy scan run without gitleaks installed too; this node is first on PATH. */
function hookEnv(gitleaks: string | null = null): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`,
    GITLEAKS: gitleaks ?? GITLEAKS ?? "true",
  };
}

const run = (cmd: string, args: string[], env = hookEnv()) => spawnSync(cmd, args, { encoding: "utf8", env });

/** The scan of `tree` (a directory) against the fixture repo's denylist. */
const scan = (r: string, tree: string) =>
  run(process.execPath, [path.join(r, "tools", "privacy-scan.ts"), path.join(r, "private", "denylist.txt"), tree]);

/** A directory holding `files` ({name: text}), as a hook unpacks a commit. */
function tree(tmp: string, files: Record<string, string>): string {
  const t = path.join(tmp, "tree");
  fs.mkdirSync(t, { recursive: true });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(t, name), text);
  return t;
}

const commit = (r: string, msg: string, { flags = [] as string[], gitleaks = null as string | null, name = "t" } = {}) =>
  run("git", ["-C", r, "-c", `user.name=${name}`, "-c", "user.email=t@t", "commit", "-q", ...flags, "-m", msg], hookEnv(gitleaks));

test("an allowed phrase passes in its own file only, and lets nothing else through there", (t) => {
  const tmp = tmpDir(t);
  const r = repo(tmp);
  const status = (files: Record<string, string>) => {
    fs.rmSync(path.join(tmp, "tree"), { recursive: true, force: true });
    return scan(r, tree(tmp, files)).status;
  };
  fs.appendFileSync(path.join(r, "private", "denylist.txt"), "+README.md www.acme.example\n");
  assert.equal(status({ "README.md": "See https://www.acme.example/privacy\n" }), 0);
  assert.equal(status({ "other.md": "See https://www.acme.example\n" }), 3);
  assert.equal(status({ "README.md": "See www.acme.example, by Acme\n" }), 3);
  assert.equal(status({ "README.md": "db.acme.example\n" }), 3);
  fs.appendFileSync(path.join(r, "private", "denylist.txt"), "+README.md\n");
  assert.equal(status({ "README.md": "clean\n" }), 2); // a malformed line fails closed
});

test("a denylisted word is found and a clean tree passes", (t) => {
  const tmp = tmpDir(t);
  const r = repo(tmp);
  assert.equal(scan(r, tree(tmp, { "README.md": "Narzędzie do projektów i przetargów.\n" })).status, 0);
  fs.writeFileSync(path.join(tmp, "tree", "docs.md"), "Referencja od ACME.\n");
  const s = scan(r, path.join(tmp, "tree"));
  assert.equal(s.status, 3);
  assert.match(s.stderr, /docs\.md:1/u);
});

test("a missing denylist refuses instead of passing unchecked (fail-open)", (t) => {
  const tmp = tmpDir(t);
  const r = repo(tmp);
  fs.unlinkSync(path.join(r, "private", "denylist.txt"));
  const s = scan(r, tree(tmp, { "ok.md": "notatki\n" }));
  assert.equal(s.status, 2);
  assert.match(s.stderr, /denylist/u);
});

for (const p of ["profile.toml", ".env"]) {
  test(`a private path in the tree is refused (git add -f): ${p}`, (t) => {
    const tmp = tmpDir(t);
    const r = repo(tmp);
    const s = scan(r, tree(tmp, { [p]: "x\n" }));
    assert.equal(s.status, 3);
    assert.ok(s.stderr.includes(`${p}: private path`), s.stderr);
  });
}

// whole-word grep let an inflected client name through, a CRLF or space-padded list matched nothing (fail-open), and
// a word right after an escape (\n, \r, \t, \uXXXX, \UXXXXXXXX, \xXX, %2F) was read as the middle of a word
for (const [text, listed] of [
  ["Referencja od firmy Acmeu.\n", "Acme\n"], // inflected: „Acmeu” starts with „Acme”
  ["Referencja Acme\n", "Acme\r\n"], // list saved with CRLF
  ["Referencja Acme\n", "  Acme  \n"], // stray spaces
  ['s = "notatki\\nAcme"\n', "Acme\n"], // after an escape the word starts mid-letter run
  ['s = "a\\tAcme"\n', "Acme\n"],
  ['{"t": "\\u00ebAcme"}\n', "Acme\n"], // each escape ends in a letter: undecoded, no word start
  ['{"t": "\\U0001F60AAcme"}\n', "Acme\n"],
  ["s = '\\xebAcme'\n", "Acme\n"],
  ['s = "a\\rAcme"\n', "Acme\n"],
  ['s = "x\\nAcme"\n', "nAcme\n"], // the raw text too: decoded, „nAcme” is gone
  ["https%3A%2F%2FAcme.example\n", "Acme\n"], // URL-encoded
]) {
  test(`the denylist catches inflections, messy lists and words after escapes: ${JSON.stringify(text)}`, (t) => {
    const tmp = tmpDir(t);
    const r = repo(tmp);
    fs.writeFileSync(path.join(r, "private", "denylist.txt"), listed);
    const s = scan(r, tree(tmp, { "docs.md": text }));
    assert.equal(s.status, 3, s.stderr);
    assert.match(s.stderr, /docs\.md:1/u);
  });
}

test("a denylisted word in a file name is refused (only contents were scanned)", (t) => {
  const tmp = tmpDir(t);
  const r = repo(tmp);
  const s = scan(r, tree(tmp, { "acme-notes.md": "notatki\n" }));
  assert.equal(s.status, 3);
  assert.ok(s.stderr.includes("acme-notes.md: (file name)"), s.stderr);
});

test("a denylist of only comments refuses (a scan error was read as „no hits”)", (t) => {
  const tmp = tmpDir(t);
  const r = repo(tmp);
  fs.writeFileSync(path.join(r, "private", "denylist.txt"), "# only comments\n\n");
  const s = scan(r, tree(tmp, { "ok.md": "notatki\n" }));
  assert.equal(s.status, 2);
  assert.match(s.stderr, /no words/u);
});

test("the pre-commit hook blocks a denylisted word and passes clean commits", (t) => {
  const r = repo(tmpDir(t));
  git(r, "config", "core.hooksPath", "tools/hooks");
  fs.writeFileSync(path.join(r, "ok.md"), "notatki\n");
  git(r, "add", "ok.md");
  const ok = commit(r, "clean");
  assert.equal(ok.status, 0, ok.stderr);
  fs.writeFileSync(path.join(r, "docs.md"), "Referencja od ACME.\n");
  git(r, "add", "docs.md");
  const s = commit(r, "leak");
  assert.notEqual(s.status, 0);
  assert.match(s.stderr, /docs\.md:1/u);
  assert.match(s.stderr, /commit blocked/u);
});

test("the pre-commit hook is inert without a denylist (everyone else could not commit)", (t) => {
  const r = repo(tmpDir(t));
  fs.unlinkSync(path.join(r, "private", "denylist.txt"));
  git(r, "config", "core.hooksPath", "tools/hooks");
  fs.writeFileSync(path.join(r, "docs.md"), "Referencja od ACME.\n");
  git(r, "add", "docs.md");
  const s = commit(r, "fine", { gitleaks: "/nonexistent" }); // gitleaks is not needed either
  assert.equal(s.status, 0, s.stderr);
});

test("the pre-commit hook blocks a committed .env file (ADR 0001 S10)", (t) => {
  const r = repo(tmpDir(t));
  git(r, "config", "core.hooksPath", "tools/hooks");
  fs.writeFileSync(path.join(r, ".env"), "POSTGRES_PASSWORD=x\n");
  git(r, "add", ".env");
  const s = commit(r, "env");
  assert.notEqual(s.status, 0);
  assert.match(s.stderr, /\.env: private path/u);
});

test("the pre-commit hook refuses without gitleaks (the secret scan silently did not run)", (t) => {
  const r = repo(tmpDir(t));
  git(r, "config", "core.hooksPath", "tools/hooks");
  fs.writeFileSync(path.join(r, "ok.md"), "notatki\n");
  git(r, "add", "ok.md");
  const s = commit(r, "clean", { gitleaks: "/nonexistent" });
  assert.equal(s.status, 1);
  assert.match(s.stderr, /gitleaks missing/u);
});

test("the pre-commit hook refuses without Node 26 instead of skipping the scan", (t) => {
  const r = repo(tmpDir(t));
  git(r, "config", "core.hooksPath", "tools/hooks");
  fs.writeFileSync(path.join(r, "ok.md"), "notatki\n");
  git(r, "add", "ok.md");
  const s = run("git", ["-C", r, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x"],
    { ...hookEnv(), PRZETARGI_NODE: "/nonexistent", HOME: r });
  assert.equal(s.status, 1);
  assert.match(s.stderr, /Node 26 missing/u);
});

const AKIA = "aws_access_key_id = \"" + "AKIA" + "Z4XQ7R2M5N6P3W6T" + "\"\n";

test("the pre-commit hook blocks a staged secret", { skip: !GITLEAKS && "gitleaks not installed" }, (t) => {
  const r = repo(tmpDir(t));
  git(r, "config", "core.hooksPath", "tools/hooks");
  fs.writeFileSync(path.join(r, "conf.py"), AKIA);
  git(r, "add", "conf.py");
  const s = commit(r, "conf");
  assert.equal(s.status, 1);
  assert.match(s.stderr, /secret found/u);
});

/** The fixture repo with the hooks on and a local bare remote holding its first commit. */
function pushable(tmp: string): string {
  const r = repo(tmp);
  const remote = path.join(tmp, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", remote]);
  git(r, "remote", "add", "origin", remote);
  git(r, "push", "-q", "origin", "main");
  git(r, "config", "core.hooksPath", "tools/hooks");
  return r;
}

const push = (r: string, gitleaks: string | null = null, branch = "main") =>
  run("git", ["-C", r, "push", "-q", "origin", branch], hookEnv(gitleaks));

test("pre-push refuses a word added and removed between pushes (--no-verify, rebase, cherry-pick)", (t) => {
  const r = pushable(tmpDir(t));
  fs.writeFileSync(path.join(r, "docs.md"), "Referencja od ACME.\n");
  git(r, "add", "docs.md");
  assert.equal(commit(r, "leak", { flags: ["--no-verify"] }).status, 0);
  const leak = git(r, "rev-parse", "HEAD").trim();
  fs.writeFileSync(path.join(r, "docs.md"), "Referencja.\n");
  git(r, "add", "docs.md");
  assert.equal(commit(r, "fix").status, 0);
  const s = push(r);
  assert.notEqual(s.status, 0);
  assert.ok(s.stderr.includes(leak), s.stderr);
});

for (const [msg, name] of [["notes for Acme", "t"], ["notes", "Acme"]]) {
  test(`pre-push refuses a word in a commit message or author: ${msg} / ${name}`, (t) => {
    const r = pushable(tmpDir(t));
    fs.writeFileSync(path.join(r, "ok.md"), "notatki\n");
    git(r, "add", "ok.md");
    assert.equal(commit(r, msg, { name }).status, 0);
    const s = push(r);
    assert.notEqual(s.status, 0);
    assert.match(s.stderr, /commit message or identity/u);
  });
}

test("pre-push refuses a secret added and removed between pushes", { skip: !GITLEAKS && "gitleaks not installed" }, (t) => {
  const r = pushable(tmpDir(t));
  fs.writeFileSync(path.join(r, "conf.py"), AKIA);
  git(r, "add", "conf.py");
  assert.equal(commit(r, "conf", { flags: ["--no-verify"] }).status, 0);
  fs.writeFileSync(path.join(r, "conf.py"), "aws_access_key_id = None\n");
  git(r, "add", "conf.py");
  assert.equal(commit(r, "fix").status, 0);
  const s = push(r);
  assert.notEqual(s.status, 0);
  assert.match(s.stderr, /secret found/u);
});

test("the pre-push hook is inert without a denylist (everyone else could not push)", (t) => {
  const r = pushable(tmpDir(t));
  fs.unlinkSync(path.join(r, "private", "denylist.txt"));
  fs.writeFileSync(path.join(r, "docs.md"), "Referencja od ACME.\n");
  git(r, "add", "docs.md");
  assert.equal(commit(r, "fine", { gitleaks: "/nonexistent" }).status, 0);
  const s = push(r, "/nonexistent");
  assert.equal(s.status, 0, s.stderr);
});

test("pre-push passes a clean push and refuses one without gitleaks", (t) => {
  const r = pushable(tmpDir(t));
  fs.writeFileSync(path.join(r, "ok.md"), "notatki\n");
  git(r, "add", "ok.md");
  assert.equal(commit(r, "notes").status, 0);
  const without = push(r, "/nonexistent");
  assert.notEqual(without.status, 0);
  assert.match(without.stderr, /gitleaks missing/u);
  const s = push(r);
  assert.equal(s.status, 0, s.stderr);
});

test("both hooks find the denylist from a linked worktree (private/ is only in the main one)", (t) => {
  const tmp = tmpDir(t);
  const r = pushable(tmp);
  const wt = path.join(tmp, "wt");
  git(r, "worktree", "add", "-q", "-b", "side", wt);
  fs.writeFileSync(path.join(wt, "docs.md"), "Referencja od ACME.\n");
  git(wt, "add", "docs.md");
  const blocked = commit(wt, "leak");
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /commit blocked/u);
  assert.equal(commit(wt, "leak", { flags: ["--no-verify"] }).status, 0);
  const s = push(wt, null, "side");
  assert.notEqual(s.status, 0);
  assert.match(s.stderr, /push refused/u);
});

test("pre-push scans a new branch down to the target remote only (a leak on a private archive went to origin)", (t) => {
  const tmp = tmpDir(t);
  const r = pushable(tmp);
  const archive = path.join(tmp, "archive.git");
  execFileSync("git", ["init", "-q", "--bare", archive]);
  git(r, "remote", "add", "archive", archive);
  git(r, "checkout", "-q", "-b", "side");
  fs.writeFileSync(path.join(r, "docs.md"), "Referencja od ACME.\n");
  git(r, "add", "docs.md");
  assert.equal(commit(r, "leak", { flags: ["--no-verify"] }).status, 0);
  git(r, "push", "-q", "--no-verify", "archive", "side");
  const s = push(r, null, "side");
  assert.notEqual(s.status, 0);
  assert.match(s.stderr, /push refused/u);
});
