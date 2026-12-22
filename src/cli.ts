#!/usr/bin/env node
// The `przetargi` command line: the daily job's steps, invites, account deletion, the app server and the owner's
// reports on tool calls. The one place besides server.ts that reads the clock: every step gets `now` from here.
import { Command, InvalidArgumentError, Option } from "commander";
import stringify from "fast-json-stable-stringify";
import * as bk from "./bk.ts";
import * as cards from "./cards.ts";
import { ConfigError } from "./config.ts";
import * as config from "./config.ts";
import * as convert from "./convert.ts";
import * as db from "./db.ts";
import * as docs from "./docs.ts";
import * as fetchBzp from "./fetch.ts";
import * as funnel from "./funnel.ts";
import * as calls from "./grants/calls.ts";
import * as grants from "./grants/core.ts";
import * as grantDocs from "./grants/docs.ts";
import { Http } from "./platforms/http.ts";
import * as profile from "./profile.ts";
import * as report from "./report.ts";
import * as store from "./store.ts";
import * as telemetry from "./telemetry.ts";

/** A refusal of the command: its message on stderr, exit 1 (Python's `sys.exit(msg)`). */
export class Exit extends Error {
  override name = "Exit";
}

/** What the commands reach outside this module; tests replace entries (`mock.method(io, "connect", …)`). */
export const io = {
  connect: (): Promise<db.Conn> => db.connect(),
  close: (c: db.Conn): Promise<void> => ("release" in c ? Promise.resolve(c.release()) : c.end()),
  out: (line: string): void => {
    process.stdout.write(line + "\n");
  },
  stdin: async (): Promise<string> => {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  },
  now: (): Temporal.Instant => Temporal.Now.instant(),
  docsPrune: docs.prune,
  docsFetch: docs.fetch,
  docsExtract: docs.extract,
  bkFetch: bk.fetch,
  bkHttp: (): Http => new Http(bk.DOMAINS),
  grantsHttp: (s: grants.Source): Http => new Http(s.DOMAINS, { searches: s.SEARCHES, purpose: "nabory wnioskow o dotacje" }),
  grantsConverted: grantDocs.run,
};

const seconds = (t0: number) => ((performance.now() - t0) / 1000).toFixed(0);

/** One connection for the command, closed when it ends. */
async function withConn<T>(fn: (c: db.Conn) => Promise<T>): Promise<T> {
  const c = await io.connect();
  try {
    return await fn(c);
  } finally {
    await io.close(c);
  }
}

/** The invite code, read from stdin so it never appears in a process list or a log (deploy/invite.sh). */
async function stdinCode(): Promise<string> {
  const code = (await io.stdin()).trim();
  if (!code) throw new Exit("przetargi: expected the invite code on stdin");
  return code;
}

function day(v: string): Temporal.PlainDate {
  try {
    return Temporal.PlainDate.from(v, { overflow: "reject" });
  } catch {
    throw new InvalidArgumentError("not a date (YYYY-MM-DD)");
  }
}

function period(v: string): funnel.By {
  if (v !== "day" && v !== "week") throw new InvalidArgumentError("day or week");
  return v;
}

function count(v: string): number {
  if (!/^\d+$/u.test(v)) throw new InvalidArgumentError("not a whole number");
  return Number(v);
}

async function ingest(o: { root?: string; rebuild?: boolean }): Promise<void> {
  const t0 = performance.now();
  await withConn(async (c) => {
    const s = await db.ingest(c, o.root ?? fetchBzp.ROOT, { rebuildAll: !!o.rebuild });
    io.out(
      `ingest${s.rebuild ? " (full rebuild)" : ""}: ${s.files} pages read, ${s.skipped} undecodable pages skipped ` +
        `(non-done days), records ${JSON.stringify(s.rows)}, result_lot refresh: ${s.refresh}, ${seconds(t0)} s`,
    );
    const types = await db.rows<{ t: string; n: number; parsed: number; foreign: number }>(
      c,
      "SELECT notice_type AS t, count(*)::int AS n, sum(parsed)::int AS parsed, sum(non_pln)::int AS foreign " +
        "FROM notice GROUP BY 1 ORDER BY 1",
    );
    for (const r of types) io.out(`  ${r.t}: ${r.n} notices, ${r.parsed} parsed, ${r.foreign} non-PLN amounts`);
    for (const t of ["lot", "criterion", "result_lot"]) {
      io.out(`  ${t}: ${(await db.one<{ n: number }>(c, `SELECT count(*)::int AS n FROM ${t}`))!.n}`);
    }
  });
}

