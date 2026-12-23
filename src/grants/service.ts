// What a small company does with grants through its own agent (ADR 0007 § 8): find calls, read one and its documents, and prepare the
// application question by question. The server says what the source says, with its link and day (G3); whether the company
// qualifies and what to write is the agent's work, from the text it is given. Nothing is sent anywhere (G7).
import { readFileSync } from "node:fs";
import _ from "lodash";
import { z } from "zod";
import * as cards from "../cards.ts";
import type * as db from "../db.ts";
import type { Page } from "../extract.ts";
import { WEB } from "../paths.ts";
import { WARSAW } from "../platforms/match.ts";
import { type Dossier, PROVINCES } from "../profile.ts";
import { type Call, MAX_ARG, MAX_REPLY, MAX_TEXT, otherSite, RECORDING, Refused, render, type Reply, schemaErrors } from "../service.ts";
import { Capped, type GrantApplication } from "../store.ts";
import * as calls from "./calls.ts";
import { listed, lookups, onlyCompanies, sha, type Source, words } from "./core.ts";

const INTERVIEW = readFileSync(WEB + "dotacje.md", "utf8");
export const PAGE_ROWS = 12; // calls in one find_grants reply
export const PART = 28_000; // characters of document text or of an application in one reply (service.MAX_REPLY with its frame)
const MAX_COMPANY = 12_000; // characters of the saved company data: grants_start serves it whole, beside the applications and the tenders data below
// what grants_start serves of the tenders profile's company (up to 3 × 4000 + 20 × 1000 there), so its reply stays within MAX_REPLY
const SHARED_TEXT = 1_500;
const SHARED_REFERENCES = 8;
const SHARED_REFERENCE = 300;
export const MAX_HITS = 12; // fragments of one search in a document
const STALE = Temporal.Duration.from({ hours: 72 }); // a source not listed whole for this long is named in the replies

/** What the base does not hold, so that "nothing found" is never read as "nothing exists": `panel` in the panel's
 * „Czego tu nie ma” (shorter), `agent` in what the assistant is told (gaps). */
export const notInBase = (): { panel: string; agent: string }[] => {
  const same = (words: string) => ({ panel: words, agent: words });
  return [
    ...calls.SOURCES.filter((s) => !calls.active().includes(s)).map((s) => same(`${s.name}: tego źródła teraz nie odczytujemy`)),
    { panel: "dofinansowanie szkoleń i dotacje z urzędów pracy", agent: "dofinansowanie szkoleń z KFS i dotacje z urzędów pracy" },
    { panel: "wojewódzkie fundusze ochrony środowiska", agent: "wojewódzkie fundusze ochrony środowiska (WFOŚiGW)" },
    { panel: "nabory tylko ze strony PARP i programy PFR", agent: "nabory ogłaszane tylko na stronie PARP, programy PFR (np. dla start-upów) i inwestycje kapitałowe" },
    { panel: "programy gmin", agent: "programy gmin i regionów spoza funduszy UE" },
    calls.lends() ? { panel: "pożyczki i gwarancje spoza funduszy UE", agent: "pożyczki i gwarancje inne niż unijne z BGK" } : same("pożyczki i gwarancje"),
    same("ulgi podatkowe"),
  ];
};
/** notInBase as the replies say it. */
export const gaps = () => {
  const all = notInBase().map((x) => x.agent);
  return `Poza bazą są m.in.: ${all.slice(0, -1).join(", ")} oraz ${all.at(-1)}. Bezpłatnie doradza o nich najbliższy Punkt Informacyjny Funduszy Europejskich.`;
};

// --- what the person saves ---

const str = (max: number, description: string) => z.string().trim().min(1).max(max).meta({ description });
const pln = (description: string) => z.number().min(0).max(1e12).meta({ description });
const REGIONS = Object.values(PROVINCES) as [string, ...string[]];
export const COMPANY = z.strictObject({
  forma_prawna: str(100, "np. jednoosobowa działalność gospodarcza, sp. z o.o.").optional(),
  pkd: z.array(str(200, "kod PKD i czym firma się w nim zajmuje")).max(20).optional(),
  rok_zalozenia: z.int().min(1800).max(2100).optional(),
  zatrudnienie: z.number().min(0).max(1e6).meta({ description: "osoby w przeliczeniu na pełne etaty (RJR), średnio w roku" }).optional(),
  obrot_pln: pln("obrót w ostatnim zamkniętym roku").optional(),
  suma_bilansowa_pln: pln("suma bilansowa w ostatnim zamkniętym roku").optional(),
  powiazania: str(1000, "udziały od 25% w innych firmach albo innych w tej: liczą się do wielkości").optional(),
  pomoc_de_minimis: str(1000, "pomoc de minimis z ostatnich 3 lat: kwoty i daty, albo że jej nie było").optional(),
  plany: z.array(z.strictObject({
    co: str(1000, "co firma chce kupić albo zrobić"),
    po_co: str(1000, "co się dzięki temu zmieni").optional(),
    koszt_pln: pln("szacowany koszt netto").optional(),
    wojewodztwo: z.enum(REGIONS).meta({ description: "gdzie projekt będzie realizowany" }).optional(),
    start: str(100, "kiedy firma chce zacząć").optional(),
    juz_zamowione: z.boolean().meta({ description: "coś już zamówiono, podpisano albo zapłacono" }).optional(),
    wklad_wlasny_pln: pln("ile własnych pieniędzy firma może wyłożyć").optional(),
  })).max(5).optional(),
  fakty: z.array(str(500, "fakt do wniosków, słowami osoby, np. udział eksportu, certyfikat")).max(40).optional(),
});
export type Company = z.infer<typeof COMPANY>;

export const STATUSES = ["rozwazam", "w_przygotowaniu", "zlozony", "przyznany", "odrzucony", "rezygnacja"] as const;
export const SENT: readonly string[] = ["zlozony", "przyznany", "odrzucony", "rezygnacja"]; // nothing left to prepare
export const FORM = z.strictObject({
  nazwa: str(300, "nazwa wzoru wniosku, jak na dokumencie"),
  skad: z.enum(["dokument", "strona", "od_osoby"]).meta({ description: "dokument: z grant_document; strona: adres, pod którym jest; od_osoby: plik albo treść od osoby" }),
  nr: z.int().min(1).meta({ description: "numer dokumentu, gdy skad = dokument" }).optional(),
  link: z.url({ protocol: /^https?$/ }).max(1000).optional(),
  wersja: str(100, "wersja albo data wzoru").optional(),
});
/** What every call asks of a company; all but LATER can exclude it, so they come before any writing. */
const AREAS = { kto_moze: "kto może składać (wielkość, forma prawna, branża, miejsce)", kwoty: "najmniejsza i największa kwota", wklad_wlasny: "wkład własny i skąd pieniądze do czasu zwrotu",
  pomoc: "de minimis i pomoc publiczna", rozpoczecie: "od kiedy wolno zamawiać i płacić", zalaczniki: "załączniki", podpis: "konto w systemie składania i podpis" } as const;
