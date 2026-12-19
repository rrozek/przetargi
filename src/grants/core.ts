// What a grant source is and what it yields (ADR 0007 § 3), and the one rule on whether a company may apply (§ 4).
import { createHash } from "node:crypto";
import _ from "lodash";
import type { Getter, Page } from "../platforms/core.ts";
import { WARSAW } from "../platforms/match.ts";

export interface Link {
  text: string;
  url: string;
}

/** One heading of the source with its text as published (contact data removed) and the links in it. */
export interface Section {
  heading: string;
  text: string;
  links: Link[];
}

/** What a document is for; only these are read (contract templates and annexes stay links). */
export const ROLES = ["regulation", "form", "criteria"] as const;
export type Role = (typeof ROLES)[number];
export interface File {
  role: Role;
  name: string;
  url: string;
}

/** What a file is, from the name an institution gives it; null: not read (contracts, declarations, surveys). */
export function roleOf(name: string): Role | null {
  if (/umow/i.test(name)) return null;
  if (/wzór wniosku|instrukcja wypełni|model finansowy|formularz wniosku/i.test(name)) return "form";
  if (/regulamin/i.test(name)) return "regulation";
  return /kryteri|kwalifikowalno|podstawowe informacje|ogłoszenie|dla wnioskodawców|zakres tematyczny/i.test(name) ? "criteria" : null;
}

/** Whether companies are among the applicants: `check` when the source does not say it clearly. */
export const COMPANY = ["yes", "check", "no"] as const;
export type Company = (typeof COMPANY)[number];
export interface Applicants {
  company: Company;
  why: string; // the words that decided it, shown to the person
}

/** What the company gets: a grant, a loan to pay back (a part may be written off), or a guarantee of a bank's loan. */
export const KIND = ["grant", "loan", "guarantee"] as const;
export type Kind = (typeof KIND)[number];

/** A call for applications as stored. */
export interface Grant extends Applicants {
  url: string;
  title: string;
  programme: string | null;
  kind: Kind;
  planned: boolean;
  opens_on: string | null; // YYYY-MM-DD
  deadline: string | null; // an instant; a day without an hour ends at the next Warsaw midnight
  deadline_exact: boolean; // false: the source gives the day only
  regions: string[] | null; // PL02–PL32, ["PL"] for the whole country, null when the source does not say
  sections: Section[];
  files: File[];
}

/** One row of a source's list; `sha` changes when the list's row does, `load` reads the whole call. */
export interface Item {
  key: string;
  sha: string;
  load(): Promise<Grant>;
}

/** The network of a source: pages, and the search forms it declares (http.ts `Http`). */
export interface Searcher extends Getter {
  search(url: string, form: URLSearchParams | FormData): Promise<Page>;
}

export interface Source {
  id: string; // the prefix of its calls' keys
  name: string;
  licence: string; // the re-use note that goes with its text
  DOMAINS: readonly string[];
  SEARCHES: readonly string[]; // exact addresses `search` may ask
  /** Every open and planned call. `complete`: the source's own total was reached, so a missing call is gone (G6). */
  list(http: Searcher, now: Temporal.Instant): Promise<{ items: Item[]; complete: boolean }>;
}

/** A page or answer off the shape the source's module expects: the source changed. */
export class OffShape extends Error {
  override name = "OffShape";
}

/** The words of a text in any case, without Polish marks; „B+R” is one word, and so is „start-up”. */
export const listed = (s: string) => _.deburr(s).toLowerCase().replace(/start-up/g, "startup").match(/(?<!\p{L})b\+r(?!\p{L})|[\p{L}\p{N}]+/gu) ?? [];
/** A text as it is searched: its distinct words, each between spaces. */
export const words = (s: string) => ` ${_.uniq(listed(s)).join(" ")} `;

const ENDING = /(?:eci[eau]?|iami|iach|ami|ach|iem|ow|om|em|ej|ek|[yi]mi|[yi]ch|[yi]m|ego|emu|i[aeu]|j[aei]|[aeiouy])$/;
/** What to look for in `words` for each word a person typed: the word without its ending, so that „maszyna” finds „maszyn” and „zaliczka”
 * finds „zaliczek”; a word of up to three letters („AI”) only whole. */