/** The market report of every user with a profile, as data into app.market_report and as markdown into app.report
 * (ADR 0006 § 7), one pass over the index per report.CHUNK users (ADR 0001 S5, risk 2). */
async function reports(): Promise<void> {
  const t0 = performance.now();
  await withConn(async (c) => {
    const now = io.now();
    const pruned = await telemetry.prune(c, now.toString());
    io.out(`reports: ${pruned} tool calls older than ${telemetry.RETENTION_DAYS} days deleted`);
    const effective = await store.effectiveProfiles(c, now);
    let saved = 0;
    const rendered = await report.build(c, Object.fromEntries([...effective].map(([u, [, p]]) => [u, p])), now,
      Object.fromEntries([...effective].map(([u, [v]]) => [u, v])));
    for (const [u, { doc, inputs }] of Object.entries(rendered)) {
      try {
        await new store.UserStore(c, u, now).saveMarket(doc, inputs, report.toMarkdown(doc.tables));
        saved += 1;
      } catch (e) {
        if (!(e instanceof store.Deleted)) throw e; // `delete-user` during the render: only that user loses the report
      }
    }
    const failed = effective.size - Object.keys(rendered).length;
    io.out(`reports: ${saved} of ${effective.size} users${failed ? `, ${failed} failed (stderr)` : ""}, ${seconds(t0)} s`);
  });
}

/** Every stored exclude phrase RE2 refuses (saved before validate checked RE2): screening skips them, so the owner
 * runs this before a deploy and asks the person to fix them. Exit 1 when there is one. */
async function checkPhrases(): Promise<void> {
  const bad = await withConn((c) => store.phrases(c));
  let n = 0;
  for (const { user, phrases } of bad) {
    for (const [label, rx] of Object.entries(phrases)) {
      const why = profile.phraseError(rx);
      if (why === null) continue;
      n += 1;
      io.out(`${user}\t${label}\t${why}`);
    }
  }
  if (n) throw new Exit(`check-phrases: ${n} stored phrases RE2 refuses (skipped in screening)`);
  io.out("check-phrases: every stored phrase compiles");
}

async function docsFetch(o: { bzp?: string[]; requested?: boolean; force?: boolean }): Promise<void> {
  await withConn(async (c) => {
    const now = io.now();
    io.out(`docs-fetch: ${await io.docsPrune(c, now)} closed tenders' files deleted`);
    const todo = o.requested ? await docs.requested(c, now) : (o.bzp ?? (await docs.matches(c, now)));
    io.out(`docs-fetch: ${todo.length} tenders`);
    const stats = await io.docsFetch(c, todo, {
      force: !!o.force,
      now,
      requested: !!o.requested,
      ...(o.requested ? { runS: docs.REQUESTED_RUN_S } : {}),
    });
    if (o.requested) await docs.requestsDone(c, todo, now);
    io.out("docs-fetch: " + stringify(stats));
  });
}

async function docsExtract(o: { bzp?: string[]; model?: string }): Promise<void> {
  const model = o.model || config.extractModel();
  const budget = config.extractBudgetUsd();
  await withConn(async (c) => {
    let stats: docs.Stats;
    try {
      stats = await io.docsExtract(c, { model, budget, bzpNumbers: o.bzp ?? null, now: io.now() });
    } catch (e) {
      if (e instanceof docs.BudgetReached) throw new Exit(`docs-extract: budget reached, nothing more sent this month: ${e.message}`);
      if (e instanceof docs.Stopped) throw new Exit(`docs-extract: stopped, nothing more sent: ${e.message}`);
      throw e;
    }
    io.out("docs-extract: " + stringify(stats));
  });
}