const LATER: readonly string[] = ["zalaczniki", "podpis"]; // can wait while the answers are written
export const ITEM = z.strictObject({
  rodzaj: z.enum(["pytanie", "wymaganie"]).meta({ description: "pytanie: pole formularza; wymaganie: warunek, załącznik albo czynność" }),
  nr: str(40, "numer pola albo punktu w dokumencie").optional(),
  tresc: str(2000, "treść pola albo wymagania, jak w dokumencie"),
  zrodlo: str(300, "gdzie to jest: dokument i strona albo punkt"),
  limit_znakow: z.int().min(1).max(100_000).optional(),
  odpowiedz: z.string().max(20_000).meta({ description: "projekt odpowiedzi albo stan wymagania" }).optional(),
  brakuje: str(1000, "czego brakuje: fakt, liczba, dokument").optional(),
  kto: str(100, "kto to robi, np. osoba, księgowość, bank").optional(),
  termin: z.iso.date().meta({ description: "do kiedy, RRRR-MM-DD" }).optional(),
  dotyczy: z.enum(["inne", ...Object.keys(AREAS)]).meta({ description: "wymagane przy wymaganiu: czego dotyczy" }).optional(),
  stan: z.enum(["do_zrobienia", "szkic", "gotowe", "niespelnione"]).meta({ description: "niespelnione: wymaganie, którego firma nie spełnia" }),
});
/** An item as save_application takes it: only its key is always needed, the rest goes over what is stored. */
export const ITEM_HINT = { ...(_.omit(z.toJSONSchema(ITEM, { io: "input" }), "required", "$schema") as Record<string, unknown>), required: ["klucz"],
  properties: { klucz: { type: "string" }, usun: { type: "boolean" }, ...(z.toJSONSchema(ITEM, { io: "input" }).properties) } };
type Item = z.infer<typeof ITEM>;
type Form = z.infer<typeof FORM>;

/** What a call looked like when the person last read it: it survives the call's removal and shows what changed since. */
export interface Snapshot {
  title: string;
  url: string;
  deadline: string | null;
  deadline_exact: boolean;
  content_sha: string;
  parts: Record<string, string>; // heading or document name → hash of its text or address
}

// --- how a call reads ---

export const warsaw = (iso: string) => Temporal.Instant.from(iso).toZonedDateTimeISO(WARSAW);
const dmy = (d: { day: number; month: number; year: number }) => `${String(d.day).padStart(2, "0")}.${String(d.month).padStart(2, "0")}.${d.year}`;
/** The last day of a deadline in Warsaw, its hour when the source gives one, and the days left; null without a deadline. A day without
 * an hour is stored as the midnight that ends it. */
export function due(k: { deadline: string | null; deadline_exact: boolean }, now: Temporal.Instant): { day: Temporal.PlainDate; time: string | null; left: number } | null {
  if (!k.deadline) return null;
  const at = warsaw(k.deadline);
  const day = (k.deadline_exact ? at : at.subtract({ seconds: 1 })).toPlainDate();
  return { day, time: k.deadline_exact ? at.toPlainTime().toString({ smallestUnit: "minute" }) : null, left: now.toZonedDateTimeISO(WARSAW).toPlainDate().until(day).days };
}

function until(k: { deadline: string | null; deadline_exact: boolean }, now: Temporal.Instant): string {
  const d = due(k, now);
  if (!d) return "źródło nie podaje terminu";
  const { day, time, left } = d;
  const when = time ? `${dmy(day)}, godz. ${time}` : `${dmy(day)} (godzinę sprawdź w regulaminie)`;
  return `${when}; ${left < 0 ? "termin minął" : left === 0 ? "to dziś" : left === 1 ? "został 1 dzień" : `zostało dni: ${left}`}`;
}

export const cut = (s: string, max: number) => (s.length <= max ? s : s.slice(0, max).replace(/\s+\S*$/, "") + " … (skrót)");
export const part = (k: calls.Call, heading: RegExp) => k.sections.find((s) => heading.test(s.heading))?.text;
/** That part's text; undefined also when the source writes „n/d” there. */
export const said = (k: calls.Call, heading: RegExp) => {
  const t = part(k, heading);
  return t === undefined || /^n\/?d\.?$/i.test(t) ? undefined : t;
};
const short = (k: calls.Call, heading: RegExp, max: number) => {
  const t = said(k, heading);
  return t === undefined ? undefined : cut(t.replace(/\s*\n\s*/g, " "), max);
};
export const WHAT = /^Na co|^Opis/i; // what the money is for
export const UP_TO = /^(?:Poziom|Ile można otrzymać)/i; // how much one applicant may get, in the source's words
export const POOL = /pula środków/i; // the money for the whole call
/** Said where the source gives no amount: never computed or guessed (ADR 0008 § 4). */
export const NO_AMOUNT = "źródło nie podaje";
export const TERMS = /^O (?:produkcie|gwarancji)/i; // a loan's or a guarantee's own description
export const regionsOf = (k: calls.Call) =>
  k.regions === null ? "źródło nie podaje" : k.regions.includes("PL") ? "cała Polska" : k.regions.map((r) => PROVINCES[r] ?? r).join(", ");
const COMPANY_SAYS = { yes: "tak, firmy są wśród wnioskodawców", check: "nie wiadomo: sprawdź w źródle", no: "nie" } as const;
const sourceOf = (k: { source: string; fetched_at: string }) => {
  const s = calls.SOURCES.find((x) => x.id === k.source);
  return `${s?.name ?? k.source}, stan na ${dmy(warsaw(k.fetched_at))}; ${s?.licence ?? ""}`;
};

const KIND_SAYS = { grant: "dotacja", loan: "pożyczka do spłaty; część bywa umarzana, tylko gdy mówi o tym opis", guarantee: "gwarancja spłaty kredytu z banku; bywa z dopłatą do kapitału, tylko gdy mówi o niej opis" } as const;

/** The facts of a call, each in the source's words, with the link and the day (G3). */
const facts = (k: calls.Call, now: Temporal.Instant) => ({
  grant_id: k.key,
  tytul: k.title,
  program: k.programme ?? undefined,
  rodzaj: KIND_SAYS[k.kind],
  stan: !k.open ? "zamknięty albo zdjęty ze strony źródła" : k.planned ? "planowany, jeszcze nie przyjmuje wniosków" : "otwarty",
  nabor_od: k.opens_on ? dmy(Temporal.PlainDate.from(k.opens_on)) : undefined,
  termin: k.kind !== "grant" && !k.deadline ? "bez podanego terminu: czy są jeszcze pieniądze, wie instytucja, która jej udziela" : until(k, now),
  gdzie: regionsOf(k),
  czy_dla_firm: `${COMPANY_SAYS[k.company]}; ${k.company_why}`,
  link: k.url,
  zrodlo: sourceOf(k),
});

