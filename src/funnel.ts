// The owner's per-source funnel (BZP vs Baza Konkurencyjności, ADR 0005): how often each source's tenders reach the
// lists, are assessed, opened, rated and taken further, and how often searches find them (`przetargi usage-by-source`,
// one line in `przetargi usage`). Read only from what is already stored: the served card sets (app.card_set, kept
// with the account: complete since the first list), assessments and feedback (likewise), the tool-call log (90 days:
// tender arguments are always kept) and, only for accounts with recording on, the search replies (their result ids).
// Accounts appear as their opaque user id, never an e-mail; the person's reasons are printed as given.
import _ from "lodash";
import * as bk from "./bk.ts";
import * as cards from "./cards.ts";
import type * as db from "./db.ts";
import * as prof from "./profile.ts";
import * as store from "./store.ts";
import * as telemetry from "./telemetry.ts";

export const SOURCES = ["bzp", "bk"] as const;
export type Source = (typeof SOURCES)[number];
export type By = "day" | "week";

/** A card id or a tender argument (`bk:…`, `bzp:…` or a bare BZP number) by source. */
export const sourceOf = (id: string): Source => (bk.isBk(id.trim()) ? "bk" : "bzp");
/** The card id of a tender argument as the tools take it. */
export const cardOf = (arg: string): string => cards.cardId(cards.keyOf(arg.trim()));

/** The card ids a recorded search_tenders reply listed, in order; null when the reply was not recorded. */
export function resultIds(reply: string | null): string[] | null {
  if (reply === null) return null;
  const m = /<dane_bzp>\n([\s\S]*)\n<\/dane_bzp>/.exec(reply);
  if (!m) return [];
  const v: unknown = JSON.parse(m[1]);
  return Array.isArray(v) ? v.flatMap((x) => (typeof x?.card_id === "string" ? [x.card_id as string] : [])) : [];
}

interface Event {
  kind: "lista" | "ocena" | "otwarte" | "opinia" | "dokumenty" | "plan" | "sledzenie" | "pismo" | "odmowa" | "wynik" | "szukanie";
  user: string;
  card: string; // "" for szukanie
  day: string; // UTC day
  rank?: number;
  decision?: string | null;
  fit?: number | null;
  interest?: number | null;
  verdict?: string | null;
  canBid?: string | null;
  reason?: string;
  opened?: boolean; // wynik: the same account opened it (tender_details) after this search
  recorded?: boolean; // szukanie: the reply was recorded
  hits?: Source[]; // szukanie: the sources of its results
}

const NEXT: Record<string, Event["kind"]> = { fetch_documents: "dokumenty", bid_plan: "plan", track_bid: "sledzenie", add_letter: "pismo" };

export interface Stats {
  lista_karty: number; // distinct (account, card) on a served list
  lista_wystapienia: number; // card-days on lists
  udzial_proc: number; // share of the source in lista_wystapienia, %
  sr_miejsce: number | null; // mean rank on the lists
  top5: number; // card-days in the first five
  ocenione: number; // distinct (account, tender) assessed by the agent
  decyzje: { go: number; rozwaz: number; no_go: number }; // of the assessed, as last listed
  sr_fit: number | null;
  sr_interest: number | null;
  otwarte: number; // distinct (account, tender) opened with tender_details (ok)
  opinie: { interesuje: number; nie_interesuje: number; moge_tak: number; moge_nie: number; moge_nie_wiem: number; z_powodem: number };
  dokumenty: number; // distinct (account, tender) with an ok fetch_documents
  plan: number; // … bid_plan
  sledzenie: number; // … track_bid with a status
  pisma: number; // … track_bid with a letter (add_letter until 2026-12-20)
  odmowy: number; // refused calls naming a tender of the source
  wyniki_wyszukiwania: number; // results of recorded searches
  wyszukiwania_z_wynikiem: number; // recorded searches with at least one result of the source
  otwarte_po_wyszukaniu: number; // distinct (account, tender) found by a search and opened after it
  z_listy: { otwarte: number; ocenione: number; opinia: number }; // listed cards (lista_karty) that got this
}

const round1 = (x: number) => Math.round(x * 10) / 10;
const mean = (xs: number[]) => (xs.length ? round1(_.mean(xs)) : null);
const pairs = (es: Event[]) => new Set(es.map((e) => `${e.user}\n${e.card}`));

