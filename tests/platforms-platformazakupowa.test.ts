// platformazakupowa.pl: the search prefix, which statuses and pages of a buyer's search are read, the identity check
// on the transaction page with its fallback to the search, and markup that lacks its skeleton (the title + deadline
// rule itself is platforms.test.ts `pick`).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Unsupported, type Getter, type Params, type Tender } from "../src/platforms/index.ts";
import { Answer } from "../src/platforms/http.ts";
import * as pz from "../src/platforms/platformazakupowa.ts";

const ORIGIN = "https://platformazakupowa.pl";
const NOW = Temporal.Instant.from("2026-12-10T12:00:00Z"); // DUE is in the future unless a test moves the clock

test("the query is a short prefix cut at punctuation", () => {
  for (const [title, q] of [
    ["Modernizacja nawierzchni chodnika w ciągu ulicy Wołodyjowskiego w Ostrołęce", "Modernizacja nawierzchni chodnika w"],
    ["„Dostawa paliw płynnych dla potrzeb Urzędu Miasta i Gminy w Staszowie”", "Dostawa paliw płynnych dla"],
    ["Dowozy szkolne w 2027 roku - dowóz dzieci do Zespołu Szkół", "Dowozy szkolne w 2027"],
    ["Budowa  zbiorników:  etap II", "Budowa zbiorników"],
    ["„”", ""],
  ]) {
    assert.equal(pz.query(title), q, title);
  }
});

type Auction = { id: number; name: string; ends_at: string };

/** A buyer search answering per status (one page of auctions, or a list of pages) and transaction pages by id; the
 * searches it got, in order. */
class Site implements Getter {
  readonly asked: string[] = [];
  readonly pages: Record<number, string>;
  readonly byStatus: Record<string, Auction[] | Auction[][]>;

  constructor(pages: Record<number, string> = {}, byStatus: Record<string, Auction[] | Auction[][]> = {}) {
    this.pages = pages;
    this.byStatus = byStatus;
  }

  async get(url: string, params?: Params) {
    if (url.includes("/transakcja/")) {
      const tid = Number(url.split("/").at(-1));
      return new Answer(tid in this.pages ? 200 : 404, url, {}, this.pages[tid] ?? "");
    }
    const [status, page] = [String(params!.status), Number(params!.page)];
    this.asked.push(page === 1 ? status : `${status}/${page}`);
    const got = this.byStatus[status] ?? [];
    const pages = (got.length && Array.isArray(got[0]) ? got : [got]) as Auction[][]; // a list of auctions is one page
    return new Answer(200, url, { "content-type": "application/json" },
      JSON.stringify({ auctions: pages[page - 1], page: { last: pages.length } }));
  }
}

const TITLE = "Dowozy szkolne w 2027 roku dla Gminy";
const DUE = Temporal.Instant.from("2026-12-14T12:55:00Z"); // 13:55 in Warsaw

const tender = (title = TITLE, deadline = DUE, url = ORIGIN + "/pn/gmina"): Tender => ({
  tenderId: "ocds-148610-x",
  bzpNumber: "2026/BZP 00000001",
  url,
  title,
  publishedAt: Temporal.Instant.from("2026-12-01T08:00:00Z"),
  deadline,
});
const auction = (id: number, ends_at: string, name = TITLE): Auction => ({ id, name, ends_at });
const search = (http: Getter, now = NOW, t = tender()) => pz.search(t, "gmina", http, ORIGIN, now);
const isNotFound = (e: unknown) => e instanceof Unsupported && e.reason === "not_found";
const notAUnsupported = (e: unknown) => e instanceof Error && !(e instanceof Unsupported);

function page(tid: number, due = "2026-12-14 13:55", name = TITLE, published = ["2026-12-01"], buyer = '<a href="/pn/gmina">Gmina</a>') {
  const rows = published
    .map((day, i) =>
      `<tr><td>Plik ${i}.pdf</td><td>pdf</td><td>1</td><td>${day} 09:00:00</td><td>Postępowanie</td>` +
      `<td><a class="proceeding-file-download" href="//platformazakupowa.pl/file/get_new/${tid}${i}.pdf">` +
      "</a></td></tr>")
    .join("");
  const [day, time] = due.split(" ");
  return (
    `<h1><div>Postępowanie <span class="info-box">ID: ${tid}</span> :\n ZP.271.1.2026 ${name}</div></h1>` +
    `<!-- OFFERS SUBMITTING DEADLINE --><li><span class="proceeding-info-date">${day}</span>` +
    `<span class="proceeding-info-time">${time}:00</span></li>${buyer}` +
    `<table id="allAttachmentsTable"><thead><tr><th>Nazwa</th></tr></thead><tbody>${rows}</tbody></table>`
  );
}

// --- search ---

test("the same title is told apart by the deadline, and the search stops at the first status", async () => {
  const http = new Site({}, { active: [auction(3, "2026-12-20 10:00"), auction(2, "2026-12-14 13:55"), auction(1, "2025-12-14 13:55")] });
  assert.equal(await search(http), 2);
  assert.deepEqual(http.asked, ["active"]);
});