/** The sources whose list is old (with its instant) or was never read whole (null). */
export async function stale(c: Call): Promise<{ source: Source; listed_at: string | null }[]> {
  const runs = await calls.sourceRuns(c.conn);
  return calls.active().map((source) => ({ source, listed_at: runs.find((r) => r.source === source.id)?.listed_at ?? null }))
    .filter((x) => !x.listed_at || Temporal.Instant.compare(Temporal.Instant.from(x.listed_at).add(STALE), c.now) <= 0);
}

/** Names them to the agent. */
async function staleness(c: Call): Promise<string> {
  const old = (await stale(c)).map((x) => `${x.source.name} (${x.listed_at ? `ostatnia pełna lista ${dmy(warsaw(x.listed_at))}` : "jeszcze nie pobrane"})`);
  return old.length ? ` Uwaga, nieaktualne źródła: ${old.join("; ")}: powiedz o tym osobie.` : "";
}

const bounded = (name: string, v: string | null | undefined, max = MAX_ARG) => {
  if (v && v.length > max) throw new Refused(`${name}: najwyżej ${max} znaków.`);
};

async function callOf(c: Call, id: string): Promise<calls.Call> {
  bounded("grant_id", id, 300);
  const k = await calls.one(c.conn, id, c.now);
  if (!k) throw new Refused("grant_id: nie ma takiego naboru; identyfikatory podaje find_grants.");
  return k;
}

const companyOf = async (c: Call) => (await c.store.grantCompany<Company>())?.doc;

// --- the operations ---

/** Where the person stands: the interview for a new one, else what is saved and the next step of every application. */
export async function start(c: Call): Promise<Reply> {
  const [company, applications, dossier, recording] = [await companyOf(c), await c.store.grantApplications(), (await c.store.dossier<Dossier>())?.doc,
    await c.store.recording()];
  const tail = `${await staleness(c)}\n\n${recording ? RECORDING.on.replace(", a na koniec pracy wyślij session_note", "") : RECORDING.off.replace(" i nie wysyłaj session_note", "")}` +
    (await otherSite(c));
  // what the tenders product already knows („Twoja firma” and the profile's company): the person never says it twice
  const profile = (await c.store.profile())?.doc;
  const known = _.pickBy({
    firma: dossier?.firma,
    finanse: dossier?.finanse,
    czym_sie_zajmuje: profile?.company?.executor && cut(profile.company.executor, SHARED_TEXT),
    kompetencje: profile?.company?.competences && cut(profile.company.competences, SHARED_TEXT),
    zainteresowania: profile?.company?.interests && cut(profile.company.interests, SHARED_TEXT),
    referencje: profile?.company?.references?.slice(0, SHARED_REFERENCES).map((r) => cut(r, SHARED_REFERENCE)),
    wojewodztwa: profile?.region?.provinces?.map((p) => PROVINCES[p]),
  }, (v) => (Array.isArray(v) ? v.length > 0 : Boolean(v)));
  const firma = _.isEmpty(known) ? null : known;
  if (!company && !applications.length) {
    return { text: INTERVIEW + tail, ...(firma ? { untrusted: cards.plain({ twoja_firma: firma }) } : {}) };
  }
  const listed: { order: string; row: { grant_id: string; tytul: unknown; status: unknown; termin: unknown; nastepny_krok: unknown } }[] = [];
  for (const a of applications) {
    const k = await calls.one(c.conn, a.call_key, c.now);
    const s = a.snapshot as Snapshot;
    const d = (k ?? s).deadline;
    // the nearest deadline first, then the ones without a deadline, then the ones past it
    const order = d === null ? "1" : Temporal.Instant.compare(Temporal.Instant.from(d), c.now) < 0 ? `2${d}` : `0${d}`;
    listed.push({ order, row: { grant_id: a.call_key, tytul: s.title, status: plainWords(a.status), termin: until(k ?? s, c.now), nastepny_krok: await nextStep(c, a, k) } });
  }
  const mine = _.sortBy(listed, "order").map((x) => x.row);
  const reply = (shown: typeof mine): Reply => ({
    text: (mine.length
      ? "Wnioski osoby są w `wnioski`, każdy z następnym krokiem, od najbliższego terminu: zacznij od pierwszego i zaproponuj jego krok."
      : "Osoba zapisała dane firmy, nie ma jeszcze wniosku: wywołaj find_grants i pokaż jej najlepsze nabory.") +
      (shown.length < mine.length ? ` Pokazano ${shown.length} z ${mine.length} wniosków (odpowiedź byłaby za długa): pozostałe, z dalszym terminem, są w \`pozostale_wnioski\`; każdy otworzy my_application(grant_id).` : "") +
      " Danych, które już są, nie zbieraj drugi raz." +
      (firma ? " Co z `twoja_firma` (dane z przetargów) nie jest jeszcze w `dane_do_dotacji`, np. PKD albo województwo, przełóż na dane do dotacji i zapisz przez save_company, gdy osoba potwierdzi." : "") + tail,
    untrusted: cards.plain({ dane_do_dotacji: company ?? {}, ...(firma ? { twoja_firma: firma } : {}), wnioski: shown,
      ...(shown.length < mine.length ? { pozostale_wnioski: mine.slice(shown.length).map((m) => m.grant_id) } : {}) }),
  });
  // within MAX_REPLY: the applications with the furthest deadline give way (named by id); the company data is bounded
  let shown = mine;
  while (shown.length > 1 && render(reply(shown)).length > MAX_REPLY) shown = shown.slice(0, -1);
  return reply(shown);
}

/** Saves the given keys over the stored ones; a key with null is removed. */
export async function saveCompany(c: Call, a: { dane: Record<string, unknown> }): Promise<Reply> {
  let saved: Company = {};
  await c.store.saveGrantCompany((old) => {
    const next = _.omitBy({ ...old, ...a.dane }, _.isNull);
    const errors = schemaErrors(COMPANY, next);
    if (errors.length) throw new Refused(`Danych nie zapisano: ${errors.slice(0, 10).join("; ")}.`);
    saved = COMPANY.parse(next);
    const size = JSON.stringify(saved).length;
    if (size > MAX_COMPANY) throw new Refused(`Danych nie zapisano: mają ${size} znaków, najwyżej ${MAX_COMPANY}: skróć opisy i fakty.`);
    return saved;
  });
  return {
    text: "Zapisano. Jeśli osoba nie widziała jeszcze naborów, wywołaj teraz find_grants.",
    untrusted: cards.plain({ dane_do_dotacji: saved }),
  };
}

/** One call as the selection judged it. */
export interface Judged {
  k: calls.Call;
  out: string | null; // why it is left out; null: it is shown
  where: 0 | 1 | 2; // the searched words: 0 in the title (or none asked), 1 in the announcement, 2 some only in the documents
  documents: { name: string; no: number }[]; // where = 2: the documents with a word the announcement does not have
}
export interface Selection {
  fit: Judged[]; // the best first
  out: Judged[];
  left_out: { reason: string; count: number }[]; // `out` counted by reason (G2)
  words: number; // how many words were looked for
  alone: number[]; // of several words, how many calls have each
}

