// The host scripts in deploy/ that parse data themselves (mail-outbox.sh, backup.sh check), run from a copy of deploy/
// with stub `docker` and `aws` on PATH: nothing reaches SES, S3 or the stack. Each test name says the regression it
// catches.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ROOT } from "../src/paths.ts";

/** A checkout holding deploy/<script>, deploy/env.sh, `.env` and stub commands in bin/ ({name: shell body}). */
function checkout(t: { after: (fn: () => void) => void }, script: string, env: string, stubs: Record<string, string>) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  fs.mkdirSync(path.join(d, "deploy"));
  fs.mkdirSync(path.join(d, "bin"));
  for (const f of new Set([script, "env.sh", "tombstones.sh"])) fs.copyFileSync(path.join(ROOT, "deploy", f), path.join(d, "deploy", f));
  fs.writeFileSync(path.join(d, ".env"), env);
  for (const [name, body] of Object.entries(stubs)) {
    fs.writeFileSync(path.join(d, "bin", name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  }
  const run = (...args: string[]) =>
    spawnSync("bash", [path.join(d, "deploy", script), ...args], {
      encoding: "utf8",
      env: { PATH: `${path.join(d, "bin")}${path.delimiter}${process.env.PATH}`, HOME: d, STUB: d },
    });
  return { dir: d, run };
}

const MAIL_ENV = "PRZETARGI_MAIL_FROM=\"przetargi <noreply@example.com>\"\nPRZETARGI_MAIL_REPLY_TO=\nAWS_REGION=eu-central-1\n";

// `aws sesv2 send-email`: records each call's destination and content file, refuses the address refused@example.com
const SES = `n=$(ls "$STUB"/sent-* 2>/dev/null | wc -l | tr -d ' ')
args="$*"; content=\${args##*file://}; content=\${content%% *}
[[ $args == *ToAddresses=refused@example.com* ]] && exit 254
{ printf '%s\\n' "$args"; cat "$content"; } > "$STUB/sent-$n"; echo "msg-$n"`;

test("mail-outbox.sh sends each printed mail as SES content and skips a line that is not the contract's object", (t) => {
  const good = { to: "ola@example.com", subject: "Nowe hasło", text: "Link:\nhttps://x/reset?t=1 \"q\"", html: "<p>„Link”</p>" };
  const lines = [
    JSON.stringify(good),
    JSON.stringify({ to: "x@example.com", subject: "s", text: 7, html: "h" }), // not a string: refused, not sent as "7"
    "not json",
    JSON.stringify({ ...good, to: "a@b.pl, c@d.pl" }), // two addresses: the CLI's shorthand would split them
    JSON.stringify({ ...good, to: "refused@example.com" }),
  ];
  const { dir, run } = checkout(t, "mail-outbox.sh", MAIL_ENV, {
    docker: `[[ "$*" == "compose run --rm -T job przetargi mail-outbox" ]] || exit 9\ncat <<'EOF'\n${lines.join("\n")}\nEOF`,
    aws: SES,
  });
  const r = run();
  assert.equal(r.status, 1, r.stderr); // failures make the unit fail, so the alert fires
  assert.equal(r.stdout, "mail-outbox: 1 sent, 4 failed\n");
  for (const n of [2, 3]) assert.match(r.stderr, new RegExp(`mail ${n} is not the JSON object the contract names`, "u"));
  assert.match(r.stderr, /mail 4 has no valid address/u);
  assert.match(r.stderr, /SES refused mail 5/u);
  assert.ok(!r.stderr.includes("example.com") && !r.stderr.includes("reset"), "no address or link in the journal");
  const sent = fs.readdirSync(dir).filter((f) => f.startsWith("sent-"));
  assert.deepEqual(sent, ["sent-0"]);
  const [args, ...content] = fs.readFileSync(path.join(dir, "sent-0"), "utf8").split("\n");
  assert.match(args, /--region eu-central-1 --from-email-address przetargi <noreply@example.com> --destination ToAddresses=ola@example.com --content/u);
  assert.ok(!args.includes("--reply-to-addresses"));
  assert.deepEqual(JSON.parse(content.join("\n")), {
    Simple: {
      Subject: { Data: good.subject, Charset: "UTF-8" },
      Body: { Text: { Data: good.text, Charset: "UTF-8" }, Html: { Data: good.html, Charset: "UTF-8" } },
    },
  });
});

test("invite.sh --grants issues a grants code and links the mail to the grants site; without it the tenders invite is as before", (t) => {
  // the stub answers as the job container would: the code, then the mail for the site its settings name
  const docker = `printf '%s\\n' "$*" >> "$STUB/calls"
case "$*" in *"przetargi invite --product"*) echo issued; echo abcdefghijklmnop1234;; *invite-mail*) echo "{\\"code\\":\\"$(cat)\\"}";; *) exit 9;; esac`;
  const env = MAIL_ENV + "GRANTS_BASE_URL=https://dotacje.example.test\n";
  const site = "-e PRODUCT=grants -e BASE_URL=https://dotacje.example.test -e MCP_RESOURCE_URL=https://dotacje.example.test/mcp ";
  for (const [args, product, set, from] of [[["--grants"], "grants", site, "dotacje"], [[], "tenders", "", "przetargi"]] as const) {
    const { dir, run } = checkout(t, "invite.sh", env, { docker, aws: SES });
    const r = run(...args, "ola@example.com");
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!(r.stdout + r.stderr).includes("abcdefghijklmnop1234")); // the code never reaches the terminal
    assert.deepEqual(fs.readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n"),
      [`compose run --rm -T ${set}job przetargi invite --product ${product} ola@example.com`, `compose run --rm -T ${set}job przetargi invite-mail`]);
    assert.ok(fs.readFileSync(path.join(dir, "sent-0"), "utf8").includes(`--from-email-address ${from} <noreply@example.com> --destination ToAddresses=ola@example.com`));
  }
  const { run } = checkout(t, "invite.sh", MAIL_ENV, { docker, aws: SES });
  assert.match(run("--grants", "ola@example.com").stderr, /set GRANTS_BASE_URL/); // never a grants code with a tenders link
});

