// The EU funds portal (ADR 0007 § 3): every open and planned call of the Polish EU programmes. The list answers only to the
// search form of its own page (an anti-forgery token and a cookie); asked again with the portal's filters it says which
// calls are for small and medium companies and where. A call's page has one fixed template of headings.
import _ from "lodash";
import { z } from "zod";
import { https } from "../platforms/core.ts";
import { all, dom, lines, one, scrub, text } from "../platforms/html.ts";
import { PROVINCES } from "../profile.ts";
import { applicants, deadlineOf, type File, type Grant, type Item, ok, OffShape, type Role, type Searcher, type Section, sha, type Source } from "./core.ts";

const HOST = "www.funduszeunijne.gov.pl";
const PAGE = https(HOST, "/strony/skorzystaj/nabory/");
const SEARCH = https(HOST, "/umbraco/surface/FiltersSurface/GetNabory");
const MAX_PAGES = 60; // pages of one listing: a list this long means the filter was ignored (11 000 closed calls)

const WHO = /^Kto może składać wnioski/i;
// the headings read, with what their files are; every other one (questions and answers, contacts) is left out (G8)
const HEADINGS: [RegExp, Role | null][] = [
  [WHO, null],
  [/^Na co można otrzymać/i, null],
  [/^Poziom dofinansowania/i, null],
  [/^Jaka jest pula środków/i, null],
  [/^Planowany termin rozstrzygnięcia/i, null],
  [/^Miejsce składania/i, null],
  [/^Sposób składania/i, null],
  [/^Kryteria wyboru/i, "criteria"],
  [/^Regulamin naboru/i, "regulation"],
  [/^Wzór wniosku o (?:dofinansowanie|objęcie)/i, "form"],
  [/^Wzór umowy/i, null],
  [/^Jakie środki odwoławcze/i, null],
  [/^Linki/i, null],
];
const ENDS = /^(?:Pytania i odpowiedzi|Komunikaty|Dokumenty archiwalne)|kontakt|telefon|mail|punkt informacyjny/i;

// --- the list ---

interface Row {
  path: string;
  title: string;
  programme: string;
  from: string | null;
  to: string | null;
}

/** 31.12.2026 → 2026-12-31 */
const day = (s: string | undefined) => (s ? s.split(".").reverse().join("-") : null);

/** One answer of the list: its calls, the total it states, its number of pages. */
export function parseList(html: string): { rows: Row[]; total: number; pages: number } {
  const d = dom(html);
  const rows = all("#applications-list > li", d).flatMap((li): Row[] => {
    const a = one("a.title", li);
    const path = a?.attribs.href ?? "";
    if (!a || !path.startsWith("/nabory/")) return [];
    const dates = text(one(".date", li) ?? li);
    return [{ path, title: text(a), programme: text(one(".info", li) ?? li),
      from: day(/od\s+(\d\d\.\d\d\.\d{4})/.exec(dates)?.[1]), to: day(/do\s+(\d\d\.\d\d\.\d{4})/.exec(dates)?.[1]) }];
  });
  const head = one(".filter-headline b", d);
  const total = /^([\d\s]+) ogłosze/.exec(head ? text(head) : "")?.[1].replace(/\s/g, "");
  const pages = all(".pagination-container small", d).map((s) => /z (\d+)/.exec(text(s))?.[1]).find(Boolean);
  if (total === undefined) throw new OffShape("the list states no total");
  return { rows, total: Number(total), pages: Number(pages ?? 1) };
}

/** The page's filters by alias and label, as its own script holds them, and the form's token. */
export function parsePage(html: string): { token: string; id: string; filter: (alias: string, label: string) => string } {
  const token = one("input[name=__RequestVerificationToken]", dom(html))?.attribs.value;
  const id = /var id = '(\d+)'/.exec(html)?.[1];
  const groups = /var arrFilters = "([^"]+)"/.exec(html)?.[1];
  const values = /var filterValuesDictionary = \$\.parseJSON\('(\{.*?\})'\)/s.exec(html)?.[1];
  if (!token || !id || !groups || !values) throw new OffShape("the list page holds no token or filters");
  const group = new Map(groups.split("/").map((g) => g.split("=").reverse() as [string, string]));
  const value = z.record(z.string(), z.string()).parse(JSON.parse(values));
  return {
    token,
    id,
    filter: (alias, label) => {
      const [g, v] = [group.get(alias), value[alias + label]];
      if (!g || !v) throw new OffShape(`no filter ${alias} „${label}”`);
      return `${g}=${v}`;
    },
  };
}