/** Open and planned calls a company may apply to: a call is left out only for a reason the source gives, and what was left out is counted
 * with its reason (G2). The one rule behind `find_grants` and the panel's „Nabory”; `regions` are PL02–PL32, [] = every one. */
export async function select(conn: db.Conn, now: Temporal.Instant, a: { regions: string[]; query?: string | null; stan?: string | null; rodzaj?: string | null }): Promise<Selection> {
  const looked = lookups(a.query ?? "");
  const inDocuments = _.groupBy(looked.length ? await calls.documentsWith(conn, looked) : [], "call_key");
  const textOf = _.memoize((k: calls.Call) => words([k.title, ...k.sections.map((s) => s.text)].join("\n")));
  const has = (k: calls.Call, i: number) => textOf(k).includes(looked[i]) || (inDocuments[k.key] ?? []).some((d) => d.has[i]);
  const wordsIn = (k: calls.Call) => (looked.every((w) => words(k.title).includes(w)) ? 0 : looked.every((w) => textOf(k).includes(w)) ? 1 : 2);
  // how near the place is: its own region, the whole country, not said by the source, another region; with no region
  // chosen the whole country first, then a region's calls (owner, 2026-12-21: open to anyone before open to some)
  const near = (k: calls.Call) => (k.regions === null ? 2 : !a.regions.length ? (k.regions.includes("PL") ? 0 : 1) :
    k.regions.includes("PL") ? 1 : _.intersection(k.regions, a.regions).length ? 0 : 3);
  const all = await calls.open(conn, now);
  // the EU funds portal repeats NCBR's calls by their number; NCBR's own entry has the documents
  const otherState = (k: calls.Call) => Boolean(a.stan) && k.planned !== (a.stan === "planowane");
  const ncbr = new Set(all.filter((k) => k.source === "ncbr" && k.company !== "no" && !otherState(k)).map((k) => callNumber(k.title)));
  // and BGK's: its announcement there only links to the product's page
  const bgk = new Set(all.filter((k) => k.source === "bgk" && !otherState(k)).map((k) => k.url));
  const atBgk = (k: calls.Call) => k.source === "fe" && k.sections.some((s) => s.links.some((l) => bgk.has(l.url.split("#")[0])));
  const otherKind = (k: calls.Call) => Boolean(a.rodzaj) && (k.kind === "grant") !== (a.rodzaj === "dotacje");
  const place = (k: calls.Call) => otherState(k) ? `stan inny niż ${a.stan}` : otherKind(k) ? `nie są to ${a.rodzaj === "dotacje" ? "dotacje" : "pożyczki ani gwarancje"}` :
    atBgk(k) ? "ten sam nabór jest na liście jako wpis BGK" : k.source === "fe" && callNumber(k.title) && ncbr.has(callNumber(k.title)) ? "ten sam nabór jest na liście jako wpis NCBR" : k.company === "no" ? "firmy nie są wśród wnioskodawców" : near(k) === 3 ? "tylko dla innego województwa" : null;
  const judged = all.map((k): Judged => {
    const out = place(k) ?? (looked.every((_w, i) => has(k, i)) ? null : "nie ma szukanych słów w ogłoszeniu ani w dokumentach, które mamy");
    const where = out ? 0 : wordsIn(k);
    return { k, out, where, documents: where === 2 ? inDocuments[k.key].filter((d) => d.has.some((yes, i) => yes && !textOf(k).includes(looked[i]))) : [] };
  });
  const [out, fit] = _.partition(judged, "out");
  // whether companies may apply, grants before loans, where the words are, calls meant only for companies, the place; the nearest deadline (calls.open's order) within these
  const best = (rows: Judged[]) => _.sortBy(rows, [(x) => (x.k.company === "yes" ? 0 : 1), (x) => (x.k.kind === "grant" ? 0 : 1), (x) => x.where, (x) => (onlyCompanies(part(x.k, /^Kto/i) ?? "") ? 0 : 1), (x) => near(x.k)]);
  return {
    fit: best(fit), out: best(out), left_out: Object.entries(_.countBy(out, "out")).map(([reason, count]) => ({ reason, count })), words: looked.length,
    alone: looked.length > 1 ? looked.map((_w, i) => judged.filter((x) => !place(x.k) && has(x.k, i)).length) : [],
  };
}