/** Baza Konkurencyjności (ADR 0005): the open listing, the new or changed notices' details, then the duplicates of
 * open BZP notices marked. A notice off the expected shape fails the command after the rest is stored. */
async function bkFetch(o: { maxDetails?: number; pageSize?: number }): Promise<void> {
  const t0 = performance.now();
  await withConn(async (c) => {
    const now = io.now();
    const s = await io.bkFetch(c, io.bkHttp(), { now, maxDetails: o.maxDetails, pageSize: o.pageSize, log: io.out });
    const duplicates = await bk.dedup(c, await cards.openBzp(c, now), now);
    io.out(`bk-fetch: ${stringify({ ...s, duplicates })}, ${seconds(t0)} s`);
    if (s.invalid) throw new Exit(`bk-fetch: ${s.invalid} notices off the expected shape (has the BK API changed?)`);
  });
}

const sourcesOf = (ids?: string[]): grants.Source[] => {
  const unknown = ids?.find((id) => !calls.SOURCES.some((s) => s.id === id));
  if (unknown) throw new Exit(`unknown source ${unknown}: ${calls.SOURCES.map((s) => s.id).join(", ")}`);
  return ids ? calls.SOURCES.filter((s) => ids.includes(s.id)) : calls.active(); // a source asked for by name is read even when off
};

/** The calls for applications of every grant source (ADR 0007). A source that failed, was not listed whole or has a page off its
 * template fails the command after the others are stored. */
async function grantsFetch(o: { source?: string[] }): Promise<void> {
  const r = await withConn((c) => calls.fetch(c, sourcesOf(o.source), io.grantsHttp, io.now(), io.out));
  for (const [id, s] of Object.entries(r)) io.out(`grants-fetch: ${id}: ${typeof s === "string" ? s : stringify({ ...s })}`);
  const bad = Object.entries(r).filter(([, s]) => typeof s === "string" || !s.complete || s.failed > 0).map(([id]) => id);
  if (bad.length) throw new Exit(`grants-fetch: incomplete: ${bad.join(", ")} (has the source changed?)`);
}

async function grantsDocs(): Promise<void> {
  io.out("grants-docs: " + stringify(await withConn((c) => io.grantsConverted(c, calls.active(), io.grantsHttp, io.now()))));
}

/** The open and planned calls as the owner reads them: what the rule on companies decided, and why. */
async function grantsList(o: { source?: string[]; company?: grants.Company; json?: boolean }): Promise<void> {
  const ids = sourcesOf(o.source).map((s) => s.id);
  const [all, runs] = await withConn(async (c) => [await calls.open(c, io.now()), await calls.sourceRuns(c)] as const);
  const shown = all.filter((k) => ids.includes(k.source) && (!o.company || k.company === o.company));
  if (o.json) return io.out(JSON.stringify(shown, null, 2));
  for (const k of shown) {
    io.out([k.company, k.planned ? "planned" : "open", k.deadline?.slice(0, 10) ?? "-", (k.regions ?? ["?"]).join(","), k.key, k.title, k.company_why].join("\t"));
  }
  for (const r of runs) io.out(`# ${r.source}: listed whole ${r.listed_at ?? "never"}, last run ${r.tried_at}: ${r.outcome}`);
}

/** The invite e-mail of the site PRODUCT and BASE_URL name, with the code from stdin: the JSON `--content` of `aws sesv2 send-email`, or with `--text` the
 * subject and the plain text (deploy/invite.sh --dry-run). It names no address (the code works under any e-mail) and no
 * one who invites. */