function stats(es: Event[], src: Source, all: Event[]): Stats {
  const of = (k: Event["kind"]) => es.filter((e) => e.kind === k && sourceOf(e.card) === src);
  const listed = of("lista");
  const assessed = _.uniqBy(of("ocena"), (e) => `${e.user}\n${e.card}`);
  const rated = of("opinia");
  const [opened, judged, opinion] = [pairs(of("otwarte")), pairs(assessed), pairs(rated)];
  const listedPairs = pairs(listed);
  const fromList = (s: Set<string>) => [...listedPairs].filter((k) => s.has(k)).length;
  const count = (k: Event["kind"]) => pairs(of(k)).size;
  const decision = (v: string) => assessed.filter((e) => e.decision === v).length;
  const lists = all.filter((e) => e.kind === "lista").length;
  const results = of("wynik");
  return {
    lista_karty: listedPairs.size,
    lista_wystapienia: listed.length,
    udzial_proc: lists ? round1((100 * listed.length) / lists) : 0,
    sr_miejsce: mean(listed.map((e) => e.rank!)),
    top5: listed.filter((e) => e.rank! <= 5).length,
    ocenione: assessed.length,
    decyzje: { go: decision("go"), rozwaz: decision("rozwaz"), no_go: decision("no_go") },
    sr_fit: mean(assessed.flatMap((e) => (e.fit == null ? [] : [e.fit]))),
    sr_interest: mean(assessed.flatMap((e) => (e.interest == null ? [] : [e.interest]))),
    otwarte: opened.size,
    opinie: {
      interesuje: rated.filter((e) => e.verdict === "good").length,
      nie_interesuje: rated.filter((e) => e.verdict === "bad").length,
      moge_tak: rated.filter((e) => e.canBid === "tak").length,
      moge_nie: rated.filter((e) => e.canBid === "nie").length,
      moge_nie_wiem: rated.filter((e) => e.canBid === "nie_wiem").length,
      z_powodem: rated.filter((e) => e.reason).length,
    },
    dokumenty: count("dokumenty"),
    plan: count("plan"),
    sledzenie: count("sledzenie"),
    pisma: count("pismo"),
    odmowy: of("odmowa").length,
    wyniki_wyszukiwania: results.length,
    wyszukiwania_z_wynikiem: es.filter((e) => e.kind === "szukanie" && e.hits!.includes(src)).length,
    otwarte_po_wyszukaniu: pairs(results.filter((e) => e.opened)).size,
    z_listy: { otwarte: fromList(opened), ocenione: fromList(judged), opinia: fromList(opinion) },
  };
}

const both = (es: Event[], all = es): Record<Source, Stats> => ({ bzp: stats(es, "bzp", all), bk: stats(es, "bk", all) });

export interface Report {
  od: string;
  do: string;
  po: By;
  razem: Record<Source, Stats>;
  okresy: ({ okres: string } & Record<Source, Stats>)[];
  konta: ({ konto: string } & Record<Source, Stats>)[];
  powody: { konto: string; karta: string; zrodlo: Source; interesuje: string | null; moge: string | null; powod: string; dzien: string }[];
  pokrycie: { wyszukiwania: number; wyszukiwania_z_zapisem: number };
  podaz: { otwarte: Record<Source, number>; konta: { konto: string; w_profilu: Record<Source, number> }[] } | null;
}

export interface Options {
  now: Temporal.Instant;
  since: Temporal.PlainDate;
  by: By;
  supply: boolean; // also the open notices each profile matches now (screens every open notice per profile)
}

const dayOf = (iso: string) => iso.slice(0, 10);
const periodOf = (day: string, by: By) => {
  if (by === "day") return day;
  const d = Temporal.PlainDate.from(day);
  return d.subtract({ days: d.dayOfWeek - 1 }).toString();
};

