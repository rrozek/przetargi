// Platform adapters (ADR 0002): `normalise`, `adapterFor`, the shared matcher `match.pick` as one table of the hard
// cases the reviews built from real platform rows, and one replay runner over every recorded case in
// tests/fixtures/platforms/<domain>/<case>/ (tests/helpers/platforms.ts). An unrecorded request fails, and so does a
// recorded answer the adapter never asked for. Adding a case adds no code.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import _ from "lodash";
import * as platforms from "../src/platforms/index.ts";
import { Found, Unsupported, type Getter, type Tender } from "../src/platforms/index.ts";
import * as eb2b from "../src/platforms/eb2b.ts";
import * as platformazakupowa from "../src/platforms/platformazakupowa.ts";
import * as match from "../src/platforms/match.ts";
import type { Row } from "../src/platforms/match.ts";
import { allCases, CASES, loadTender, replayHttp } from "./helpers/platforms.ts";

// the platformazakupowa search reads `ended` only for a past deadline: a replay runs at its recording time
const RECORDED = Temporal.Instant.from("2026-12-10T22:00:00Z");

const foundDict = (f: Found) => ({ page_url: f.pageUrl, docs: f.docs.map((d) => ({ name: d.name, url: d.url })) });
const isUnsupported = (reason: string) => (e: unknown) => e instanceof Unsupported && e.reason === reason;
const unrecorded = (url: string) => new RegExp(`unrecorded request ${_.escapeRegExp(url)}`);

for (const dir of allCases()) {
  test(`replay ${path.basename(path.dirname(dir))}/${path.basename(dir)}`, async () => {
    const t = loadTender(dir);
    const expected = JSON.parse(fs.readFileSync(path.join(dir, "expected.json"), "utf8"));
    const adapter = platforms.adapterFor(t.url);
    assert.ok(adapter, t.url);
    const { http, replay } = replayHttp(dir);
    if ("leaves_for" in expected) {
      await assert.rejects(adapter.find(t, http, RECORDED), { message: unrecorded(expected.leaves_for) });
    } else if ("unsupported" in expected) {
      await assert.rejects(adapter.find(t, http, RECORDED), isUnsupported(expected.unsupported));
    } else {
      assert.deepEqual(foundDict(await adapter.find(t, http, RECORDED)), expected);
    }
    assert.deepEqual(replay.left.map((x) => x.url), [], "recorded but never requested");
  });
}

// A direct link whose page shows the tender's deadline but the title of another real tender of the same buyer: the
// page is a copy of the recorded one with only its title edited. The adapter must not take it: it goes to the buyer's
// list (not recorded here, so the replay names the request), or answers not_found when the page links no list.
const UEK = "Przygotowanie i przeprowadzenie szkoleń z tematyki „Emisja głosu” oraz „Wystąpienia publiczne” dla nauczycieli ";
const ZOOTECHNIKA = "dla Instytutu Zootechniki – Państwowego Instytutu Badawczego (wew. nr post. KR-01/1";
const DIRECT: [string, string, string, string, string, string | null][] = [
  ["eb2b", "eb2b.com.pl/deep", "01.html",
    "Świadczenie w roku 2027 usług pogotowia technicznego (awaryjnego) w nieruchomościach zarządzanych przez Bytomskie Mieszkania",
    "Wykonywanie konserwacji, napraw bieżących i głównych w branży dekarsko-blacharskiej w nieruchomościach " +
      "zarządzanych przez Bytomskie Mieszkania w 2027 r.",
    "https://bm-bytom.eb2b.com.pl/auction/auction/list?"],
  ["ezamawiajacy", "ezamawiajacy.pl/deep", "02.html", "Oświetlenie fragmentu DW 905 odcinek Kalina - Olszyna",
    "Modernizacja zapleczy szatniowo-sanitarnych przy kompleksach sportowych w Hadrze i Olszynie",
    "https://gminaherby.ezamawiajacy.pl/pn/HERBY/demand/notice/publicpzp/current/list?"],
  ["logintrade", "logintrade.net/deep", "01.html",
    UEK + "akademickich oraz doktorantów Uniwersytetu Ekonomicznego w Krakowie wraz z walidacją efektów uczenia się " +
      "uczestników w ramach projektu „UEK dla przyszłości – innowacyjność i jakość nauczania” - 2 części.",
    "Dostawa sprzętu komputerowego dla Uniwersytetu Ekonomicznego w Krakowie – 2 części.",
    "https://uek-krakow.logintrade.net/rejestracja/ustawowe.html"],
  ["platformazakupowa", "platformazakupowa.pl/deep", "transakcja.html",
    `2026/BZP 00580205/01 Sukcesywna dostawa podstawowych odczynników chemicznych ${ZOOTECHNIKA}6/26)`,
    `2026/BZP 00580470/01 Sukcesywna dostawa drobnego sprzętu laboratoryjnego podstawowego ${ZOOTECHNIKA}7/26)`,
    null], // the recorded page is trimmed to the parts the adapter reads: no buyer profile link
];

