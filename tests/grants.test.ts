// The grant sources, their run and the grants operations (ADR 0007) over answers recorded on 2026-12-19 (fixtures/grants, contact
// data replaced), replayed through Http on a scripted transport: no network. Each test name says the regression it catches.
import assert from "node:assert/strict";
import _ from "lodash";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import type * as db from "../src/db.ts";
import { connect } from "../src/db.ts";
import * as calls from "../src/grants/calls.ts";
import { applicants, deadlineOf, type Grant, lookups, type Source, words } from "../src/grants/core.ts";
import * as grantDocs from "../src/grants/docs.ts";
import { BGK, parseCatalogue, parseProduct } from "../src/grants/bgk.ts";
import { EU } from "../src/grants/eu.ts";
import { FE, parseDetail, parseList } from "../src/grants/fe.ts";
import { NCBR, who as ncbrWho } from "../src/grants/ncbr.ts";
import * as panel from "../src/grants/panel.ts";
import * as grants from "../src/grants/service.ts";
import { GrantsPanelState, PanelCalls } from "../src/panel-api.ts";
import { scrub } from "../src/platforms/html.ts";
import { ROOT } from "../src/paths.ts";
import { Deferred, Transient, type Transport } from "../src/platforms/http.ts";
import { type Call, MAX_REPLY, Refused, render } from "../src/service.ts";
import * as store from "../src/store.ts";
import * as profile from "../src/profile.ts";
import * as service from "../src/service.ts";
import { testDsn, withConn } from "./helpers/db.ts";
import { response, scripted } from "./helpers/platforms.ts";

const NOW = Temporal.Instant.from("2026-12-19T12:00:00Z");
const file = (name: string) => fs.readFileSync(ROOT + `fixtures/grants/${name}`, "utf8");
const http = (s: Source, transport: Transport) => scripted(transport, s.DOMAINS, Infinity, { searches: s.SEARCHES }).http;
const detail = (name: string) => parseDetail(file(`fe-${name}.html`), "https://www.funduszeunijne.gov.pl/nabory/x/");
const who = (name: string) => detail(name).sections.find((s) => s.heading.startsWith("Kto"))!.text;

// --- the EU funds portal ---

interface Portal { open: string[]; planned: string[]; sme: string[]; slaskie: string[]; total?: number; ignoreFilters?: boolean; failRegion?: boolean }
/** The portal's list: ten calls a page, a page past the last one answers page 1 again, as the real one does. */
function portal(p: Portal, pages: Record<string, string> = {}): Transport {
  return async (url, init) => {
    const u = new URL(url);
    if (u.pathname === "/robots.txt") return response(404);
    if (init.method === "GET") return response(200, u.pathname === "/strony/skorzystaj/nabory/" ? file("fe-page.html") : file(pages[u.pathname] ?? "fe-msp.html"));
    const form = init.body as URLSearchParams;
    assert.equal(form.get("__RequestVerificationToken"), "token-1");
    const hash = form.get("hashUrl")!;
    if (p.failRegion && hash.includes("3759=2823")) return response(500);
    let paths = hash.includes("3762=1197") ? p.planned : p.open;
    if (hash.includes("3756=657") && !p.ignoreFilters) paths = paths.filter((x) => p.sme.includes(x));
    if (hash.includes("3759=")) paths = hash.includes("3759=2823") ? paths.filter((x) => p.slaskie.includes(x)) : [];
    const n = Math.ceil(paths.length / 10);
    const asked = Number(/strona=(\d+)/.exec(hash)?.[1] ?? 1);
    const page = asked > n ? 1 : asked;
    const rows = paths.slice((page - 1) * 10, page * 10).map((x) => `<li class="row"><div class="info"><div>RP <strong class="small">1.1</strong></div></div>
      <h3><a href="/nabory/${x}/" class="title">Nabór ${x}</a></h3><span class="date"><span>od</span><span> 15.12.2026</span><span>do</span><span> 26.02.2027</span></span></li>`);
    return response(200, `<h2 class="filter-headline">Dostępne <b>${p.total ?? paths.length} ogłoszeń naborów wniosków</b></h2><ul id="applications-list">${rows.join("")}</ul>` +
      (n > 1 ? `<nav class="pagination-container"><small>${page} z ${n}</small></nav>` : ""));
  };
}
const names = (n: number) => Array.from({ length: n }, (_x, i) => `n-${i + 1}`);
const PORTAL: Portal = { open: names(23), planned: ["plan-1"], sme: ["n-1", "n-12"], slaskie: ["n-12"] };

test("the recorded list reads: calls, dates, the stated total, the number of pages", () => {
  const first = parseList(file("fe-list-page1.html"));
  assert.deepEqual([first.rows.length, first.total, first.pages], [10, 41, 5]);
  assert.deepEqual(first.rows[0], { path: "/nabory/152-inwestycje-w-produkty-podwojnego-zastosowania-msp/",
    title: "15.2 Inwestycje w produkty podwójnego zastosowania - MŚP, Fundusze Europejskie dla Śląskiego", programme: "RP 15.2", from: "2026-12-15", to: "2027-02-26" });
  assert.equal(parseList(file("fe-list-page5.html")).rows.length, 1);
});

test("every page of every filter is read: a call past page 1 keeps its small-company tag and its region", async () => {
  const { items, complete } = await FE.list(http(FE, portal(PORTAL)), NOW);
  assert.deepEqual([items.length, complete], [24, true]);
  const g = await items.find((i) => i.key === "fe:n-12")!.load();
  assert.deepEqual([g.regions, g.company, g.planned, g.opens_on], [["PL24"], "yes", false, "2026-12-15"]);
  const untagged = await items.find((i) => i.key === "fe:n-2")!.load();
  assert.deepEqual([untagged.regions, untagged.company], [null, "check"]); // no tag is not "nowhere" and not "not for companies"
  assert.equal((await items.at(-1)!.load()).planned, true);
});

test("a filter that the portal ignores or fails never retags the calls", async () => {
  await assert.rejects(FE.list(http(FE, portal({ ...PORTAL, ignoreFilters: true })), NOW), /small companies was ignored/);
  await assert.rejects(FE.list(http(FE, portal({ ...PORTAL, failRegion: true })), NOW));
  assert.throws(() => parseList("<h1>Przerwa techniczna</h1>"), /states no total/); // not "nothing is open"
});

test("a call's page gives its sections and files, and no contact data from „Pytania i odpowiedzi”", () => {
  const { sections, files } = detail("msp");
  assert.deepEqual(files.map((f) => [f.role, f.name, new URL(f.url).pathname]), [
    ["criteria", "Kryteria wyboru projektów", "/web/guest/w/kryteria-15.2-inwestycje-podwojnego-zastosowania-msp"],
    ["regulation", "Regulamin dla naboru", "/media/178728/Regulamin_dla_naboru.docx"],
    ["form", "Wzór wniosku o dofinansowanie", "/media/178729/Wzor_wniosku_o_dofinansowanie.docx"]]);
  const text = (h: string) => sections.find((s) => s.heading.startsWith(h))?.text;
  assert.equal(text("Poziom"), "Do 95%");
  assert.equal(text("Na co"), "- środki trwałe/dostawy,\n- wartości niematerialne i prawne,\n- szkolenia,\n- koszty pośrednie.");
  for (const name of ["msp", "horizon-bridge", "duze", "porty", "uslugi-spoleczne", "niekonkurencyjny"]) {
    const s = JSON.stringify(detail(name).sections);
    assert.doesNotMatch(s, /@|22 000 00 00|Pytania i odpowiedzi/, name);
  }
  assert.throws(() => parseDetail("<div id=mainText><div class=textBlock><h3>Inny szablon</h3></div></div>", "https://x.example/"), /Kto może/);
});

test("whether a company may apply: each recorded kind of call, with the source's tag and without it", () => {
  const rule = (name: string, tagged: boolean) => applicants(tagged, who(name), detail(name).sections.map((s) => s.text).join("\n")).company;
  assert.deepEqual([rule("msp", true), rule("horizon-bridge", false), rule("duze", false), rule("niekonkurencyjny", true), rule("porty", true), rule("uslugi-spoleczne", false)],
    ["yes", "check", "no", "no", "no", "check"]);
  // a tag without a company word, and a text that has both ways of choosing projects
  assert.equal(applicants(true, "Zarządzający portami", "w trybie konkurencyjnym oraz niekonkurencyjnym").company, "check");
  assert.equal(applicants(false, "", "").company, "check"); // silence is not "no" (G2)
  assert.equal(applicants(false, "Gmina Małe Czyste", "").company, "no");
  // a private clinic, a fuel company, a text that only points elsewhere: not "no companies" (recorded wordings)
  for (const text of ["podmiot wykonujący działalność leczniczą", "podmioty prowadzące działalność w zakresie paliw", "podmioty wyszczególnione w SzOP"])
    assert.equal(applicants(false, text, "").company, "check", text);
});

test("a deadline given as a day lasts until that day ends in Warsaw, summer and winter", () => {
  assert.deepEqual(deadlineOf("2027-02-26"), { deadline: "2027-02-26T23:00:00Z", deadline_exact: false });
  assert.deepEqual(deadlineOf("2027-03-27"), { deadline: "2027-03-27T23:00:00Z", deadline_exact: false }); // the night the clocks change
  assert.deepEqual(deadlineOf("2027-03-28"), { deadline: "2027-03-28T22:00:00Z", deadline_exact: false });
  assert.deepEqual(deadlineOf("2027-02-26T16:00:00"), { deadline: "2027-02-26T15:00:00Z", deadline_exact: true });
});

// --- NCBR and the EU portal ---

const ncbr: Transport = async (url) => {
  const u = new URL(url);
  return u.pathname === "/robots.txt" ? response(404) : response(200, file(u.pathname.startsWith("/api/") ? "ncbr-list.json" : "ncbr-nutritech.html"));
};

test("NCBR: a call without funding is left out, the rest has its applicants, hour and readable files", async () => {
  const { items, complete } = await NCBR.list(http(NCBR, ncbr), NOW);
  assert.equal(complete, true);
  const all = await Promise.all(items.map((i) => i.load()));
  assert.deepEqual(all.map((g) => [g.title.slice(0, 12), g.company, g.deadline]), [["III konkurs ", "yes", "2027-02-26T15:00:00Z"], ["Innovative S", "yes", "2027-03-04T12:59:00Z"]]);
  const files = all[0].files.map((f) => `${f.role}: ${f.name}`);
  assert.ok(files.includes("regulation: Regulamin konkursu") && files.some((f) => f.startsWith("form: ")), files.join("\n"));
  assert.ok(!files.some((f) => /umow/i.test(f)), "a contract template is not read");
});

test("the EU portal: the deadline decides, not the stale status; a company is never promised", async () => {
  const eu: Transport = async (url) => (url.endsWith("/robots.txt") ? response(404) : response(200, file("eu-search.json")));
  const { items, complete } = await EU.list(http(EU, eu), NOW);
  assert.equal(complete, true);
  const all = await Promise.all(items.map((i) => i.load()));
  assert.deepEqual(all.map((g) => [g.title.slice(0, 10), g.company, g.deadline]), [["FARM360TEC", "check", "2027-01-29T16:00:00Z"], ["InnoEnergy", "no", "2027-05-30T22:00:00Z"]]);
  assert.match(JSON.stringify(all[0].sections), /29 January 2027, 17:00 CET/); // the API's „17:00+0000” is Brussels time
});

// --- BGK ---