// `docker` as restore.sh calls it: every call is logged; $STUB/fail holds a pattern whose call fails, $STUB/fail-after
// one whose merge-replay fails after printing its line; `przetargi merges` prints $STUB/merges
const COMPOSE = `printf '%s\\n' "$*" >> "$STUB/calls"
[ -f "$STUB/fail" ] && [[ "$*" == $(cat "$STUB/fail") ]] && exit 1
[[ "$*" == *"przetargi merges" ]] && { cat "$STUB/merges" 2>/dev/null; exit 0; }
[[ "$*" == *"przetargi merged-into "* ]] && { cat "$STUB/merged-into" 2>/dev/null; exit 0; }
[[ "$*" == *"przetargi merge-replay "* ]] && { set -- $*; grep -s "^merge-replay: [A-Z ]* $8 " "$STUB/replay" || echo "merge-replay: $8 merged into $9"
  [ -f "$STUB/fail-after" ] && [[ "$*" == $(cat "$STUB/fail-after") ]] && exit 1; exit 0; }
cat > /dev/null < /dev/null; exit 0`;
// `aws s3api`: the listing of deleted/ and of merged/ (tab-separated, as the CLI prints keys, newest first to prove the
// sort), every call logged
const S3 = `printf 'aws %s\\n' "$*" >> "$STUB/calls"
case "$*" in
  *"--prefix backup/deleted/"*) cat "$STUB/deleted-keys" 2>/dev/null || echo backup/deleted/gone ;;
  *"--prefix backup/merged/"*) cat "$STUB/merged-keys" 2>/dev/null || printf 'backup/merged/000001766400000002/b2/a2\\tbackup/merged/000001766300000001/b1/a1\\n' ;;
esac`;
/** restore.sh of a local file with one account deleted and two merged since; the docker call matching `fail` fails. */
function restore(t: { after: (fn: () => void) => void }, fail: string, { env = "GRANTS_BASE_URL=https://dotacje.example.test\n", args = [] as string[], replay = "", failAfter = "", keys = "", deleted = "" } = {}) {
  const { dir, run } = checkout(t, "restore.sh", "PRZETARGI_S3_BACKUP=s3://bucket/backup\n" + env, {
    docker: COMPOSE, aws: S3, age: `while [ "$1" != -o ]; do shift; done; : > "$2"`,
  });
  fs.writeFileSync(path.join(dir, "merges"), "000001766500000000 b3 a3\n");
  fs.writeFileSync(path.join(dir, "dump.age"), "");
  if (fail) fs.writeFileSync(path.join(dir, "fail"), fail);
  if (failAfter) fs.writeFileSync(path.join(dir, "fail-after"), failAfter);
  if (keys) fs.writeFileSync(path.join(dir, "merged-keys"), keys); // the merged/ listing, tab-separated, in place of b1/a1 and b2/a2
  if (deleted) fs.writeFileSync(path.join(dir, "deleted-keys"), deleted); // the deleted/ listing, in place of `gone`
  fs.writeFileSync(path.join(dir, "replay"), replay); // what merge-replay prints for an account other than "merged into"
  const r = run(...(args.length ? args : [path.join(dir, "dump.age"), path.join(dir, "key")]));
  const all = fs.readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n");
  const calls = all.filter((c) => !c.startsWith("aws "));
  return { ...r, calls, all, after: calls.slice(calls.findIndex((c) => c.includes("delete-user")) + 1) };
}

