// logintrade.net adapter: the search before a wider title on page 1 is taken, layout changes as errors, and the
// platform's own login wall (the title + deadline rule itself is platforms.test.ts `pick`).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { Unsupported, type Getter, type Params, type Tender } from "../src/platforms/index.ts";
import { Answer } from "../src/platforms/http.ts";
import * as lt from "../src/platforms/logintrade.ts";
import * as match from "../src/platforms/match.ts";
import { CASES } from "./helpers/platforms.ts";

const HOST = "https://buyer.logintrade.net";
const UR_EDU_PAGE_1 = path.join(CASES, "logintrade.net/search/01.html"); // real list, 30 rows
const DEC_7 = Temporal.Instant.from("2026-12-07T09:00:00Z");

const tender = (title: string, deadline = DEC_7, host = HOST): Tender => ({
  tenderId: "ocds-148610-x",
  bzpNumber: "2026/BZP 00000001",
  url: host + "/rejestracja/ustawowe.html",
  title,
  publishedAt: Temporal.Instant.from("2026-11-27T11:00:00Z"),
  deadline,
});

const row = (n: number, title: string, deadline = "2026-12-07 10:00", znak = ""): lt.ListRow => ({
  url: `${HOST}/zapytania_email,${n},${n.toString(16).padStart(32, "0")}.html`,
  title,
  znak,
  deadline,
});

const table = (...rows: lt.ListRow[]) =>
  '<table class="przetargi"><tbody>' +
  rows
    .map((r) =>
      `<tr><td class="lp">1.</td><td class="przetarg"><a href="${r.url}">${r.title}</a></td>` +
      `<td class="przetarg_znak">${r.znak}</td><td class="data">2026-11-27 12:40</td>` +
      `<td class="data">${r.deadline}</td></tr>`)
    .join("") +
  "</tbody></table>";

class FakeHttp implements Getter {
  readonly asked: string[] = [];
  readonly pages: Record<string, string>;

  constructor(pages: Record<string, string>) {
    this.pages = pages;
  }

  async get(url: string, params?: Params) {
    const key = url + (params ? "?" + Object.entries(params).map(([k, v]) => `${k}=${v}`).join("&") : "");
    this.asked.push(key);
    return new Answer(200, key, {}, this.pages[key]);
  }
}

test("a wider title of another tender on page 1 does not win over the search", async () => {
  // real ur-edu page 1: "… dostarczeniem drobnego sprzętu laboratoryjnego" has the notice's deadline and every word
  // of its title; the notice's own row is only found by the search
  const host = "https://ur-edu.logintrade.net";
  const t = tender("Sprzedaż wraz z dostarczeniem sprzętu laboratoryjnego", Temporal.Instant.from("2026-12-10T09:00:00Z"), host);
  const page1 = fs.readFileSync(UR_EDU_PAGE_1, "utf8");
  const wider = match.pick(t, lt.parseList(page1).map(lt.row))!;
  assert.ok(wider.title.includes("drobnego") && !match.score(t.title, wider.title).equal);
  const own = row(247777, "DZP.UR.261.547.2026 Sprzedaż wraz z dostarczeniem sprzętu laboratoryjnego", "2026-12-10 10:00", "DZP.UR.261.547.2026");
  const lst = host + lt.LIST_PATH;
  const http = new FakeHttp({ [lst]: page1, [`${lst}?szukaj=${lt.searchQuery(t.title)}`]: table(own) });
  assert.equal(await lt.resolve(t, "ur-edu.logintrade.net", http), own.url.replace(HOST, host));
  assert.equal(http.asked.length, 2);
});

test("the search query skips the first word, quotes and abbreviations", () => {
  assert.equal(lt.searchQuery("Dostawa aktualizacji oprogram. oraz „przedłużenie” gwarancji sys. MLS"), "aktualizacji oraz przedłużenie gwarancji");
});

test("no search for a degenerate query", async () => {
  const lst = HOST + lt.LIST_PATH;
  const http = new FakeHttp({ [lst]: table(row(1, "Dostawa mebli")) });
  await assert.rejects(lt.resolve(tender("Dost. szt.: 5 (kpl.)"), "buyer.logintrade.net", http),
    (e) => e instanceof Unsupported && e.reason === "not_found");
  assert.deepEqual(http.asked, [lst]);
});

const HEAD = '<div class="content-block content-block-header"><h2 class="mt-0">Dostawa mebli</h2>' +
  '<h4 class="label">Termin składania</h4><div class="value">2026-12-07 10:00</div></div>';
const entry = (name: string, href: string) =>
  `<div class="attachment"><span class="attachment-name">${name}</span>` +
  `<span class="attachment-actions"><a href="${href}" class="btn-action">x</a></span></div>`;
const OK = "DocumentService,getAttachmentUnlogged,abc.html";
const PAGE = HOST + "/zapytania_email,1,x.html";

for (const [i, html] of [
  HEAD + '<div id="attachmentList">' + entry("SWZ.pdf", "DocumentService,getAttachment,abc.html") + "</div>",
  HEAD + '<div data-sprawdz-dostep="sprawdzDostep"><div id="attachmentList">' + entry("SWZ.pdf", OK) + "</div></div>",
].entries()) {
  test(`the platform's login wall is login (${i})`, () => {
    const d = lt.parseDetail(html, PAGE);
    assert.throws(() => d.found(PAGE), (e) => e instanceof Unsupported && e.reason === "login");
  });
}

const notAUnsupported = (e: unknown) => e instanceof Error && !(e instanceof Unsupported);

for (const [i, html] of [
  "<p>Zaloguj się</p>", // no tender skeleton at the tender's URL
  HEAD, // header but no attachment list
  HEAD + '<div id="attachmentList">' + entry("", OK) + "</div>", // entry without a name
  HEAD + '<div id="attachmentList"><div class="attachment"><span class="attachment-name">SWZ.pdf</span></div></div>',
].entries()) {
  test(`a layout change on the tender page is an error (${i})`, () => {
    assert.throws(() => lt.parseDetail(html, PAGE), notAUnsupported);
  });
}

for (const [i, html] of [
  "<p>Postępowania</p>", // no list table
  '<table class="przetargi"><tr><td class="przetarg"><a href="/inne,1.html">Dostawa</a></td></tr></table>',
].entries()) {
  test(`a layout change on the list is an error (${i})`, () => {
    assert.throws(() => lt.parseList(html), notAUnsupported);
  });
}

test("an empty list is no rows", () => {
  const empty = '<table class="przetargi"><tr><td class="lp first last" colspan="6">Brak aktualnych przetargów.</td></tr></table>';
  assert.deepEqual(lt.parseList(empty), []);
});