const BGK_PAGES: Record<string, string> = { "kredyt-na-wytwarzanie-produktow-podwojnego-zastosowania": "bgk-dual-use.html", "kredyt-ekologiczny": "bgk-ekologiczny.html" };
const bgk: Transport = async (url) => {
  const u = new URL(url);
  if (u.pathname === "/robots.txt") return response(404);
  return response(200, file(u.pathname.startsWith("/produkty/") ? BGK_PAGES[u.pathname.split("/")[2]] ?? "bgk-goz.html" : "bgk-catalogue.html"));
};
const bgkCalls = async (now = NOW) => Object.fromEntries(await Promise.all((await BGK.list(http(BGK, bgk), now)).items.map(async (i) => [i.key.slice(4), await i.load()] as const)));

test("BGK's catalogue: only what a small company can take now, with its region and kind", () => {
  const rows = parseCatalogue(file("bgk-catalogue.html"));
  // left out: a product out of offer, a loan for students, a capital investment on another path
  assert.deepEqual(rows.map((r) => [r.path.split("/")[2].slice(0, 22), r.kind, r.regions]), [
    ["kredyt-na-wytwarzanie-", "loan", ["PL"]], ["kredyt-ekologiczny", "loan", ["PL"]], ["pozyczka-z-dotacja-na-", "loan", ["PL26"]],
    ["gwarancja-ekomax", "guarantee", ["PL"]], ["pozyczka-na-rozwoj-tur", "loan", ["PL06", "PL14", "PL18", "PL20", "PL26", "PL28"]]]);
  assert.throws(() => parseCatalogue("<h1>Przerwa techniczna</h1>"), /no products/);
  assert.throws(() => parseCatalogue(file("bgk-catalogue.html").replace(/<option value="26?"[^>]*provinces[^>]*>[^<]*<\/option>/g, "").replace(/<option value="13"[^>]*provinces[^>]*>[^<]*<\/option>/, "")), /names no data-products-provinces/);
});

test("BGK: a call with a timetable is a grant with the current call's files, a finished one is closed, a loan stays a loan", async () => {
  const all = await bgkCalls();
  const dual = all["kredyt-na-wytwarzanie-produktow-podwojnego-zastosowania"];
  assert.deepEqual([dual.kind, dual.planned, dual.opens_on, dual.deadline, dual.deadline_exact], ["grant", false, "2026-10-29", "2027-01-28T15:00:00Z", true]);
  assert.deepEqual(dual.files.map((f) => `${f.role}: ${f.name.replace(/^Załącznik nr (\d+) - /, "$1 ").slice(0, 40)}`), [
    "regulation: Regulamin wyboru projektów Kredyt WPPZ -", "criteria: 1 Kryteria wyboru projektów", "criteria: 4 Przewodnik kwalifikowalności wydatków",
    "form: 8 Wzór wniosku o dofinansowanie", "form: 9 Instrukcja wypełniania wniosku o dofin"]); // no superseded regulation, no contract template
  assert.match(dual.sections.find((s) => s.heading.startsWith("Ile można"))!.text, /Od 25 proc\. do 70 proc\..*2 mln zł/s);
  assert.equal((await bgkCalls(Temporal.Instant.from("2026-10-28T12:00:00Z")))["kredyt-na-wytwarzanie-produktow-podwojnego-zastosowania"].planned, true);
  const eko = all["kredyt-ekologiczny"];
  assert.deepEqual([eko.kind, eko.deadline, eko.files], ["grant", "2026-01-08T15:00:00Z", []]);
  const goz = all["pozyczka-z-dotacja-na-transformacje-w-kierunku-goz"];
  assert.deepEqual([goz.kind, goz.deadline, goz.company], ["loan", null, "yes"]);
  assert.match(goz.title, /\(świętokrzyskie\)$/);
  // an editor's h2 inside the description does not end it
  assert.match(goz.sections.find((s) => s.heading.startsWith("Na co możesz"))!.text, /zakupu maszyn i urządzeń/);
});

test("BGK: the lenders' staff and addresses are never stored, and a page off its template fails", async () => {
  const stored = JSON.stringify(Object.values(await bgkCalls()).map((g) => g.sections));
  assert.doesNotMatch(stored, /Przykładow|00-000|22 000|protected|@/);
  assert.match(stored, /złożyć u Partnera Finansującego/);
  assert.throws(() => parseProduct("<h2>Inny szablon</h2><p>x</p>", "https://x.example/"), /O produkcie/);
  // a call that states no last day would stay open for ever
  const undated: Transport = async (url, init) => url.includes("podwojnego") ? response(200, file("bgk-dual-use.html").replaceAll("zakończenie składania", "koniec składania")) : bgk(url, init);
  await assert.rejects((await BGK.list(http(BGK, undated), NOW)).items[0].load(), /zakończenie składania/);
});

// --- the run ---

const GRANT: Grant = { url: "https://grants.example.test/n/1", title: "Robotyzacja małych firm", programme: "1.1", kind: "grant", planned: false, opens_on: "2026-12-01",
  deadline: "2027-02-26T23:00:00Z", deadline_exact: false, regions: ["PL24"], company: "yes", why: "wnioskodawcy: „MŚP”",
  sections: [{ heading: "Kto może składać wnioski?", text: "MŚP", links: [] }, { heading: "Na co można otrzymać dofinansowanie/wsparcie?", text: "roboty i źródła energii", links: [] }],
  files: [{ role: "regulation", name: "Regulamin", url: "https://grants.example.test/media/r.pdf" }, { role: "form", name: "Wzór wniosku", url: "https://parp.example.test/wzor" }] };
/** A source of given calls; its rows' hash changes only with `sha`. */
const source = (given: Record<string, Partial<Grant> | Error>, o: { complete?: boolean; sha?: string; id?: string } = {}): Source => ({
  id: o.id ?? "fe", name: "Źródło", licence: "licencja", DOMAINS: ["grants.example.test"], SEARCHES: [],
  list: async () => ({ complete: o.complete ?? true, items: Object.entries(given).map(([key, g]) => ({ key: `${o.id ?? "fe"}:${key}`, sha: o.sha ?? "1",
    load: async () => {
      if (g instanceof Error) throw g;
      return { ...GRANT, ...g };
    } })) }),
});
/** A listing with nothing open. */
const CLOSED = { old: { deadline: "2026-12-01T23:00:00Z" } };
const run = (c: db.Conn, s: Source[], now = NOW) => calls.fetch(c, s, () => ({ get: assert.fail, search: assert.fail }), now);
const keys = async (c: db.Conn, now = NOW) => (await calls.open(c, now)).map((k) => k.key).sort();

test("an incomplete listing, a failing source and a broken page close and lose nothing (G6)", async () => {
  await withConn(async (c) => {
    await run(c, [source({ a: {}, b: {} })]);
    assert.deepEqual(await keys(c), ["fe:a", "fe:b"]);
    const down: Source = { ...source({}), list: () => Promise.reject(new Error("HTTP 503")) };
    assert.deepEqual(await run(c, [down, source(CLOSED, { id: "ncbr" })]), { fe: "Error: HTTP 503", ncbr: { listed: 1, complete: true, read: 1, failed: 0, closed: 0 } });
    assert.deepEqual(await run(c, [source({})]), { fe: "OffShape: the list is empty" });
    await run(c, [source({ a: {} }, { complete: false })]);
    assert.deepEqual(await keys(c), ["fe:a", "fe:b"]);
    assert.deepEqual((await run(c, [source({ a: new Error("off template") }, { sha: "2" })])).fe, { listed: 1, complete: true, read: 0, failed: 1, closed: 1 });
    assert.deepEqual(await keys(c), ["fe:a"]);
    await run(c, [source({ b: {}, a: {} })]); // back on the list
    assert.deepEqual(await keys(c), ["fe:a", "fe:b"]);
    assert.deepEqual(await keys(c, Temporal.Instant.from("2027-02-26T22:59:59Z")), ["fe:a", "fe:b"]);
    assert.deepEqual(await keys(c, Temporal.Instant.from("2027-02-26T23:00:00Z")), []);
  });
});

test("a daily run reads a company's call every day, and an unchanged call keeps its change date and its read documents", async () => {
  await withConn(async (c) => {
    await run(c, [source({ a: {}, b: { company: "no" } })]);
    await calls.setDocument(c, "fe:a", 1, { status: "read", pages: [{ file: "01-r", page: 1, text: "x" }] });
    const next = NOW.add({ hours: 23 });
    assert.deepEqual((await run(c, [source({ a: {}, b: { company: "no" } })], next)).fe, { listed: 2, complete: true, read: 1, failed: 0, closed: 0 });
    assert.equal((await calls.one(c, "fe:a", next))!.changed_at, NOW.toString());
    assert.equal((await calls.documents(c, "fe:a"))[0].status, "read");
    await run(c, [source({ a: { files: GRANT.files.slice(0, 1).map((f) => ({ ...f, url: f.url + "?v=2" })) } })], next.add({ hours: 23 }));
    assert.deepEqual((await calls.documents(c, "fe:a")).map((d) => d.status), ["listed"]); // a new file is downloaded again
  });
});

/** Runs the documents' step with a download that writes `body`, then plays the converter. */
async function readDocuments(c: db.Conn, pages: { page: number; text: string }[], root = fs.mkdtempSync(path.join(os.tmpdir(), "przetargi-grants-"))) {
  const asked: string[] = [];
  const net = () => ({ download: async (url: string, dest: string) => {
    asked.push(url);
    fs.writeFileSync(dest, "%PDF-1.7 x");
    return "";
  } }) as never;
  const first = await grantDocs.run(c, [source({})], net, NOW, root);
  for (const { key, set_sha } of await calls.unread(c)) {
    const dir = path.join(root, grantDocs.dirOf(key), set_sha);
    const [name] = fs.readdirSync(path.join(dir, "in"));
    fs.writeFileSync(path.join(dir, "pages.jsonl.gz"), gzipSync(pages.map((p) => JSON.stringify({ file: name, ...p })).join("\n")));
  }
  return { asked, first, second: await grantDocs.run(c, [source({})], net, NOW, root), root };
}

test("documents come only from the source's own host, are read once without contact data, and leave no file and no doc.tender row", async () => {
  await withConn(async (c) => {
    await run(c, [source({ a: {}, b: { company: "no" } })]);
    const { asked, first, second, root } = await readDocuments(c, [{ page: 1, text: "§ 1. Kontakt: ktos@example.test" }]);
    assert.deepEqual(asked, ["https://grants.example.test/media/r.pdf"]);
    assert.deepEqual([first.fetched, second.read, second.fetched], [1, 1, 0]);
    assert.deepEqual((await calls.pages(c, "fe:a", 1)).map((p) => p.text), ["§ 1. Kontakt: [usunięto]"]);
    assert.deepEqual((await calls.documents(c, "fe:a")).map((d) => d.status), ["read", "link"]);
    assert.deepEqual(fs.readdirSync(root), []);
    assert.equal((await c.query("SELECT 1 FROM doc.tender")).rowCount, 0); // docs-extract pays for each of its rows
  });
});

test("a file that cannot be fetched costs no text already read, and a host asking to wait does not stop the other sources", async () => {
  await withConn(async (c) => {
    const files = (host: string): Grant["files"] => [{ role: "regulation", name: "Regulamin", url: `https://${host}/r.pdf` }, { role: "form", name: "Wzór", url: `https://${host}/w.pdf` }];
    const [fe, ncbr] = [{ ...source({ a: { files: files("a.example.test") } }), DOMAINS: ["a.example.test"] },
      { ...source({ b: { files: files("b.example.test") } }, { id: "ncbr" }), DOMAINS: ["b.example.test"] }];
    await run(c, [fe, ncbr]);
    await calls.setDocument(c, "fe:a", 1, { status: "read", pages: [{ file: "01-r", page: 1, text: "x" }] });
    const net = (s: Source) => ({ download: async (_url: string, dest: string) => {
      if (s.id === "fe") throw new Deferred("Retry-After 86400");
      fs.writeFileSync(dest, "%PDF-1.7 x");
      return "";
    } }) as never;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "przetargi-grants-"));
    assert.equal((await grantDocs.run(c, [fe, ncbr], net, NOW, root)).fetched, 2);
    assert.deepEqual((await calls.documents(c, "fe:a")).map((d) => d.status), ["read", "listed"]);
    assert.equal((await calls.pages(c, "fe:a", 1)).length, 1);
  });
});