test("restore.sh copies the live database's merges to S3 before replacing it, then merges again oldest first, before the deletions (ADR 0008 § 5)", (t) => {
  const r = restore(t, "");
  assert.equal(r.status, 0, r.stderr);
  const out = r.all.findIndex((c) => c.includes("put-object --bucket bucket --key backup/merged/000001766500000000/b3/a3"));
  const replace = r.all.findIndex((c) => c.includes("pg_restore -U"));
  assert.ok(out >= 0 && out < replace, "the merges since the last backup reach S3 before the database is replaced");
  const order = r.calls.filter((c) => /merge-replay|delete-user/.test(c));
  assert.deepEqual(order, ["compose run --rm -T job przetargi merge-replay b1 a1", "compose run --rm -T job przetargi merge-replay b2 a2",
    "compose run --rm -T job przetargi delete-user gone"]);
  const stopped = restore(t, "*merge-replay*");
  assert.notEqual(stopped.status, 0);
  // a merged account back as its own: nothing may serve it
  assert.deepEqual(stopped.calls.slice(-2), ["compose run --rm -T job przetargi merge-replay b1 a1", STOP]);
  assert.match(stopped.stderr, /FAILED in the tombstone replay/);
});

test("restore.sh ends with how many merges could not be replayed, whom it deleted for them by id, and where the remaining account went on; never an account deleted since; also when the replay fails after; nothing when all were", (t) => {
  const SUMMARY = /could not be replayed/;
  const TAIL = "(deploy/README.md, Odtworzenie)";
  const last = (r: { stdout: string }) => r.stdout.trim().split("\n").at(-1);
  assert.doesNotMatch(restore(t, "").stdout, SUMMARY);
  const B1 = "merge-replay: NOT REPLAYED b1 into a1 (conflict:tenders), deleting b1\n";
  const B2 = "merge-replay: NOT REPLAYED b2 into a2 (gone), deleting b2\n";
  const lost = (fail: string, more = {}) => restore(t, fail, { replay: B1, ...more });
  const r = lost("");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^merge-replay: NOT REPLAYED b1 into a1 .*, deleting b1$/m); // each replay's own line is shown as it runs
  assert.equal(last(r), `restore: 1 merge(s) could not be replayed; B deleted: b1 (into a1) ${TAIL}`);
  assert.doesNotMatch(r.stdout, /@/); // ids only: B's e-mail is not used after the merge (the privacy policy)
  const failed = lost("*merge-replay b2 a2");
  assert.notEqual(failed.status, 0);
  assert.equal(last(failed), `restore: 1 merge(s) could not be replayed; B deleted: b1 (into a1) ${TAIL}`);
  // the lost merge's own replay fails after its line (B's account deleted, its rows not): the line, the name, then stopped
  const halfway = lost("", { failAfter: "*merge-replay b1 a1" });
  assert.notEqual(halfway.status, 0);
  assert.match(halfway.stdout, /^merge-replay: NOT REPLAYED b1 into a1/m);
  assert.equal(last(halfway), `restore: 1 merge(s) could not be replayed; B deleted: b1 (into a1) ${TAIL}`);
  assert.match(halfway.stderr, /FAILED in the tombstone replay/);
  assert.ok(!halfway.calls.some((c) => c.includes("merge-replay b2 a2") || c.includes("delete-user")), halfway.calls.join("\n"));
  // two lost: the count and both, oldest first
  const two = lost("", { replay: B1 + B2 });
  assert.equal(last(two), `restore: 2 merge(s) could not be replayed; B deleted: b1 (into a1) b2 (into a2) ${TAIL}`);
  // a1 merged into c1 after, and c1 into d1: the person is reachable as d1; a2 was not merged on
  const keys = ["000001766300000001/b1/a1", "000001766400000002/b2/a2", "000001766500000003/a1/c1", "000001766600000004/c1/d1"]
    .map((k) => `backup/merged/${k}`).join("\t") + "\n";
  const on = lost("", { replay: B1 + B2, keys });
  assert.equal(last(on), `restore: 2 merge(s) could not be replayed; B deleted: b1 (into a1, now d1) b2 (into a2) ${TAIL}`);
  // deleted since (a tombstone in deleted/): b1 never named, nor d1 as where a1 went on; the deletions still run
  const del = lost("", { replay: B1 + B2, deleted: "backup/deleted/gone\tbackup/deleted/b1\n" });
  assert.equal(del.status, 0, del.stderr);
  assert.equal(last(del), `restore: 1 merge(s) could not be replayed; B deleted: b2 (into a2) ${TAIL}`);
  assert.deepEqual(del.calls.filter((c) => c.includes("delete-user")), ["compose run --rm -T job przetargi delete-user gone", "compose run --rm -T job przetargi delete-user b1"]);
  assert.equal(last(lost("", { replay: B1, keys, deleted: "backup/deleted/d1\n" })), `restore: 1 merge(s) could not be replayed; B deleted: b1 (into a1) ${TAIL}`);
  assert.doesNotMatch(lost("", { replay: B1, deleted: "backup/deleted/b1\n" }).stdout, SUMMARY);
});

