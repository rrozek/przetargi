// A user's profile and feedback lines (stored by the server, `store.UserStore`): validation, the effective profile,
// screening, the company dossier's schema (docs/architecture.md § Profile, § Feedback line; ADR 0004 § 3.6, § 3.7).
import { readFileSync } from "node:fs";
import _ from "lodash";
import { RE2JS } from "re2js";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";
import { logFailure } from "./log.ts";
import { PROFILE_EXAMPLE } from "./paths.ts";

export const POOLS = ["core", "explore"] as const; // core is checked first
export type Pool = (typeof POOLS)[number];
export const CHIPS = ["cpv", "buyer_id", "keyword"] as const;
export type Chip = (typeof CHIPS)[number];
export const REJECTED = "odrzucone przez Ciebie";
export const OUT_OF_PROFILE = "poza profilem";
export const OUTSIDE_REGION = "poza regionem"; // `region.outside = "hide"` (ADR 0006 § 6)
// BZP's organizationProvince: PL + the TERYT voivodeship code (BK's province names map onto the same codes)
export const PROVINCES: Record<string, string> = {
  PL02: "dolnośląskie", PL04: "kujawsko-pomorskie", PL06: "lubelskie", PL08: "lubuskie", PL10: "łódzkie",
  PL12: "małopolskie", PL14: "mazowieckie", PL16: "opolskie", PL18: "podkarpackie", PL20: "podlaskie",
  PL22: "pomorskie", PL24: "śląskie", PL26: "świętokrzyskie", PL28: "warmińsko-mazurskie", PL30: "wielkopolskie",
  PL32: "zachodniopomorskie",
};
export const REGION_OUTSIDE = ["lower", "hide"] as const; // a notice from outside the region: ranked lower, or hidden
const NEGATION = /nie (stawia|wymaga)/i; // a licence phrase within 60 chars after this is not a requirement

// Bounds that keep one profile from stalling the shared process (ADR 0001 S7, review 10 H1/M3): every list is screened
// against every open notice, every number enters the card arithmetic; max_cards: the product's „up to 40 cards”
export const MAX_PHRASES = 30;
export const MAX_PHRASE_LEN = 200;
export const MAX_ITEMS = 50; // a list of CPV prefixes or title stems
export const MAX_ITEM_LEN = 200; // one entry of it
export const MAX_REFERENCES = 20; // [company]: the person's own words
export const MAX_REFERENCE_LEN = 1000;
export const MAX_COMPANY_TEXT = 4000;
export const MAX_CHIPS = 20; // exclude + boost values on one feedback line
export const STARTER_CARDS = 15; // few enough to rate in one sitting

// Questions the short onboarding leaves for later (owner decision 2026-12-13: "po pierwszych danych wyświetlić już
// użytkownikowi podstawowe dopasowania, a … jego profil aktualizować na bieżąco"). The starter profile lists every id
// in `domyslne`; a question is due once the person has rated `after` cards (licences at once: the starter's licence
// phrases can hide a whole trade, and an empty set gives nothing to rate) (`good`: rated good) and is asked until a
// saved profile drops its id. Order = priority: what changes the cards most comes first.
export const QUESTIONS = [
  { id: "uprawnienia", after: 0, good: 0, klucze: ["exclude.phrases"],
    pytanie: "Czy masz uprawnienia zawodowe lub koncesje (np. budowlane, SEP, UDT, geodezyjne)? Przetargi, które ich " +
      "wymagają, a Ty ich nie masz, ukrywamy." },
  { id: "min_dni", after: 1, good: 0, klucze: ["limits.min_days_left"],
    pytanie: "Ile dni najmniej potrzebujesz na przygotowanie oferty?" },
  // ADR 0006 § 6 (owner 2026-12-18: ask "when the first list shows tenders far away or for on-site trades"): after one
  // rating once a served list holds works or spans REGION_SPREAD provinces (`listed`), else after `after`; at once when a
  // feedback reason says a tender is too far
  { id: "region", after: 6, listed: 1, good: 0, klucze: ["region"], when: /daleko|dojazd|dojeżdż|odległ|inn\p{L}* wojew/iu,
    pytanie: "Gdzie realnie wykonujesz zlecenia: w jakich województwach (np. pomorskie i kujawsko-pomorskie), czy w " +
      "całej Polsce? Przetargi spoza Twojego regionu pokażemy niżej albo ukryjemy, jak wolisz." },
  { id: "zainteresowania", after: 2, good: 0,
    klucze: ["company.interests", "rank.penalty_title_keywords", "rank.penalty_cpv", "rank.penalty_order_types"],
    pytanie: "Jakie zlecenia byłyby ciekawe, a jakie nudne, nawet jeśli dobrze płatne? Czego raczej nie chcesz " +
      "(pokażemy to niżej, nie ukryjemy)?" },
  { id: "referencje", after: 1, good: 1, klucze: ["company.references"],
    pytanie: "Jakie podobne zlecenia już zrealizowałaś/eś: dla kogo, co dokładnie (wykonanie, wdrożenie, " +
      "utrzymanie)? Bez kwot. Z tego ocenimy, czy spełniasz warunek doświadczenia." },
  // asked at once when the person says a tender is too big for them (`when` on a feedback reason)
  { id: "limit_kontraktu", after: 4, good: 0, klucze: ["limits.max_contract_pln"], when: /za (duż|wielk)|nie udźwig/iu,
    pytanie: "Jaki największy kontrakt realnie udźwigniesz? (nie wpływa na mniejsze przetargi)" },
  { id: "godziny_stawka", after: 3, good: 0, klucze: ["limits.hours_per_month", "limits.rate_pln_h"],
    pytanie: "Ile godzin w miesiącu możesz poświęcić na zlecenia z przetargów i jaka jest Twoja stawka godzinowa?" },
  { id: "nowe_obszary", after: 5, good: 0, klucze: ["pools.explore", "pools.core.share"],
    pytanie: "Czy chcesz też dostawać przetargi spoza swojej głównej branży, do spróbowania? Jakie obszary i jaka " +
      "część kart (np. co czwarta)?" },
  { id: "liczba_kart", after: 5, good: 0, klucze: ["limits.max_cards"],
    pytanie: "Ile kart przetargów chcesz dostawać za jednym razem (najwyżej 40)?" },
] as const;
export type Question = (typeof QUESTIONS)[number];
export const QUESTION_IDS = QUESTIONS.map((q) => q.id);
export const REGION_SPREAD = 3; // provinces on one served list that make the region question due early