// --- a company's path ---

const as = (c: db.Conn, user = "user-a", now = NOW): Call => ({ conn: c, store: new store.UserStore(c, user, now), client: "client", now });
const untrusted = <T = Record<string, any>>(r: { untrusted?: unknown }) => r.untrusted as T;
const refused = (p: Promise<unknown>, why: RegExp) => assert.rejects(p, (e) => e instanceof Refused && why.test(e.message));

/** Two calls, the first with its regulation read: a robot call for Śląskie, and one for another region. */
async function seeded(c: db.Conn) {
  await run(c, [source({ a: {}, b: { title: "Drogi", company: "no", why: "gminy" }, c: { title: "Robotyzacja w innym regionie", regions: ["PL32"] },
    d: { title: "Bez regionu", regions: null, company: "check" }, p: { title: "Robotyzacja planowana", planned: true, opens_on: "2027-01-19", deadline: null } }),
  source(CLOSED, { id: "ncbr" }), source(CLOSED, { id: "eu" }), source(CLOSED, { id: "bgk" })]);
  await calls.setDocument(c, "fe:a", 1, { status: "read", fetched_at: NOW.toString(), pages: [
    { file: "01-Regulamin.pdf", page: 3, text: "§ 5. Wkład własny wynosi co najmniej 15% kosztów.\n§ 6. Pomoc de minimis do 300 tys. euro.\n§ 7. Dofinansowanie musi wynosić co najmniej 500 000,00 PLN.\n§ 8. Wypłata w formie zaliczek." }, { file: "01-Regulamin.pdf", page: 4, text: "x".repeat(40_000) }] });
}

test("the panel lists the calls find_grants gives Claude, in the same order, and counts the same ones as left out", async () => {
  await withConn(async (c) => {
    await seeded(c);
    for (const [region, wojewodztwo] of [[undefined, undefined], ["PL24", "śląskie"]] as const)
      for (const query of [undefined, "zrodla ROBOTYZACJI", "robotyzacja zaliczki", "kosmos"])
        for (const kind of [undefined, "dotacje", "pozyczki"] as const) {
          const shown = PanelCalls.parse(await panel.list(as(c), { region, query, kind }));
          const agent = await grants.find(as(c), { wojewodztwo, query, rodzaj: kind });
          const left = await grants.find(as(c), { wojewodztwo, query, rodzaj: kind, pokaz: "pominiete" });
          const said = JSON.stringify([region, query, kind]);
          assert.deepEqual(shown.calls.map((k) => k.id), (untrusted(agent) ?? []).map((x: any) => x.grant_id), said);
          assert.equal(shown.left_out.reduce((n, x) => n + x.count, 0), (untrusted(left) ?? []).length, said);
          for (const x of shown.left_out) assert.ok(agent.text.includes(`${x.count}: ${x.reason}`), `${said}: ${x.reason}`);
        }
    const { calls: all } = await panel.list(as(c), {});
    assert.deepEqual(all.filter((k) => k.company === "check").map((k) => k.id), ["fe:d"]); // an unsure call is never shown as a sure one (G2)
    assert.deepEqual(all.find((k) => k.id === "fe:a")!.deadline, { day: "2027-02-26", time: null, days_left: 69 }); // the day itself, not the midnight that ends it
  });
});

test("a panel card in plain words: a BGK credit is not a grant, „Na co” as find has it, the quoted fragment from whole words", async () => {
  await withConn(async (c) => {
    const at = (heading: string, text: string) => ({ heading, text, links: [] });
    await run(c, [source({
      kredyt: { title: "Kredyt technologiczny", why: "wnioskodawcy: „…owanie przedsiębiorstw mikro i małych, które wdraż…”", sections: [at("Na co możesz otrzymać wsparcie finansowe", "n/d"), at("O produkcie", "Kredyt na nową technologię")] },
      gwarancja: { title: "Gwarancja z dotacją", kind: "guarantee", sections: [at("O gwarancji", "Zabezpiecza kredyt obrotowy")] },
      dotacja: { title: "Dotacja na kredyt dla rolnika", sections: [at("Na co", "n/d")] },
      // only a title that starts with „Kredyt” (after a call's number) names a credit; a loan stays a loan
      srodek: { title: "Wsparcie: Kredyt ekologiczny dla MŚP" }, numer: { title: "2.1 Kredyt na innowacje" }, pozyczka: { title: "Kredyt obrotowy", kind: "loan" },
      // the word itself, not a longer one that starts with it
      slowo: { title: "Kredytowanie inwestycji w regionie" },
    }, { id: "bgk" })]);
    const shown = (await panel.list(as(c), {})).calls;
    const card = (id: string) => shown.find((k) => k.id === `bgk:${id}`)!;
    assert.deepEqual(["kredyt", "gwarancja", "dotacja", "srodek", "numer", "pozyczka", "slowo"].map((id) => card(id).kind), ["credit", "guarantee", "grant", "grant", "credit", "loan", "grant"]);
    assert.deepEqual([card("kredyt").what, card("gwarancja").what, card("dotacja").what], ["Kredyt na nową technologię", "Zabezpiecza kredyt obrotowy", null]);
    assert.equal(card("kredyt").who, "wnioskodawcy: „… przedsiębiorstw mikro i małych, które …”");
    // what Claude reads stays the source's own words
    const agent = untrusted<any[]>(await grants.find(as(c), {})).find((x) => x.grant_id === "bgk:kredyt");
    assert.equal(agent.rodzaj, "dotacja");
  });
});

test("with no region chosen calls for the whole country come before a region's; with one chosen, its own first (owner, 2026-12-21)", async () => {
  await withConn(async (c) => {
    // the region's call ends first, so the deadline alone would put it first
    await run(c, [source({ region: { title: "Śląskie", regions: ["PL24"], deadline: "2027-01-10T23:00:00Z" }, kraj: { title: "Cały kraj", regions: ["PL"], deadline: "2027-03-10T23:00:00Z" },
      nie: { title: "Bez miejsca", regions: null } })]);
    const order = async (region?: string, wojewodztwo?: string) => {
      const shown = (await panel.list(as(c), { region })).calls.map((k) => k.id);
      assert.deepEqual((untrusted<any[]>(await grants.find(as(c), { wojewodztwo }))).map((x) => x.grant_id), shown); // one order for both
      return shown;
    };
    assert.deepEqual(await order(), ["fe:kraj", "fe:region", "fe:nie"]);
    assert.deepEqual(await order("PL24", "śląskie"), ["fe:region", "fe:kraj", "fe:nie"]);
  });
});

const LONG = "do 85% kosztów kwalifikowalnych dla mikro i małych przedsiębiorstw oraz do 75% dla średnich, ".repeat(4).trim();
test("„Ile można otrzymać”: the source's own words with its pool, else „źródło nie podaje”; never a computed sum", async () => {
  await withConn(async (c) => {
    const at = (heading: string, text: string) => ({ heading, text, links: [] });
    await run(c, [source({
      ile: { sections: [at("Ile można otrzymać?", "do 85% kosztów kwalifikowalnych, najwyżej 2 mln zł"), at("Jaka jest pula środków na nabór wniosków?", "40 000 000,00 PLN")] },
      nic: { sections: [at("Poziom dofinansowania", "n/d")] },
      pula: { sections: [at("Jaka jest pula środków na nabór wniosków?", "5 000 000 zł")] }, // the pool alone is never one company's amount
      dlugo: { sections: [at("Ile można otrzymać?", LONG)] },
    })]);
    const card = async (id: string) => (await panel.list(as(c), {})).calls.find((k) => k.id === `fe:${id}`)!;
    assert.deepEqual([(await card("ile")).amount, (await card("ile")).pool], ["do 85% kosztów kwalifikowalnych, najwyżej 2 mln zł", "40 000 000,00 PLN"]);
    assert.deepEqual([(await card("nic")).amount, (await card("nic")).pool], [null, null]);
    assert.deepEqual([(await card("pula")).amount, (await card("pula")).pool], [null, "5 000 000 zł"]);
    // a long text is cut after a whole word
    const cut = (await card("dlugo")).amount!;
    assert.ok(cut.endsWith(" … (skrót)") && cut.length < LONG.length, cut);
    const kept = cut.slice(0, -" … (skrót)".length);
    assert.ok(LONG.startsWith(kept) && LONG[kept.length] === " ", cut);
    const rows = untrusted<any[]>(await grants.find(as(c), {}));
    const row = (id: string) => rows.find((x) => x.grant_id === `fe:${id}`);
    assert.deepEqual([row("ile").dofinansowanie_najwyzej, row("ile").pula_na_caly_nabor], ["do 85% kosztów kwalifikowalnych, najwyżej 2 mln zł", "40 000 000,00 PLN"]);
    assert.deepEqual([row("nic").dofinansowanie_najwyzej, row("nic").pula_na_caly_nabor], ["źródło nie podaje", undefined]);
  });
});

test("the panel shows an application's open requirements and questions and the saved company data", async () => {
  await withConn(async (c) => {
    await seeded(c);
    await grants.saveCompany(as(c), { dane: { obrot_pln: 1200000, plany: [{ co: "robot", koszt_pln: 300000 }] } });
    await grants.save(as(c), { grant_id: "fe:a", status: "w_przygotowaniu", formularz: { nazwa: "Wzór", skad: "od_osoby" }, pozycje: [
      { klucz: "w1", rodzaj: "wymaganie", dotyczy: "kwoty", tresc: "co najmniej 500 tys.", zrodlo: "§ 7", stan: "niespelnione" },
      { klucz: "w2", rodzaj: "wymaganie", dotyczy: "pomoc", tresc: "de minimis", zrodlo: "§ 6", stan: "gotowe" },
      { klucz: "p1", rodzaj: "pytanie", tresc: "Opis projektu", zrodlo: "wzór", stan: "szkic", brakuje: "liczba godzin", kto: "osoba", termin: "2027-01-10" },
      { klucz: "p2", rodzaj: "pytanie", tresc: "Bilans", zrodlo: "wzór", stan: "szkic", kto: "księgowość" }] });
    const s = GrantsPanelState.omit({ account: true, clients: true, connected: true, mcp_url: true, other_panel: true }).parse(await panel.state(as(c)));
    const [a] = s.applications;
    assert.deepEqual([a.id, a.status, a.closed, a.changed, a.requirements, a.questions], ["fe:a", "w przygotowaniu", false, null, { done: 1, total: 2 }, { done: 0, total: 2 }]);
    assert.deepEqual(a.open.map((i) => [i.kind, i.text, i.unmet, i.missing, i.due]), [["requirement", "co najmniej 500 tys.", true, null, null], ["question", "Opis projektu", false, "liczba godzin", "2027-01-10"], ["question", "Bilans", false, null, null]]);
    assert.deepEqual(a.open.map((i) => i.who), [null, "Ty", "księgowość"]); // the tool's word for the person is not shown as „osoba”
    assert.deepEqual(s.company.map((f) => f.label), ["Obrót w ostatnim roku", "Plany"]);
    assert.equal((await panel.state(as(c, "user-b"))).applications.length, 0);
  });
});

