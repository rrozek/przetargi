// eb2b.com.pl adapter: host choice, title search terms, the checked direct link and the answers that must throw
// rather than read as a miss (the title + deadline rule itself is platforms.test.ts `pick`).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { Unsupported, type Getter, type Tender } from "../src/platforms/index.ts";
import { Answer } from "../src/platforms/http.ts";
import * as eb2b from "../src/platforms/eb2b.ts";
import { CASES as ALL, loadTender } from "./helpers/platforms.ts";

const CASES = path.join(ALL, "eb2b.com.pl");

function tender(url = "https://kowr.eb2b.com.pl/", title = "Dostawa paliwa", deadline = "2026-12-03T09:00:00Z"): Tender {
  return {
    tenderId: "ocds-148610-x",
    bzpNumber: "2026/BZP 00000001",
    url,
    title,
    publishedAt: Temporal.Instant.from("2026-11-25T14:10:00Z"),
    deadline: Temporal.Instant.from(deadline),
  };
}

const notAUnsupported = (e: unknown) => e instanceof Error && !(e instanceof Unsupported);
const isUnsupported = (reason: string) => (e: unknown) => e instanceof Unsupported && e.reason === reason;

test("buyerHost: the buyer's subdomain, else the aggregator", () => {
  for (const [url, host] of [
    ["https://gddkia.eb2b.com.pl/", "gddkia.eb2b.com.pl"],
    ["https://www.amwsinevia.eb2b.com.pl/", "amwsinevia.eb2b.com.pl"],
    ["https://platforma.eb2b.com.pl/", "platforma.eb2b.com.pl"],
    ["https://www.eb2b.com.pl/", "platforma.eb2b.com.pl"],
    ["https://eb2b.com.pl/", "platforma.eb2b.com.pl"],
    ["https://eb2b-platforma.s3.eu-central-1.amazonaws.com/x", "platforma.eb2b.com.pl"],
  ]) {
    assert.equal(eb2b.buyerHost(url), host, url);
  }
});

test("search terms are substrings of the title", () => {
  const title = "OŁO.D-3.2421.70.2026 „Pełnienie nadzoru inwestorskiego nad projektowaniem i realizacją Robót” – część 2";
  assert.deepEqual(eb2b.searchTerms(title), ["Pełnienie nadzoru inwestorskiego nad projektowaniem", "i realizacją Robót"]);
  assert.deepEqual(eb2b.searchTerms("„”"), []);
});

/** A Getter answering by path; every requested path is kept. */
class Answers implements Getter {
  readonly paths: string[] = [];
  readonly byPath: Record<string, Answer>;

  constructor(byPath: Record<string, Answer>) {
    this.byPath = byPath;
  }

  async get(url: string) {
    const path = new URL(url).pathname;
    this.paths.push(path);
    const r = this.byPath[path];
    if (!r) throw new Error(`no answer for ${path}`);
    return new Answer(r.status, url, r.headers, r.body);
  }
}

const HTML = { "content-type": "text/html; charset=UTF-8" };
const DEEP = "https://bm-bytom.eb2b.com.pl/open-preview-auction.html/539041";
const PREVIEW = new Answer(200, "", HTML, fs.readFileSync(path.join(CASES, "deep", "01.html")));
const ERROR_PAGE = new Answer(200, "", HTML, fs.readFileSync(path.join(CASES, "not_found", "01.html")));
const [LIST, ATTACHMENTS] = ["/auction/auction/list", "/auction/auction/list-attachment"];
const jsonAnswer = (data: unknown) => new Answer(200, "", { "content-type": "application/json" }, JSON.stringify({ success: true, data }));

test("a direct link to another auction falls back to the search", async () => {
  const t = { ...loadTender(path.join(CASES, "deep")), deadline: Temporal.Instant.from("2026-12-05T10:00:00Z") };
  const http = new Answers({ "/open-preview-auction.html/539041": PREVIEW, [LIST]: jsonAnswer([]) });
  await assert.rejects(eb2b.find(t, http), isUnsupported("not_found"));
  assert.deepEqual(http.paths, ["/open-preview-auction.html/539041", LIST]);
});

const BAD_LISTS = [
  new Answer(200, "", { "content-type": "text/html" }, "<p>Przerwa techniczna</p>"),
  new Answer(200, "", { "content-type": "application/json" }, JSON.stringify({ success: false, message: "x" })),
  new Answer(200, "", { "content-type": "application/json" }, JSON.stringify({ success: true, data: null })),
  new Answer(404, "", { "content-type": "text/html" }, "<p>404</p>"),
];
for (const [i, bad] of BAD_LISTS.entries()) {
  test(`an unexpected list answer throws, not a miss (${i})`, async () => {
    await assert.rejects(eb2b.find(tender(), new Answers({ [LIST]: bad })), notAUnsupported);
  });
}

test("an unexpected preview throws, not a miss", async () => {
  const bad = new Answer(200, "", { "content-type": "text/html" }, "<p>Nowa strona</p>");
  await assert.rejects(eb2b.find(tender(DEEP), new Answers({ "/open-preview-auction.html/539041": bad })), notAUnsupported);
});

for (const [attachments, reason] of [[ERROR_PAGE, "not_found"], [jsonAnswer([]), "no_documents"]] as const) {
  test(`the attachment list's outcome: ${reason}`, async () => {
    const http = new Answers({ "/open-preview-auction.html/539041": PREVIEW, [ATTACHMENTS]: attachments });
    await assert.rejects(eb2b.find(loadTender(path.join(CASES, "deep")), http), isUnsupported(reason));
  });
}

test("replaced and inactive attachments are skipped", () => {
  // synthetic rows: is_current false was never observed, the filter guards against it
  const rows = [
    { id: 1, name: "SWZ", extension: "pdf", is_current: true, is_active: true, is_public: true },
    { id: 2, name: "SWZ stara", extension: "pdf", is_current: false },
    { id: 3, name: "Usunięty", extension: "pdf", is_active: false },
  ];
  assert.deepEqual(
    eb2b.docs("kowr.eb2b.com.pl", rows).map((d) => [d.name, d.url]),
    [["SWZ.pdf", "https://kowr.eb2b.com.pl/auction/auction/download-attachment/id/1"]],
  );
});