test("ended is searched only for a deadline in the past", async () => {
  let http = new Site({}, { ended: [auction(4, "2026-12-14 13:55")] });
  await assert.rejects(search(http), isNotFound);
  assert.deepEqual(http.asked, ["active", "closed", "canceled"]);
  http = new Site({}, { ended: [auction(5, "2026-12-07 10:55"), auction(4, "2026-12-14 13:55")] });
  assert.equal(await search(http, Temporal.Instant.from("2026-12-15T00:00:00Z")), 4);
  assert.deepEqual(http.asked, ["active", "ended"]);
});

test("closed and canceled are searched only when nothing came back", async () => {
  let http = new Site({}, { active: [auction(2, "2026-12-14 13:55", "Zimowe utrzymanie dróg")], canceled: [auction(9, "2026-12-14 13:55")] });
  await assert.rejects(search(http), isNotFound);
  assert.deepEqual(http.asked, ["active"]);
  http = new Site({}, { canceled: [auction(9, "2026-12-14 13:55")] });
  assert.equal(await search(http), 9);
  assert.deepEqual(http.asked, ["active", "closed", "canceled"]);
});

test("every page of a status is read before choosing", async () => {
  let http = new Site({}, { active: [[auction(9, "2026-12-20 10:00")], [auction(8, "2026-12-14 13:55")], [auction(7, "x")]] });
  await assert.rejects(search(http), notAUnsupported); // page 3's malformed ends_at is read too
  http = new Site({}, { active: [[auction(9, "2026-12-20 10:00")], [auction(8, "2026-12-14 13:55")]] });
  assert.equal(await search(http), 8);
  assert.deepEqual(http.asked, ["active", "active/2"]);
});

const JSON_TYPE = { "content-type": "application/json" };
for (const [i, answer] of [
  new Answer(200, "", JSON_TYPE, JSON.stringify({ items: [] })),
  new Answer(200, "", JSON_TYPE, JSON.stringify({ auctions: [{ id: 1, name: TITLE, ends_at: "14.12.2026 13:55" }] })),
  new Answer(200, "", { "content-type": "text/html" }, "<html>Przerwa techniczna</html>"),
].entries()) {
  test(`a search answer without its skeleton is an error, not not_found (${i})`, async () => {
    await assert.rejects(search({ get: async () => answer }), notAUnsupported);
  });
}

// --- the transaction page ---

test("a direct link is taken when the page shows the deadline", async () => {
  const f = await pz.find(tender(TITLE, DUE, ORIGIN + "/transakcja/11"), new Site({ 11: page(11) }), NOW);
  assert.equal(f.pageUrl, ORIGIN + "/transakcja/11");
  assert.deepEqual(f.docs.map((d) => d.url), [ORIGIN + "/file/get_new/110.pdf"]);
});

test("a direct link to another tender falls back to the buyer search", async () => {
  const http = new Site({ 10: page(10, "2025-12-15 13:55"), 11: page(11) }, { active: [auction(11, "2026-12-14 13:55")] });
  assert.ok((await pz.find(tender(TITLE, DUE, ORIGIN + "/transakcja/10"), http, NOW)).pageUrl.endsWith("/transakcja/11"));
  assert.deepEqual(http.asked, ["active"]);
  await assert.rejects(
    pz.find(tender(TITLE, DUE, ORIGIN + "/transakcja/10"), new Site({ 10: page(10, "2025-12-15 13:55", TITLE, ["2026-12-01"], "") }), NOW),
    isNotFound,
  );
});

for (const [what, html] of [
  ["no attachments table", page(11).replace("allAttachmentsTable", "attachments")],
  ["no download links", page(11).replace("proceeding-file-download", "file-download")],
  ["no deadline mark", page(11).replace("OFFERS SUBMITTING DEADLINE", "DEADLINE")],
  ["no ID marker", page(11).replace("ID: 11", "ID:&nbsp;11")],
]) {
  test(`a page without its skeleton is an error, not a final answer: ${what}`, async () => {
    await assert.rejects(pz.find(tender(TITLE, DUE, ORIGIN + "/transakcja/11"), new Site({ 11: html }), NOW), notAUnsupported);
  });
}

test("attachments skip rows without a link and resolve protocol-relative hrefs", () => {
  const html = `<table id="allAttachmentsTable"><thead><tr><th>Nazwa</th></tr></thead><tbody>
      <tr><td><i class="fa fa-file-pdf-o"></i> SWZ.pdf</td><td>pdf</td>
          <td><a class="on-btn proceeding-file-download" href="//platformazakupowa.pl/file/get_new/ab.pdf">x</a></td></tr>
      <tr><td><i class="fa fa-file-o"></i> Wycofany.pdf</td><td>pdf</td><td></td></tr>
      <tr><td>Obcy.pdf</td><td><a class="proceeding-file-download" href="//example.com/f.pdf">x</a></td></tr>
      <tr><td>SWZ kopia.pdf</td><td><a class="proceeding-file-download" href="//platformazakupowa.pl/file/get_new/ab.pdf">
      </a></td></tr></tbody></table>`;
  assert.deepEqual(
    pz.attachments(html, ORIGIN + "/transakcja/1").map((d) => [d.name, d.url]),
    [["SWZ.pdf", ORIGIN + "/file/get_new/ab.pdf"]],
  );
});