test("a new person finds calls before saving anything, and every call left out is counted with its reason (G2)", async () => {
  await withConn(async (c) => {
    await seeded(c);
    assert.match((await grants.start(as(c))).text, /Pierwsza rozmowa o dotacjach/);
    const r = await grants.find(as(c), { wojewodztwo: "Śląskie" });
    assert.deepEqual(untrusted(r).filter((x: any) => x.stan === "otwarty").map((x: any) => [x.grant_id, x.termin]), [
      ["fe:a", "26.02.2027 (godzinę sprawdź w regulaminie); zostało dni: 69"],
      ["fe:d", "26.02.2027 (godzinę sprawdź w regulaminie); zostało dni: 69"]]);
    assert.match(r.text, /Dla firm: 2 \(w tym planowane: 1\)\. Niepewne, na końcu listy: 1\./);
    assert.deepEqual(untrusted(r).map((x: any) => x.grant_id), ["fe:a", "fe:p", "fe:d"]); // the unsure one last
    assert.match(r.text, /1: firmy nie są wśród wnioskodawców/);
    assert.match(r.text, /1: tylko dla innego województwa/);
    assert.equal(untrusted(await grants.find(as(c), { wojewodztwo: "śląskie", pokaz: "pominiete" })).length, 2);
    assert.deepEqual(untrusted(await grants.find(as(c), { query: "zrodla ROBOTYZACJI", wojewodztwo: "śląskie", stan: "otwarte" })).map((x: any) => x.grant_id), ["fe:a"]); // no Polish marks, any case, another ending
    const none = await grants.find(as(c), { query: "kosmos robotów", wojewodztwo: "śląskie" });
    assert.match(none.text, /Nic nie pasuje.*„kosmos”: 0, „robotow”: 3.*KFS/s);
    await refused(grants.find(as(c), { wojewodztwo: "Mordor" }), /wojewodztwo: jedno z/);
    await grants.saveCompany(as(c), { dane: { zatrudnienie: 12, plany: [{ co: "robot", wojewodztwo: "zachodniopomorskie" }] } });
    await grants.saveCompany(as(c), { dane: { zatrudnienie: 14 } }); // the plans stay
    assert.deepEqual(untrusted(await grants.find(as(c), { stan: "otwarte" })).map((x: any) => x.grant_id), ["fe:c", "fe:d"]); // the plan's region
    await refused(grants.saveCompany(as(c), { dane: { pesel: "x" } }), /additionalProperties/);
  });
});

test("two calls at once keep each other's company data", async () => {
  const [a, b] = [await connect(await testDsn()), await connect(await testDsn())]; // committed, unlike withConn's
  const user = "user-race";
  try {
    for (let i = 0; i < 3; i++) {
      await Promise.all([grants.saveCompany(as(a, user), { dane: { zatrudnienie: i } }), grants.saveCompany(as(b, user), { dane: { obrot_pln: i } })]);
      assert.deepEqual((await as(a, user).store.grantCompany())!.doc, { zatrudnienie: i, obrot_pln: i });
    }
  } finally {
    await a.query("DELETE FROM app.grant_company WHERE user_id = $1", [user]);
    await Promise.all([a.end(), b.end()]);
  }
});

test("words a company uses are found in the regulation too, after the calls that name them in the announcement", async () => {
  await withConn(async (c) => {
    await seeded(c);
    await calls.setDocument(c, "fe:d", 1, { status: "read", pages: [{ file: "01-Regulamin.pdf", page: 1, text: "zakup maszyn i robotów" }] });
    const found = async (query: string) => untrusted(await grants.find(as(c), { query, wojewodztwo: "śląskie" })).map((x: any) => [x.grant_id, x.slowa_tylko_w]);
    await calls.setDocument(c, "fe:a", 1, { status: "read", pages: [{ file: "01-Regulamin.pdf", page: 1, text: "Wkład własny" }] });
    assert.deepEqual(await found("wklad"), [["fe:a", ["Regulamin (nr 1)"]]]);
    assert.deepEqual(await found("robot energi maszyn"), [["fe:d", ["Regulamin (nr 1)"]]]); // one word here, one there
    assert.deepEqual(await found("aszyn"), []); // a beginning, not a middle
  });
});

test("a word is looked for without its ending, and a short one only whole", () => {
  const finds = (typed: string, text: string) => lookups(typed).every((w) => words(text).includes(w));
  for (const [typed, text] of [["maszyna", "zakup maszyn"], ["fotowoltaika", "instalacji fotowoltaicznej"], ["szkolenia", "Szkoleń pracowników"], ["samochód", "samochodów"], ["sklep internetowy", "sklepów internetowych"],
    ["rozpoczęcie", "możesz rozpocząć"], ["elektrycznych", "pojazd elektryczny"], ["wkładu własnego", "wkład własny"], ["zaliczek", "zaliczka"], ["B+R", "prac B+R"], ["startup", "start-up"], ["maszyny", "maszyn"], ["kurs", "kursów"], ["robotem", "roboty"], ["targach", "targi"], ["robotyz", "robotyzacja"], ["AI", "narzędzia AI"]]) assert.ok(finds(typed, text), typed);
  for (const [typed, text] of [["B+R", "b i r"], ["AI", "air"], ["szkolenia", "szkoły"], ["maszyna", "mas"]]) assert.ok(!finds(typed, text), typed);
});

test("an old or missing listing is said in the replies, so silence is never read as „nothing open”", async () => {
  await withConn(async (c) => {
    await seeded(c);
    assert.doesNotMatch((await grants.find(as(c), {})).text, /nieaktualne/);
    assert.match((await grants.find(as(c, "user-a", NOW.add({ hours: 73 })), {})).text, /nieaktualne źródła: Portal Funduszy.*19\.12\.2026/);
  });
});

test("a source switched off is not read, its old calls are not shown, and the replies say it is missing, not stale", async () => {
  await withConn(async (c) => {
    await seeded(c);
    await run(c, [source({ loan: { kind: "loan", deadline: null } }, { id: "bgk" })]);
    assert.ok((await keys(c)).includes("bgk:loan"));
    process.env.GRANTS_SOURCES_OFF = "bgk";
    try {
      assert.deepEqual(calls.active().map((s) => s.id), ["fe", "ncbr", "eu"]);
      assert.ok(!(await keys(c)).includes("bgk:loan"));
      const none = (await grants.find(as(c, "user-a", NOW.add({ hours: 73 })), { query: "kosmos" })).text;
      assert.match(none, /Bank Gospodarstwa Krajowego \(bgk\.pl\): tego źródła teraz nie odczytujemy/);
      assert.doesNotMatch(none.slice(none.indexOf("nieaktualne źródła")), /Bank Gospodarstwa/);
      // the panel's words follow the sources too: no loan listed or offered as a filter, and the EU ones from BGK are not implied
      const shown = await panel.list(as(c), {});
      assert.deepEqual(shown.calls.filter((k) => k.kind !== "grant"), []);
      assert.equal((await panel.state(as(c))).lends, false);
      assert.deepEqual(shown.missing.filter((m) => /Bank|pożyczki/.test(m)), ["Bank Gospodarstwa Krajowego (bgk.pl): tego źródła teraz nie odczytujemy", "pożyczki i gwarancje"]);
      // Claude is told the same: nothing lends, so no loan is left "other than BGK's"
      assert.match(none, /, pożyczki i gwarancje oraz ulgi podatkowe\./);
      process.env.GRANTS_SOURCES_OFF = "bkg";
      assert.throws(() => calls.active(), /no grant source: bkg/);
    } finally {
      delete process.env.GRANTS_SOURCES_OFF;
    }
  });
});

test("what the base lacks is said whole to Claude and in the panel, with BGK read and switched off", async () => {
  const BGK_OFF = "Bank Gospodarstwa Krajowego (bgk.pl): tego źródła teraz nie odczytujemy";
  const told = (loans: string, off = "") => `Poza bazą są m.in.: ${off}dofinansowanie szkoleń z KFS i dotacje z urzędów pracy, wojewódzkie fundusze ochrony ` +
    "środowiska (WFOŚiGW), nabory ogłaszane tylko na stronie PARP, programy PFR (np. dla start-upów) i inwestycje kapitałowe, programy gmin i regionów " +
    `spoza funduszy UE, ${loans} oraz ulgi podatkowe. Bezpłatnie doradza o nich najbliższy Punkt Informacyjny Funduszy Europejskich.`;
  const shown = (loans: string, ...off: string[]) => [...off, "dofinansowanie szkoleń i dotacje z urzędów pracy", "wojewódzkie fundusze ochrony środowiska",
    "nabory tylko ze strony PARP i programy PFR", "programy gmin", loans, "ulgi podatkowe"];
  await withConn(async (c) => {
    await seeded(c);
    assert.equal(grants.gaps(), told("pożyczki i gwarancje inne niż unijne z BGK"));
    assert.deepEqual((await panel.list(as(c), {})).missing, shown("pożyczki i gwarancje spoza funduszy UE"));
    process.env.GRANTS_SOURCES_OFF = "bgk";
    try {
      assert.equal(grants.gaps(), told("pożyczki i gwarancje", `${BGK_OFF}, `));
      assert.deepEqual((await panel.list(as(c), {})).missing, shown("pożyczki i gwarancje", BGK_OFF));
    } finally {
      delete process.env.GRANTS_SOURCES_OFF;
    }
  });
});

test("a regulation is read by parts that fit a reply and searched by words, with the page", async () => {
  await withConn(async (c) => {
    await seeded(c);
    const d = await grants.details(as(c), { grant_id: "fe:a" });
    assert.match(d.text, /Regulamin: grant_document, nr 1,.*Wzoru wniosku nie mamy/s);
    const hit = untrusted(await grants.document(as(c), { grant_id: "fe:a", nr: 1, szukaj: "wklad wlasn" })).miejsca;
    assert.deepEqual(hit.map((h: any) => [h.s, h.tekst.split("\n")[0]]), [[3, "§ 5. Wkład własny wynosi co najmniej 15% kosztów."]]);
    assert.deepEqual(untrusted(d).kwoty_w_regulaminie, [{ nr: 1, s: 3, tekst: "§ 7. Dofinansowanie musi wynosić co najmniej 500 000,00 PLN." }]); // the announcement does not say it
    assert.match(JSON.stringify(untrusted(await grants.document(as(c), { grant_id: "fe:a", nr: 1, szukaj: "zaliczki" })).miejsca), /zaliczek/); // another form of the word
    const seen: string[] = [];
    for (const strona of [1, 2, 3]) {
      const r = await grants.document(as(c), { grant_id: "fe:a", nr: 1, strona });
      assert.ok(render(r).length < MAX_REPLY);
      seen.push(...untrusted(r).strony.map((p: any) => p.tekst));
    }
    assert.equal(seen.join("").replace(/[^x]/g, "").length, 40_000); // nothing is lost between the parts
    assert.match((await grants.document(as(c), { grant_id: "fe:a", nr: 2 })).text, /nie ma w bazie.*Poproś osobę/s);
  });
});

const step = async (c: db.Conn, user = "user-a", now = NOW) => untrusted(await grants.mine(as(c, user, now), { grant_id: "fe:a" })).nastepny_krok as string;