export const lookups = (query: string) => listed(query).map((w) => {
  if (w.length <= 3) return ` ${w} `;
  const cut = w.replace(ENDING, "");
  const stem = cut !== w && cut.length > 5 ? cut.replace(/k$/, "") : cut;
  return ` ${stem.length >= 4 ? stem : w}`;
});

export const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** A page's final 200 answer, else an error naming the address. */
export function ok(r: Page): Page {
  if (r.status !== 200) throw new Error(`HTTP ${r.status} for ${r.url}`);
  return r;
}

/** A source's deadline without a zone (a day, or a time) as Warsaw time. A day, also one written as midnight, counts to
 * its end. */
export function deadlineOf(naive: string | null | undefined): { deadline: string | null; deadline_exact: boolean } {
  if (!naive) return { deadline: null, deadline_exact: false };
  const at = Temporal.PlainDateTime.from(naive);
  const exact = at.hour !== 0 || at.minute !== 0;
  const end = exact ? at : at.toPlainDate().add({ days: 1 }).toPlainDateTime();
  return { deadline: end.toZonedDateTime(WARSAW).toInstant().toString(), deadline_exact: exact };
}

// the text only says where the list of applicants is
const ELSEWHERE = /(?:wyszczególnion|wskazan|wymienion|określon)\p{L}* w (?:SzOP|SZOP|Szczegółow|regulaminie)/u;
const LARGE_ONLY = /^duże przedsiębiorstwa\.?$/i;
// words under which an ordinary company may apply, beside the plain ones: a private clinic, a school's owner, a
// business support body; leaving one out hides a call, keeping it costs the agent one reading
const COMPANY_WORDS = new RegExp(
  ["MŚP", "MSP", "przedsiębior", "spółk(?:a|i) (?:prawa handlowego|kapitałow|handlow|cywiln)", "działalność gospodarcz", "start-?up", "osoby prawne",
    "wszystkie podmioty", "podmioty lecznicze", "otoczenia biznesu", "ośrod\\p{L}+ innowacji", "ekonomii społecznej",
    "organ\\p{L}* prowadząc", "podmiot\\p{L}* (?:prowadząc|wykonując|świadcząc|gospodarcz)"].join("|"),
  "iu",
);

const OTHERS = /samorząd|administracj|nauk|uczeln|badawcz|organizacj|instytucj|publiczn|społeczn|osoby prawne|wszystkie podmioty|lecznic|szk[oó]ł|rybac/i;
/** Whether a text on who may apply names companies and nobody else: such a call is meant for them, not only open to them. */
export const onlyCompanies = (who: string) => COMPANY_WORDS.test(who) && !OTHERS.test(who);

/** ADR 0007 § 4 for a source that tags calls for small and medium companies: `who` is its text on who may apply, `whole` the
 * call's whole text (a non-competitive call often says so only beside its criteria). */
export function applicants(tagged: boolean, who: string, whole: string): Applicants {
  if (/niekonkurencyjn/i.test(whole) && !/(?<!nie)konkurencyjn/i.test(whole)) return { company: "no", why: "nabór niekonkurencyjny: wnioskodawca jest wskazany z góry" };
  if (LARGE_ONLY.test(who.trim())) return { company: "no", why: `wnioskodawcy: „${who.trim()}”` };
  const m = COMPANY_WORDS.exec(who);
  const words = m ? `wnioskodawcy: „…${who.slice(Math.max(0, m.index - 40), m.index + 100).replace(/\s+/g, " ").trim()}…”` : "";
  if (tagged && m) return { company: "yes", why: `źródło oznacza nabór jako dla MŚP; ${words}` };
  if (tagged) return { company: "check", why: "źródło oznacza nabór jako dla MŚP, ale opis wnioskodawców nie wymienia firm" };
  if (m) return { company: "check", why: `${words}; źródło nie oznacza naboru jako dla MŚP` };
  if (who.length < 200 && ELSEWHERE.test(who)) return { company: "check", why: `źródło odsyła do innego dokumentu: „${who.slice(0, 140).replace(/\s+/g, " ").trim()}”` };
  if (!who.trim()) return { company: "check", why: "źródło nie podaje, kto może składać wnioski" };
  return { company: "no", why: `wśród wnioskodawców nie ma firm: „${who.slice(0, 140).replace(/\s+/g, " ").trim()}”` };
}