/** The person's contract limit (netto), or null: no limit set. */
export const capOf = (limits: Pick<Profile["limits"], "max_contract_pln">): number | null => limits.max_contract_pln ?? null;

// --- Python regex semantics for the phrases a person stores (and the report's reason patterns) ---

const W = "[\\p{L}\\p{N}_]"; // Python's Unicode \w; JS \w is ASCII and misses „uprawnień”
const OUTSIDE: Record<string, string> = {
  "\\w": W,
  "\\W": `[^\\p{L}\\p{N}_]`,
  "\\b": `(?:(?<=${W})(?!${W})|(?<!${W})(?=${W}))`,
  "\\B": `(?:(?<=${W})(?=${W})|(?<!${W})(?!${W}))`,
};
const INSIDE: Record<string, string> = { "\\w": "\\p{L}\\p{N}_" };

/** A regex written for Python's `re` (Unicode \w, \b) as a JS RegExp with the `u` flag (plus `flags`). Memoized: a
 * stored phrase is compiled once per process, as Python's re cache did. Throws SyntaxError on what JS cannot compile. */
export const pyRegex = _.memoize(
  (src: string, flags = ""): RegExp => {
    let inClass = false;
    const js = src.replace(/\\.|\[|\]/gsu, (t) => {
      if (t === "[") inClass = true;
      else if (t === "]") inClass = false;
      return (inClass ? INSIDE : OUTSIDE)[t] ?? t;
    });
    return new RegExp(js, "u" + flags);
  },
  (src, flags = "") => `${flags}\u0000${src}`,
);