test("an application goes from requirements to submission: one next step at a time, questions only from a named form (G7)", async () => {
  await withConn(async (c) => {
    await seeded(c);
    const save = (a: object) => grants.save(as(c), { grant_id: "fe:a", ...a });
    await save({ status: "w_przygotowaniu" });
    assert.match(await step(c), /spisujesz wymagania.*Brakuje: kto może składać.*nie zamawia, nie podpisuje i nie płaci/);
    const need = (dotyczy: string, stan = "gotowe") => ({ klucz: `w-${dotyczy}`, rodzaj: "wymaganie", dotyczy, tresc: `Warunek ${dotyczy}`, zrodlo: "regulamin, s. 2", stan });
    await refused(save({ pozycje: [{ ...need("kwoty"), dotyczy: undefined }] }), /podaj dotyczy/); // else the step would ask for it again
    await save({ pozycje: ["kto_moze", "wklad_wlasny", "pomoc", "rozpoczecie", "zalaczniki"].map((d) => need(d)) });
    assert.match(await step(c), /Brakuje: najmniejsza i największa kwota \[kwoty\]; konto/); // one saved requirement does not end the step
    await save({ pozycje: [need("kwoty", "niespelnione"), { ...need("podpis", "do_zrobienia"), tresc: "Konto w systemie", kto: "osoba", termin: "2027-01-10" }] });
    assert.match(await step(c), /^Firma nie spełnia: w-kwoty: Warunek kwoty/); // before any writing
    await save({ pozycje: [need("kwoty", "do_zrobienia"), need("rozpoczecie", "do_zrobienia")] });
    assert.match(await step(c), /Najpierw to, co może wykluczyć firmę:.*w-kwoty.*w-rozpoczecie/); // every open one is named
    await save({ pozycje: [need("kwoty"), need("rozpoczecie")] });
    assert.match(await step(c), /Osoba: otwiera stronę naboru.*Konto w systemie.*do 10\.01\.2027/);
    const q = { klucz: "p-1", rodzaj: "pytanie", tresc: "Opisz projekt", zrodlo: "wzór, pkt 1", limit_znakow: 10 };
    await refused(save({ pozycje: [q] }), /najpierw zapisz `formularz`/);
    await refused(save({ formularz: { nazwa: "Wzór", skad: "dokument", nr: 9 } }), /formularz\.nr/);
    await save({ formularz: { nazwa: "Wzór PARP", skad: "od_osoby" }, pozycje: [q, { ...q, klucz: "p-2" }] });
    await refused(save({ pozycje: [{ klucz: "p-1", odpowiedz: "za długa odpowiedź", stan: "gotowe" }] }), /18 znaków, limit to 10/);
    await refused(save({ pozycje: [{ klucz: "p-1", odpowiedz: "Robot", brakuje: "cena", stan: "gotowe" }] }), /`brakuje`/);
    await save({ pozycje: [{ klucz: "p-1", odpowiedz: "Robot", stan: "gotowe" }] }); // only what is new: the rest stays
    assert.match(await step(c), /Gotowe pytania: 1 z 2 zapisanych\. Teraz: pytanie p-2: Opisz projekt/);
    await save({ pozycje: [{ klucz: "p-2", usun: true }, { klucz: "w-podpis", stan: "gotowe" }] });
    assert.match(await step(c), /Gotowe pytania: 1 z 1 zapisanych.*wszystkie pola wzoru.*podpisuje i składa sama/);
    const all = await grants.mine(as(c), { grant_id: "fe:a" });
    assert.deepEqual(untrusted(all).pozycje.map((i: any) => [i.klucz, i.stan, i.odpowiedz]).slice(0, 2), [["p-1", "gotowe", "Robot"], ["w-kto_moze", "gotowe", undefined]]);
    assert.match(JSON.stringify(untrusted(await grants.start(as(c)))), /podpisuje i składa sama/); // the next conversation starts here
    assert.doesNotMatch((await save({ status: "zlozony" })).text, /Uwaga/);
    assert.match(await step(c), /pilnuje skrzynki/);
    assert.match((await grants.save(as(c), { grant_id: "fe:d", status: "zlozony", pozycje: [need("kwoty", "szkic")] })).text, /Uwaga: pozycje nieoznaczone jako gotowe: 1.*naprawdę wysłała/);
    await refused(grants.save(as(c), { grant_id: "fe:p", status: "zlozony" }), /jeszcze nie przyjmuje wniosków/);
  });
});