/** Every call of one filtered list; `complete` when as many as it states were read. */
async function listing(http: Searcher, { token, id }: { token: string; id: string }, filters: string[]): Promise<{ rows: Row[]; complete: boolean }> {
  const rows = new Map<string, Row>();
  let total = 0;
  for (let page = 1, pages = 1; page <= pages; page++) {
    const form = new URLSearchParams({
      id, hashUrl: [...filters, ...(page > 1 ? [`strona=${page}`] : [])].join("/"), typeOfDate: "Data ostatniej publikacji",
      partialName: "MIRNaboryWnioskow2Items", ctResultPagesAlias: "MIRNaboryWnioskow", lang: "pl",
      __RequestVerificationToken: token, reCaptchaToken: "",
    });
    const l = parseList(ok(await http.search(SEARCH, form)).text);
    [total, pages] = [l.total, l.pages];
    if (pages > MAX_PAGES) throw new OffShape(`${pages} pages for ${filters.join("/")}: the filter was ignored`);
    for (const r of l.rows) rows.set(r.path, r);
  }
  return { rows: [...rows.values()], complete: rows.size === total };
}

// --- a call's page ---

/** A call's page → its sections and files. Throws OffShape when the template's main heading is missing. */
export function parseDetail(html: string, url: string): { sections: Section[]; files: File[] } {
  const sections: Section[] = [];
  const files: File[] = [];
  for (const block of all("#mainText .textBlock", dom(html))) {
    let at: { heading: string; role: Role | null; nodes: typeof block.children } | null = null;
    const close = () => {
      if (!at) return;
      const links = all("a[href]", at.nodes).flatMap((a) => {
        const to = URL.parse(a.attribs.href.trim(), url);
        return to && /^https?:$/.test(to.protocol) ? [{ text: scrub(text(a)) || to.hostname, url: to.href }] : [];
      });
      const section = { heading: at.heading, text: scrub(lines(at.nodes)), links: _.uniqBy(links, "url") };
      if (section.text || section.links.length) sections.push(section);
      const role = at.role;
      if (role) files.push(...section.links.map((l) => ({ role, name: l.text, url: l.url })));
      at = null;
    };
    for (const n of block.children) {
      const heading = "name" in n && n.name === "h3" ? text(n) : null;
      const known = heading === null ? undefined : HEADINGS.find(([h]) => h.test(heading));
      if (heading !== null && (known || ENDS.test(heading))) close();
      if (known) at = { heading: heading!, role: known[1], nodes: [] };
      else if (at) at.nodes.push(n); // an editor's own sub-heading stays in the section it is under
    }
    close();
  }
  if (!sections.some((s) => WHO.test(s.heading))) throw new OffShape(`${url}: no „Kto może składać wnioski?”`);
  return { sections, files: _.uniqBy(files, "url") };
}

const REGION = "MIRFiszkaFiltryWojewodztwo";
const STATES: [string, boolean][] = [["aktualny", false], ["planowany", true]];

async function list(http: Searcher): Promise<{ items: Item[]; complete: boolean }> {
  const page = parsePage(ok(await http.get(PAGE)).text);
  const { filter } = page;
  const items: Item[] = [];
  let complete = true;
  for (const [label, planned] of STATES) {
    const state = filter("MIRFiszkaFiltryStannaboru", label);
    const ask = async (...more: string[]) => {
      const l = await listing(http, page, [state, ...more]);
      complete &&= l.complete;
      return l.rows;
    };
    const rows = await ask();
    const paths = async (f: string) => new Set((await ask(f)).map((r) => r.path));
    const sme = await paths(filter("MIRFiszkaFiltryTypBeneficjenta", "Mikro, małe i średnie przedsiębiorstwa"));
    if (rows.length > 10 && sme.size === rows.length) throw new OffShape("the filter for small companies was ignored");
    const regions = new Map<string, Set<string>>([["PL", await paths(filter(REGION, "cała Polska"))]]);
    for (const [code, name] of Object.entries(PROVINCES)) regions.set(code, await paths(filter(REGION, name.replace("-", " - "))));
    for (const r of rows) {
      const where = [...regions].filter(([, has]) => has.has(r.path)).map(([code]) => code);
      const row = { ...r, planned, sme: sme.has(r.path), where: where.includes("PL") || where.length === regions.size - 1 ? ["PL"] : where };
      items.push({ key: `fe:${r.path.split("/")[2]}`, sha: sha(row), load: () => load(http, row) });
    }
  }
  return { items, complete };
}

async function load(http: Searcher, r: Row & { planned: boolean; sme: boolean; where: string[] }): Promise<Grant> {
  const url = https(HOST, r.path);
  const { sections, files } = parseDetail(ok(await http.get(url)).text, url);
  const who = sections.find((s) => WHO.test(s.heading))!.text;
  return {
    url, title: r.title, programme: r.programme || null, kind: "grant", planned: r.planned, opens_on: r.from, ...deadlineOf(r.to),
    regions: r.where.length ? r.where : null, ...applicants(r.sme, who, [r.title, ...sections.map((s) => s.text)].join("\n")), sections, files,
  };
}

export const FE: Source = {
  id: "fe",
  name: "Portal Funduszy Europejskich, Ministerstwo Funduszy i Polityki Regionalnej",
  licence: "informacja sektora publicznego, dane przetworzone",
  DOMAINS: [HOST],
  SEARCHES: [SEARCH],
  list,
};