async function inviteMail(o: { text?: boolean }): Promise<void> {
  const web = await import("./web.ts");
  const s = config.settings();
  const contact = process.env.PRZETARGI_CONTACT;
  if (!contact) throw new Exit("przetargi: missing environment: PRZETARGI_CONTACT (see .env.example)");
  if (!o.text) web.versions(s.PRODUCT); // no mail to a site where nobody may sign up yet (its terms are not approved)
  const content = web.inviteMail(s.PRODUCT, await stdinCode(), { baseUrl: s.BASE_URL, contact });
  const mail = content.Simple;
  if (o.text) process.stdout.write(`Subject: ${mail.Subject.Data}\n\n${mail.Body.Text.Data}`);
  else io.out(JSON.stringify(content));
}

async function inviteRevoke(arg: string | undefined): Promise<void> {
  if (arg && !arg.includes("@")) {
    // a code typed as an argument would sit in the process list and history
    throw new Exit("przetargi invite-revoke: give an email address, or the code on stdin");
  }
  if (arg) {
    // by the address it was sent to: the owner never sees a code (deploy/invite.sh)
    const n = await withConn((c) => store.revokeInvitesOf(c, arg));
    io.out(`invite-revoke: ${n} unused code(s) of this address revoked`);
    return;
  }
  const code = await stdinCode();
  const revoked = await withConn((c) => store.revokeInvite(c, code));
  io.out(`invite-revoke: ${revoked ? "revoked" : "no unused invite with this code"}`);
}

/** The line deploy/restore.sh counts for the summary it prints at its end, the merged account's e-mail last. */
const NOT_REPLAYED = "merge-replay: NOT REPLAYED";
/** In place of the e-mail of an account the auth service deleted already: an earlier, failed run printed it. */
const NO_EMAIL = "<e-mail in the output of the earlier run>";

/** A merge after a restore (ADR 0008 § 5): the restored backup may be older than it, and the merged account never comes
 * back from it (the privacy policy). Merged again when both accounts are there. When that cannot be done (both hold data
 * of one product, or the remaining account is gone) the merged account is deleted all the same and the line says so,
 * with its e-mail read before the deletion: the owner tells the person (deploy/README.md, Odtworzenie). So is an account
 * a deletion here left halfway (no auth account, app rows and no tombstone: a rerun after a failed replay). Nothing
 * when the backup has no account of `merged`. */
async function mergeReplay(merged: string, into: string): Promise<void> {
  const email = await withConn((c) => store.accountEmail(c, merged));
  const r = await withConn((c) => store.merge(c, into, merged));
  if (r === "merged") return io.out(`merge-replay: ${merged} merged into ${into}`);
  if (r === "same") return;
  if (email === undefined && !(await withConn((c) => store.orphaned(c, merged)))) return;
  const address = email === undefined ? NO_EMAIL : `<${email}>`;
  io.out(`${NOT_REPLAYED} ${merged} into ${into} (${r}), deleting ${merged} ${address}`);
  return deleteUser(merged);
}

/** The account (sessions, tokens and consents cascade) first, so no new token is issued, then every app row with the
 * tombstone that refuses a token issued before (review 10 M4). */
async function deleteUser(id: string): Promise<void> {
  const auth = await import("./auth.ts");
  const account = await auth.deleteUser(id);
  const rows = await withConn((c) => new store.UserStore(c, id, io.now()).delete());
  io.out(`delete-user: account ${account ? "deleted" : "not found"}, ${rows} app rows deleted`);
}

/** The auth service's queued mails (contract in deploy/mail-outbox.sh): one JSON object per line on stdout, each
 * row deleted as it is read; nothing when nothing is due. */
async function mailOutbox(): Promise<void> {
  const mails = await withConn((c) => store.drainMailOutbox(c, io.now().toString()));
  for (const m of mails) io.out(JSON.stringify({ to: m.to, subject: m.subject, text: m.text, html: m.html }));
}