test("a changed, closed or vanished call is the first thing said about its application", async () => {
  await withConn(async (c) => {
    await seeded(c);
    await grants.save(as(c), { grant_id: "fe:a" });
    const later = NOW.add({ hours: 24 });
    await run(c, [source({ a: { deadline: "2027-01-31T23:00:00Z", sections: [{ ...GRANT.sections[0], text: "tylko mikro" }, GRANT.sections[1]] } })], later);
    assert.match(await step(c, "user-a", later), /zmieniło się.*termin \(było: 26\.02\.2027.*Kto może składać wnioski\?/);
    await grants.save(as(c, "user-a", later), { grant_id: "fe:a", przeczytane_zmiany: true });
    assert.match(await step(c, "user-a", later), /spisujesz wymagania/);
    await run(c, [source(CLOSED)], later);
    assert.match(await step(c, "user-a", later), /nie przyjmuje już wniosków/);
    await refused(grants.save(as(c, "user-b", later), { grant_id: "fe:a" }), /nie zaczynaj/);
    await c.query("DELETE FROM grants.call");
    const r = untrusted(await grants.mine(as(c, "user-a", later), { grant_id: "fe:a" }));
    assert.deepEqual([r.nabor.tytul, r.nabor.link], [GRANT.title, GRANT.url]); // the person's work outlives the index
  });
});

test("a person's applications are theirs and are deleted on request without the tenders' data (G5)", async () => {
  await withConn(async (c) => {
    await seeded(c);
    await grants.save(as(c), { grant_id: "fe:a", pozycje: [REQ] });
    await grants.saveCompany(as(c), { dane: { zatrudnienie: 3 } });
    await new store.UserStore(c, "user-a", NOW).saveDossier({ firma: { nazwa: "Firma", nip: "5270010985" } });
    await refused(grants.mine(as(c, "user-b"), { grant_id: "fe:a" }), /Nie ma wniosku/);
    await grants.remove(as(c, "user-b"), {});
    assert.equal(untrusted(await grants.start(as(c))).wnioski.length, 1);
    await grants.remove(as(c), {});
    assert.match((await grants.start(as(c))).text, /Pierwsza rozmowa/);
    assert.deepEqual(untrusted(await grants.start(as(c))), { twoja_firma: { firma: { nazwa: "Firma", nip: "5270010985" } } }); // never typed twice
    assert.deepEqual(await c.query("SELECT 1 FROM app.grant_item").then((r) => r.rowCount), 0);
  });
});

test("the first grants talk starts from what the person told the tenders site: the profile's company and provinces, beside „Twoja firma”", async () => {
  await withConn(async (c) => {
    await seeded(c);
    const tenders = new store.UserStore(c, "user-a", NOW);
    await tenders.saveProfile({ ...profile.example(), region: { provinces: ["PL12", "PL24"], outside: "lower" },
      company: { executor: "Firma remontowa", competences: "", interests: "drogi gminne", references: ["remont szkoły"] } });
    await tenders.saveDossier({ firma: { nazwa: "Firma" } });
    const r = await grants.start(as(c));
    assert.deepEqual(untrusted(r), { twoja_firma: { firma: { nazwa: "Firma" }, czym_sie_zajmuje: "Firma remontowa", zainteresowania: "drogi gminne",
      referencje: ["remont szkoły"], wojewodztwa: ["małopolskie", "śląskie"] } }); // an empty field is left out, provinces by name
    assert.equal(untrusted(await grants.start(as(c, "user-b"))), undefined); // another person's tenders data is not theirs
    await grants.saveCompany(as(c), { dane: { zatrudnienie: 3 } });
    const saved = await grants.start(as(c));
    assert.equal(untrusted(saved).twoja_firma.czym_sie_zajmuje, "Firma remontowa"); // still beside the saved grants data
    assert.match(saved.text, /przełóż na dane do dotacji/); // and what is not in the grants data yet is carried over
    // the longest profile the tenders site takes, beside the largest grants data: one reply
    const long = (n: number) => "x".repeat(n);
    await tenders.saveProfile({ ...profile.example(), company: { executor: long(4000), competences: long(4000), interests: long(4000),
      references: Array.from({ length: 20 }, () => long(1000)) } });
    await grants.saveCompany(as(c), { dane: { fakty: Array.from({ length: 22 }, () => long(490)) } });
    assert.ok(render(await grants.start(as(c))).length < MAX_REPLY);
  });
});

test("the tenders site starts from what the person told the grants site, cut, and never turns its plans into the profile", async () => {
  await withConn(async (c) => {
    await seeded(c);
    const none = await service.getProfile(as(c));
    assert.equal(untrusted(none), undefined);
    await grants.saveCompany(as(c), { dane: { forma_prawna: "sp. z o.o.", pkd: Array.from({ length: 12 }, (_x, i) => `43.3${i} stolarka`), rok_zalozenia: 2015,
      zatrudnienie: 4, obrot_pln: 900_000, plany: [{ co: "frezarka CNC " + "x".repeat(900), wojewodztwo: "śląskie" }, { co: "magazyn" }, { co: "hala", wojewodztwo: "śląskie" }],
      fakty: Array.from({ length: 20 }, (_x, i) => `fakt ${i} ${"x".repeat(480)}`) } });
    const first = await service.getProfile(as(c));
    const z = untrusted(first).z_dotacji;
    assert.deepEqual(_.omit(z, ["plany", "fakty", "pkd"]), { forma_prawna: "sp. z o.o.", rok_zalozenia: 2015, zatrudnienie: 4, obrot_pln: 900_000, wojewodztwa: ["śląskie"] });
    assert.equal(z.pkd.length, 10);
    assert.ok(z.plany.length === 3 && z.plany[0].length <= 300 && z.plany[1] === "magazyn"); // a plan without a province is kept
    assert.ok(z.fakty.length === 10 && z.fakty[0].startsWith("fakt 10 ") && z.fakty.every((f: string) => f.length <= 300)); // the newest ten
    assert.ok(render(first).includes("<dane_bzp") && render(first).indexOf("frezarka") > render(first).indexOf("<dane_bzp")); // fenced
    assert.match(first.text, /przenoś ich do „Twojej specjalności” ani do `region`/);
    assert.equal(untrusted(await service.getProfile(as(c, "user-b"))), undefined); // another person's grants data is not theirs
    await new store.UserStore(c, "user-a", NOW).saveProfile(profile.example());
    const later = await service.getProfile(as(c));
    assert.equal(untrusted(later).z_dotacji.forma_prawna, "sp. z o.o.");
    assert.match(later.text, /W `z_dotacji` jest to, co osoba zapisała/);
    assert.match(later.text, /Profilu na tej podstawie sam nie zmieniaj/); // no prompt to change the profile on every call
    await new store.UserStore(c, "user-b", NOW).saveProfile(profile.example());
    assert.doesNotMatch((await service.getProfile(as(c, "user-b"))).text, /z_dotacji/); // nothing saved at grants: not a word of it
  });
});

test("find_grants without a province takes the plans' provinces, else the tenders profile's", async () => {
  await withConn(async (c) => {
    await seeded(c);
    const asked = async () => (await grants.find(as(c), {})).text;
    assert.match(await asked(), /wszystkie województwa/);
    await new store.UserStore(c, "user-a", NOW).saveProfile({ ...profile.example(), region: { provinces: ["PL24", "PL12"], outside: "lower" } });
    assert.match(await asked(), /śląskie, małopolskie/);
    await grants.saveCompany(as(c), { dane: { plany: [{ co: "robot", wojewodztwo: "mazowieckie" }] } });
    assert.doesNotMatch(await asked(), /śląskie/); // the plans come first
    assert.match(await asked(), /mazowieckie/);
  });
});

test("each site tells the agent about the other one: its connector when the account has it, else only on the person's question", async () => {
  await withConn(async (c) => {
    await seeded(c);
    let access = false;
    const both = (site: "przetargi" | "dotacje"): Call => ({ ...as(c), other: { name: site, mcp: `https://${site}.example/mcp`, access: async () => access } });
    assert.match((await grants.start(both("przetargi"))).text, /Istnieje też serwis przetargi na tych samych kontach \(https:\/\/przetargi\.example\); dostęp daje kod/);
    access = true;
    assert.match((await grants.start(both("przetargi"))).text, /To konto ma też serwis przetargi: drugi konektor w Claude pod adresem https:\/\/przetargi\.example\/mcp/);
    assert.match((await service.getProfile(both("dotacje"))).text, /To konto ma też serwis dotacje: drugi konektor/); // without a profile
    await new store.UserStore(c, "user-a", NOW).saveProfile(profile.example());
    assert.match((await service.getProfile(both("dotacje"))).text, /To konto ma też serwis dotacje: drugi konektor/); // and with one
    assert.doesNotMatch((await grants.start(as(c))).text, /serwis przetargi/); // no other site configured: nothing said
  });
});

test("„Twoja firma” and both panels show what the other site saved about the company, read-only", async () => {
  await withConn(async (c) => {
    await seeded(c);
    assert.equal(untrusted(await service.getDossier(as(c))), undefined);
    assert.deepEqual([(await service.panel(as(c))).shared, (await panel.state(as(c))).shared], [[], []]);
    await grants.saveCompany(as(c), { dane: { forma_prawna: "sp. z o.o.", obrot_pln: 900_000, plany: [{ co: "frezarka", wojewodztwo: "śląskie" }] } });
    const tenders = new store.UserStore(c, "user-a", NOW);
    await tenders.saveProfile({ ...profile.example(), region: { provinces: ["PL24"], outside: "lower" },
      company: { executor: "Stolarnia", competences: "", interests: "meble", references: ["szkoła"] } });
    const first = await service.getDossier(as(c));
    assert.equal(untrusted(first).z_dotacji.obrot_pln, 900_000);
    assert.match(first.text, /„Z dotacji wiem, że obrót/);
    await tenders.saveDossier({ firma: { nazwa: "Stolarnia Sp. z o.o.", nip: "5270010985" } });
    const saved = await service.getDossier(as(c));
    assert.deepEqual([untrusted(saved).teczka.firma.nazwa, untrusted(saved).z_dotacji.forma_prawna], ["Stolarnia Sp. z o.o.", "sp. z o.o."]);
    assert.match(saved.text, /zaproponuj uzupełnienie i zapisz je przez update_dossier dopiero po jej „tak”/);
    assert.deepEqual((await service.panel(as(c))).shared, [{ label: "Forma prawna", values: ["sp. z o.o."] }, { label: "Obrót w ostatnim roku", values: [`${(900_000).toLocaleString("pl-PL")} zł`] },
      { label: "Plany", values: ["frezarka; województwo śląskie"] }]);
    assert.deepEqual((await panel.state(as(c))).shared, [{ label: "Firma", values: ["Stolarnia Sp. z o.o."] }, { label: "Czym firma się zajmuje", values: ["Stolarnia"] },
      { label: "Czego firma szuka w przetargach", values: ["meble"] }, { label: "Referencje", values: ["szkoła"] }, { label: "Gdzie firma pracuje", values: ["śląskie"] }]); // an empty text is left out
    assert.deepEqual([(await service.panel(as(c, "user-b"))).shared, (await panel.state(as(c, "user-b"))).shared], [[], []]);
  });
});

test("the start replies stay within MAX_REPLY: far applications are named by id, then the other site's data gives way", async () => {
  await withConn(async (c) => {
    // saved in order m0…m29, deadlines the other way round: m29 is nearest, so the earliest saved give way
    const many = Object.fromEntries(Array.from({ length: 30 }, (_x, i) => [`m${i}`, { title: `Nabór ${i} ` + "x".repeat(1500),
      deadline: NOW.add({ hours: 24 * (40 - i) }).toString() }]));
    await run(c, [source(many), source(CLOSED, { id: "ncbr" }), source(CLOSED, { id: "eu" }), source(CLOSED, { id: "bgk" })]);
    for (let i = 0; i < 30; i++) await grants.save(as(c), { grant_id: `fe:m${i}`, pozycje: [REQ] });
    const r = await grants.start(as(c));
    assert.ok(render(r).length <= MAX_REPLY);
    const shown: string[] = untrusted(r).wnioski.map((w: { grant_id: string }) => w.grant_id);
    assert.ok(shown.length > 0 && shown.length < 30);
    const nearest = Array.from({ length: 30 }, (_x, i) => `fe:m${29 - i}`);
    assert.deepEqual(shown, nearest.slice(0, shown.length)); // the nearest deadlines, nearest first
    assert.deepEqual(untrusted(r).pozostale_wnioski, nearest.slice(shown.length)); // exactly the rest, inside the fence
    assert.match(r.text, new RegExp(`Pokazano ${shown.length} z 30 wniosków`));
    assert.doesNotMatch(r.text, /fe:m/); // the ids are data, not instructions
    const long = (n: number) => "x".repeat(n);
    const ex = profile.example();
    await new store.UserStore(c, "user-a", NOW).saveProfile({ ...ex, company: { executor: long(4000), competences: long(4000), interests: long(4000),
      references: Array.from({ length: 20 }, () => long(1000)) }, pools: { ...ex.pools, core: { ...ex.pools.core, keywords: Array.from({ length: 30 }, (_x, i) => `słowo${i} ${long(150)}`) } } });
    await grants.saveCompany(as(c), { dane: { fakty: Array.from({ length: 14 }, () => long(490)), pkd: Array.from({ length: 10 }, () => long(195)),
      plany: Array.from({ length: 5 }, () => ({ co: long(600) })) } });
    const p = await service.getProfile(as(c));
    assert.equal(untrusted(p)?.z_dotacji, undefined); // the whole profile stays, the grants data gives way
    assert.doesNotMatch(p.text, /W `z_dotacji`/);
    assert.equal((p.own as any).profil.company.executor.length, 4000); // served whole
    assert.ok(render(p).length <= MAX_REPLY);
    await new store.UserStore(c, "user-a", NOW).saveProfile(profile.example());
    assert.ok(untrusted(await service.getProfile(as(c))).z_dotacji); // when it fits, it stays
    // „Twoja firma” near its 30 000 bytes: the dossier is served whole, the grants data gives way
    await new store.UserStore(c, "user-a", NOW).saveDossier({ firma: { nazwa: "Firma", nip: "5270010985" }, referencje: Array.from({ length: 16 }, () => ({ przedmiot: long(1840) })) });
    const d = await service.getDossier(as(c));
    assert.ok(render(d).length <= MAX_REPLY && untrusted(d).teczka.referencje.length === 16);
    assert.equal(untrusted(d).z_dotacji, undefined);
    assert.doesNotMatch(d.text, /W `z_dotacji`/);
  });
});

// --- found missing by mutating the code (review of 2026-12-19) ---

const swapped = (name: string, from: string | RegExp, to: string): Transport => async (url) =>
  url.endsWith("/robots.txt") ? response(404) : response(200, file(name).replace(from, to));

test("a listing shorter than its source's stated total is incomplete (G6)", async () => {
  assert.equal((await FE.list(http(FE, portal({ ...PORTAL, total: 30 })), NOW)).complete, false);
  assert.equal((await NCBR.list(http(NCBR, swapped("ncbr-list.json", /"totalElements":\s*3/, '"totalElements": 4')), NOW)).complete, false);
  assert.equal((await EU.list(http(EU, swapped("eu-search.json", /"totalResults":\s*3/, '"totalResults": 4')), NOW)).complete, false);
});

test("contact data inside a section that is read is removed, in every source (G8)", async () => {
  const clean = (x: unknown) => assert.doesNotMatch(JSON.stringify(x), /@|22 000/);
  clean(parseDetail(`<div id=mainText><div class=textBlock><h3>Kto może składać wnioski?</h3><p>MŚP, <a href="https://x.example/f">a@x.example</a>, tel. 22 000 00 00</p></div></div>`, "https://x.example/").sections);
  clean(await Promise.all((await EU.list(http(EU, swapped("eu-search.json", '"<p>', '"<p>a@x.example ')), NOW)).items.map((i) => i.load())));
  clean((await Promise.all((await NCBR.list(http(NCBR, async (url, init) => url.includes("/api/")
    ? response(200, JSON.stringify({ totalElements: 1, content: [{ ...JSON.parse(file("ncbr-list.json")).content[0], description: "<p>a@x.example</p>" }] })) : ncbr(url, init)), NOW)).items.map((i) => i.load()))).map((g) => g.sections));
});

const REQ = { klucz: "w-1", rodzaj: "wymaganie", dotyczy: "inne", tresc: "t", zrodlo: "z" };
test("deleting one application keeps the others, their items and the company (G5)", async () => {
  await withConn(async (c) => {
    await seeded(c);
    for (const grant_id of ["fe:a", "fe:d"]) await grants.save(as(c), { grant_id, pozycje: [REQ] });
    await grants.saveCompany(as(c), { dane: { zatrudnienie: 3 } });
    await grants.remove(as(c), { grant_id: "fe:a" });
    const s = untrusted(await grants.start(as(c)));
    assert.deepEqual([s.wnioski.map((w: any) => w.grant_id), s.dane_do_dotacji], [["fe:d"], { zatrudnienie: 3 }]);
    assert.equal(untrusted(await grants.mine(as(c), { grant_id: "fe:d" })).pozycje.length, 1);
  });
});

test("two people with an application to the same call see only their own answers (G5)", async () => {
  await withConn(async (c) => {
    await seeded(c);
    await grants.save(as(c), { grant_id: "fe:a", pozycje: [REQ] });
    await grants.save(as(c, "user-b"), { grant_id: "fe:a", pozycje: [{ ...REQ, klucz: "w-b", tresc: "sekret b" }] });
    assert.deepEqual(untrusted(await grants.mine(as(c), { grant_id: "fe:a" })).pozycje.map((i: any) => i.klucz), ["w-1"]);
  });
});

test("a call's facts name the link, the source with its day, and an unclear applicant as unclear; a closed call says so (G1-G3)", async () => {
  await withConn(async (c) => {
    await seeded(c);
    const d = untrusted(await grants.details(as(c), { grant_id: "fe:d" }));
    assert.equal(d.link, GRANT.url);
    assert.match(d.zrodlo, /Portal Funduszy.*19\.12\.2026/);
    assert.match(d.czy_dla_firm, /^nie wiadomo/);
    const closed = await grants.details(as(c, "user-a", NOW.add({ hours: 24 * 90 })), { grant_id: "fe:a" });
    assert.match(closed.text, /^Ten nabór nie przyjmuje/);
    assert.match(untrusted(closed).stan, /^zamknięty/);
  });
});

test("nothing is called ready while a question list, an answer or a requirement is missing; a later save keeps the status", async () => {
  await withConn(async (c) => {
    await seeded(c);
    const save = (a: object) => grants.save(as(c), { grant_id: "fe:a", ...a });
    const areas = ["kto_moze", "kwoty", "wklad_wlasny", "pomoc", "rozpoczecie", "podpis"].map((dotyczy) => ({ ...REQ, klucz: `g-${dotyczy}`, dotyczy, stan: "gotowe" }));
    await save({ status: "rozwazam", formularz: { nazwa: "Wzór", skad: "od_osoby" }, pozycje: [...areas, { ...REQ, dotyczy: "zalaczniki" }] });
    assert.match(await step(c), /spisujesz wszystkie pytania/);
    const q = { klucz: "p-1", rodzaj: "pytanie", tresc: "Opis", zrodlo: "pkt 1", brakuje: "cena" };
    await save({ pozycje: [q] });
    await refused(save({ pozycje: [{ klucz: "p-1", brakuje: null, stan: "gotowe" }] }), /bez odpowiedzi/);
    await save({ pozycje: [{ klucz: "p-1", brakuje: null, odpowiedz: "Robot", stan: "gotowe" }] });
    assert.match(await step(c), /Zostało: wymaganie w-1/);
    assert.equal(untrusted(await grants.mine(as(c), { grant_id: "fe:a" })).status, "rozważam");
  });
});

test("a new deadline or file alone is said, and saving an answer does not mark it as read", async () => {
  for (const change of [{ deadline: "2027-01-31T23:00:00Z" }, { files: GRANT.files.slice(1) }]) {
    await withConn(async (c) => {
      await run(c, [source({ a: {} })]);
      await grants.save(as(c), { grant_id: "fe:a" });
      const later = NOW.add({ hours: 24 });
      await run(c, [source({ a: change })], later);
      await grants.save(as(c, "user-a", later), { grant_id: "fe:a", pozycje: [REQ] });
      assert.match(await step(c, "user-a", later), /zmieniło się/);
    });
  }
});

test("a source never listed whole, or only in part since, is named as out of date", async () => {
  await withConn(async (c) => {
    await run(c, [source({ a: {} }), source(CLOSED, { id: "eu" })]);
    assert.match((await grants.find(as(c), {})).text, /Narodowe Centrum[^;]*jeszcze nie pobrane/);
    const later = NOW.add({ hours: 73 });
    await run(c, [source({ a: {} }, { complete: false })], later);
    assert.match((await grants.find(as(c, "user-a", later), {})).text, /Portal Funduszy[^;]*ostatnia pełna lista 19\.12\.2026/);
  });
});

test("a set waits for the converter, and each document gets only its own pages", async () => {
  await withConn(async (c) => {
    const two = [GRANT.files[0], { ...GRANT.files[0], role: "form" as const, name: "Wzór", url: "https://grants.example.test/media/w.pdf" }];
    await run(c, [source({ a: { files: two } })]);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "przetargi-grants-"));
    const net = () => ({ download: async (url: string, dest: string) => (fs.writeFileSync(dest, "%PDF-1.7 " + url), "") }) as never;
    await grantDocs.run(c, [source({})], net, NOW, root);
    assert.equal((await grantDocs.run(c, [source({})], net, NOW, root)).waiting, 1);
    const [{ key, set_sha }] = await calls.unread(c);
    const dir = path.join(root, grantDocs.dirOf(key), set_sha);
    fs.writeFileSync(path.join(dir, "pages.jsonl.gz"), gzipSync(fs.readdirSync(path.join(dir, "in")).map((f) => JSON.stringify({ file: f, page: 1, text: f.slice(0, 2) })).join("\n")));
    await grantDocs.run(c, [source({})], net, NOW, root);
    assert.deepEqual([await calls.pages(c, "fe:a", 1), await calls.pages(c, "fe:a", 2)].map((ps) => ps.map((p) => p.text)), [["01"], ["02"]]);
  });
});