async function events(c: db.Queryable, since: string): Promise<Event[]> {
  const act = await store.sourceActivity(c, since);
  const calls = await telemetry.sourceCalls(c, since);
  const out: Event[] = act.listed.map((r) => ({ kind: "lista", user: r.user_id, card: r.card_id, day: r.run_id, rank: r.rank,
    decision: r.judgement === "agent" ? r.decision : null }));
  const lastDecision = new Map(out.filter((e) => e.decision).map((e) => [`${e.user}\n${e.card}`, e.decision])); // runs ascend
  for (const r of act.assessed) {
    const card = cardOf(r.key);
    out.push({ kind: "ocena", user: r.user_id, card, day: dayOf(r.at), fit: r.fit, interest: r.interest,
      decision: lastDecision.get(`${r.user_id}\n${card}`) ?? null });
  }
  for (const r of act.rated)
    out.push({ kind: "opinia", user: r.user_id, card: cardOf(r.card_id), day: dayOf(r.at), verdict: r.verdict, canBid: r.can_bid,
      reason: r.reason });
  const opens = calls.filter((r) => r.tool === "tender_details" && r.outcome === "ok" && r.tender);
  for (const r of calls) {
    const day = dayOf(r.at);
    if (r.tool === "search_tenders") {
      const ids = resultIds(r.reply);
      out.push({ kind: "szukanie", user: r.user_id, card: "", day, recorded: ids !== null, hits: _.uniq((ids ?? []).map(sourceOf)) });
      for (const [i, id] of (ids ?? []).entries()) {
        const card = cardOf(id);
        const opened = opens.some((o) => o.user_id === r.user_id && cardOf(o.tender!) === card && o.at >= r.at);
        out.push({ kind: "wynik", user: r.user_id, card, day, rank: i + 1, opened });
      }
      continue;
    }
    if (!r.tender) continue;
    const card = cardOf(r.tender);
    if (r.outcome === "refused") out.push({ kind: "odmowa", user: r.user_id, card, day });
    else if (r.outcome === "ok" && r.tool === "tender_details") out.push({ kind: "otwarte", user: r.user_id, card, day });
    else if (r.outcome === "ok" && NEXT[r.tool]) out.push({ kind: NEXT[r.tool], user: r.user_id, card, day });
  }
  return out;
}

/** Per source: open notices now and, per account with a profile, those its profile screens in (profile.screen, the
 * cards' first step), before the card limit and the account's bad verdicts. */
async function supply(c: db.Conn, now: Temporal.Instant): Promise<NonNullable<Report["podaz"]>> {
  const open = await cards.openCns(c, now);
  const otwarte = { bzp: 0, bk: 0 };
  for (const n of open) otwarte[sourceOf(n.bzp_number)] += 1;
  const konta = [];
  for (const [user, [, p]] of await store.effectiveProfiles(c, now)) {
    const w = { bzp: 0, bk: 0 };
    for (const n of open) if (prof.screen(n, p)[0]) w[sourceOf(n.bzp_number)] += 1;
    konta.push({ konto: user, w_profilu: w });
  }
  return { otwarte, konta };
}

/** The funnel since `o.since` (UTC day) up to `o.now`, in total, per period and per account. */
export async function collect(c: db.Conn, o: Options): Promise<Report> {
  const all = await events(c, o.since.toString());
  const by = (key: (e: Event) => string) => _.sortBy(Object.entries(_.groupBy(all, key)), ([k]) => k);
  const searches = all.filter((e) => e.kind === "szukanie");
  return {
    od: o.since.toString(),
    do: dayOf(o.now.toString()),
    po: o.by,
    razem: both(all),
    okresy: by((e) => periodOf(e.day, o.by)).map(([okres, es]) => ({ okres, ...both(es) })),
    konta: by((e) => e.user).map(([konto, es]) => ({ konto, ...both(es) })),
    powody: _.orderBy(all.filter((e) => e.kind === "opinia" && e.reason), ["day"], ["desc"]).map((e) => ({
      konto: e.user, karta: e.card, zrodlo: sourceOf(e.card), interesuje: e.verdict ?? null, moge: e.canBid ?? null,
      powod: e.reason!, dzien: e.day,
    })),
    pokrycie: { wyszukiwania: searches.length, wyszukiwania_z_zapisem: searches.filter((e) => e.recorded).length },
    podaz: o.supply ? await supply(c, o.now) : null,
  };
}