/** `select` in the agent's words, by pages; without `wojewodztwo` the regions of the saved plans. */
export async function find(c: Call, a: { wojewodztwo?: string | null; query?: string | null; stan?: string | null; rodzaj?: string | null; pokaz?: string | null; strona?: number | null }):
  Promise<Reply> {
  bounded("query", a.query, MAX_TEXT);
  bounded("wojewodztwo", a.wojewodztwo);
  // no province named: the plans' provinces, else where the person works by the tenders profile (ADR 0008 § 4a)
  const inPlans = _.uniq((await companyOf(c))?.plany?.flatMap((p) => p.wojewodztwo ?? []) ?? []);
  const named = a.wojewodztwo ? [a.wojewodztwo]
    : inPlans.length ? inPlans : ((await c.store.profile())?.doc.region?.provinces ?? []).map((p) => PROVINCES[p]);
  const codes = named.map((n) => _.findKey(PROVINCES, (v) => words(v) === words(n)) ?? (n.toUpperCase() in PROVINCES ? n.toUpperCase() : null));
  if (codes.includes(null)) throw new Refused(`wojewodztwo: jedno z: ${REGIONS.join(", ")}.`);
  const s = await select(c.conn, c.now, { ...a, regions: codes as string[] });
  const { fit, out } = s;
  const left = a.pokaz === "pominiete";
  const rows = left ? out : fit;
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_ROWS));
  const page = Math.min(Math.max(1, a.strona ?? 1), pages);
  const reasons = s.left_out.map((x) => `${x.count}: ${x.reason}`).join("; ");
  const sure = fit.filter((x) => x.k.company === "yes");
  const planned = sure.filter((x) => x.k.planned).length;
  const repaid = sure.filter((x) => x.k.kind !== "grant").length;
  const within = [planned ? `planowane: ${planned}` : "", repaid ? `pożyczki i gwarancje: ${repaid}` : ""].filter(Boolean).join(", ");
  const asked = [codes.length ? codes.map((x) => PROVINCES[x!]).join(", ") : "wszystkie województwa", s.words ? `słowa: ${s.words}` : ""].filter(Boolean).join("; ");
  const count = `Nabory (${asked}). Dla firm: ${sure.length}${within ? ` (w tym ${within})` : ""}. Niepewne, na końcu listy: ${fit.length - sure.length}. ` +
    `Pominięte: ${reasons || "żadne"}${out.length ? " (lista: pokaz=pominiete)" : ""}. Strona ${page} z ${pages}. `;
  const tips = "Ogłoszenia mówią językiem funduszy: maszyna to też „środki trwałe”, eksport to „promocja”, „targi”, „internacjonalizacja”, fotowoltaika to „OZE” albo „energia”, sklep internetowy " +
    "albo program to „cyfryzacja”. ";
  const alone = s.alone.length ? `Osobno: ${lookupsCount(a.query!, (i) => s.alone[i])}. ` : "";
  const next = left
    ? ""
    : rows.length
      ? "Wybierz osobie najwyżej 5, które naprawdę pasują do jej planu, formy prawnej i wielkości; gdy żaden nie pasuje, powiedz to wprost i powiedz, co by to zmieniło. O każdym powiedz: co dostanie, " +
        "do kiedy, czy może startować i co trzeba sprawdzić. Potem zaproponuj jeden nabór i zadaj jedno pytanie. Pula to pieniądze na cały nabór, nie dla jednej firmy. „dofinansowanie_najwyzej” to górna granica: stawka " +
        "dla tej firmy i najmniejsza kwota są w regulaminie, nie licz z niej wkładu. „czy_dla_firm: tak” znaczy tylko, że firmy są wśród wnioskodawców. " +
        (repaid ? "Gdy `rodzaj` to pożyczka albo gwarancja, powiedz to w pierwszych słowach: to nie dotacja, pożyczkę się spłaca; pokaż ją osobno, po dotacjach; same pożyczki i gwarancje: rodzaj=pozyczki. " : "") +
        (s.words ? "`slowa_tylko_w`: słowa padają tylko w dokumencie, często mimochodem: sprawdź je tam przez szukaj. " : "") +
        (s.words && fit.every((x) => x.where === 2) ? `Żadne ogłoszenie nie mówi o tym wprost, spróbuj też innych słów. ${tips}` : "")
      : `Nic nie pasuje do tych warunków. ${alone}${tips}${s.words ? "Spróbuj takich słów, potem bez słów. " : ""}Jeśli nadal nic, powiedz osobie wprost, że teraz takiego naboru w bazie nie ma. ${gaps()}`;
  return {
    text: count + next + (await staleness(c)),
    untrusted: cards.plain(rows.slice((page - 1) * PAGE_ROWS, page * PAGE_ROWS).map(({ k, out: reason, where, documents }) => left
      ? { grant_id: k.key, tytul: k.title, pominiety_bo: reason, gdzie: regionsOf(k), czy_dla_firm: k.company_why, link: k.url }
      : {
          ...facts(k, c.now),
          // the list is read whole by the agent: the reason only where companies are uncertain, the rest in grant_details
          zrodlo: sourceOf(k).split(";")[0], // the licence: grant_details
          czy_dla_firm: k.company === "yes" ? COMPANY_SAYS.yes : `${COMPANY_SAYS[k.company]}; ${k.company_why}`,
          na_co: short(k, WHAT, 500),
          kto: short(k, /^Kto/i, 300),
          dofinansowanie_najwyzej: short(k, UP_TO, 250) ?? NO_AMOUNT,
          warunki: k.kind === "grant" ? undefined : short(k, TERMS, 450),
          pula_na_caly_nabor: short(k, POOL, 120),
          slowa_tylko_w: where === 2 ? documents.slice(0, 3).map((d) => `${cut(d.name, 80)} (nr ${d.no})`) : undefined,
        })),
  };
}
const callNumber = (title: string) => /F[A-Z]{3}\.\d\d\.\d\d-IP\.\d\d-\d{3}\/\d\d/.exec(title)?.[0];
const lookupsCount = (query: string, count: (i: number) => number) =>
  listed(query).map((w, i) => `„${w}”: ${count(i)}`).join(", ");

const DOC_STATE: Record<calls.Document["status"], string> = {
  read: "do przeczytania: grant_document",
  listed: "jeszcze nie pobrany: daj osobie link",
  fetched: "jeszcze nie odczytany: daj osobie link",
  no_text: "bez tekstu do odczytania (skan albo inny format): daj osobie link",
  failed: "nie udało się pobrać: daj osobie link",
  link: "na stronie instytucji: daj osobie link",
};
const ROLE = { regulation: "regulamin", form: "wzór wniosku", criteria: "kryteria i zasady" } as const;

const AMOUNT = /\d[\d .]*(?:,\d\d)?\s*(?:PLN|zł|EUR|euro|mln|tys)/i;
/** The paragraphs of a regulation that bound the grant or the project's cost, with their page: the announcement rarely says them. */
export function limits(nr: number, pages: Page[]): { nr: number; s: number; tekst: string }[] {
  return paragraphs(pages).flatMap((p) =>
    /minimaln|maksymaln|co najmniej|nie mniej niż|nie może (?:przekroczyć|być niższ|być wyższ)/i.test(p.text) && /dofinansowan|wydatk|koszt|wartoś/i.test(p.text) && AMOUNT.test(p.text)
      ? [{ nr, s: p.page, tekst: cut(p.text, 400) }] : []).slice(0, 5);
}

/** One call whole: every section as published and its documents. */
export async function details(c: Call, a: { grant_id: string }): Promise<Reply> {
  const k = await callOf(c, a.grant_id);
  const docs = await calls.documents(c.conn, k.key);
  const sections = (max: number) => k.sections.map((s) => ({ ...s, text: cut(s.text, max), links: s.links.slice(0, 15) }));
  const shown = [12_000, 4000, 1500, 600].map(sections).find((s) => JSON.stringify(s).length < PART) ?? sections(300);
  const regulations = docs.filter((d) => d.role === "regulation" && d.status === "read"); // a resolution and its annexes stand there too
  const form = docs.find((d) => d.role === "form" && d.status === "read");
  const found = [];
  for (const d of regulations) found.push(limits(d.no, await calls.pages(c.conn, k.key, d.no)));
  return {
    text:
      (k.open ? "" : "Ten nabór nie przyjmuje już wniosków albo zniknął ze strony źródła: powiedz to najpierw. ") +
      (k.planned ? "Nabór jest planowany: warunki mogą się zmienić, ale przygotowania (konto w systemie, wyceny, dokumenty) można zacząć. " : "") +
      "Zanim powiesz, że firma może startować, sprawdź w źródle: kto może składać, wielkość firmy, miejsce projektu, wykluczone branże, minimalny i " +
      "maksymalny koszt (`kwoty_w_regulaminie` to fragmenty, które znaleźliśmy; brak nie znaczy, że progu nie ma), wkład własny, pomoc de minimis i czy projektu nie wolno zacząć przed złożeniem wniosku. " +
      "Procent z ogłoszenia to górna granica: stawka zależy od wielkości firmy, miejsca i rodzaju pomocy. Mów „z tego, co widać, spełniasz…” i czego " +
      "nie widać; nigdy „kwalifikujesz się”. " +
      (k.kind !== "grant" ? "To nie jest zwykła dotacja, tylko pożyczka albo gwarancja (`rodzaj`): powiedz to najpierw, razem z kosztem, okresem spłaty i tym, jaka część może być umorzona albo dopłacona i pod jakim warunkiem. Wniosek i wzory daje partner finansujący albo bank " +
        "z listy na stronie BGK (`link`): osoba dzwoni tam i pyta, czy są jeszcze pieniądze. " : "") +
      (regulations.length ? `Regulamin: grant_document, nr ${regulations.map((d) => d.no).join(" albo ")}, z szukaj= po temacie. ` : k.kind !== "grant" ? "" : "Regulaminu nie mamy, a ogłoszenie bywa skrócone (branże, kwoty): daj osobie link z `dokumenty` albo `sekcje` i poproś o dodanie pliku do rozmowy. ") +
      (form ? `Wzór wniosku: grant_document(nr=${form.no}). ` : k.kind !== "grant" ? "" : "Wzoru wniosku nie mamy: gdy osoba chce startować, daj jej link i poproś o plik albo skopiowane pytania. ") +
      "Gdy osoba chce przygotować wniosek, zapisz go: save_application(grant_id, status=w_przygotowaniu).",
    untrusted: cards.plain({
      ...facts(k, c.now),
      zmieniono: dmy(warsaw(k.changed_at)),
      kwoty_w_regulaminie: regulations.length ? found.flat().slice(0, 6) : "nie mamy regulaminu",
      sekcje: shown,
      dokumenty: docs.map((d) => ({ nr: d.no, rodzaj: ROLE[d.role], nazwa: d.name, stan: DOC_STATE[d.status], link: d.url })),
    }),
  };
}