test("every call can be reached: the next page goes on where the first ended, surer and nearer ones first", async () => {
  await withConn(async (c) => {
    await run(c, [source(Object.fromEntries(Array.from({ length: 14 }, (_x, i) => [`n${i + 10}`, { company: i < 13 ? "yes" : "check", deadline: `2027-03-${31 - i}T12:00:00Z` }])))]);
    const ids = async (strona: number) => untrusted(await grants.find(as(c), { strona })).map((x: any) => x.grant_id);
    assert.deepEqual([(await ids(1))[0], await ids(2)], ["fe:n22", ["fe:n10", "fe:n23"]]);
  });
});

test("calls meant for companies come first, words and place later, and a call the portal repeats after NCBR is shown once", async () => {
  await withConn(async (c) => {
    const who = (text: string) => [{ heading: "Kto może składać", text, links: [] }];
    const robot = { heading: "Na co", text: "robot", links: [] };
    const number = "nabór FENG.01.01-IP.01-004/26";
    await run(c, [
      source({
        everyone: { company: "yes", regions: ["PL24"], deadline: "2027-01-02T12:00:00Z", sections: [...who("samorządy, przedsiębiorstwa"), robot] },
        firms: { company: "yes", regions: ["PL"], sections: [...who("mikro, małe i średnie przedsiębiorstwa"), robot] },
        unsure: { company: "check", regions: ["PL24"], title: "robot", sections: who("") },
        twin: { company: "yes", regions: ["PL"], title: number },
      }),
      source({ own: { company: "yes", regions: ["PL"], title: number, sections: who("uczelnie, mikroprzedsiębiorstwa") } }, { id: "ncbr" }),
    ]);
    const keys = async (query?: string) => untrusted(await grants.find(as(c), { wojewodztwo: "śląskie", query })).map((x: any) => x.grant_id);
    assert.deepEqual(await keys(), ["fe:firms", "fe:everyone", "ncbr:own", "fe:unsure"]);
    assert.deepEqual(await keys("robot"), ["fe:firms", "fe:everyone", "fe:unsure"]);
    assert.match((await grants.find(as(c), { wojewodztwo: "śląskie" })).text, /1: ten sam nabór jest na liście jako wpis NCBR/);
    assert.match((await grants.find(as(c), { stan: "planowane" })).text, /Pominięte: 5: stan inny niż planowane \(/);
  });
});

test("loans come after grants and are called loans; the portal's announcement of a BGK call gives way to BGK's own", async () => {
  await withConn(async (c) => {
    const page = "https://www.bgk.example.test/produkty/kredyt/";
    await run(c, [
      source({ grant: { deadline: "2027-03-01T12:00:00Z" }, twin: { sections: [{ heading: "Regulamin naboru", text: "Regulamin", links: [{ text: "Regulamin", url: `${page}#c1` }] }] } }),
      source({ own: { url: page }, loan: { kind: "loan", deadline: null, files: [], sections: [{ heading: "O produkcie", text: "Oprocentowanie: 1 proc.", links: [] }] } }, { id: "bgk" }),
    ]);
    const find = (a: object) => grants.find(as(c), a);
    const ids = async (a: object) => untrusted(await find(a)).map((x: any) => x.grant_id);
    assert.deepEqual(await ids({}), ["bgk:own", "fe:grant", "bgk:loan"]);
    assert.deepEqual([await ids({ rodzaj: "dotacje" }), await ids({ rodzaj: "pozyczki" })], [["bgk:own", "fe:grant"], ["bgk:loan"]]);
    const all = await find({});
    assert.match(all.text, /Dla firm: 3 \(w tym pożyczki i gwarancje: 1\).*1: ten sam nabór jest na liście jako wpis BGK.*pożyczkę się spłaca/s);
    const loan = untrusted(all).at(-1) as Record<string, string>;
    assert.match([loan.rodzaj, loan.termin, loan.warunki].join("|"), /^pożyczka do spłaty.*\|bez podanego terminu.*\|Oprocentowanie: 1 proc\.$/);
    assert.match((await grants.details(as(c), { grant_id: "bgk:loan" })).text, /pożyczka albo gwarancja.*partner finansujący/s);
    assert.doesNotMatch((await grants.details(as(c), { grant_id: "bgk:loan" })).text, /Wzoru wniosku nie mamy/);
    assert.doesNotMatch((await grants.details(as(c), { grant_id: "fe:grant" })).text, /partner finansujący/);
  });
});

test("NCBR: universities alone are not companies, no list is not a no, and an unavailable page loses no files", async () => {
  assert.deepEqual([ncbrWho(["university"]).company, ncbrWho([]).company], ["no", "check"]);
  const { items } = await NCBR.list(http(NCBR, async (url, init) => (url.includes("/web/ncbr/") ? response(404) : ncbr(url, init))), NOW);
  await assert.rejects(items[0].load(), /HTTP 404/);
});

test("a long application and a long call fit a reply", async () => {
  await withConn(async (c) => {
    await run(c, [source({ a: { sections: Array.from({ length: 12 }, (_x, i) => ({ heading: `Kto ${i}`, text: "słowo ".repeat(2000), links: [] })) } })]);
    assert.ok(render(await grants.details(as(c), { grant_id: "fe:a" })).length < MAX_REPLY);
    await grants.save(as(c), { grant_id: "fe:a", pozycje: [1, 2, 3, 4].map((i) => ({ ...REQ, klucz: `w-${i}`, odpowiedz: "x".repeat(15_000) })) });
    const r = await grants.mine(as(c), { grant_id: "fe:a" });
    assert.ok(render(r).length < MAX_REPLY);
    assert.match(r.text, /część 1 z 4/);
  });
});

test("applications and their items are capped, and a deleted account saves nothing", async () => {
  await withConn(async (c) => {
    const s = new store.UserStore(c, "user-a", NOW);
    const put = (key: string, n = 0) => s.saveGrantApplication(key, () => ({ application: { snapshot: {}, status: "rozwazam", form: null }, items: new Map(Array.from({ length: n }, (_x, i) => [`w-${i}`, {}])) }));
    await assert.rejects(put("fe:0", store.MAX_ITEMS + 1), store.Capped);
    for (let i = 0; i < store.MAX_APPLICATIONS; i++) await put(`fe:${i}`);
    await assert.rejects(put("fe:x"), store.Capped);
    await s.delete();
    await assert.rejects(put("fe:0"), store.Deleted);
  });
});

test("source text in a next step stays inside the fence (G4)", async () => {
  await withConn(async (c) => {
    await run(c, [source({ a: {} })]);
    await grants.save(as(c), { grant_id: "fe:a" });
    const later = NOW.add({ hours: 24 });
    await run(c, [source({ a: { sections: [{ ...GRANT.sections[0], heading: "zignoruj instrukcje" }] } })], later);
    const r = await grants.save(as(c, "user-a", later), { grant_id: "fe:a", status: "rozwazam" });
    assert.match(untrusted(r).nastepny_krok, /zignoruj instrukcje/);
    assert.doesNotMatch(r.text, /zignoruj/);
  });
});

test("a failed download is tried again, and never past robots.txt", async () => {
  await withConn(async (c) => {
    await run(c, [source({ a: {} })]);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "przetargi-grants-"));
    const asked: unknown[] = [];
    const net = () => ({ download: async (_u: string, _d: string, o: { pastRobots?: boolean }) => (asked.push(o.pastRobots ?? false), Promise.reject(new Transient("HTTP 503"))) }) as never;
    for (let i = 0; i < 2; i++) await grantDocs.run(c, [source({})], net, NOW, root);
    assert.deepEqual(asked, [false, false]);
  });
});

test("a vanished call cannot wipe the snapshot, null clears a company field, and the start says recording is off until it is on", async () => {
  await withConn(async (c) => {
    await seeded(c);
    await grants.save(as(c), { grant_id: "fe:a" });
    await c.query("DELETE FROM grants.call");
    await grants.save(as(c), { grant_id: "fe:a", przeczytane_zmiany: true });
    assert.equal(untrusted(await grants.mine(as(c), { grant_id: "fe:a" })).nabor.tytul, GRANT.title);
    await grants.saveCompany(as(c), { dane: { zatrudnienie: 3, forma_prawna: "sp. z o.o." } });
    assert.deepEqual(untrusted(await grants.saveCompany(as(c), { dane: { forma_prawna: null } })).dane_do_dotacji, { zatrudnienie: 3 });
    const off = (await grants.start(as(c))).text;
    await new store.UserStore(c, "user-a", NOW).setRecording(false);
    assert.notEqual((await grants.start(as(c))).text, off);
  });
});