test("restore.sh copies the merges out only once the stack is stopped, so no merge lands after the copy", (t) => {
  const r = restore(t, "");
  const stop = r.all.indexOf(STOP);
  const out = r.all.findIndex((c) => c.includes("put-object --bucket bucket --key backup/merged/"));
  assert.ok(stop >= 0 && stop < out, r.all.join("\n"));
});

test("a failing `przetargi merges` stops the backup and the restore before anything is replaced or uploaded", (t) => {
  const r = restore(t, "*przetargi merges");
  assert.notEqual(r.status, 0);
  assert.ok(!r.all.some((c) => c.includes("pg_restore -U") || c.includes("put-object")), r.all.join("\n"));
  assert.deepEqual(r.calls.slice(-2), [TENDERS_UP, BOTH_UP]); // the old data is served again
  const { dir, run } = checkout(t, "backup.sh", "PRZETARGI_S3_BACKUP=s3://bucket/backup\nPRZETARGI_BACKUP_RECIPIENT=age1x\n", {
    docker: COMPOSE, aws: S3, age: `while [ "$1" != -o ]; do shift; done; cat > "$1"`,
  });
  fs.writeFileSync(path.join(dir, "fail"), "*przetargi merges");
  const b = run();
  assert.notEqual(b.status, 0);
  assert.ok(!fs.readFileSync(path.join(dir, "calls"), "utf8").includes("pg_dump"));
});

test("delete-user.sh tombstones every account merged into the deleted one before deleting it", (t) => {
  const { dir, run } = checkout(t, "delete-user.sh", "PRZETARGI_S3_BACKUP=s3://bucket/backup\n", { docker: COMPOSE, aws: S3 });
  fs.writeFileSync(path.join(dir, "merged-into"), "b1\nc1\n");
  const r = run("a1");
  assert.equal(r.status, 0, r.stderr);
  const calls = fs.readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n").map((c) => c.replace(/ --body \S+/, ""));
  assert.deepEqual(calls, ["compose run --rm -T job przetargi merged-into a1",
    "aws s3api put-object --bucket bucket --key backup/deleted/b1", "aws s3api put-object --bucket bucket --key backup/deleted/c1",
    "aws s3api put-object --bucket bucket --key backup/deleted/a1", "compose run --rm -T job przetargi delete-user a1"]);
  fs.writeFileSync(path.join(dir, "merged-into"), "b1 x;rm\n");
  assert.equal(run("a1").status, 2); // never an S3 key from something that is not an id
});