/** The pages as parts of at most PART characters, cut at page borders (a longer page is cut inside). */
export function parts(pages: Page[]): { file: string; page: number; text: string }[][] {
  const out: { file: string; page: number; text: string }[][] = [[]];
  let size = 0;
  for (const p of pages) {
    for (let i = 0; i === 0 || i < p.text.length; i += PART) {
      const piece = { file: p.file.replace(/^\d+-/, ""), page: p.page, text: p.text.slice(i, i + PART) };
      if (size && size + piece.text.length > PART) {
        out.push([]);
        size = 0;
      }
      out.at(-1)!.push(piece);
      size += piece.text.length;
    }
  }
  return out;
}

/** The paragraphs and list items of a text, each with its page and the one after it. */
function paragraphs(pages: { page: number; text: string }[]): { page: number; text: string; next: string }[] {
  return pages.flatMap((p) => p.text.split(/\n(?=\s*(?:\d+[.)]|§|[a-z]\)|-|•|[A-ZŻŹĆĄŚĘŁÓŃ]))/u).map((text, i, all) => ({ page: p.page, text, next: all[i + 1] ?? "" })));
}

/** One document's text by parts, or the places where words stand. */
export async function document(c: Call, a: { grant_id: string; nr: number; strona?: number | null; szukaj?: string | null }): Promise<Reply> {
  const k = await callOf(c, a.grant_id);
  bounded("szukaj", a.szukaj);
  const d = (await calls.documents(c.conn, k.key)).find((x) => x.no === a.nr);
  if (!d) throw new Refused("nr: nie ma takiego dokumentu; numery podaje grant_details.");
  const head = { dokument: d.name, rodzaj: ROLE[d.role], link: d.url, pobrano: d.fetched_at ? dmy(warsaw(d.fetched_at)) : undefined };
  if (d.status !== "read") {
    return { text: `Tego dokumentu nie ma w bazie (${DOC_STATE[d.status]}). Poproś osobę o otwarcie linku i dodanie pliku albo fragmentu do rozmowy.`,
      untrusted: cards.plain(head) };
  }
  const all = parts(await calls.pages(c.conn, k.key, a.nr));
  const looked = lookups(a.szukaj ?? "");
  if (a.szukaj && !looked.length) throw new Refused("szukaj: podaj słowa.");
  if (looked.length) {
    const found = all.flatMap((ps, i) => paragraphs(ps).flatMap((p) =>
      looked.every((w) => words(p.text).includes(w)) ? [{ s: p.page, czesc: i + 1, tekst: cut(`${p.text}\n${p.next}`.trim(), 1500) }] : []));
    const elsewhere = (await calls.documentsWith(c.conn, looked)).filter((o) => o.call_key === k.key && o.no !== d.no && o.has.every(Boolean)).slice(0, 5);
    return {
      text: found.length
        ? `Miejsca ze wszystkimi słowami: ${found.length}${found.length > MAX_HITS ? `, pokazuję ${MAX_HITS}; zawęź słowa` : ""}. Całość wokół: grant_document(strona=<czesc>).`
        : "Nie ma akapitu ze wszystkimi tymi słowami: spróbuj jednego słowa albo innego, np. „rozpocząć” zamiast „rozpoczęcie prac”. To nie znaczy, że dokument o tym milczy.",
      untrusted: cards.plain({ ...head, miejsca: found.slice(0, MAX_HITS), te_slowa_sa_tez_w: elsewhere.length ? elsewhere.map((o) => `${o.name} (nr ${o.no})`) : undefined }),
    };
  }
  const n = Math.min(Math.max(1, a.strona ?? 1), all.length);
  return {
    text: `Część ${n} z ${all.length}${n < all.length ? `; dalej: strona=${n + 1}` : ""}. ` +
      (d.role === "form"
        ? "Spisz wszystkie pola, które wypełnia wnioskodawca, w kolejności formularza, z limitami znaków, jeśli je podaje (bywają w instrukcji albo w systemie): save_application(formularz, pozycje z rodzaj=pytanie)."
        : "Podając warunek, powiedz, z której strony jest."),
    untrusted: cards.plain({ ...head, strony: all[n - 1].map((p) => ({ plik: p.file, s: p.page, tekst: p.text })) }),
  };
}

// --- the application ---

export const plainWords = (s: string) => ({ rozwazam: "rozważam", w_przygotowaniu: "w przygotowaniu", zlozony: "złożony" })[s] ?? s;

async function snapshotOf(c: Call, k: calls.Call): Promise<Snapshot> {
  const docs = await calls.documents(c.conn, k.key);
  return { ..._.pick(k, "title", "url", "deadline", "deadline_exact", "content_sha"),
    parts: { ...Object.fromEntries(k.sections.map((s) => [s.heading, sha(s)])), ...Object.fromEntries(docs.map((d) => [d.name, sha(d.url)])) } };
}

/** What differs between the call the person read and the call now, in words; null when nothing does. */
export async function changed(c: Call, s: Snapshot, k: calls.Call): Promise<string | null> {
  if (s.content_sha === k.content_sha) return null;
  const now = await snapshotOf(c, k);
  const names = _.uniq([...Object.keys(s.parts), ...Object.keys(now.parts)]).filter((n) => s.parts[n] !== now.parts[n]);
  const what = [...(s.deadline !== now.deadline ? [`termin (było: ${until(s, c.now).split(";")[0]})`] : []), ...names];
  return what.length ? what.join(", ") : "tytuł albo daty";
}

export const items = async (c: Call, key: string) => (await c.store.grantItems(key)).map((i) => ({ klucz: i.key, ...(i.doc as Item) }))
  .sort((x, y) => x.rodzaj.localeCompare(y.rodzaj) || x.klucz.localeCompare(y.klucz, "pl", { numeric: true }));

