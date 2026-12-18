// Baza Konkurencyjności attachments (ADR 0005 § 10) through docs.ts: listed from the recorded detail
// (fixtures/bk/announcement_detail_301486_attachments.json, uploader and contact person replaced by placeholders),
// downloaded through an Http on the BK host only (a scripted transport: no network), extracted like BZP documents and
// shown with the BK attribution. Each test name says the regression it catches.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock, test } from "node:test";
import { gzipSync } from "node:zlib";
import * as bk from "../src/bk.ts";
import * as cards from "../src/cards.ts";
import * as db from "../src/db.ts";
import * as docs from "../src/docs.ts";
import * as realEx from "../src/extract.ts";
import { ROOT } from "../src/paths.ts";
import * as service from "../src/service.ts";
import * as store from "../src/store.ts";
import { withConn } from "./helpers/db.ts";
import { response, scripted } from "./helpers/platforms.ts";
import { example } from "./helpers/profile.ts";

mock.method(docs.io, "log", () => {});

const NOW = Temporal.Instant.from("2026-12-18T12:00:00Z"); // before the notice's deadline 2026-12-29 23:59:59 Warsaw
const load = (name: string) => JSON.parse(fs.readFileSync(ROOT + `fixtures/bk/${name}.json`, "utf8"));
const DETAIL = load("announcement_detail_301486_attachments");
const SERVICES = load("announcement_detail_297392"); // a card of example() (bk.test.ts)
const KEY = "bk:2026-49960-301486";
const ANSWERS: { url: string; status: number; headers: Record<string, string>; body?: string }[] =
  load("files_responses").responses;
const PDF = Buffer.from("%PDF-1.7\n% attachment\n");
const DOCX = Buffer.from("PK\x03\x04 attachment", "latin1");

/** The BK host as a transport: robots.txt is the app's HTML, the recorded detail, every `/api/files/<id>` of it as a
 * small file of the recorded kind (headers as recorded), anything else 404 as recorded. */
function bkHost(detail: unknown = DETAIL) {
  return async (url: string) => {
    const u = new URL(url);
    if (u.pathname === "/robots.txt") return response(200, "<!DOCTYPE html><html></html>", { "content-type": "text/html" });
    if (u.pathname === "/api/announcements/301486") return response(200, JSON.stringify(detail), { "content-type": "application/json" });
    const pdf = ANSWERS.find((a) => a.headers["content-type"] === "application/pdf")!;
    const docx = ANSWERS.find((a) => a.headers["content-type"].includes("wordprocessingml"))!;
    const missing = ANSWERS.find((a) => a.status === 404)!;
    if (/^\/api\/files\/\d+$/.test(u.pathname) && u.pathname !== missing.url) {
      return u.pathname === pdf.url ? response(200, PDF, pdf.headers) : response(200, DOCX, docx.headers);
    }
    return response(404, missing.body, missing.headers);
  };
}

/** The BZP run's Http: in these tests it must never be used. */
const noBzp = {
  requests: 0,
  gapOf: () => assert.fail("the BZP Http was asked for a BK URL"),
  download: () => assert.fail("the BZP Http was asked for a BK URL"),
  get: () => assert.fail("the BZP Http was asked for a BK URL"),
} as unknown as docs.DocsHttp;

const root = () => fs.mkdtempSync(path.join(os.tmpdir(), "bk-docs-"));

test("the attachments are the detail's /api/files/<id> files, named by their file name, the uploader never read (D-BK11)", () => {
  const files = bk.files(DETAIL);
  assert.equal(files.length, 5);
  assert.deepEqual(files[0], { name: "Zapytanie ofertowe.pdf", url: `https://${bk.HOST}/api/files/3275095` });
  assert.ok(files.every((f) => /\.(pdf|docx)$/.test(f.name)));
  assert.ok(!JSON.stringify(files).includes("Przykładowy"));
  // a uri off /api/files/<digits> is dropped; a file listed twice (inherited from an older version) once
  const a = DETAIL.data.advertisement;
  const odd = { ...DETAIL, data: { advertisement: { ...a, attachments: [
    ...a.attachments, a.attachments[0],
    { ...a.attachments[1], file: { ...a.attachments[1].file, uri: "https://elsewhere.example/api/files/1" } },
    { ...a.attachments[1], file: { ...a.attachments[1].file, uri: "/api/files/../../x" } },
  ] } } };
  assert.equal(bk.files(odd).length, 5);
});

test("docs-fetch downloads a BK notice's attachments only from the BK host, through its own Http (D-BK10, D-BK11, R7)", () =>
  withConn(async (c) => {
    await bk.save(c, bk.parse(DETAIL), NOW);
    const r = root();
    const { http, log } = scripted(bkHost(), bk.DOMAINS);
    const stats = await docs.fetch(c, [KEY], { root: r, http: noBzp, bkHttp: http, now: NOW });
    assert.equal(stats[`${bk.HOST} fetched`], 1, JSON.stringify(stats));
    const row = (await db.one<{ status: string; platform: string; page_url: string; set_sha: string; docs: docs.DocRow[]; bzp_number: string }>(
      c, "SELECT * FROM doc.tender WHERE tender_id = $1", [KEY]))!;
    assert.deepEqual([row.status, row.platform, row.bzp_number, row.page_url], ["fetched", bk.HOST, KEY, bk.pageUrl(301486)]);
    assert.ok(row.docs.every((d) => d.fetched));
    const files = fs.readdirSync(path.join(r, KEY, row.set_sha, "in")).sort();
    assert.deepEqual(files.map((f) => f.slice(0, 3)), ["00-", "01-", "02-", "03-", "04-"]);
    assert.ok(log.every(([, url]) => url.startsWith(`https://${bk.HOST}/`)));
    assert.deepEqual(log.slice(0, 2).map(([, url]) => new URL(url).pathname), ["/robots.txt", "/api/announcements/301486"]);
    assert.ok(log.slice(1).every(([t], i) => t - log[i][0] >= 2)); // ≥ 2 s apart
    // done once: the nightly run does not read it again
    const again = scripted(bkHost(), bk.DOMAINS);
    await docs.fetch(c, [KEY], { root: r, http: noBzp, bkHttp: again.http, now: NOW });
    assert.equal(again.log.length, 0);
  }));