const ROWS: [string, (s: Stats) => string | number | null][] = [
  ["karty na listach", (s) => s.lista_karty],
  ["wystąpienia na listach", (s) => s.lista_wystapienia],
  ["udział w listach %", (s) => s.udzial_proc],
  ["średnie miejsce", (s) => s.sr_miejsce],
  ["wystąpienia w top 5", (s) => s.top5],
  ["ocenione AI", (s) => s.ocenione],
  ["  go / rozważ / no_go", (s) => `${s.decyzje.go}/${s.decyzje.rozwaz}/${s.decyzje.no_go}`],
  ["  średnie fit / interest", (s) => `${s.sr_fit ?? "-"}/${s.sr_interest ?? "-"}`],
  ["otwarte (tender_details)", (s) => s.otwarte],
  ["opinie: interesuje tak/nie", (s) => `${s.opinie.interesuje}/${s.opinie.nie_interesuje}`],
  ["opinie: mogę startować t/n/?", (s) => `${s.opinie.moge_tak}/${s.opinie.moge_nie}/${s.opinie.moge_nie_wiem}`],
  ["opinie z powodem", (s) => s.opinie.z_powodem],
  ["z listy: otwarte/ocen./opinia", (s) => `${s.z_listy.otwarte}/${s.z_listy.ocenione}/${s.z_listy.opinia}`],
  ["dokumenty (fetch_documents)", (s) => s.dokumenty],
  ["plan oferty (bid_plan)", (s) => s.plan],
  ["śledzone (track_bid)", (s) => s.sledzenie],
  ["pisma (track_bid)", (s) => s.pisma],
  ["odmowy serwisu", (s) => s.odmowy],
  ["wyniki wyszukiwań", (s) => s.wyniki_wyszukiwania],
  ["wyszukiwania z wynikiem", (s) => s.wyszukiwania_z_wynikiem],
  ["otwarte po wyszukaniu", (s) => s.otwarte_po_wyszukaniu],
];
const W = 30;
const cell = (v: string | number | null) => String(v ?? "-").padStart(8);
/** BZP/BK of one number, for the compact per-period and per-account tables. */
const pair = (s: Record<Source, Stats>, f: (x: Stats) => number) => `${f(s.bzp)}/${f(s.bk)}`.padStart(9);
const COMPACT: [string, (x: Stats) => number][] = [
  ["listy", (x) => x.lista_wystapienia],
  ["otwarte", (x) => x.otwarte],
  ["ocen.AI", (x) => x.ocenione],
  ["opinia+", (x) => x.opinie.interesuje],
  ["opinia−", (x) => x.opinie.nie_interesuje],
  ["dalej", (x) => x.dokumenty + x.plan + x.sledzenie + x.pisma],
  ["wyniki", (x) => x.wyniki_wyszukiwania],
];

/** The report as the owner reads it on the host: one table per source, then per period and per account (BZP/BK). */
export function render(r: Report): string {
  const out = [
    `Źródła ofert od ${r.od} do ${r.do} (UTC): BZP i Baza Konkurencyjności (BK)`,
    `wyszukiwania: ${r.pokrycie.wyszukiwania}, z zapisanym wynikiem: ${r.pokrycie.wyszukiwania_z_zapisem} ` +
      "(wyniki wyszukiwań tylko przy włączonym zapisie przebiegu)",
    "",
    `${"".padEnd(W)}${cell("BZP")}${cell("BK")}`,
    ...ROWS.map(([label, f]) => `${label.padEnd(W)}${cell(f(r.razem.bzp))}${cell(f(r.razem.bk))}`.trimEnd()),
  ];
  const kw = Math.max(12, ...r.konta.map((k) => k.konto.length + 1), ...(r.podaz?.konta ?? []).map((k) => k.konto.length + 1));
  const compact = (title: string, rows: { key: string; s: Record<Source, Stats> }[]) => {
    out.push("", `${title} (BZP/BK)`, `${"".padEnd(kw)}${COMPACT.map(([h]) => h.padStart(9)).join("")}`);
    for (const { key, s } of rows) out.push(`${key.padEnd(kw)}${COMPACT.map(([, f]) => pair(s, f)).join("")}`);
  };
  compact(r.po === "day" ? "dni" : "tygodnie (od poniedziałku)", r.okresy.map((o) => ({ key: o.okres, s: o })));
  compact("konta", r.konta.map((k) => ({ key: k.konto, s: k })));
  if (r.podaz) {
    out.push("", `podaż teraz: otwarte BZP ${r.podaz.otwarte.bzp}, BK ${r.podaz.otwarte.bk}; w profilu konta (BZP/BK):`);
    for (const k of r.podaz.konta) out.push(`${k.konto.padEnd(kw)}${`${k.w_profilu.bzp}/${k.w_profilu.bk}`.padStart(9)}`);
  }
  if (r.powody.length) {
    out.push("", "powody opinii (najnowsze najpierw):");
    for (const p of r.powody.slice(0, 30))
      out.push(`  ${p.dzien} ${p.konto} ${p.zrodlo.toUpperCase()} ${p.karta} ${p.interesuje ?? "-"}/${p.moge ?? "-"}: ` +
        p.powod.replace(/\s+/g, " ").slice(0, 160));
  }
  return out.join("\n");
}

/** One line for `przetargi usage`. */
export function line(r: Report, days: number): string {
  const { bzp, bk: b } = r.razem;
  return `źródła, ostatnie ${days} dni: listy BZP ${bzp.lista_wystapienia}, BK ${b.lista_wystapienia} (BK ${b.udzial_proc}%); ` +
    `otwarte BZP ${bzp.otwarte}, BK ${b.otwarte}; ocenione AI BZP ${bzp.ocenione}, BK ${b.ocenione}; ` +
    `opinie +/− BZP ${bzp.opinie.interesuje}/${bzp.opinie.nie_interesuje}, BK ${b.opinie.interesuje}/${b.opinie.nie_interesuje}`;
}