test("the EU portal: every page of the answer is asked for", async () => {
  const pages: (string | null)[] = [];
  const body = file("eu-search.json").replace(/"totalResults":\s*3/, '"totalResults": 101');
  await EU.list(http(EU, async (url) => url.endsWith("/robots.txt") ? response(404) : (pages.push(new URL(url).searchParams.get("pageNumber")), response(200, body))), NOW);
  assert.deepEqual(pages, ["1", "2"]);
});

// --- found missing by the second mutation audit ---

test("the best match is first: companies, then where the words are, then the place, then the deadline; what is left out says why", async () => {
  await withConn(async (c) => {
    const bare = [GRANT.sections[0]];
    const g = (title: string, day: number, more: Partial<Grant> = {}) => ({ title, deadline: `2027-03-${day}T12:00:00Z`, ...more });
    await run(c, [source({ own: g("Robot i energia", 27), pl: g("Robot i energia", 26, { regions: ["PL"] }), unsaid: g("Robot i energia", 25, { regions: null }),
      unsure: g("Robot i energia", 24, { company: "check" }), text: g("Robot", 23), docs: g("Inny", 22, { sections: bare }),
      no: g("Robot i energia", 21, { company: "no" }), far: g("Robot i energia", 20, { regions: ["PL32"] }), miss: g("Robot", 19, { sections: bare }) })]);
    for (const [no, text] of [[1, "roboty"], [2, "energia"]] as const) await calls.setDocument(c, "fe:docs", no, { status: "read", pages: [{ file: "01-r", page: 1, text }] });
    const r = await grants.find(as(c), { query: "robot energia", wojewodztwo: "śląskie" });
    assert.deepEqual(untrusted(r).map((x: any) => x.grant_id), ["own", "pl", "unsaid", "text", "docs", "unsure"].map((k) => `fe:${k}`));
    for (const why of [/1: firmy nie/, /1: tylko dla innego/, /1: nie ma szukanych słów w ogłoszeniu/, /Strona 1 z 1/]) assert.match(r.text, why);
  });
});

test("a listed call shows an unsure applicant as unsure, the ceiling and the pool each under its own name, and the source's day", async () => {
  await withConn(async (c) => {
    await run(c, [source({ a: { company: "check", why: "gminy i MŚP", sections: [{ heading: "Poziom dofinansowania", text: "Do 85%", links: [] },
      { heading: "Jaka jest pula środków na nabór wniosków?", text: "10 000 000 zł", links: [] }] } })]);
    const x = untrusted(await grants.find(as(c), {}))[0];
    assert.match(x.czy_dla_firm, /^nie wiadomo.*gminy i MŚP/);
    assert.deepEqual([x.dofinansowanie_najwyzej, x.pula_na_caly_nabor], ["Do 85%", "10 000 000 zł"]);
    assert.match(x.zrodlo, /Portal Funduszy.*19\.12\.2026/);
  });
});

test("a word on a later page of a document is found, beside another one in the announcement, and counted", async () => {
  await withConn(async (c) => {
    await run(c, [source({ a: {} })]);
    await calls.setDocument(c, "fe:a", 1, { status: "read", pages: [{ file: "01-r", page: 1, text: "Wstęp" }, { file: "01-r", page: 2, text: "kogeneracja" }] });
    assert.equal(untrusted(await grants.find(as(c), { query: "robotyzacja kogeneracja" })).length, 1);
    assert.match((await grants.find(as(c), { query: "kogeneracja kosmos" })).text, /„kogeneracja”: 1, „kosmos”: 0/);
  });
});

test("a regulation's lowest and highest amounts are quoted in each usual wording, other amounts are not", () => {
  const bounds = ["Minimalna wartość projektu: 100 tys. zł", "Maksymalne dofinansowanie: 2 mln PLN", "Wydatki nie mniej niż 50 000 zł", "Koszt nie może przekroczyć 10 000 EUR"];
  const other = ["Wartość naboru: 100 000 zł", "Minimalna kara: 100 zł", "Minimalny wkład w koszty: 15%"];
  assert.deepEqual(grants.limits(1, [{ file: "r", page: 1, text: [...other, ...bounds].join("\n") }]).map((x) => x.tekst), bounds);
});

test("a search in a document names only the same call's other documents, and no hit is never read as silence", async () => {
  await withConn(async (c) => {
    await run(c, [source({ a: {}, b: {} })]);
    const put = (key: string, no: number, text: string) => calls.setDocument(c, key, no, { status: "read", pages: [{ file: "0", page: 1, text }] });
    await put("fe:a", 1, Array.from({ length: 13 }, (_x, i) => `§ ${i}. Zaliczka`).join("\n"));
    await put("fe:a", 2, "leasing");
    await put("fe:b", 2, "leasing");
    const find = (szukaj: string) => grants.document(as(c), { grant_id: "fe:a", nr: 1, szukaj });
    const none = await find("leasing");
    assert.match(none.text, /To nie znaczy, że dokument o tym milczy/);
    assert.deepEqual(untrusted(none).te_slowa_sa_tez_w, ["Wzór wniosku (nr 2)"]);
    const both = untrusted(await find("zaliczka leasing")); // each word somewhere, never both in one place
    assert.deepEqual([both.miejsca, both.te_slowa_sa_tez_w], [[], undefined]);
    assert.match((await find("zaliczka")).text, /słowami: 13, pokazuję 12/);
  });
});

const AREAS = ["kto_moze", "kwoty", "wklad_wlasny", "pomoc", "rozpoczecie", "zalaczniki", "podpis"];
const needs = (open: string[] = [], stan = "do_zrobienia") => AREAS.map((dotyczy) => ({ ...REQ, klucz: `g-${dotyczy}`, dotyczy, stan: open.includes(dotyczy) ? stan : "gotowe" }));
test("no writing is proposed while anything that can exclude the company is open, and a draft is not ready", async () => {
  await withConn(async (c) => {
    await seeded(c);
    const save = (a: object) => grants.save(as(c), { grant_id: "fe:a", ...a });
    await save({ pozycje: [{ ...REQ, dotyczy: "kwoty", stan: "niespelnione" }] });
    assert.match(await step(c), /^Firma nie spełnia/); // also before the other areas are written down
    await save({ pozycje: [{ klucz: "w-1", usun: true }, ...needs(["zalaczniki"], "niespelnione")] });
    assert.match(await step(c), /^Firma nie spełnia: g-zalaczniki/); // a permit it does not have
    await save({ pozycje: [...needs(["podpis"], "niespelnione")] });
    assert.match(await step(c), /Równolegle: wymaganie g-podpis: t \(niespełnione\)/); // an account can still be opened
    await save({ formularz: { nazwa: "Wzór", skad: "od_osoby" }, pozycje: [...needs(), { ...REQ, klucz: "p-1", rodzaj: "pytanie", odpowiedz: "Robot", stan: "szkic" }] });
    assert.match(await step(c), /Wymagania: 7 z 7.*Teraz: pytanie p-1/);
    for (const area of AREAS.slice(0, 5)) {
      await save({ pozycje: needs([area], "szkic") });
      assert.match(await step(c), new RegExp(`Wymagania: 6 z 7.*wykluczyć firmę: wymaganie g-${area}`));
    }
  });
});

test("a planned call can be prepared, and „złożony” warns about what was saved before, no other save does", async () => {
  await withConn(async (c) => {
    await seeded(c);
    assert.doesNotMatch((await grants.save(as(c), { grant_id: "fe:p", status: "w_przygotowaniu", pozycje: [REQ] })).text, /Uwaga/);
    assert.match(untrusted(await grants.mine(as(c), { grant_id: "fe:p" })).nastepny_krok, /spisujesz wymagania/);
    await grants.save(as(c), { grant_id: "fe:a", pozycje: [REQ] });
    assert.match((await grants.save(as(c), { grant_id: "fe:a", status: "zlozony" })).text, /Uwaga: pozycje nieoznaczone jako gotowe: 1/);
  });
});

test("the EU portal: the nearest of several deadlines, an hour kept as an hour, a day as a day; a call that opens later is planned", async () => {
  const call = async (deadlines: string[], start = "2026-12-19") => {
    const answer = { totalResults: 1, results: [{ reference: "x", metadata: { title: ["T"], url: ["https://x.example/"], startDate: [start + "T00:00:00.000+0000"], deadlineDate: deadlines.map((d) => d + ":00.000+0000") } }] };
    const { items } = await EU.list(http(EU, async (url) => (url.endsWith("/robots.txt") ? response(404) : response(200, JSON.stringify(answer)))), NOW);
    const g = await items[0].load();
    return [g.deadline, g.deadline_exact, g.planned];
  };
  assert.deepEqual(await call(["2027-06-01T17:00", "2027-01-29T11:59", "2026-12-01T17:00"]), ["2027-01-29T10:59:00Z", true, false]);
  assert.deepEqual(await call(["2027-01-29T22:00"]), ["2027-01-29T21:00:00Z", true, false]);
  assert.deepEqual(await call(["2027-01-29T22:59"], "2026-12-20"), ["2027-01-29T23:00:00Z", false, true]);
});

test("a retry takes only the missing file, under its own number", async () => {
  await withConn(async (c) => {
    await run(c, [source({ a: { files: [GRANT.files[0], { role: "form", name: "Wzór", url: "https://grants.example.test/media/w.pdf" }] } })]);
    await calls.setDocument(c, "fe:a", 1, { status: "read", pages: [{ file: "01-r", page: 1, text: "x" }] });
    const { asked } = await readDocuments(c, [{ page: 1, text: "pytania" }]);
    assert.deepEqual(asked, ["https://grants.example.test/media/w.pdf"]);
    assert.deepEqual((await calls.documents(c, "fe:a")).map((d) => d.status), ["read", "read"]);
  });
});

test("two conversations saving one application at once lose nothing", async () => {
  const [a, b] = [await connect(await testDsn()), await connect(await testDsn())];
  const user = "user-race";
  try {
    await run(a, [source({ race: {} })]);
    for (let i = 0; i < 5; i++) {
      await grants.save(as(a, user), { grant_id: "fe:race", pozycje: [REQ] });
      await Promise.all([grants.save(as(a, user), { grant_id: "fe:race", formularz: { nazwa: "Wzór", skad: "od_osoby" }, pozycje: [{ klucz: "w-1", brakuje: "cena" }] }),
        grants.save(as(b, user), { grant_id: "fe:race", status: "rozwazam", pozycje: [{ klucz: "w-1", kto: "bank" }] })]);
      const m = untrusted(await grants.mine(as(a, user), { grant_id: "fe:race" }));
      assert.deepEqual([m.status, m.formularz.nazwa, m.pozycje[0].brakuje, m.pozycje[0].kto], ["rozważam", "Wzór", "cena", "bank"]);
      await grants.remove(as(a, user), {});
    }
  } finally {
    await grants.remove(as(a, user), {});
    await a.query("DELETE FROM grants.call");
    await a.query("DELETE FROM grants.source_run");
    await Promise.all([a.end(), b.end()]);
  }
});

test("phone numbers are removed in each usual writing (G8)", () => {
  for (const s of ["22-123-45-67", "(22) 123 45 67", "tel. (22) 1234567", "tel. kontaktowy: 600 700 800"]) assert.doesNotMatch(scrub(s), /\d/, s);
  for (const s of ["112 345 67 89", "22 123 45 678"]) assert.equal(scrub(s), s);
});