export function program(): Command {
  const p = new Command("przetargi").description("Polish public tenders (BZP): index, cards and the hosted service");
  p.command("fetch")
    .description("download BZP notices into the raw store, newest day first")
    .option("--since <day>", "oldest day, remembered for later runs (default: the remembered day, else 2021-01-01)", day)
    .option("--root <dir>", "raw store root (default data/raw/bzp)")
    .action((o: { since?: Temporal.PlainDate; root?: string }) =>
      fetchBzp.fetch({ since: o.since, root: o.root ?? fetchBzp.ROOT, now: io.now }));
  p.command("migrate")
    .description("apply the schemas the auth service and the app server need, without reading pages (before a new auth image)")
    .action(async () => {
      const { rebuildPending } = await withConn((c) => db.migrate(c));
      io.out(`migrate: schemas app, doc and bk applied${rebuildPending ? "; schema.sql changed: the next ingest rebuilds the index" : ""}`);
    });
  p.command("ingest")
    .description("read the raw store's new pages into the index")
    .option("--root <dir>", "raw store root (default data/raw/bzp)")
    .option("--rebuild", "re-read every page into a new schema, then swap it in")
    .action(ingest);
  p.command("reports").description("the niche report of every user with a profile").action(reports);
  p.command("check-phrases")
    .description("list the stored exclude phrases RE2 refuses (run before a deploy)")
    .action(checkPhrases);
  p.command("invite")
    .description("issue an invite code for the person's email (printed once: only its hash is stored)")
    .argument("<email>", "the person's email")
    .addOption(new Option("--product <product>", "what the code gives access to").choices(store.PRODUCTS).default("tenders"))
    .action(async (email: string, o: { product: store.ProductId }) => io.out(await withConn((c) => store.invite(c, email, o.product))));
  p.command("invite-mail")
    .description("render the invite e-mail with the code from stdin (deploy/invite.sh)")
    .option("--text", "print the subject and the plain text, not the SES content")
    .action(inviteMail);
  p.command("invite-revoke")
    .description("revoke unused invite codes")
    .argument("[email]", "the email its unused codes were sent to (else the code on stdin)")
    .action(inviteRevoke);
  p.command("delete-user")
    .description("delete an account and all its data (only through deploy/delete-user.sh)")
    .argument("<id>", "the user id (the token's sub)")
    .action(deleteUser);
  p.command("merges")
    .description("print every merge, `<when, epoch ms> <merged> <into>` per line, oldest first (deploy/tombstones.sh)")
    .action(async () => {
      for (const m of await withConn((c) => store.merges(c))) io.out(`${m.at} ${m.sub} ${m.merged_into}`);
    });
  p.command("merged-into")
    .description("print the accounts merged into one, one per line (deploy/delete-user.sh)")
    .argument("<id>", "the user id")
    .action(async (id: string) => {
      for (const sub of await withConn((c) => store.mergedInto(c, id))) io.out(sub);
    });
  p.command("merge-replay")
    .description("merge an account into another again after a restore, or delete it when that cannot be done (deploy/restore.sh)")
    .argument("<merged>", "the merged account's id")
    .argument("<into>", "the id of the account it went into")
    .action(mergeReplay);
  p.command("mail-outbox")
    .description("print the auth service's due mails as JSON lines and delete them (deploy/mail-outbox.sh)")
    .action(mailOutbox);
  p.command("serve")
    .description("the app server: /mcp, /panel, /privacy")
    .option("--host <address>", "address to listen on", "127.0.0.1")
    .option("--port <port>", "port to listen on", count, 8000)
    .action(async (o: { host: string; port: number }) => {
      const server = await import("./server.ts");
      await server.serve(o.host, o.port);
    });
  p.command("docs-fetch")
    .description("list and download the documents of the tenders on users' cards")
    .option("--bzp <numbers...>", "only these BZP numbers (the owner's request; default: the tenders on some profile's cards)")
    .option("--requested", "the tenders users asked for (fetch_documents)")
    .option("--force", "list and download again tenders done before")
    .action(docsFetch);
  p.command("bk-fetch")
    .description("read Baza Konkurencyjności's open notices (ADR 0005): the listing, then new or changed details")
    .option("--max-details <n>", `detail requests at most (default ${bk.MAX_DETAILS})`, count)
    .option("--page-size <n>", `listing page size (default ${bk.PAGE_SIZE})`, count)
    .action(bkFetch);
  p.command("grants-fetch")
    .description("read the calls for grant applications (ADR 0007): the EU funds portal, NCBR, the EU cascade calls, BGK's EU products")
    .option("--source <ids...>", "only these sources")
    .action(grantsFetch);
  p.command("grants-docs")
    .description("load the converted documents of the grant calls for companies, then download the new ones")
    .action(grantsDocs);
  p.command("grants")
    .description("the open and planned grant calls, with whether a company may apply and why")
    .option("--source <ids...>", "only these sources")
    .addOption(new Option("--company <answer>", "only calls with this answer").choices(grants.COMPANY))
    .option("--json", "every field")
    .action(grantsList);
  p.command("docs-convert")
    .description("convert the downloaded documents to page text (in the convert container)")
    .action(async () => {
      await convert.run(convert.ROOT);
    });
  p.command("docs-extract")
    .description("extract the fields of the converted documents through the Claude API")
    .option("--bzp <numbers...>", "only these BZP numbers")
    .option("--model <id>", "the model (default PRZETARGI_EXTRACT_MODEL, else config.EXTRACT_MODEL)")
    .action(docsExtract);
  p.command("usage")
    .description("the owner's summary of the tool calls")
    .option("--days <n>", "the last N days of tool calls", count, 7)
    .action(async (o: { days: number }) => {
      const now = io.now();
      const since = now.toZonedDateTimeISO("UTC").toPlainDate().subtract({ days: o.days });
      io.out(await withConn(async (c) =>
        (await telemetry.usage(c, now.toString(), o.days)) + "\n\n" +
          funnel.line(await funnel.collect(c, { now, since, by: "week", supply: false }), o.days)));
    });
  p.command("usage-by-source")
    .description("the owner's funnel per source (BZP vs Baza Konkurencyjności): lists, assessments, details, feedback, searches")
    .option("--since <day>", "first UTC day (default: 28 days ago)", day)
    .option("--by <period>", "day or week", period, "week")
    .option("--json", "the same numbers as JSON")
    .action(async (o: { since?: Temporal.PlainDate; by: funnel.By; json?: boolean }) => {
      const now = io.now();
      const since = o.since ?? now.toZonedDateTimeISO("UTC").toPlainDate().subtract({ days: 28 });
      const r = await withConn((c) => funnel.collect(c, { now, since, by: o.by, supply: true }));
      io.out(o.json ? JSON.stringify(r, null, 2) : funnel.render(r));
    });
  p.command("transcript")
    .description("the recorded tool calls, one JSON object per line")
    .argument("[user]", "only this user id")
    .option("--days <n>", "the last N days of tool calls", count, 7)
    .action(async (user: string | undefined, o: { days: number }) => {
      for (const line of await withConn((c) => telemetry.transcript(c, io.now().toString(), o.days, user ?? null))) io.out(line);
    });
  p.command("shared")
    .description("the conversation links people sent from the panel, one JSON object per line")
    .option("--days <n>", "the last N days", count, 7)
    .action(async (o: { days: number }) => {
      for (const line of await withConn((c) => store.sharedConversations(c, io.now().toString(), o.days))) io.out(line);
    });
  return p;
}

/** Runs one command; `argv` without the node and script entries. A refusal throws Exit (or ConfigError). */
export async function main(argv: string[]): Promise<void> {
  await program().parseAsync(argv, { from: "user" });
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (e) {
    if (!(e instanceof Exit || e instanceof ConfigError || e instanceof fetchBzp.FetchError)) throw e;
    console.error(e.message);
    process.exitCode = 1;
  }
}