test("a BK notice without attachments, or a file answered 404, is recorded as for BZP (D-BK12)", () =>
  withConn(async (c) => {
    const a = DETAIL.data.advertisement;
    await bk.save(c, bk.parse(DETAIL), NOW);
    const none = scripted(bkHost({ ...DETAIL, data: { advertisement: { ...a, attachments: [] } } }), bk.DOMAINS);
    await docs.fetch(c, [KEY], { root: root(), http: noBzp, bkHttp: none.http, now: NOW });
    assert.deepEqual(await db.one(c, "SELECT status, reason FROM doc.tender WHERE tender_id = $1", [KEY]),
      { status: "unsupported", reason: `no_documents: ${bk.pageUrl(301486)}` });
    await c.query("DELETE FROM doc.tender");
    const gone = { ...a, attachments: [{ ...a.attachments[0], file: { ...a.attachments[0].file, uri: "/api/files/1" } }] };
    const missing = scripted(bkHost({ ...DETAIL, data: { advertisement: gone } }), bk.DOMAINS);
    await docs.fetch(c, [KEY], { root: root(), http: noBzp, bkHttp: missing.http, now: NOW });
    const row = (await db.one<{ status: string; reason: string }>(c, "SELECT status, reason FROM doc.tender WHERE tender_id = $1", [KEY]))!;
    assert.equal(row.status, "failed");
    assert.match(row.reason, /HTTP 404/);
  }));

test("the nightly fetch takes BK card tenders; fetch_documents queues a BK notice (D-BK10)", () =>
  withConn(async (c) => {
    await bk.save(c, bk.parse(SERVICES), Temporal.Instant.from("2026-11-10T12:00:00Z"));
    const then = Temporal.Instant.from("2026-11-10T12:00:00Z");
    await new store.UserStore(c, "u1", then).saveProfile(example());
    assert.ok((await docs.matches(c, then)).includes("bk:2026-128181-297392"));
    const call = { conn: c, store: new store.UserStore(c, "u1", then), client: "test", now: then };
    assert.equal((await service.fetchDocuments(call, { bzp_number: "bk:2026-128181-297392" })).text, service.FETCH_REPLY.queued);
    assert.deepEqual(await docs.requested(c, then), ["bk:2026-128181-297392"]);
  }));

test("text read from BK attachments names the BK source, the download day and the processing (D-BK13)", () =>
  withConn(async (c) => {
    await bk.save(c, bk.parse(DETAIL), NOW);
    const r = root();
    await docs.fetch(c, [KEY], { root: r, http: noBzp, bkHttp: scripted(bkHost(), bk.DOMAINS).http, now: NOW });
    await c.query("UPDATE doc.tender SET checked_at = '2026-12-19T08:00:00Z'"); // downloaded the next day
    const sha = (await db.one<{ set_sha: string }>(c, "SELECT set_sha FROM doc.tender"))!.set_sha;
    fs.writeFileSync(path.join(r, KEY, sha, "pages.jsonl.gz"),
      gzipSync(JSON.stringify({ file: "Zapytanie ofertowe.pdf", page: 1, text: "Wadium nie jest wymagane w tym postępowaniu." }) + "\n"));
    const fields = { wadium: [{ tekst: "brak wadium", cytat: "Wadium nie jest wymagane", plik: "Zapytanie ofertowe.pdf", strona: 1 }] };
    const ex: docs.Extractor = {
      SCHEMA_ID: "s1", ApiError: realEx.ApiError, KeyRefused: realEx.KeyRefused,
      pack: (p) => [[p], 0], worstCase: () => 0.01,
      extract: async () => ({ status: "ok", fields: fields as unknown as realEx.Fields, dropped: 0, calls: 1, input_tokens: 1, output_tokens: 1, usd: 0.001, truncated_pages: 0 }),
    };
    assert.equal((await docs.extract(c, { model: "m", root: r, ex, now: Temporal.Now.instant() })).ok, 1);
    const d = (await docs.forTender(c, KEY, "m"))!;
    const n = (await cards.candidate(c, KEY, NOW))!;
    const [card] = await cards.buildOne(c, n, "core", example(), null, NOW);
    const source = "Źródło: Baza Konkurencyjności, Ministerstwo Funduszy i Polityki Regionalnej; pobrano 2026-12-19; dane przetworzone";
    const [, tender] = cards.prompt(n, example(), card, null, d);
    assert.ok(tender.includes(source), tender);
    assert.match(tender, /brak wadium/);
    assert.equal(cards.summary(card, d).dokumenty?.[0], source);
  }));

test("prune deletes a closed BK tender's files (D-BK10)", () =>
  withConn(async (c) => {
    await bk.save(c, bk.parse(DETAIL), NOW);
    const r = root();
    await docs.fetch(c, [KEY], { root: r, http: noBzp, bkHttp: scripted(bkHost(), bk.DOMAINS).http, now: NOW });
    assert.equal(await docs.prune(c, NOW, r), 0);
    assert.equal(await docs.prune(c, Temporal.Instant.from("2027-01-01T00:00:00Z"), r), 1);
    assert.ok(!fs.existsSync(path.join(r, KEY)));
  }));
