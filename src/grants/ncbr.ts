// NCBR, the research and development agency (ADR 0007 § 3): one JSON list of its calls on gov.pl, and on each call's page the
// regulation, the application form and its instructions as files.
import _ from "lodash";
import { z } from "zod";
import { https } from "../platforms/core.ts";
import { all, dom, leading, lines, scrub } from "../platforms/html.ts";
import { type Applicants, deadlineOf, type File, type Grant, type Item, ok, OffShape, type Role, type Searcher, sha, type Source } from "./core.ts";

const HOST = "www.gov.pl";
const LIST = https(HOST, "/api/data/competition-search");
const SIZE = 500; // the whole list (376 calls on 2026-12-19) in one answer

/** A JSON list written as a string inside the JSON, as the API gives some fields. */
const inner = <T extends z.ZodType>(of: T) =>
  z.string().nullish().transform((s) => JSON.parse(s || "[]") as unknown).pipe(z.array(of));
const CALL = z.object({
  name: z.string(),
  path: z.string().startsWith("/web/ncbr/"),
  description: z.string().nullish(),
  budget: z.string().nullish(),
  status: z.string(),
  typesOfApplicant: inner(z.string()),
  dates: inner(z.object({ name: z.string(), value: z.string() })),
  applicationsStartDate: z.string().nullish(),
  applicationsEndDate: z.string().nullish(),
});
type Call = z.infer<typeof CALL>;
export const ANSWER = z.object({ totalElements: z.int(), content: z.array(CALL) });

const WHO: Record<string, string> = {
  micro: "mikroprzedsiębiorstwa", sme: "małe i średnie przedsiębiorstwa", large_enterprise: "duże przedsiębiorstwa", consortium: "konsorcja",
  research_unit: "jednostki naukowe", university: "uczelnie", ngo: "organizacje pozarządowe", public_institution: "instytucje publiczne",
  individual: "osoby fizyczne", scientist: "naukowcy",
};
const NO_FUNDING = /nie jest przyznawane dofinansowanie/i; // a call for research topics, not for money

export function who(types: string[]): Applicants {
  if (!types.length) return { company: "check", why: "źródło nie podaje, kto może składać wnioski" };
  const names = `wnioskodawcy: ${types.map((t) => WHO[t] ?? t).join(", ")}`;
  return { company: types.includes("sme") || types.includes("micro") ? "yes" : "no", why: names };
}

/** What a file is, from its name on the page; null: not read (contracts, declarations, surveys). */
function role(name: string): Role | null {
  if (/umow/i.test(name)) return null;
  if (/wzór wniosku|instrukcja wypełni|model finansowy|formularz wniosku/i.test(name)) return "form";
  if (/regulamin/i.test(name)) return "regulation";
  return /kryteri|kwalifikowalno|podstawowe informacje|ogłoszenie|dla wnioskodawców|zakres tematyczny/i.test(name) ? "criteria" : null;
}

/** The files of a call's page. */
export function parseFiles(html: string, url: string): File[] {
  return _.uniqBy(all("a.file-download[href]", dom(html)).flatMap((a): File[] => {
    const name = leading(a);
    const r = role(name);
    return r ? [{ role: r, name, url: new URL(a.attribs.href, url).href }] : [];
  }), "url");
}

function grant(c: Call, url: string, files: File[]): Grant {
  const { company, why } = who(c.typesOfApplicant);
  const section = (heading: string, text: string) => ({ heading, text: scrub(text), links: [] });
  return {
    url, title: c.name.trim(), programme: "NCBR", planned: c.status === "ANNOUNCED",
    opens_on: c.applicationsStartDate?.slice(0, 10) ?? null, ...deadlineOf(c.applicationsEndDate), regions: ["PL"], company, why,
    sections: [
      section("Kto może składać wnioski?", why.replace(/^wnioskodawcy: /, "")),
      section("Na co można otrzymać dofinansowanie?", lines(dom(c.description ?? "").children)),
      section("Jaka jest pula środków na nabór wniosków?", c.budget?.trim() ?? ""),
      section("Harmonogram", c.dates.map((d) => `${d.name}: ${d.value.slice(0, 16).replace("T", " ").replace(" 00:00", "")}`).join("\n")),
    ].filter((s) => s.text),
    files,
  };
}

async function list(http: Searcher, now: Temporal.Instant): Promise<{ items: Item[]; complete: boolean }> {
  const answer = ANSWER.safeParse(ok(await http.get(LIST, { type: "NCBR", language: "pl", page: 0, size: SIZE })).json());
  if (!answer.success) throw new OffShape("the list of calls");
  const { content, totalElements } = answer.data;
  // the status says "in progress" for calls long past their end: the date decides
  const future = (c: Call) => {
    const { deadline } = deadlineOf(c.applicationsEndDate);
    return deadline === null || Temporal.Instant.compare(deadline, now) > 0;
  };
  const items = content
    .filter((c) => ["ANNOUNCED", "APPLICATIONS_IN_PROGRESS"].includes(c.status) && future(c) && !NO_FUNDING.test(c.budget ?? ""))
    .map((c) => {
      const url = https(HOST, c.path);
      return { key: `ncbr:${c.path.slice("/web/ncbr/".length)}`, sha: sha(c),
        load: async () => grant(c, url, parseFiles(ok(await http.get(url)).text, url)) };
    });
  return { items, complete: content.length === totalElements };
}

export const NCBR: Source = {
  id: "ncbr",
  name: "Narodowe Centrum Badań i Rozwoju (gov.pl)",
  licence: "CC BY-SA 4.0, dane przetworzone",
  DOMAINS: [HOST],
  SEARCHES: [],
  list,
};