test("backup.sh copies the merges to S3 before the dump", (t) => {
  const { dir, run } = checkout(t, "backup.sh", "PRZETARGI_S3_BACKUP=s3://bucket/backup\nPRZETARGI_BACKUP_RECIPIENT=age1x\n", {
    docker: COMPOSE, aws: S3, age: `while [ "$1" != -o ]; do shift; done; cat > "$1"`,
  });
  fs.writeFileSync(path.join(dir, "merges"), "000001766500000000 b3 a3\n");
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  const calls = fs.readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n");
  const out = calls.findIndex((c) => c.includes("put-object --bucket bucket --key backup/merged/000001766500000000/b3/a3"));
  assert.ok(out >= 0 && out < calls.findIndex((c) => c.includes("pg_dump")), calls.join("\n"));
});
const TENDERS_UP = "compose --profile auth up -d";
const BOTH_UP = "compose --profile auth --profile grants up -d";
const STOP = "compose --profile auth --profile grants stop";

test("restore.sh brings the tenders up before the grants pair, and a pair that cannot start stops nothing", (t) => {
  for (const args of [[], ["--replay"]]) {
    const ok = restore(t, "", { args });
    assert.equal(ok.status, 0, ok.stderr);
    assert.ok(ok.calls.includes("compose run --rm -T job przetargi delete-user gone"));
    assert.deepEqual(ok.after, [TENDERS_UP, BOTH_UP]);
    const broken = restore(t, "*--profile grants up*", { args });
    assert.notEqual(broken.status, 0);
    assert.deepEqual(broken.after, [TENDERS_UP, BOTH_UP]); // no stop after it
    assert.match(broken.stderr, /the data is restored, but the stack did not start whole/);
  }
});

test("restore.sh stops everything when the deletions were not replayed, and starts the old data again when the restore itself failed", (t) => {
  const replay = restore(t, "*delete-user*");
  assert.notEqual(replay.status, 0);
  assert.deepEqual(replay.after, [STOP]); // accounts deleted since the backup are in the database: nothing may serve them
  assert.match(replay.stderr, /FAILED in the tombstone replay/);
  const dump = restore(t, "*pg_restore -U*");
  assert.notEqual(dump.status, 0);
  assert.deepEqual(dump.calls.slice(-2), [TENDERS_UP, BOTH_UP]);
  assert.ok(!dump.calls.some((c) => c.includes("delete-user")));
  assert.match(dump.stderr, /app, auth and doc are unchanged/);
});

test("stack_profiles names the grants pair only when .env has its address", (t) => {
  assert.deepEqual(restore(t, "", { env: "" }).after, [TENDERS_UP]);
  assert.deepEqual(restore(t, "", { env: "GRANTS_BASE_URL=\n" }).after, [TENDERS_UP]);
  assert.deepEqual(restore(t, "", { env: "GRANTS_BASE_URL=\"https://dotacje.example.test\" # the pair\n" }).after, [TENDERS_UP, BOTH_UP]);
});

test("mail-outbox.sh with nothing due sends nothing, prints nothing and succeeds", (t) => {
  const { run } = checkout(t, "mail-outbox.sh", MAIL_ENV, { docker: "true", aws: "exit 99" });
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout + r.stderr, "");
});

/** backup.sh check against a stub head-object answering `modified`. */
function check(t: { after: (fn: () => void) => void }, modified: string) {
  const { run } = checkout(t, "backup.sh", "PRZETARGI_S3_BACKUP=s3://bucket/backup\n", {
    aws: `[[ "$*" == "s3api head-object --bucket bucket --key backup/przetargi.dump.age --query LastModified --output text" ]] || exit 9\necho '${modified}'`,
  });
  return run("check");
}

const ago = (hours: number) => Temporal.Now.instant().subtract({ minutes: Math.round(hours * 60) }).toString({ smallestUnit: "second" }).replace("Z", "+00:00");

test("backup.sh check passes a backup younger than 26 h", (t) => {
  const r = check(t, ago(2));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^backup check: ok, the newest backup is 2\.0 h old\n$/u);
});

test("backup.sh check fails on a backup older than 26 h, so the daily unit's alert fires", (t) => {
  const r = check(t, ago(27.5));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /backup check: FAIL, the newest backup s3:\/\/bucket\/backup\/przetargi\.dump\.age is 27\.5 h old \(limit 26 h\)/u);
});

test("backup.sh check fails when S3 answers no time (no object, no credentials)", (t) => {
  const r = check(t, "None");
  assert.equal(r.status, 1);
});
