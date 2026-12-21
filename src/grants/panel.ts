// What the grants panel shows (ADR 0008 § 4): the calls, by the same `select` as find_grants, and the person's saved company data and
// applications, read-only: they are prepared with the person's Claude. Only facts, in the shapes of panel-api.ts; the days are
// computed here, in Warsaw.
import _ from "lodash";
import type { CallsBody, GrantsPanelState, PanelCalls, Served } from "../panel-api.ts";
import type { Call } from "../service.ts";
import * as calls from "./calls.ts";
import * as service from "./service.ts";

const deadline = (k: Parameters<typeof service.due>[0], now: Temporal.Instant) => {
  const d = service.due(k, now);
  return d && { day: d.day.toString(), time: d.time, days_left: d.left };
};
const day = (iso: string) => service.warsaw(iso).toPlainDate().toString();
/** On one line, a list's dashes dropped. */
const flat = (s: string, max: number) => service.cut(s.replace(/^\s*[-–•]\s+/gm, "").replace(/\s*\n\s*/g, " "), max);

/** The first of `headings` the call has a text for, by find_grants' rule (`service.said`). */
const about = (k: calls.Call, max: number, ...headings: RegExp[]) => {
  const said = headings.map((h) => service.said(k, h)).find(Boolean);
  return said ? flat(said, max) : null;
};
/** A call whose title is „Kredyt …” gives a credit the subsidy partly repays (BGK's FENG credits), so it is not called a grant. */
const kindOf = (k: calls.Call) => (k.kind === "grant" && /^(?:\d+\.\d+ )?Kredyt\b/.test(k.title) ? ("credit" as const) : k.kind);
/** The fragments the rule on companies quotes („…”) are cut anywhere: here from a whole word to a whole word. */
export const wholeWords = (why: string) => why.replace(/„…\S*\s+/g, "„… ").replace(/\s+\S*…”/g, " …”");
/** Shorter than what Claude is told (service.gaps): the kinds of support a person may miss here. */
const missing = () => [...calls.SOURCES.filter((s) => !calls.active().includes(s)).map((s) => `${s.name}: tego źródła teraz nie odczytujemy`), "dofinansowanie szkoleń i dotacje z urzędów pracy", "wojewódzkie fundusze ochrony środowiska", "nabory tylko ze strony PARP i programy PFR",
  "programy gmin", calls.lends() ? "pożyczki i gwarancje spoza funduszy UE" : "pożyczki i gwarancje", "ulgi podatkowe"];

/** „Nabory”: every call that fits, the best first, and how many are left out for what reason (G2). */
export async function list(c: Call, a: CallsBody): Promise<PanelCalls> {
  const s = await service.select(c.conn, c.now, { regions: a.region ? [a.region] : [], query: a.query, rodzaj: a.kind });
  return {
    calls: s.fit.map(({ k, where }) => {
      const source = calls.SOURCES.find((x) => x.id === k.source);
      return {
        id: k.key, title: k.title, url: k.url, kind: kindOf(k), planned: k.planned, opens_on: k.opens_on, deadline: deadline(k, c.now),
        regions: service.regionsOf(k), company: k.company === "yes" ? "yes" : "check", who: wholeWords(flat(k.company_why, 320)), what: about(k, 220, service.WHAT, service.TERMS),
        amount: about(k, 250, service.UP_TO), pool: about(k, 120, service.POOL),
        source: source ? calls.nameOf(source) : k.source, licence: source?.licence ?? "", read_on: day(k.fetched_at), only_in_documents: where === 2,
      };
    }),
    left_out: _.orderBy(s.left_out, "count", "desc"),
    stale: (await service.stale(c)).map((x) => ({ source: calls.nameOf(x.source), listed_on: x.listed_at && day(x.listed_at) })),
    missing: missing(),
  };
}

const LABELS: Record<string, string> = { forma_prawna: "Forma prawna", pkd: "Czym firma się zajmuje (PKD)", rok_zalozenia: "Rok założenia", zatrudnienie: "Zatrudnienie (pełne etaty)",
  obrot_pln: "Obrót w ostatnim roku", suma_bilansowa_pln: "Suma bilansowa", powiazania: "Powiązania z innymi firmami", pomoc_de_minimis: "Dotychczasowa pomoc de minimis",
  plany: "Plany", fakty: "Fakty do wniosków" };
const pln = (n: number) => `${n.toLocaleString("pl-PL")} zł`;
type Plan = NonNullable<service.Company["plany"]>[number];
const plan = (p: Plan) => [p.co, p.po_co && `po co: ${p.po_co}`, p.koszt_pln !== undefined && `koszt ok. ${pln(p.koszt_pln)}`, p.wklad_wlasny_pln !== undefined && `własne pieniądze: ${pln(p.wklad_wlasny_pln)}`,
  p.wojewodztwo && `województwo ${p.wojewodztwo}`, p.start && `start: ${p.start}`, p.juz_zamowione && "coś już zamówiono albo zapłacono"].filter(Boolean).join("; ");

/** The saved company data as lines to read, in the order of `LABELS`. */
const facts = (doc: service.Company) =>
  Object.entries(LABELS).filter(([key]) => key in doc).map(([key, label]) => {
    const v = doc[key as keyof service.Company]!;
    const values = key === "plany" ? (v as Plan[]).map(plan) : Array.isArray(v) ? (v as string[]) : [typeof v === "number" && key.endsWith("_pln") ? pln(v) : String(v)];
    return { label, values };
  }).filter((f) => f.values.length);

// who does it, in Claude's words to the tool → as the person reads it; anything else (księgowość, bank) as it is
const WHO: Record<string, string> = { osoba: "Ty", claude: "Claude", agent: "Claude", ai: "Claude" };

/** „Moje wnioski”: every application with what is still open in it. */
export async function state(c: Call): Promise<Omit<GrantsPanelState, Served>> {
  const applications = [];
  for (const a of await c.store.grantApplications()) {
    const s = a.snapshot as service.Snapshot;
    const k = await calls.one(c.conn, a.call_key, c.now);
    const items = await service.items(c, a.call_key);
    const [needs, questions] = _.partition(items, { rodzaj: "wymaganie" });
    const count = (of: typeof items) => ({ done: of.filter((i) => i.stan === "gotowe").length, total: of.length });
    const sent = service.SENT.includes(a.status);
    applications.push({
      id: a.call_key, title: s.title, url: s.url, status: service.plainWords(a.status), closed: !k?.open, deadline: deadline(k ?? s, c.now),
      changed: sent || !k?.open ? null : await service.changed(c, s, k), requirements: count(needs), questions: count(questions),
      open: sent ? [] : _.sortBy(items.filter((i) => i.stan !== "gotowe"), [(i) => (i.stan === "niespelnione" ? 0 : i.rodzaj === "wymaganie" ? 1 : 2), (i) => i.termin ?? "9"])
        .map((i) => ({ kind: i.rodzaj === "wymaganie" ? ("requirement" as const) : ("question" as const), text: flat(i.tresc, 300), missing: i.brakuje ?? null, who: i.kto ? (WHO[i.kto.toLowerCase()] ?? i.kto) : null,
          due: i.termin ?? null, unmet: i.stan === "niespelnione" })),
    });
  }
  const company = await c.store.grantCompany<service.Company>();
  return { company: company ? facts(company.doc) : [], applications, recording: await c.store.recording(), lends: calls.lends() };
}