/** The one thing to do now, who does it and by when (ADR 0007 § 8): the reply of `mine` starts with it. */
async function nextStep(c: Call, a: GrantApplication, k: calls.Call | undefined): Promise<string> {
  const s = a.snapshot as Snapshot;
  if (a.status === "zlozony") {
    const when = k && part(k, /^Planowany termin rozstrz/i);
    return "Osoba: pilnuje skrzynki i konta w systemie naboru, bo na wezwanie do poprawek są zwykle dni, nie tygodnie." + (when ? ` Planowane wyniki: ${cut(when, 100)}.` : "");
  }
  if (SENT.includes(a.status)) return "Nic do zrobienia w tym naborze; zaproponuj find_grants, jeśli osoba szuka dalej.";
  if (!k?.open) return "Nabór nie przyjmuje już wniosków albo zniknął ze źródła. Osoba: sprawdza link; Ty: szukasz podobnego (find_grants, także planowane) i przenosisz gotowe odpowiedzi.";
  const diff = await changed(c, s, k);
  if (diff) return `Ogłoszenie zmieniło się od ostatniego czytania: ${diff}. Ty: czytasz zmiany w grant_details, poprawiasz pozycje, potem save_application(przeczytane_zmiany=true).`;
  const by = `${k.planned && k.opens_on ? `Nabór rusza ${dmy(Temporal.PlainDate.from(k.opens_on))}. ` : ""}Termin naboru: ${until(k, c.now)}. Osoba niczego nie zamawia, nie podpisuje i nie płaci przed złożeniem wniosku, chyba że regulamin na to pozwala.`;
  const list = await items(c, a.call_key);
  const [needs, questions] = _.partition(_.sortBy(list, (i) => i.termin ?? "9"), (i) => i.rodzaj === "wymaganie");
  const unmet = needs.filter((i) => i.stan === "niespelnione" && i.dotyczy !== "podpis"); // an account can still be opened
  if (unmet.length) {
    return `Firma nie spełnia: ${some(unmet, named)}. Ty: mówisz to osobie wprost i sprawdzacie, czy da się zmienić projekt; jeśli nie, szukasz innego naboru (status=rezygnacja). Wniosku ` +
      `nie pisz, dopóki to niewyjaśnione. ${by}`;
  }
  const open = needs.filter((i) => i.stan !== "gotowe");
  const missing = Object.entries(AREAS).filter(([area]) => !needs.some((i) => i.dotyczy === area)).map(([area, what]) => `${what} [${area}]`);
  if (missing.length) {
    return `Ty: z regulaminu i kryteriów spisujesz wymagania (save_application, rodzaj=wymaganie, dotyczy=…), każde z tym, kto i do kiedy. Brakuje: ${missing.join("; ")}. ` +
      "Czego przeczytane źródło nie stawia, zapisz jako gotowe; gdy nie mamy regulaminu, osoba dodaje go do rozmowy ze strony naboru." +
      `${open.length ? ` Już zapisane i otwarte: ${some(open, todo)}.` : ""} ${by}`;
  }
  const [later, first] = _.partition(open, (i) => LATER.includes(i.dotyczy ?? ""));
  const progress = `Wymagania: ${needs.length - open.length} z ${needs.length}.`;
  if (first.length) return `${progress} Najpierw to, co może wykluczyć firmę: ${some(first, todo)}. Pytania wzoru dopiero potem. ${by}`;
  const also = later.length ? ` Równolegle: ${some(later, todo)}.` : "";
  if (!a.form) return `${progress} Osoba: otwiera stronę naboru i dodaje do rozmowy wzór wniosku (plik albo skopiowane pytania), chyba że grant_details ma go w dokumentach. Ty: zapisujesz go (formularz) i spisujesz pytania.${also} ${by}`;
  if (!questions.length) return `${progress} Ty: spisujesz wszystkie pytania wzoru „${(a.form as Form).nazwa}”, z limitami znaków, jeśli je podaje (save_application, rodzaj=pytanie).${also} ${by}`;
  const unready = questions.filter((i) => i.stan !== "gotowe");
  const done = `${progress} Gotowe pytania: ${questions.length - unready.length} z ${questions.length} zapisanych.`;
  if (unready.length) return `${done} Teraz: ${todo(unready[0])}.${also} ${by}`;
  if (later.length) return `${done} Zostało: ${some(later, todo)}. ${by}`;
  return `${done} Ty: sprawdzasz, czy zapisane są wszystkie pola wzoru, i odpowiedzi z kryteriami oceny punkt po punkcie. Osoba: czyta całość, wkleja do systemu naboru, podpisuje i składa sama` +
    `, najlepiej 2–3 dni przed końcem. ${by}`;
}
const some = <T>(xs: T[], say: (x: T) => string) => xs.slice(0, 5).map(say).join("; ") + (xs.length > 5 ? `; i jeszcze ${xs.length - 5} (my_application)` : "");
const named = (i: Item & { klucz: string }) => `${i.nr ?? i.klucz}: ${cut(i.tresc, 160)}`;
const todo = (i: Item & { klucz: string }) =>
  `${i.rodzaj} ${named(i)}${i.stan === "niespelnione" ? " (niespełnione)" : ""}${i.brakuje ? `; brakuje: ${cut(i.brakuje, 160)}` : ""} (${i.kto ?? "Ty z osobą"}${i.termin ? `, do ${dmy(Temporal.PlainDate.from(i.termin))}` : ""})`;