// --- the phrases a person stores: RE2, linear time ---
//
// A stored phrase is matched against open notices in the shared process, so it runs on RE2JS, whose time is linear in
// the text whatever the pattern (review B1: `\w*\w*\w*\w*!` on a 3000-character description held a backtracking engine,
// and every user's calls with it, for minutes). The phrase keeps Python `re` syntax; `re2Source` gives RE2 the meaning
// Python gives it, as far as RE2 (with RE2JS's linear lookbehinds, and no lookahead) can say it:
// - \w \W \d \D \s \S are Unicode as in Python (RE2's are ASCII); \uXXXX, \UXXXXXXXX and {,n} are spelled for RE2.
// - \b \B: RE2's are ASCII, and Python's Unicode ones need a lookahead. Before a token that always consumes a word
//   character (a letter, a digit, _, \w, \d) or a non-word one (a space, punctuation, \s, \W) the boundary is a
//   lookbehind; at the end of the pattern or of an alternative it consumes the next character (a match is only found and
//   located, never returned); before a group it moves into each alternative of the group. Anywhere else (before `.`, a
//   class, an optional token, a quantified group) it stays RE2's ASCII one, which differs from Python's only next to a
//   non-ASCII letter or digit.
// - $ (without the m flag) matches at the end and before a final newline, as in Python: at the end of the pattern or of
//   an alternative it consumes that newline (\n?\z); anywhere else it is refused. With the m flag RE2's $ is Python's.
// - Not in RE2, so refused as „zły regex”: lookahead (?= (?!, backreferences, possessive and atomic groups, \N{…}, the
//   (?a) (?L) (?u) flags, and \W \S inside a class (RE2 has no class difference to say Python's Unicode meaning there).
const WORD = "\\p{L}\\p{N}_";
const SPACE = "\\t-\\r\\x{1c}-\\x{20}\\x{85}\\p{Z}"; // str.isspace()
const RE2_OUTSIDE: Record<string, string> = {
  "\\w": `[${WORD}]`, "\\W": `[^${WORD}]`, "\\d": "\\p{Nd}", "\\D": "\\P{Nd}", "\\s": `[${SPACE}]`, "\\S": `[^${SPACE}]`,
  "\\Z": "\\z",
};
const RE2_INSIDE: Record<string, string> = { "\\w": WORD, "\\d": "\\p{Nd}", "\\D": "\\P{Nd}", "\\s": SPACE };
const BEFORE = { word: `(?<![${WORD}])`, other: `(?<=[${WORD}])` }; // \b right before a word / a non-word character
const NOT_BEFORE = { word: `(?<=[${WORD}])`, other: `(?<![${WORD}])` }; // \B there
const AT_END = `(?:(?<=[${WORD}])(?:[^${WORD}]|\\z)|(?<![${WORD}])[${WORD}])`; // \b consuming the next character
// one token of a Python pattern: \p{…}, \x{…}, \u…, an escape, a class, a group opener, `)`, `|`, a quantifier, a char
const TOKEN =
  /\\[pP]\{[^}]*\}|\\x\{[^}]*\}|\\u[0-9a-fA-F]{4}|\\U[0-9a-fA-F]{8}|\\.|\[\^?\]?(?:\\.|[^\]])*\]|\((?:\?(?:P<[^>]*>|<[=!]|[=!#>]|[aiLmsux-]*[:)]))?|\)|\||\{\d*(?:,\d*)?\}\??|[*+?]\??|./gsu;
const QUANTIFIER = /^(?:[*+?]|\{\d*,?\d*\}\??$)/u;
const OPTIONAL = /^(?:[*?]|\{0?(?:,|\}))/u; // a quantifier that allows zero repetitions
const MULTILINE = /^\(\?[aiLsux]*m/u; // a flag group that turns on m
const isGroup = (t: string) => t.startsWith("(") && !t.endsWith(")") && t !== "(?<=" && t !== "(?<!";

/** What a token always consumes: a word character, a non-word one, or either (null). */
function consumes(t: string | undefined): "word" | "other" | null {
  if (t === undefined) return null;
  if (t === "\\w" || t === "\\d") return "word";
  if (t === "\\W" || t === "\\s") return "other";
  if (/^\\[^\p{L}\p{N}_]$/u.test(t)) return "other"; // an escaped punctuation character
  if ([...t].length !== 1 || "()|.^$*+?{[".includes(t)) return null;
  return /^[\p{L}\p{N}_]$/u.test(t) ? "word" : "other";
}

const unicodeEscape = (t: string) => (/^\\[uU]/u.test(t) ? `\\x{${t.slice(2)}}` : t);

/** A Python `re` pattern in RE2 syntax, with Python's meaning as far as RE2 says it (above). `loose`: without the word
 * boundaries, a pattern matching wherever the exact one does (and more), which RE2 runs on its DFA. */
export function re2Source(src: string, loose = false): string {
  const tokens = src.match(TOKEN) ?? [];
  const multiline = tokens.some((t) => MULTILINE.test(t));
  // a \b before a group (not quantified) moves to the start of each of its alternatives: `\b(SEP|UDT)` = `(\bSEP|\bUDT)`
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] !== "\\b" || !isGroup(tokens[i + 1] ?? "")) continue;
    let depth = 0;
    let close = i + 1;
    for (; close < tokens.length; close++) {
      if (isGroup(tokens[close]) || tokens[close] === "(?<=" || tokens[close] === "(?<!") depth++;
      else if (tokens[close] === ")" && --depth === 0) break;
    }
    if (QUANTIFIER.test(tokens[close + 1] ?? "")) continue;
    const starts = [i + 2];
    depth = 0;
    for (let j = i + 2; j < close; j++) {
      if (isGroup(tokens[j]) || tokens[j] === "(?<=" || tokens[j] === "(?<!") depth++;
      else if (tokens[j] === ")") depth--;
      else if (tokens[j] === "|" && depth === 0) starts.push(j + 1);
    }
    for (const at of starts.reverse()) tokens.splice(at, 0, "\\b");
    tokens.splice(i, 1);
    i--;
  }
  return tokens
    .map((t, i) => {
      if (t === "\\b" || t === "\\B") {
        if (loose) return "";
        let j = i + 1;
        while (tokens[j] === ")") j++; // a group's end consumes nothing
        const quantified = j > i + 1 && QUANTIFIER.test(tokens[j] ?? "");
        if (t === "\\b" && !quantified && (j === tokens.length || tokens[j] === "|")) return AT_END;
        const next = quantified || OPTIONAL.test(tokens[j + 1] ?? "") ? null : consumes(tokens[j]);
        if (next) return (t === "\\b" ? BEFORE : NOT_BEFORE)[next];
        return t;
      }
      if (t === "$" && !multiline) {
        let j = i + 1;
        while (tokens[j] === ")") j++;
        if (j === tokens.length || tokens[j] === "|") return "(?:\\n?\\z)";
        throw new Error("$ tylko na końcu frazy lub alternatywy");
      }
      if (t.startsWith("["))
        return t.replace(/\\[pPx]\{[^}]*\}|\\u[0-9a-fA-F]{4}|\\U[0-9a-fA-F]{8}|\\./gsu, (e) => {
          if (e === "\\W" || e === "\\S") throw new Error(`${e} wewnątrz […] niedozwolone: zapisz je poza nawiasem, np. (?:[ab]|${e})`);
          return RE2_INSIDE[e] ?? unicodeEscape(e);
        });
      if (t === "{}" || t === "{,}") return t.replace(/[{}]/gu, "\\$&"); // no quantifier: literal braces, as in Python
      if (/^\{,\d/u.test(t)) return "{0" + t.slice(1);
      return RE2_OUTSIDE[t] ?? unicodeEscape(t);
    })
    .join("");
}

/** A stored phrase compiled for RE2JS: case-insensitive, Python's meaning (re2Source). Memoized: compiled once per
 * process. Throws on what RE2 cannot compile (validate refuses such a phrase). */
export const phraseRegex = _.memoize((src: string): RE2JS => RE2JS.compile(re2Source(src), RE2JS.CASE_INSENSITIVE | RE2JS.LOOKBEHINDS));
// The boundaries' lookbehinds put RE2JS on its NFA, several times slower than its DFA: a text the loose pattern misses
// (most notices) is ruled out on the DFA first
const phraseFilter = _.memoize((src: string): RE2JS => RE2JS.compile(re2Source(src, true), RE2JS.CASE_INSENSITIVE | RE2JS.LOOKBEHINDS));

/** A stored phrase's [filter, exact] patterns, or null when RE2 refuses it (a phrase saved before validate checked
 * RE2, review M-b): screening skips it and logs the failure once per process, without the phrase or its label. */
const screening = _.memoize((src: string): [RE2JS, RE2JS] | null => {
  try {
    return [phraseFilter(src), phraseRegex(src)];
  } catch (e) {
    logFailure("exclude phrase compile (skipped in screening; run `przetargi check-phrases`)", e);
    return null;
  }
});

/** Why RE2 refuses a stored phrase, or null when it compiles (`przetargi check-phrases`). */
export function phraseError(src: unknown): string | null {
  if (typeof src !== "string") return "to nie tekst";
  try {
    phraseRegex(src);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

// an unescaped `)` followed by *, + or {n}: a backtracking engine's blow-up (ADR 0001 S7); kept as the profile's rule
// although RE2 runs such a group in linear time
const QUANTIFIED_GROUP = /(?<!\\)(?:\\\\)*\)[*+{]/;
// (?x) / (?x:…) drop whitespace and comments in Python, so `(a+) +b` is `(a+)+b` and slips past QUANTIFIED_GROUP
const VERBOSE = /(?<!\\)(?:\\\\)*\(\?[aiLmsu]*x/;

// --- the profile ---

const SECTION = "brak sekcji"; // a section missing or not a table: the formatter names it
const typed = (what: string) => ({
  error: (iss: { input?: unknown }) => (iss.input == null ? "brak" : `zły typ, oczekiwano ${what}`),
});
const bounded = (s: z.ZodNumber, lo: number, hi: number) =>
  s.min(lo, { error: `poza zakresem ${lo}–${hi}` }).max(hi, { error: `poza zakresem ${lo}–${hi}` });
const num = (lo?: number, hi?: number) => (lo === undefined ? z.number(typed("liczby")) : bounded(z.number(typed("liczby")), lo, hi!));
const int = (lo: number, hi: number) => bounded(z.int(typed("int")), lo, hi);
const strs = (most = MAX_ITEMS, longest = MAX_ITEM_LEN) =>
  z.array(z.string(typed("list of strings")), typed("list of strings")).superRefine((xs, ctx) => {
    if (xs.length > most) ctx.addIssue({ code: "custom", message: `${xs.length} pozycji, najwyżej ${most}` });
    if (xs.some((x) => x.length > longest || !x.trim()))
      ctx.addIssue({ code: "custom", message: `każda pozycja niepusta, najwyżej ${longest} znaków` });
  });
const text = z.string(typed("str")).max(MAX_COMPANY_TEXT, { error: `dłuższe niż ${MAX_COMPANY_TEXT} znaków` });
const section = <T extends z.ZodRawShape>(shape: T) => z.looseObject(shape, { error: SECTION });
const raw = (message: string) => ({ code: "custom" as const, message, params: { raw: true } });

const PHRASES = z.record(z.string(), z.unknown(), typed("dict")).superRefine((phrases, ctx) => {
  const entries = Object.entries(phrases);
  if (entries.length > MAX_PHRASES)
    ctx.addIssue(raw(`[exclude.phrases]: ${entries.length} fraz, najwyżej ${MAX_PHRASES}`));
  for (const [label, rx] of entries) {
    const at = `[exclude.phrases] '${label}'`;
    if (label.length > MAX_ITEM_LEN)
      ctx.addIssue(raw(`[exclude.phrases] '${label.slice(0, 40)}'…: nazwa dłuższa niż ${MAX_ITEM_LEN} znaków`));
    if (typeof rx !== "string") {
      ctx.addIssue(raw(`${at}: zły regex (to nie tekst)`));
      continue;
    }
    if (VERBOSE.test(rx)) {
      ctx.addIssue(raw(`${at}: tryb (?x) niedozwolony`)); // JS cannot compile it either
      continue;
    }
    try {
      phraseRegex(rx);
    } catch (e) {
      ctx.addIssue(raw(`${at}: zły regex (${(e as Error).message})`));
      continue;
    }
    if (rx.length > MAX_PHRASE_LEN) ctx.addIssue(raw(`${at}: dłuższa niż ${MAX_PHRASE_LEN} znaków`));
    if (QUANTIFIED_GROUP.test(rx))
      ctx.addIssue(raw(`${at}: grupa z powtórzeniem, np. (…)* (…)+ (…){n}, niedozwolona`));
  }
});

const DOMYSLNE = z.array(z.enum(QUESTION_IDS)).refine((d) => new Set(d).size === d.length);

const pool = () =>
  section({ share: num(0, 1), main_cpv_only: z.boolean(typed("bool")), cpv: strs(), keywords: strs() });

// where the company works (ADR 0006 § 6): absent, or no provinces, is „cała Polska”
const REGION = z.unknown().superRefine((r, ctx) => {
  const ok = z.strictObject({
    provinces: z.array(z.enum(Object.keys(PROVINCES) as [string, ...string[]])).refine((xs) => new Set(xs).size === xs.length),
    outside: z.enum(REGION_OUTSIDE),
  });
  if (r !== undefined && !ok.safeParse(r).success)
    ctx.addIssue(raw(`region: {provinces: lista bez powtórzeń z ${Object.keys(PROVINCES).join(", ")}, outside: ${REGION_OUTSIDE.join("|")}}`));
}).optional();

/** Every key the code reads, with its type and bounds; other keys pass through untouched. */
export const PROFILE = z
  .looseObject({
    domyslne: z.unknown().superRefine((d, ctx) => {
      if (d !== undefined && !DOMYSLNE.safeParse(d).success)
        ctx.addIssue(raw(`domyslne: lista bez powtórzeń z wartości ${QUESTION_IDS.join(", ")}`));
    }).optional(),
    region: REGION,
    limits: section({
      // the largest contract the person can take on; absent (or null) = no limit: a start profile has none, because a
      // default read as a floor and hid that most BZP parts are won below 130 000 zł (owner feedback 2026-12-18)
      max_contract_pln: num(0, 1e10).nullable().optional(),
      rate_pln_h: num(0, 100_000),
      hours_per_month: num(0, 10_000),
      min_days_left: int(0, 365),
      max_cards: int(1, 40),
    }),
    pools: z
      .looseObject({ core: pool(), explore: pool() }, { error: SECTION })
      .superRefine((p, ctx) => {
        // each share is a part of max_cards; a sum above 1 lets a set outgrow max_cards
        const sum = p.core.share + p.explore.share;
        if (Number(sum.toFixed(9)) > 1)
          ctx.addIssue(raw(`[pools] suma share: ${Number(sum.toPrecision(6))}, najwyżej 1`));
      }),
    rank: section({
      penalty_cpv: strs(),
      penalty_order_types: strs(),
      penalty_title_keywords: strs(),
      penalty_unless_title_keywords: strs(),
    }),
    exclude: section({
      order_types: strs(),
      order_types_unless_main_cpv_in_pool: strs(),
      main_cpv: strs(),
      phrases: PHRASES,
    }),
    company: section({
      executor: text,
      competences: text,
      interests: text,
      references: strs(MAX_REFERENCES, MAX_REFERENCE_LEN),
    }),
  });
export interface PoolConfig {
  share: number;
  main_cpv_only: boolean;
  cpv: string[];
  keywords: string[];
}
export interface Region {
  provinces: string[];
  outside: (typeof REGION_OUTSIDE)[number];
}
/** What `validate` guarantees; other keys pass through. */
export interface Profile {
  domyslne?: string[];
  region?: Region;
  limits: { max_contract_pln?: number | null; rate_pln_h: number; hours_per_month: number; min_days_left: number; max_cards: number };
  pools: Record<Pool, PoolConfig>;
  rank: { penalty_cpv: string[]; penalty_order_types: string[]; penalty_title_keywords: string[]; penalty_unless_title_keywords: string[] };
  exclude: { order_types: string[]; order_types_unless_main_cpv_in_pool: string[]; main_cpv: string[]; phrases: Record<string, string> };
  company: { executor: string; competences: string; interests: string; references: string[] };
  [key: string]: unknown;
}

/** A profile or feedback line that breaks its format; the message is shown to the agent. */
export class Invalid extends Error {}

function problems(issues: z.core.$ZodIssue[]): string[] {
  return _.uniq(
    issues.map((i) => {
      if ((i as { params?: { raw?: boolean } }).params?.raw) return i.message;
      const path = _.dropRightWhile(i.path, (p) => typeof p === "number").map(String);
      if (i.message === SECTION) return `${SECTION} [${path.join(".")}]`;
      return `[${path.slice(0, -1).join(".")}] ${path.at(-1)}: ${i.message}`;
    }),
  );
}

/** Every key the code reads, with its type; one Invalid listing all problems. */
export function validate(p: unknown, name = "profile"): Profile {
  const r = PROFILE.safeParse(p);
  if (!r.success) throw new Invalid(`${name}: ` + problems(r.error.issues).join("; "));
  return p as Profile;
}

// --- feedback lines ---

export const VERDICTS = ["good", "bad"] as const; // „interesuje mnie”: the only rating the profile learns from
export const CAN_BID = ["tak", "nie", "nie_wiem"] as const; // „mogę startować”: shown, never learned from (I15)
const chipValues = z
  .array(z.string())
  .refine((xs) => xs.every((x) => x.trim() && x.length <= MAX_ITEM_LEN), {
    error: `every value non-empty, at most ${MAX_ITEM_LEN} characters`, // "" would match every notice
  });
const chips = z.partialRecord(z.enum(CHIPS), chipValues, {
  error: `must be an object of ${CHIPS.join("|")} with a list of strings`,
});
const str = { error: "must be a string" };

/** A feedback line as docs/architecture.md defines it (ADR 0004 § 3.6: `verdict`, `can_bid` or both). */
export const FEEDBACK = z
  .looseObject({
    card_id: z.string(str),
    run_id: z.string(str),
    verdict: z.enum(VERDICTS, { error: "must be good|bad" }).optional(),
    can_bid: z.enum(CAN_BID, { error: `must be ${CAN_BID.join("|")}` }).optional(),
    reason: z.string(str),
    at: z.string(str),
    exclude: chips.optional(),
    boost: chips.optional(),
    via: z.literal("panel", { error: "must be panel" }).optional(), // rated in the panel; the server sets it
  }, { error: "not an object" })
  .refine((v) => v.verdict !== undefined || v.can_bid !== undefined, { error: "verdict or can_bid is required" })
  .refine((v) => v.verdict !== undefined || (_.isEmpty(v.exclude) && _.isEmpty(v.boost)), {
    error: "exclude and boost need a verdict", // a line without one never changes a rule or a boost (I15)
  })
  .refine((v) => _.sumBy([v.exclude, v.boost], (g) => _.sumBy(Object.values(g ?? {}), "length")) <= MAX_CHIPS, {
    error: `at most ${MAX_CHIPS} exclude and boost values on one line`,
  });
export type Feedback = z.infer<typeof FEEDBACK>;

/** A feedback line as docs/architecture.md defines it, else Invalid naming the problem. */
export function checkFeedback(v: unknown): Feedback {
  const r = FEEDBACK.safeParse(v);
  if (!r.success) {
    const i = r.error.issues[0];
    throw new Invalid(i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message);
  }
  return v as Feedback;
}

/** The line stored for a card in place of its `prev` one: a line with one rating keeps the other of `prev` (ADR 0004
 * § 3.6); a line without a verdict also keeps the chips that verdict carried, so it changes no rule or boost (I15). */
export function mergeFeedback(prev: Feedback | undefined, line: Feedback): Feedback {
  if (!prev) return line;
  if (line.verdict === undefined && prev.verdict !== undefined)
    return { ...line, ..._.pick(prev, ["verdict", "exclude", "boost"]) };
  if (line.can_bid === undefined && prev.can_bid !== undefined) return { ...line, can_bid: prev.can_bid };
  return line;
}

export interface Rule {
  kind: Chip;
  value: string;
  origin: string;
}
/** What `foldFeedback` adds to a profile. */
export interface Learned {
  feedback: { verdicts: Record<string, "good" | "bad">; reasons: string[]; can_bid: Record<string, (typeof CAN_BID)[number]> };
  rules: Rule[];
  boost: Record<Chip, Record<string, number>>;
}
/** The effective profile: the stored one folded with the person's feedback. */
export type Folded = Profile & Learned;

/** Each card's latest line among `rows` that pass `has`, in the order of those latest lines. */
function latestBy(rows: Feedback[], has: (v: Feedback) => boolean): Map<string, Feedback> {
  const latest = new Map<string, Feedback>();
  for (const v of rows.filter(has)) {
    latest.delete(v.card_id); // re-insert so the map's order = order of each card's latest line
    latest.set(v.card_id, v);
  }
  return latest;
}

/** Adds profile.feedback (latest verdict per card_id wins; latest can_bid per card for display), exclusion rules and
 * boosts. `rows`: feedback lines, oldest first, each already passed `checkFeedback`. Only lines with a verdict are
 * learned from (I15). */
export function foldFeedback<P extends object>(profile: P, rows: Feedback[]): P & Learned {
  const latest = latestBy(rows, (v) => v.verdict !== undefined);
  const rules: Rule[] = [];
  const boost = Object.fromEntries(CHIPS.map((k) => [k, {}])) as Record<Chip, Record<string, number>>;
  for (const v of latest.values()) {
    for (const [kind, values] of Object.entries(v.exclude ?? {}) as [Chip, string[]][])
      rules.push(...values.map((x) => ({ kind, value: x, origin: `ocena ${v.card_id}` + (v.reason ? `: ${v.reason}` : "") })));
    for (const [kind, values] of Object.entries(v.boost ?? {}) as [Chip, string[]][])
      for (const x of values) boost[kind][x] = (boost[kind][x] ?? 0) + 1;
  }
  const canBid = latestBy(rows, (v) => v.can_bid !== undefined);
  return {
    ...profile,
    feedback: {
      verdicts: Object.fromEntries([...latest].map(([c, v]) => [c, v.verdict!])),
      reasons: [...latest.values()].map((v) => v.reason).filter(Boolean).slice(-20),
      can_bid: Object.fromEntries([...canBid].map(([c, v]) => [c, v.can_bid!])),
    },
    rules,
    boost,
  };
}

// --- the starter profile and its questions ---

/** profile.example.toml as parsed (the template the agent is shown; the tests' base profile). */
export function example(): Profile {
  return validate(parseToml(readFileSync(PROFILE_EXAMPLE, "utf8")), "profile.example.toml");
}

/** The profile the short onboarding completes: the example's limits and licence phrases, everything person-specific
 * empty (a default must never put the example company's words or trades into someone else's cards), one pool, and
 * every question of QUESTIONS still open in `domyslne`. */
export function starter(): Profile {
  const p = example();
  const blank = { share: 0, main_cpv_only: true, cpv: [], keywords: [] };
  p.limits.max_cards = STARTER_CARDS;
  delete p.limits.max_contract_pln; // no limit until the person names one (QUESTIONS limit_kontraktu)
  p.pools = { ...p.pools, core: { ...blank, share: 1 }, explore: { ...blank } };
  for (const k of Object.keys(p.rank) as (keyof Profile["rank"])[]) p.rank[k] = [];
  p.exclude = { order_types: [], order_types_unless_main_cpv_in_pool: [], main_cpv: [], phrases: p.exclude.phrases };
  p.company = { executor: "", competences: "", interests: "", references: [] };
  p.domyslne = [...QUESTION_IDS];
  return p;
}

/** What a served list says about where its tenders are (the region question's `listed`). */
export type Listed = { order_type: string | null; province: string | null };

/** The first question of QUESTIONS the profile still lists in `domyslne` whose `when` a feedback reason matches, else
 * the first the person's ratings have made due (`listed`: the latest served list's cards), else null. `rows`: their feedback lines (a card rated twice counts once, by its latest verdict; a line without a verdict
 * counts for nothing, I15). */
export function nextQuestion(p: { domyslne?: string[] }, rows: Feedback[], listed?: Listed[]): Question | null {
  const latest = latestBy(rows, (v) => v.verdict !== undefined);
  const rated = latest.size;
  const good = _.sumBy([...latest.values()], (v) => +(v.verdict === "good"));
  const open = new Set(p.domyslne ?? []);
  const said = (q: Question) => "when" in q && rows.some((v) => q.when.test(v.reason));
  const spread = listed !== undefined &&
    (listed.some((n) => n.order_type === "Works") || new Set(listed.map((n) => n.province).filter(Boolean)).size >= REGION_SPREAD);
  const after = (q: Question) => ("listed" in q && spread ? q.listed : q.after);
  // a question the person's own words call for comes before the ones their count of ratings made due
  return QUESTIONS.find((q) => open.has(q.id) && said(q)) ??
    QUESTIONS.find((q) => open.has(q.id) && rated >= after(q) && good >= q.good) ?? null;
}

// --- screening ---

/** The notice fields screening reads. */
export interface Screened {
  order_type?: string | null;
  main_cpv?: string | null;
  cpvs?: string | null;
  buyer_id?: string | null;
  province?: string | null;
  title?: string | null;
  description?: string | null;
  conditions_text?: string | null;
}
type Screenable = Pick<Profile, "exclude" | "pools" | "region"> & { rules: Rule[] };

/** The province's name when the notice is from outside the profile's region, else null (no region, an empty one, or a
 * notice without a province: never outside). */
export function outsideRegion(n: Pick<Screened, "province">, profile: Pick<Profile, "region">): string | null {
  const r = profile.region;
  if (!r?.provinces.length || !n.province || r.provinces.includes(n.province)) return null;
  return PROVINCES[n.province] ?? n.province;
}

const stem = _.memoize((kw: string) => pyRegex("\\b" + kw.toLowerCase().split(/\s+/u).filter(Boolean).map(_.escapeRegExp).join("\\w*\\s+")));

/** A feedback chip on a notice: CPV prefix of the main CPV, exact buyer id, or keyword stem in the title. */
function hit(n: Screened, kind: string, value: string): boolean {
  if (kind === "cpv") return (n.main_cpv ?? "").startsWith(value);
  if (kind === "buyer_id") return n.buyer_id === value;
  return stem(value).test((n.title ?? "").toLowerCase());
}

/** Match tags of a notice for one pool config: "cpv:<prefix>" (any CPV, or the main one when `main_cpv_only`),
 * "kw:<stem>" (title only). */
export function matches(n: Screened, pool: { main_cpv_only?: boolean; cpv: string[]; keywords: string[] }): string[] {
  const cpvs = pool.main_cpv_only ? [n.main_cpv ?? ""] : (n.cpvs ?? "").split(/\s+/u).filter(Boolean);
  const title = (n.title ?? "").toLowerCase();
  return [
    ...pool.cpv.filter((p) => cpvs.some((c) => c.startsWith(p))).map((p) => `cpv:${p}`),
    ...pool.keywords.filter((k) => stem(k).test(title)).map((k) => `kw:${k}`),
  ];
}

/** [pool, null] or [null, reason] — the one home of the profile's exclusions (order type, CPV, feedback chips, pool,
 * licence phrases), shared by report and cards. cards.select adds the rules that need the open-notice set or the DB:
 * bad verdict (I10), estimate cap, duplicate, too few days; the report applies only this. */
export function screen(n: Screened, profile: Screenable): [Pool, null] | [null, string] {
  const ex = profile.exclude;
  const poolMainCpv = POOLS.some((p) => profile.pools[p].cpv.some((c) => hit(n, "cpv", c)));
  const type = n.order_type ?? "";
  if (ex.order_types.includes(type) || (ex.order_types_unless_main_cpv_in_pool.includes(type) && !poolMainCpv))
    return [null, `rodzaj zamówienia: ${n.order_type}`];
  for (const p of ex.main_cpv) if ((n.main_cpv ?? "").startsWith(p)) return [null, `CPV ${p}*`];
  for (const r of profile.rules) if (hit(n, r.kind, r.value)) return [null, r.origin];
  const pool = POOLS.find((p) => matches(n, profile.pools[p]).length);
  if (pool === undefined) return [null, OUT_OF_PROFILE]; // before phrases: "uprawnienia" counts only notices we would show
  const far = profile.region?.outside === "hide" ? outsideRegion(n, profile) : null;
  if (far) return [null, `${OUTSIDE_REGION}: ${far}`];
  const text = [n.title, n.description, n.conditions_text].filter(Boolean).join(" ");
  for (const [label, ph] of Object.entries(ex.phrases)) {
    const rx = screening(ph);
    if (!rx || !rx[0].test(text)) continue;
    const m = rx[1].matcher(text);
    while (m.find()) if (!NEGATION.test(text.slice(Math.max(0, m.start() - 60), m.start()))) return [null, `uprawnienia: ${label}`];
  }
  return [pool, null];
}

/** The first [rank] penalty_title_keywords stem in the title (resale/service of someone else's product), else null;
 * null also when a penalty_unless_title_keywords stem (own work: wdrożenie, wykonanie, …) is in the title. */
export function penaltyKeyword(n: Screened, profile: Pick<Profile, "rank">): string | null {
  const rank = profile.rank;
  if (rank.penalty_unless_title_keywords.some((k) => hit(n, "keyword", k))) return null;
  return rank.penalty_title_keywords.find((k) => hit(n, "keyword", k)) ?? null;
}

/** Rank score: +1 per matching boost chip from feedback, −1 if the main CPV starts with a [rank] penalty_cpv prefix,
 * −1 if the order type is in [rank] penalty_order_types, −1 if a penalty_title_keywords stem hits the title, −1 from
 * outside the region (`region.outside = "lower"`). */
export function boost(n: Screened, profile: Pick<Folded, "rank" | "boost" | "region">): number {
  let score = 0;
  for (const [kind, values] of Object.entries(profile.boost))
    for (const [x, c] of Object.entries(values)) if (hit(n, kind, x)) score += c;
  return (
    score -
    +profile.rank.penalty_cpv.some((p) => hit(n, "cpv", p)) -
    +profile.rank.penalty_order_types.includes(n.order_type ?? "") -
    +(penaltyKeyword(n, profile) !== null) -
    +(profile.region?.outside === "lower" && outsideRegion(n, profile) !== null)
  );
}

// --- the company dossier (ADR 0003, ADR 0004 § 3.7) ---

export const SIGNATURES = ["kwalifikowany", "zaufany", "osobisty"] as const; // art. 63 ust. 2 Pzp with art. 78¹ § 1 KC
export const REFERENCE_KINDS = ["zamowienie", "podwykonawstwo", "wlasny_produkt", "pro_bono"] as const;

const textMax = (most: number, what: string) => z.string().max(most).meta({ description: what });
const MONTH = z.string().regex(/^[0-9]{4}-(0[1-9]|1[0-2])$/).meta({ description: "RRRR-MM" });

/** The company dossier, shown to the agent as its template (`z.toJSONSchema(DOSSIER)`); checksums: nipOk, regonOk. */
export const DOSSIER = z.strictObject({
  firma: z
    .strictObject({
      nazwa: textMax(300, "pełna nazwa firmy, jak w KRS albo CEIDG"),
      nip: z.string().regex(/^[0-9]{10}$/).meta({ description: "10 cyfr, bez kresek" }),
      regon: z.string().regex(/^[0-9]{9}([0-9]{5})?$/).meta({ description: "9 albo 14 cyfr" }).optional(),
      adres: textMax(500, "adres siedziby").optional(),
    })
    .meta({ description: "dane rejestrowe firmy" }),
  referencje: z
    .array(
      z.strictObject({
        przedmiot: textMax(500, "przedmiot zamówienia"),
        zamawiajacy: textMax(300, "dla kogo"),
        wartosc_pln: z.number().min(0).meta({ description: "wartość brutto" }).optional(),
        od: MONTH,
        do: MONTH.optional(),
        zakres: textMax(2000, "co firma wykonała"),
        rodzaj: z
          .enum(REFERENCE_KINDS)
          .meta({ description: "zamówienie dla zamawiającego, podwykonawstwo, własny produkt albo pro bono" })
          .optional(),
        protokol_odbioru: z.boolean().meta({ description: "firma ma protokół odbioru" }).optional(),
        umowa: z.boolean().meta({ description: "firma ma umowę" }).optional(),
      }),
    )
    .max(30)
    .meta({ description: "wykonane zamówienia, wpisywane dosłownie" })
    .optional(),
  osoby: z
    .array(
      z.strictObject({
        rola: textMax(200, "np. kierownik projektu"),
        kwalifikacje: z
          .array(textMax(300, "uprawnienie, certyfikat, wykształcenie"))
          .max(20)
          .meta({ description: "kwalifikacje tej osoby" }),
        lata: z.int().min(0).max(70).meta({ description: "lata doświadczenia" }).optional(),
      }),
    )
    .max(20)
    .meta({ description: "role w zespole, bez imion i nazwisk" })
    .optional(),
  finanse: z
    .strictObject({
      obroty: z
        .array(
          z.strictObject({
            rok: z.int().min(1990).max(2100).meta({ description: "rok obrotowy" }),
            pln: z.number().min(0).meta({ description: "obrót w tym roku, zł" }),
          }),
        )
        .max(5)
        .meta({ description: "roczne obroty" })
        .optional(),
      oc: z
        .strictObject({
          suma_pln: z.number().min(0).meta({ description: "suma gwarancyjna, zł" }),
          wazne_do: z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/).meta({ description: "RRRR-MM-DD" }),
        })
        .nullable()
        .meta({ description: "polisa OC albo null" })
        .optional(),
    })
    .meta({ description: "obroty i polisa OC" })
    .optional(),
  podpis: z
    .array(z.enum(SIGNATURES))
    .refine((xs) => new Set(xs).size === xs.length, { error: "uniqueItems" })
    .meta({ description: "podpisy, którymi firma podpisze ofertę", uniqueItems: true })
    .optional(),
  wadium: z
    .strictObject({
      pieniadz: z.boolean().meta({ description: "może wnieść wadium w pieniądzu" }),
      gwarancja: z.boolean().meta({ description: "może uzyskać gwarancję wadialną" }),
      uwagi: textMax(1000, "np. limit gwarancji").optional(),
    })
    .meta({ description: "jak firma może wnieść wadium" })
    .optional(),
}).meta({ description: "Twoja firma: dane firmy, z którymi bid_plan porównuje warunki przetargu" });
export type Dossier = z.infer<typeof DOSSIER>;

const checkDigit = (digits: string, weights: number[]) => _.sum(weights.map((w, i) => Number(digits[i]) * w)) % 11;

/** A 10-digit NIP with a valid check digit (a remainder of 10 is never valid). */
export function nipOk(nip: string): boolean {
  return /^[0-9]{10}$/.test(nip) && checkDigit(nip, [6, 5, 7, 2, 3, 4, 5, 6, 7]) === Number(nip[9]);
}

const REGON_WEIGHTS: Record<number, number[]> = {
  9: [8, 9, 2, 3, 4, 5, 6, 7],
  14: [2, 4, 8, 5, 0, 9, 7, 3, 6, 1, 2, 4, 8],
};

/** A 9- or 14-digit REGON with a valid check digit (a remainder of 10 counts as 0). */
export function regonOk(regon: string): boolean {
  const weights = REGON_WEIGHTS[regon.length];
  return Boolean(weights) && /^[0-9]+$/.test(regon) && checkDigit(regon, weights) % 10 === Number(regon.at(-1));
}