for (const [id, rel, body, title0, other0, leavesFor] of DIRECT) {
  test(`a direct link with another title is not taken: ${id}`, async () => {
    const dir = path.join(CASES, rel);
    const page = fs.readFileSync(path.join(dir, body), "utf8");
    let [title, other] = [title0, other0];
    if (!page.includes(title)) [title, other] = [pyJson(title), pyJson(other)]; // eb2b: inside the embedded JSON
    assert.ok(page.includes(title));
    const { http } = replayHttp(dir, { [body]: Buffer.from(page.replace(title, other)) });
    const t = loadTender(dir);
    const find = platforms.adapterFor(t.url)!.find(t, http, RECORDED);
    if (leavesFor === null) await assert.rejects(find, isUnsupported("not_found"));
    else await assert.rejects(find, { message: unrecorded(leavesFor) });
  });
}

/** A string as Python's json.dumps writes it inside quotes (non-ASCII as \uXXXX), as the eb2b page embeds it. */
function pyJson(s: string): string {
  return JSON.stringify(s).slice(1, -1).replace(/[\u0080-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

const NORMALISE: [string | null, string | null][] = [
  ["https://platformazakupowa.pl/transakcja/1408541", "https://platformazakupowa.pl/transakcja/1408541"],
  ["www.platformazakupowa.pl/pn/medicam", "https://www.platformazakupowa.pl/pn/medicam"],
  ["https:// platformazakupowa.pl/pn/zbilk_szczecin", "https://platformazakupowa.pl/pn/zbilk_szczecin"],
  ["https:/platformazakupowa.pl/pn/um_nowaruda", "https://platformazakupowa.pl/pn/um_nowaruda"],
  ["HTTPS://PLATFORMAZAKUPOWA.PL/PN/KZB-LEGIONOWO", "https://platformazakupowa.pl/pn/kzb-legionowo"],
  ["https://platforma.eb2b.com.pl lub https://xx.eb2b. com.pl", "https://platforma.eb2b.com.pl/"],
  ["https://platforma.eb2b.com.pl lub https://xx.eb2b.com.pl", "https://platforma.eb2b.com.pl/"],
  ["www.amwsinevia.eb2B.com.pl", "https://www.amwsinevia.eb2b.com.pl/"],
  ["www.bip.namyslow.eu; https://namyslow.ezamawiajacy.pl/app/login", "https://namyslow.ezamawiajacy.pl/app/login"],
  ["https://platformazakupowa.pl/pn/nowysacz; https://bip.malopolska.pl/nowysacz,m,288947,ogloszenia-ozamowieniach.",
    "https://platformazakupowa.pl/pn/nowysacz"],
  ["Postępowanie prowadzone jest za pośrednictwem platforazakupowa.pl pod adresem platformazakupowa.pl/pn/wasosz",
    "https://platformazakupowa.pl/pn/wasosz"],
  ["https://um-jaslo.logintrade.net/zapytania_email,246911,21ff3e430f64556af3d0cc9a9cc5d806.html",
    "https://um-jaslo.logintrade.net/zapytania_email,246911,21ff3e430f64556af3d0cc9a9cc5d806.html"],
  ["https://platformazakupowa.pl/pn/miastonowydwor/proceedings, https://bip.miastonowydwor.pl/",
    "https://platformazakupowa.pl/pn/miastonowydwor/proceedings"],
  ["konstancinjeziorna.logintrade.net/rejestracja/ustawowe.html",
    "https://konstancinjeziorna.logintrade.net/rejestracja/ustawowe.html"],
  ["https://ezamowienia.gov.pl/mp-client/search/list/ocds-148610-852ccb85-ccea-426d-aab1-c6fd29b3f68a",
    "https://ezamowienia.gov.pl/mp-client/search/list/ocds-148610-852ccb85-ccea-426d-aab1-c6fd29b3f68a"],
  ["https://bip.example.pl/przetargi", null],
  ["", null],
  [null, null],
];

test("normalise repairs every platform_url shape BZP carries", () => {
  for (const [raw, url] of NORMALISE) assert.equal(platforms.normalise(raw), url, String(raw));
});

test("adapterFor picks by host suffix", () => {
  assert.equal(platforms.adapterFor("https://gddkia.eb2b.com.pl/x")?.DOMAINS, eb2b.DOMAINS);
  assert.equal(platforms.adapterFor("https://eb2b.com.pl.evil.example/x"), null);
  assert.equal(platforms.adapterFor("https://noteb2b.com.pl/x"), null);
  assert.equal(platforms.adapterFor("https://accounts.opennexus.com/x")?.DOMAINS, platformazakupowa.DOMAINS);
});

test("Found needs documents and unique urls", () => {
  assert.throws(() => new Found("https://ezamowienia.gov.pl/x", []), isUnsupported("no_documents"));
  assert.throws(
    () => new Found("p", [{ name: "a", url: "https://x.pl/1" }, { name: "b", url: "https://x.pl/1" }]),
    (e) => e instanceof Error && !(e instanceof Unsupported),
  );
});

test("every adapter has domains, a mode and find", () => {
  assert.equal(new Set(platforms.ADAPTERS.flatMap((a) => a.DOMAINS)).size, platforms.KNOWN_DOMAINS.length);
  for (const a of platforms.ADAPTERS) {
    assert.ok(a.DOMAINS.length > 0 && typeof a.find === "function" && platforms.MODES.includes(a.MODE));
  }
});

test("the replay fails on an unrecorded request and reports an unused answer", async () => {
  // the runner is not vacuous: a request nobody recorded fails, an answer nobody asked for stays in `left`
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "przetargi-replay-"));
  fs.writeFileSync(path.join(dir, "page.html"), "<p>x</p>");
  fs.writeFileSync(path.join(dir, "responses.json"), JSON.stringify([
    { url: "https://a.eb2b.com.pl/robots.txt", status: 404 },
    { url: "https://a.eb2b.com.pl/x", status: 200, body: "page.html" },
    { url: "https://a.eb2b.com.pl/never", status: 200 },
  ]));
  const { http, replay } = replayHttp(dir);
  assert.equal((await http.get("https://a.eb2b.com.pl/x")).text, "<p>x</p>");
  await assert.rejects(http.get("https://a.eb2b.com.pl/other"), { message: /unrecorded/ });
  assert.deepEqual(replay.left.map((x) => x.url), ["https://a.eb2b.com.pl/never"]);
});

// --- match.pick ---------------------------------------------------------------------------------------------------

const row = (key: unknown, title: string, deadline: string): Row => ({ key, title, deadline });
const DPS = "dla Domu Pomocy Społecznej dla Osób Przewlekle Somatycznie Chorych w Myśliborzu na rok 2027";
const SCHOOL = "Zespołu Szkół i Placówek Oświatowych im. kpt. hm. Andrzeja Romockiego „Morro” w Barlinku";
const MOPS = "Sprzątanie pomieszczeń w budynkach należących do Miejskiego Ośrodka Pomocy Społecznej w Bielsku-Białej";
const CUW = [row("238329", `Sukcesywne dostawy produktów żywnościowych do ${DPS.slice(4)}`, "2026-11-16 10:00"),
  row("241861", `Świadczenie usług pralniczych ${DPS}`, "2026-11-16 10:00")]; // cuwmysliborz: one deadline
const BARLINEK = [row("198329", `Zakup i dostawa wyposażenia pracowni mechanicznej ${SCHOOL}`, "2026-01-05 10:00"),
  row("198331", `Zakup i dostawa wyposażenia pracowni hotelarsko-usługowej ${SCHOOL}`, "2026-01-05 10:00"),
  row("198346", `Zakup i dostawa mebli stanowiących wyposażenie pracowni szkolnych ${SCHOOL}`, "2026-01-05 10:00")];
const MOPS_ROWS = [row("150423", MOPS, "2024-12-09 09:30"), // cancelled, re-published 1.5 h later under a wider title
  row("150454", MOPS + " - 3 części", "2024-12-09 09:30")];
const UR_EDU = [row(1, "DZP.UR.261.546.2026 Sprzedaż wraz z dostarczeniem drobnego sprzętu laboratoryjnego", "2026-12-10 10:00"),
  row(2, "DZP.UR.261.547.2026 Sprzedaż wraz z dostarczeniem sprzętu laboratoryjnego", "2026-12-10 10:00")];
const WRZESNIA = "Dowozy szkolne w 2027 roku: dowóz dzieci do szkół na terenie Gminy Września";
const FOOD = "Dostawa artykułów spożywczych – część";
const PCEN = "dla potrzeb Podkarpackiego Zespołu Placówek Wojewódzkich w Rzeszowie w tym projektów: RaP STEAM oraz " +
  "Dziecięca Akademia Rozwoju";
const ROADS = "Zimowe utrzymanie dróg gminnych";

const PICK: [string, string, string | null, Row[], unknown][] = [
  // rule 1: the deadline equals the tender's current one, in Warsaw time, to the minute
  ["equal_title_platform_seconds", "Dostawa paliwa", "2026-12-03 10:00", [row(1, "Dostawa\npaliwa", "2026-12-03 10:00:00")], 1],
  ["deadline_an_hour_off_in_warsaw", "Dostawa paliwa", "2026-12-03 11:00", [row(1, "Dostawa paliwa", "2026-12-03 10:00")], null],
  ["tender_without_deadline", "Dostawa paliwa", null, [row(1, "Dostawa paliwa", "2026-12-03 10:00")], null],
  // a near-identical title with another deadline is another tender: no title-only path (logintrade kind 1, l10)
  ["same_title_other_deadline", "Sprzedaż i dostawa napojów do sklepów stacji paliw", "2026-12-07 10:00",
    [row(1, "Sprzedaż i dostawa napojów do sklepów stacji paliw", "2026-12-07 09:00")], null],
  // a re-run with a later deadline is never taken, and the original at its own deadline still is (pz S2)
  ["rerun_later_deadline_alone", WRZESNIA, "2026-12-07 10:55", [row(1423714, WRZESNIA + " (II postępowanie)", "2026-12-14 13:55")], null],
  ["rerun_and_original", WRZESNIA, "2026-12-07 10:55",
    [row(1423714, WRZESNIA + " (II postępowanie)", "2026-12-14 13:55"), row(1419155, WRZESNIA, "2026-12-07 10:55")], 1419155],
  // rule 2: among the rows with that deadline, the best title passes MIN...
  ["same_deadline_other_title", "Pełnienie nadzoru inwestorskiego nad budową drogi", "2026-12-04 12:00",
    [row(1, "Pełnienie nadzoru inwestorskiego nad projektowaniem i realizacją Robót oraz zarządzanie Kontraktem", "2026-12-04 12:00")], null],
  ["direct_link_wrong_title", "Sukcesywna dostawa testów diagnostycznych", "2026-12-18 09:00",
    [row(1, "Dostawa odczynników chemicznych do laboratorium", "2026-12-18 09:00")], null],
  ["other_branch_similar_title", "Budowa drogi dla pieszych w ciągu DK43 w m. Pątnów", "2026-12-15 10:00",
    [row(1, "Budowa drogi dla pieszych w ciągu DK25 w m. Jaksice", "2026-12-15 10:00")], null],
  ["bread_vs_meat", `Sukcesywna dostawa pieczywa ${PCEN}, zamówienie z podziałem na 3 części`, "2026-12-17 09:00",
    [row(1, `Sukcesywna dostawa mięsa i wyrobów mięsnych ${PCEN}`, "2026-12-17 09:00")], null],
  ["reworded_title", "Budowę budynku usługowego wraz z przyległym skwerem i infrastrukturą na działkach nr 74/5 i nr 74/6 obręb 20 " +
    "miasta Międzyzdroje", "2026-12-22 09:00",
  [row(1, "Budowa budynku usługowego wraz z przyległym placem, niezbędną infrastrukturą techniczną na działkach nr " +
    "74/5 i 74/6, w obrębie 0020 miasta Międzyzdroje", "2026-12-22 09:00")], 1],
  // ...when the BZP title is cut short, abbreviated, drops a clause, or the platform prefixes a case mark
  ["bzp_title_cut_short", "Świadczenie usługi kompleksowej obsługi prawnej w sprawach związanych z zakresem działalności Politechniki " +
    "Krakowskiej", "2026-12-10 10:00",
  [row(1, "Świadczenie usługi kompleksowej obsługi prawnej w sprawach związanych  z zakresem działalności " +
    "Politechniki Krakowskiej, z wyłączeniem kwestii danin publiczno-prawnych", "2026-12-10 10:00")], 1],
  ["abbreviations", "Dostawa aktualizacji oprogram. oraz przedłużenie gwarancji Mobilnego sys. skanującego MLS w ramach projektu " +
    "Transformacja cyfr. adm. publ. szczebla wojew. poprzez zwiększenie cyfr. zas. oraz e-usług", "2026-12-11 09:00",
  [row(1, "Dostawa aktualizacji oprogramowania oraz przedłużenie gwarancji Mobilnego systemu skanującego MLS w " +
    "ramach projektu Transformacja cyfrowa administracji publicznej szczebla wojewódzkiego poprzez " +
    "zwiększenie cyfrowych zasobów oraz e-usług", "2026-12-11 09:00")], 1], // logintrade dbgitr
  ["bzp_drops_a_clause", "Świadczenie usługi cateringowej dla uczestników Dziennego Domu Pomocy dla Osób Starszych w okresie 4.01.2027 r. " +
    "– 31.12.2027 r.", "2026-12-07 10:00", // logintrade mops-pulawy: BZP drops a middle clause
  [row(1, "„Świadczenie usługi cateringowej w formie przygotowania i dostarczania obiadów, podwieczorków i " +
    "artykułów suchych dla uczestników Dziennego Domu Pomocy dla Osób Starszych w okresie 4.01.2027 r. – " +
    "31.12.2027 r.”", "2026-12-07 10:00")], 1],
  // ...and is unambiguous: the only equal title, or ahead of the runner-up by MARGIN
  ["wider_sibling_and_own_row_case_mark", "Sprzedaż wraz z dostarczeniem sprzętu laboratoryjnego", "2026-12-10 10:00", UR_EDU, 2],
  ["cuw_laundry", CUW[1].title, "2026-11-16 10:00", CUW, "241861"], // siblings share a deadline: laundry, not food
  // a reworded title (the buyer's own later BZP title for its furniture, 2026/BZP 00205786, "Zakup i" dropped) is
  // not equal to any row but leads the runner-up by 0.142 >= MARGIN: taken
  ["reworded_ahead_by_margin", `Dostawa mebli stanowiących wyposażenie pracowni szkolnych ${SCHOOL}`, "2026-01-05 10:00", BARLINEK, "198346"],
  // ur-edu's own reworded title (2021/BZP 00006691) is close to both siblings: the "drobnego" row leads by only
  // 0.088 < MARGIN, so neither is taken
  ["reworded_within_margin", "Sprzedaż i dostarczenie drobnego sprzętu laboratoryjnego", "2026-12-10 10:00", UR_EDU, null],
  ["barlinek_mechanical", BARLINEK[0].title, "2026-01-05 10:00", BARLINEK, "198329"], // the hotel sibling is within MARGIN, not equal
  ["close_to_two_siblings", `Zakup i dostawa wyposażenia pracowni ${SCHOOL}`, "2026-01-05 10:00", BARLINEK, null],
  ["mops_equal_beats_wider_rerun", MOPS, "2024-12-09 09:30", MOPS_ROWS, "150423"], // the only equal title beats a wider re-run
  ["mops_cut_title", MOPS.slice(0, -" w Bielsku-Białej".length), "2024-12-09 09:30", MOPS_ROWS, null], // a prefix of both
  ["part_1", `${FOOD} 1`, "2026-12-14 13:55", [row(102, `${FOOD} 2`, "2026-12-14 13:55"), row(101, `${FOOD} 1`, "2026-12-14 13:55")], 101],
  ["parts_without_number", FOOD.slice(0, -" – część".length), "2026-12-14 13:55",
    [row(102, `${FOOD} 2`, "2026-12-14 13:55"), row(101, `${FOOD} 1`, "2026-12-14 13:55")], null],
  ["two_regions", ROADS, "2026-12-14 13:55", [row(201, `${ROADS} – rejon Północ`, "2026-12-14 13:55"),
    row(202, `${ROADS} – rejon Południe`, "2026-12-14 13:55")], null],
  ["two_equal_titles", "Dostawa pieczywa dla szpitala w Kole", "2026-12-07 10:00", // z02: two equal titles tie
    [row(1, "Dostawa pieczywa dla szpitala w Kole", "2026-12-07 10:00"), row(2, "Dostawa pieczywa dla szpitala w Kole", "2026-12-07 10:00")], null],
  // an auction with several stages is one candidate, not a tie with itself
  ["auction_stages_once", "Dostawa paliwa", "2026-12-03 10:00", [row(7, "Dostawa paliwa", "2026-12-03 10:00"),
    row(7, "Dostawa paliwa", "2026-12-03 10:00:00"), row(7, "Dostawa paliwa", "2026-11-30 12:00")], 7],
  // open risk (ADR 0002 §9 risk 2): the tender's own row absent, one wider title with its deadline is taken
  ["own_row_absent_wider_taken", "Sprzedaż wraz z dostarczeniem sprzętu laboratoryjnego", "2026-12-10 10:00", UR_EDU.slice(0, 1), 1],
  // a direct link has one row, so MARGIN cannot help: a sibling numbered differently is never this tender
  ["sibling_road_number", "Remont drogi wojewódzkiej nr 1234N w m. Pątnów", "2026-12-10 10:00",
    [row(1, "Remont drogi wojewódzkiej nr 1235N w m. Pątnów", "2026-12-10 10:00")], null],
  ["sibling_year", "Zimowe utrzymanie dróg gminnych w 2027 r.", "2026-12-10 10:00",
    [row(1, "Zimowe utrzymanie dróg gminnych w 2026 r.", "2026-12-10 10:00")], null],
  // the own row writes the season '26/27', so the number veto hits it; it still ranks as the runner-up, and the
  // sibling ('i gazu', same numbers as BZP) is too close to it to be taken
  ["sibling_stays_runner_up", "Dostawa oleju opałowego w sezonie 2026/2027", "2026-12-10 10:00",
    [row(1, "Dostawa oleju opałowego w sezonie grzewczym 26/27", "2026-12-10 10:00"),
      row(2, "Dostawa oleju opałowego i gazu w sezonie 2026/2027", "2026-12-10 10:00")], null],
];

const tender = (url: string, title: string, deadline: Temporal.Instant | null): Tender => ({
  tenderId: "ocds-148610-x",
  bzpNumber: "2026/BZP 00000001",
  url,
  title,
  publishedAt: Temporal.Instant.from("2026-11-01T00:00:00Z"),
  deadline,
});

for (const [id, title, deadline, rows, key] of PICK) {
  test(`pick: ${id}`, () => {
    const due = deadline === null ? null : match.parseWarsaw(deadline);
    const got = match.pick(tender("https://x.eb2b.com.pl/", title, due), rows);
    assert.equal(got === null ? null : got.key, key);
  });
}

for (const url of ["https://kowr.eb2b.com.pl/", "https://nc.ezamawiajacy.pl/",
  "https://buyer.logintrade.net/rejestracja/ustawowe.html", "https://platformazakupowa.pl/pn/gmina"]) {
  test(`a tender without a deadline is not_found without a request: ${url}`, async () => {
    const none: Getter = {
      get: () => {
        throw new Error("a request for a tender that cannot be matched");
      },
    };
    await assert.rejects(
      platforms.adapterFor(url)!.find(tender(url, "Dostawa paliwa", null), none, RECORDED),
      isUnsupported("not_found"),
    );
  });
}