/** Saves what is given and leaves the rest: the status, the form the questions come from, and items by key. */
export async function save(c: Call, a: { grant_id: string; status?: string | null; formularz?: Record<string, unknown> | null; pozycje?: Record<string, unknown>[] | null;
  przeczytane_zmiany?: boolean | null }): Promise<Reply> {
  bounded("grant_id", a.grant_id, 300);
  const k = await calls.one(c.conn, a.grant_id, c.now);
  if (a.status && !(STATUSES as readonly string[]).includes(a.status)) throw new Refused(`status: jeden z ${STATUSES.join(", ")}.`);
  if (a.status === "zlozony" && k?.planned && !(k.opens_on && k.opens_on <= c.now.toZonedDateTimeISO(WARSAW).toPlainDate().toString())) throw new Refused(`Nic nie zapisano; ten nabór jeszcze nie przyjmuje wniosków${k.opens_on ? ` (rusza ${dmy(Temporal.PlainDate.from(k.opens_on))})` : ""}: wniosku nie dało się złożyć. Wyjaśnij to z osobą.`);
  if (a.formularz) {
    const errors = schemaErrors(FORM, a.formularz);
    if (errors.length) throw new Refused(`Nic nie zapisano; formularz: ${errors.join("; ")}.`);
    const f = FORM.parse(a.formularz);
    const ours = f.nr !== undefined && (await calls.documents(c.conn, a.grant_id)).some((d) => d.no === f.nr);
    if (f.skad === "dokument" && !ours) throw new Refused("formularz.nr: podaj numer dokumentu z grant_details.");
    if (f.skad === "strona" && !f.link) throw new Refused("formularz.link: podaj adres, pod którym jest wzór.");
  }
  const snapshot = k && (await snapshotOf(c, k));
  let saved = 0;
  try {
    await c.store.saveGrantApplication(a.grant_id, (old, stored) => {
      if (!old && !k) throw new Refused("grant_id: nie ma takiego naboru; identyfikatory podaje find_grants.");
      if (!old && !k!.open) throw new Refused("Ten nabór nie przyjmuje już wniosków: nie zaczynaj w nim nowego wniosku.");
      const form = a.formularz ?? old?.form ?? null;
      const changes = merge(a.pozycje ?? [], stored, form !== null);
      saved = changes.size;
      return {
        application: { snapshot: old && !(a.przeczytane_zmiany && snapshot) ? old.snapshot : snapshot, status: a.status ?? old?.status ?? "w_przygotowaniu", form },
        items: changes,
      };
    });
  } catch (e) {
    if (e instanceof Capped) throw new Refused(e.message);
    throw e;
  }
  const [row] = await c.store.grantApplications(a.grant_id);
  const step = await nextStep(c, row, k);
  const unfinished = a.status === "zlozony" ? (await items(c, a.grant_id)).filter((i) => i.stan !== "gotowe").length : 0;
  return { text: (unfinished ? `Uwaga: pozycje nieoznaczone jako gotowe: ${unfinished}. Upewnij się, że osoba naprawdę wysłała i podpisała wniosek w systemie naboru; jeśli nie, przywróć status w_przygotowaniu. ` : "") + `Zapisano${saved ? ` pozycji: ${saved}` : ""}. Następny krok jest w \`nastepny_krok\`: powiedz go osobie jednym zdaniem.`,
    untrusted: cards.plain({ nastepny_krok: step }) };
}

/** The given items over the stored ones; refused as a whole when one is not valid. */
function merge(given: Record<string, unknown>[], stored: Map<string, unknown>, hasForm: boolean): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const [i, g] of given.entries()) {
    const { klucz, usun, ...rest } = g;
    const at = `Nic nie zapisano; pozycje[${i}]`;
    if (typeof klucz !== "string" || !/^[\p{L}\p{N}._-]{1,40}$/u.test(klucz)) throw new Refused(`${at}.klucz: 1–40 liter, cyfr, kropek i myślników, bez spacji.`);
    if (usun === true) {
      out.set(klucz, null);
      continue;
    }
    const next = _.omitBy({ stan: "do_zrobienia", ...((out.get(klucz) ?? stored.get(klucz)) as object | undefined), ...rest }, _.isNull);
    const errors = schemaErrors(ITEM, next);
    if (errors.length) throw new Refused(`${at}: ${errors.join("; ")}.`);
    const item = ITEM.parse(next);
    if (item.stan === "niespelnione" && item.rodzaj === "pytanie") throw new Refused(`${at}: „niespelnione” jest dla wymagań, nie dla pytań.`);
    if (item.rodzaj === "wymaganie" && !item.dotyczy) throw new Refused(`${at}: podaj dotyczy, jedno z: ${Object.keys(AREAS).join(", ")}, inne.`);
    if (item.rodzaj === "pytanie" && !hasForm) throw new Refused(`${at}: najpierw zapisz \`formularz\` (z jakiego wzoru są pytania). Pytań nie wymyślaj: bez wzoru poproś o niego osobę.`);
    const length = [...(item.odpowiedz ?? "")].length;
    if (item.stan === "gotowe") {
      if (item.brakuje) throw new Refused(`${at}: „gotowe”, a \`brakuje\` nie jest puste (usuń je: null).`);
      if (item.rodzaj === "pytanie" && !length) throw new Refused(`${at}: „gotowe” bez odpowiedzi.`);
      if (item.limit_znakow && length > item.limit_znakow) throw new Refused(`${at}: odpowiedź ma ${length} znaków, limit to ${item.limit_znakow}: skróć ją albo zapisz jako szkic.`);
    }
    out.set(klucz, item);
  }
  return out;
}

/** One application: first the next step, then everything saved, by parts when it is long. */
export async function mine(c: Call, a: { grant_id: string; strona?: number | null }): Promise<Reply> {
  bounded("grant_id", a.grant_id, 300);
  const [row] = await c.store.grantApplications(a.grant_id);
  if (!row) throw new Refused("Nie ma wniosku do tego naboru: listę daje grants_start, nowy zaczyna save_application.");
  const k = await calls.one(c.conn, a.grant_id, c.now);
  const list = (await items(c, a.grant_id)).map((i) => ({ ...i, ...(i.odpowiedz ? { znakow: [...i.odpowiedz].length } : {}) }));
  const chunks: (typeof list)[] = [[]];
  for (const i of list) {
    if (chunks.at(-1)!.length && JSON.stringify([...chunks.at(-1)!, i]).length > PART) chunks.push([]);
    chunks.at(-1)!.push(i);
  }
  const n = Math.min(Math.max(1, a.strona ?? 1), chunks.length);
  const s = row.snapshot as Snapshot;
  return {
    text: "Zacznij od `nastepny_krok`: powiedz osobie, co teraz, kto i do kiedy. Reszta to stan wniosku" + (chunks.length > 1 ? `, część ${n} z ${chunks.length} (strona=…)` : "") +
      ". Gotowość liczymy tylko z zapisanych pozycji: nie mów, że wniosek jest kompletny ani że zostanie przyjęty.",
    untrusted: cards.plain({
      nastepny_krok: await nextStep(c, row, k),
      nabor: { grant_id: row.call_key, tytul: s.title, link: s.url, termin: until(k ?? s, c.now), gdzie_zlozyc: k && (short(k, /^Sposób składania|^Jak złożyć/i, 600) ?? short(k, /^Miejsce składania/i, 600)) },
      status: plainWords(row.status), formularz: row.form ?? "jeszcze nie zapisany", pozycje: chunks[n - 1],
    }),
  };
}

export async function remove(c: Call, a: { grant_id?: string | null }): Promise<Reply> {
  bounded("grant_id", a.grant_id, 300);
  if (a.grant_id?.trim() === "") throw new Refused("grant_id: podaj identyfikator wniosku albo pomiń to pole, żeby usunąć wszystko.");
  const n = await c.store.deleteGrants(a.grant_id ?? null);
  const copy = (await c.store.recording()) ? " Zapis przebiegu może zawierać ich treść do 90 dni; usuwa go wyłączenie zapisu w panelu." : "";
  if (a.grant_id) return { text: n ? `Usunięto wniosek ze wszystkimi odpowiedziami.${copy}` : "Nie było wniosku do tego naboru." };
  return { text: `Usunięto dane firmy do dotacji i wnioski: ${n}. Konto, profil przetargów i „Twoja firma” zostają.${copy}` };
}
