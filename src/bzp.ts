/// <reference lib="esnext.temporal" />
// All BZP knowledge: record → metadata, htmlBody linearizer, verbatim label table, notice parsers, PL money.
// Regexes whose Python original relied on Unicode `\b`/`\w` use `(?![\p{L}\p{N}_])` lookarounds (JS `\b` is ASCII).
import _ from "lodash";
import { Parser } from "htmlparser2";
import { z } from "zod";

const NUM_PREFIX = /^\d+(\.\d+)*\.?\)?\s*/u; // "4.3.6.) ", "1.4) ", "4.2.9) " — numbering is irregular (DS §1)
const PART = /^Część (\d+)$/u;
const CRIT = /^Kryterium (\d+)$/u;
const FOR_PART = /\(dla części (\d+)\)$/u; // result-notice sections V–VIII repeat per part as h2 "… (dla części N)"
const WORD_END = "(?![\\p{L}\\p{N}_])"; // Python's Unicode `\b` after a word character
// Python's str.split() whitespace: Unicode spaces plus \x1c-\x1f and \x85, never U+FEFF (JS `\s` differs on both)
const PY_SPACE = /[\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/u;

/** Whitespace runs (NBSP included) collapsed to one space, ends trimmed — Python's " ".join(s.split()). */
export function clean(s: string): string {
  return s.split(PY_SPACE).filter(Boolean).join(" ");
}

/** One htmlBody row: part 0 = outside any „Część N” block, crit 0 = outside any „Kryterium N”. */
export type Row = [part: number, crit: number, label: string, value: string];

/** htmlBody → ordered rows. Only explicit end tags count (as in Python's HTMLParser): htmlparser2's implied closes are
 * ignored, and `flush` runs at the end whether or not `</main>` came. */
export function linearize(html: string): Row[] {
  const rows: Row[] = [];
  let part = 0;
  let crit = 0;
  let inMain = false;
  let done = false;
  let tag: "h2" | "h3" | null = null; // while inside one
  let span = 0;
  let label: string[] = [];
  let value: string[] = [];
  let bare: string[] = [];
  let open: [number, number, string, string | null] | null = null; // waiting for bare text up to the next h2/h3

  const flush = () => {
    if (open) {
      const [p, c, l, v] = open;
      rows.push([p, c, l, v ?? clean(bare.join(""))]);
    }
    open = null;
    bare = [];
  };

  const parser = new Parser(
    {
      onopentag(name) {
        if (done) return;
        if (name === "main") inMain = true;
        else if (inMain && (name === "h2" || name === "h3")) {
          flush();
          tag = name;
          label = [];
          value = [];
        } else if (name === "span" && tag === "h3") span += 1;
        else if ((name === "br" || name === "p" || name === "li") && open) bare.push(" ");
      },
      onclosetag(name, isImplied) {
        if (isImplied || done || !inMain) return;
        if (name === "main") {
          flush();
          done = true; // a <footer hidden> follows and would glue onto the last value (DS §1)
        } else if (name === "span" && span) span -= 1;
        else if (name === tag) {
          const text = clean(label.join(""));
          let m: RegExpExecArray | null;
          if (tag === "h2") {
            m = FOR_PART.exec(text);
            part = m ? Number(m[1]) : 0;
            crit = 0;
          } else if ((m = PART.exec(text))) {
            part = Number(m[1]);
            crit = 0;
          } else if ((m = CRIT.exec(text))) {
            crit = Number(m[1]);
          } else {
            const l = _.trimEnd(text.replace(NUM_PREFIX, ""), ":").trim();
            open = [part, crit, l, value.length ? clean(value.join("")) : null];
          }
          tag = null;
        }
      },
      ontext(data) {
        if (done || !inMain) return;
        if (tag) (span ? value : label).push(data); // h2 text is needed for "(dla części N)"; spans count only in h3
        else if (open) bare.push(data);
      },
    },
    { decodeEntities: true },
  );
  parser.write(html);
  parser.end();
  flush();
  return rows;
}

const CPV = /(?<![\p{L}\p{N}_])\d{8}-\d(?![\p{L}\p{N}_])/gu;
const CPV_ITEM = /(?:^|,)(\d{8}-\d) \(/u; // cpvCode = "<code> (<name>),<code> (<name>)"; names nest parentheses
export const FOREIGN = ["EUR", "USD", "GBP", "CHF", "CZK", "SEK", "NOK", "DKK", "JPY", "CNY", "UAH"]; // live store: EUR 229, USD 90, GBP 32
// thousands: space/NBSP/dot ("18.000,00 zł"); decimals: comma or dot ("4 000.00 PLN"), "460,- zł", "9 500 ,00 zł";
// the lookbehind stops a match starting mid-number ("18." → "000,00 zł" = 0.0); between amount and currency an optional
// „(słownie: … złotych 00/100)” / „słownie … zł” (no other digits); only real currencies, so "13 SWZ" is never an amount
const MONEY = new RegExp(
  String.raw`(?<![\d.,])(\d{1,3}(?:[ \u00a0.]\d{3})+|\d+)(?: ?, ?(\d+)|\.(\d\d)(?!\d)|,-)?\s*` +
    String.raw`(?:\([^()\d]*?(?:\d\d/100\s*)?\)?\s*|słownie${WORD_END}[^()\d]*?)??` +
    String.raw`((?i:PLN|złotych|zł)|${FOREIGN.join("|")})${WORD_END}`,
  "u",
);

// Verbatim CN labels (numbering stripped, trailing colon dropped) — DS §1 htmlBody table
export const CN = {
  platform_url: "Adres strony internetowej prowadzonego postępowania",
  estimate: "Wartość zamówienia",
  part_estimate: "Wartość części",
  description: "Krótki opis przedmiotu zamówienia",
  weight_mode: "Sposób określania wagi kryteriów oceny ofert",
  criteria_kind: "Stosowane kryteria oceny ofert",
  crit_type: "Rodzaj kryterium", // absent for the price/cost criterion (DS §1)
  crit_name: "Nazwa kryterium",
  crit_weight: "Waga",
  conditions: "Warunki udziału w postępowaniu",
  conditions_text: "Nazwa i opis warunków udziału w postępowaniu.",
  wadium: "Zamawiający wymaga wadium",
  wadium_text: "Informacje dotyczące wadium",
  deadline_local: "Termin składania ofert",
  duration: "Okres realizacji zamówienia albo umowy ramowej",
} as const;
const WADIUM = new Map([["Tak", 1], ["Nie", 0]]);
const PRICE_ONLY = "Wyłącznie kryterium ceny";
const RANKING = "Wg kolejności"; // criteria ranked, Waga is not a weight
// the whole text says there are no conditions (00514600); per-scope "… w tym zakresie" inside real conditions stays stated
const NO_CONDITIONS = /^Zamawiający nie (wskazuje|stawia)( żadnych)? warunk[\p{L}\p{N}_]*( udziału w postępowaniu)?\.?$/u;
const POINTER = /(?<![\p{L}\p{N}_])SWZ(?![\p{L}\p{N}_])|dokument|specyfikacj/iu;

const PLN = ["pln", "zł", "złotych"];
// live CN 4.2.10, 3 106 notices 2026-11: "12 miesiące", "30 dni", "do 2028-10-31", "od 2027-01-01 do 2028-12-31" (all forms)
const DURATION = /^(\d+) (dni|miesiąc|miesiące|miesięcy)$|^(?:od (\d{4}-\d\d-\d\d) )?do (\d{4}-\d\d-\d\d)$/u;

/** Contract duration in days from 4.2.10 (a month = 30 days); "do <date>" counts from `start` (a BZP stamp, its own
 * date). null when unparsed or not positive. */
export function durationDays(text: string | null | undefined, start: string): number | null {
  const m = DURATION.exec(text ?? "");
  if (!m) return null;
  let days: number;
  if (m[1]) days = Number(m[1]) * (m[2] === "dni" ? 1 : 30);
  else {
    const from = Temporal.PlainDate.from(m[3] ?? start.slice(0, 10)); // a stamp's date in its own offset
    days = from.until(Temporal.PlainDate.from(m[4])).days;
  }
  return days > 0 ? days : null;
}

/** First amount in `s` as PLN; null when absent or in another currency. */
export function parsePln(s: string | null | undefined): number | null {
  const m = MONEY.exec(s ?? "");
  if (!m || !PLN.includes(m[4].toLowerCase())) return null;
  return Number(m[1].replace(/\D/g, "") + "." + (m[2] || m[3] || "0"));
}

/** How many of `texts` hold an amount in another currency (parsePln gives null for them; ingest counts them). */
export function nonPln(...texts: (string | null | undefined)[]): number {
  return texts.filter((t) => {
    const m = MONEY.exec(t ?? "");
    return m !== null && FOREIGN.includes(m[4]);
  }).length;
}

const FLOAT = /^\s*[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i; // what Python's float() reads here (no "inf", no "1_0")

function num(s: string | null | undefined): number | null {
  const t = s?.replace(",", ".");
  return t !== undefined && FLOAT.test(t) ? Number(t) : null;
}

/** Python's round(x, 2): the exact binary value rounded, an exact tie (x·8 odd) to even. */
function round2(x: number): number {
  const eighths = x * 8;
  if (Number.isInteger(eighths) && eighths % 2 !== 0) {
    const cents = x * 100; // exact: a multiple of 12.5
    const down = Math.floor(cents);
    return (down % 2 === 0 ? down : down + 1) / 100;
  }
  return Number(x.toFixed(2));
}

/** BZP JSON timestamp → the stored stamp: its offset kept, the fraction cut to µs (Python's fromisoformat drops the 7th
 * digit BZP sends). A value without an offset would be stored as UTC by the session zone, so it stops the parse. */
export function stamp(s: string): string {
  try {
    Temporal.Instant.from(s);
  } catch (e) {
    let naive = false;
    try {
      Temporal.PlainDateTime.from(s);
      naive = true;
    } catch {
      // not a timestamp at all: the original error says why
    }
    if (naive) throw new Error(`timestamp without a UTC offset: ${JSON.stringify(s)}`, { cause: e });
    throw e;
  }
  return s.replace(/(\.\d{6})\d+/, "$1");
}

/** A stored stamp as an instant, to compare two of them. */
export const instant = (s: string) => Temporal.Instant.from(s);

const text = z.string().nullish();
export const BzpRecord = z.looseObject({
  bzpNumber: z.string(),
  noticeType: z.string(),
  tenderId: z.string(),
  objectId: z.string(),
  publicationDate: z.string(),
  submittingOffersDate: text,
  orderType: text,
  tenderType: text,
  cpvCode: text,
  organizationName: text,
  organizationId: text,
  organizationProvince: text,
  orderObject: text,
  procedureResult: text,
  htmlBody: z.string(),
});
export type BzpRecord = z.infer<typeof BzpRecord>;

/** Columns of `notice` every notice type fills (DS §1 record fields), and the CPV names it carries. */
export interface Metadata {
  bzp_number: string;
  notice_type: string;
  tender_id: string;
  object_id: string;
  published_at: string;
  deadline_utc: string | null;
  order_type: string | null;
  tender_type: string | null;
  main_cpv: string | null;
  cpvs: string;
  buyer_name: string | null;
  buyer_id: string | null;
  province: string | null;
  title: string | null;
  procedure_result: string | null;
  cpv_names: Record<string, string>;
}

/** JSON record → `notice` columns; same shape for every notice type. */
export function metadata(raw: unknown): Metadata {
  return meta(BzpRecord.parse(raw));
}

function meta(rec: BzpRecord): Metadata {
  const cpvs = _.uniq((rec.cpvCode ?? "").match(CPV) ?? []); // CPV names contain commas: never split on ","
  const d = rec.submittingOffersDate;
  return {
    bzp_number: rec.bzpNumber,
    notice_type: rec.noticeType,
    tender_id: rec.tenderId,
    object_id: rec.objectId,
    published_at: stamp(rec.publicationDate),
    deadline_utc: d ? stamp(d) : null, // tracks extensions
    order_type: rec.orderType ?? null,
    tender_type: rec.tenderType ?? null,
    main_cpv: cpvs[0] ?? null,
    cpvs: cpvs.join(" "),
    buyer_name: rec.organizationName ?? null,
    buyer_id: rec.organizationId ?? null, // BZP's own buyer id; organizationNationalId mixes NIP and REGON
    province: rec.organizationProvince ?? null,
    title: rec.orderObject ?? null,
    procedure_result: rec.procedureResult ?? null,
    cpv_names: cpvNames(rec.cpvCode),
  };
}

/** {code: name} from a cpvCode string; NBSP → space. */
export function cpvNames(textIn: string | null | undefined): Record<string, string> {
  const parts = (textIn ?? "").replaceAll("\xa0", " ").split(CPV_ITEM);
  const out: Record<string, string> = {};
  for (let i = 1; i + 1 < parts.length; i += 2) {
    const name = parts[i + 1].trim();
    out[parts[i]] = name.endsWith(")") ? name.slice(0, -1) : name;
  }
  return out;
}

export type ConditionsStatus = "none" | "pointer_only" | "stated";

/** I11: a text that only points to the SWZ is 'pointer_only', never 'none'. */
export function conditionsStatus(flag: string | null | undefined, t: string | null | undefined): ConditionsStatus {
  if (flag !== "Tak" || !t) return "none";
  // shortcut: short + mentions SWZ/documents = pointer (live 2026-11-04/05: pointers ≤ 300 chars), revisit if mislabelled
  if ([...t].length <= 300 && POINTER.test(t)) return "pointer_only";
  return NO_CONDITIONS.test(t) ? "none" : "stated";
}

export interface Notice extends Metadata {
  parsed: number;
  platform_url?: string | null;
  description?: string | null;
  conditions_text?: string | null;
  conditions_status?: ConditionsStatus;
  wadium_required?: number | null;
  wadium_text?: string | null;
  wadium_pln?: number | null;
  deadline_local?: string | null;
  duration_days?: number | null;
  cn_number?: string | null;
  non_pln?: number;
}

export interface Lot {
  bzp_number: string;
  part_no: number;
  estimate_pln: number | null;
  price_weight?: number | null;
  weight_mode?: string | null;
  criteria_kind?: string | null;
  outcome?: "award" | "cancelled" | "unresolved";
  cancel_reason?: string | null;
  offers?: number | null;
  lowest_pln?: number | null;
  highest_pln?: number | null;
  winning_pln?: number | null;
  winner_name?: string | null;
  winner_id?: string | null;
  winner_size?: string | null;
  contract_pln?: number | null;
}

export interface Criterion {
  bzp_number: string;
  part_no: number;
  idx: number;
  name: string | null;
  weight: number | null;
  is_price: number;
}

/** The first value per label (part 0 precedes the parts). */
function firstByLabel(rows: [string, string][]): Map<string, string> {
  const out = new Map<string, string>();
  for (const [l, v] of rows) if (!out.has(l)) out.set(l, v);
  return out;
}

const joinDescription = (rows: Row[]) =>
  rows
    .filter(([, , l]) => l === CN.description)
    .map(([, , , v]) => v)
    .join("\n") || null;

/** ContractNotice record → [notice row, lot rows, criterion rows]. */
export function parseCn(raw: unknown): [Notice, Lot[], Criterion[]] {
  return cn(BzpRecord.parse(raw));
}

function cn(rec: BzpRecord): [Notice, Lot[], Criterion[]] {
  const m = meta(rec);
  const rows = linearize(rec.htmlBody);
  const top = firstByLabel(rows.map(([, , l, v]) => [l, v]));
  const notice: Notice = {
    ...m,
    parsed: 1,
    platform_url: top.get(CN.platform_url) || null,
    description: joinDescription(rows),
    conditions_text: top.get(CN.conditions_text) || null,
    conditions_status: conditionsStatus(top.get(CN.conditions), top.get(CN.conditions_text)),
    wadium_required: WADIUM.get(top.get(CN.wadium) ?? "") ?? null,
    wadium_text: top.get(CN.wadium_text) || null,
    wadium_pln: parsePln(top.get(CN.wadium_text)),
    deadline_local: top.get(CN.deadline_local) ?? null,
  };
  // "do <date>": counted from the offer deadline — the contract cannot start earlier
  notice.duration_days = durationDays(top.get(CN.duration), notice.deadline_utc || notice.published_at);
  const found = _.sortBy(_.uniq(rows.map(([p]) => p).filter(Boolean)));
  const parts = found.length ? found : [0];
  const lots: Lot[] = [];
  const criteria: Criterion[] = [];
  notice.non_pln = nonPln(top.get(CN.wadium_text));
  const critLabels: string[] = [CN.crit_type, CN.crit_name, CN.crit_weight];
  for (const p of parts) {
    const mine = new Map<string, string>();
    const crits = new Map<number, Map<string, string>>();
    for (const [part, crit, label, value] of rows) {
      if (part !== p) continue;
      if (crit && critLabels.includes(label)) {
        if (!crits.has(crit)) crits.set(crit, new Map());
        crits.get(crit)!.set(label, value);
      } else if (!mine.has(label)) mine.set(label, value);
    }
    const partNo = p || 1;
    const own: Criterion[] = _.sortBy([...crits], ([idx]) => idx).map(([idx, c]) => ({
      bzp_number: m.bzp_number,
      part_no: partNo,
      idx,
      name: c.get(CN.crit_name) ?? null,
      weight: num(c.get(CN.crit_weight)),
      is_price: c.has(CN.crit_type) ? 0 : 1,
    }));
    criteria.push(...own);
    const price = own.filter((c) => c.is_price && c.weight !== null).map((c) => c.weight!);
    const total = _.sum(own.filter((c) => c.weight !== null).map((c) => c.weight!));
    let priceWeight: number | null;
    if (mine.get(CN.criteria_kind) === PRICE_ONLY) {
      priceWeight = 100.0; // price-only lots often omit 4.3.6 Waga (86 lots on live day 2026-11-05)
    } else if (price.length && total && mine.get(CN.weight_mode) !== RANKING) {
      priceWeight = round2((_.sum(price) / total) * 100); // a share, so Punktowo 0,6/0,4 → 60 (00238680)
    } else priceWeight = null;
    const estimate = mine.get(p ? CN.part_estimate : CN.estimate);
    notice.non_pln += nonPln(estimate);
    lots.push({
      bzp_number: m.bzp_number,
      part_no: partNo,
      estimate_pln: parsePln(estimate),
      price_weight: priceWeight,
      weight_mode: mine.get(CN.weight_mode) ?? null,
      criteria_kind: mine.get(CN.criteria_kind) ?? null,
    });
  }
  return [notice, lots, criteria];
}

// Verbatim result labels (sections II, IV–VIII) — DS §1 htmlBody table
export const TR = {
  outcome: "Postępowanie zakończyło się zawarciem umowy albo unieważnieniem postępowania",
  cancel_reason: "Przyczyna unieważnienia postępowania",
  offers: "Liczba otrzymanych ofert lub wniosków",
  lowest: "Cena lub koszt oferty z najniższą ceną lub kosztem",
  highest: "Cena lub koszt oferty z najwyższą ceną lub kosztem",
  winning: "Cena lub koszt oferty wykonawcy, któremu udzielono zamówienia",
  winner_size: "Wielkość przedsiębiorstwa wykonawcy",
  winner_name: "Nazwa (firma) wykonawcy, któremu udzielono zamówienia",
  winner_id: "Krajowy Numer Identyfikacyjny", // also the buyer's in section I → read only from the tail
  contract: "Wartość umowy/umowy ramowej",
  cn_number: "Numer ogłoszenia", // 2.14 = the CN; 2.5 (first occurrence) = this notice itself
  // estimate: 4.5.5 per part; else 4.3.1 (this procedure of a split order) or 4.3 — never both in one notice
  part_estimate: "Wartość części",
  proc_estimate: "Wartość zamówienia stanowiącego przedmiot tego postępowania (bez VAT)",
  estimate: "Wartość zamówienia",
} as const;
const NUMBER = /\d{4}\/BZP \d{8}/u;

/** Exact label, or it with a parenthesised suffix: joint bids say "… zamówienia (dotyczy pełnomocnika, …)". */
const is = (label: string, key: keyof typeof TR) => label === TR[key] || label.startsWith(TR[key] + " (");

function outcome(t: string | null): "award" | "cancelled" | "unresolved" {
  if (!t) return "unresolved";
  return t.includes("zawarciem umowy") ? "award" : t.includes("unieważnieniem") ? "cancelled" : "unresolved";
}

/** 10 digits = NIP, any separators/prefix stripped ('851 010 93 26', 'NIP 524-28-32-698', 'PL …'); other ids (9/14-digit
 * REGON, foreign, 'nie dotyczy') kept verbatim. */
export function winnerId(s: string | null): string | null {
  const d = (s ?? "").replace(/\D/g, "");
  return d.length === 10 ? d : s || null;
}

const ID_RUN = /\d(?:[ \u00a0-]?\d)*/gu;

/** Whether a result's winner id names the company of this NIP or REGON, and why: [true or false, the id that decided]
 * or [null, why it cannot be compared: no id of the dossier's kind in it]. Ids are whole digit runs of 10 (NIP), 9 or
 * 14 (REGON, compared on its first 9 digits: a 14-digit REGON is a unit of the 9-digit one), never substrings of a
 * longer run (I12). */
export function namesCompany(
  winner: string | null | undefined,
  nip: string | null | undefined,
  regon: string | null | undefined,
): [boolean | null, string] {
  const runs = (winner ?? "").match(ID_RUN)?.map((r) => r.replace(/\D/g, "")) ?? [];
  const nips = new Set(runs.filter((r) => r.length === 10));
  const regons = new Set(runs.filter((r) => r.length === 9 || r.length === 14).map((r) => r.slice(0, 9)));
  if (nip && nips.has(nip)) return [true, "NIP z teczki"];
  if (regon && regons.has(regon.slice(0, 9))) return [true, "REGON z teczki"];
  if (nip && nips.size) return [false, "NIP z teczki"];
  if (regon && regons.size) return [false, "REGON z teczki"];
  return [null, regons.size ? "brak REGON w teczce" : "identyfikator nie jest NIP ani REGON"];
}

/** TenderResultNotice record → [notice row, lot rows]. Lot = part; part_no 1 when not multi-part. */
export function parseResult(raw: unknown): [Notice, Lot[]] {
  return result(BzpRecord.parse(raw));
}

function result(rec: BzpRecord): [Notice, Lot[]] {
  const m = meta(rec);
  const rows = linearize(rec.htmlBody);
  const numbers = rows.filter(([, , l]) => l === TR.cn_number).map(([, , , v]) => v);
  let cnNumber: string | null = null;
  if (numbers.length > 1) cnNumber = NUMBER.exec(numbers[1])?.[0] ?? numbers[1];
  const notice: Notice = {
    ...m,
    parsed: 1,
    platform_url: rows.find(([, , l]) => l === CN.platform_url)?.[3] || null,
    description: joinDescription(rows),
    // 2.14 may carry "/01" or name the CN's NoticeUpdateNotice; only for the report's same-tender_id join check
    cn_number: cnNumber,
    non_pln: 0,
  };
  // a part is a lot when its section V is headed "(dla części N)"; single-part notices keep everything in part 0
  const found = _.sortBy(_.uniq(rows.filter(([p, , l]) => p && l === TR.outcome).map(([p]) => p)));
  const parts = found.length ? found : [0];
  const lots: Lot[] = [];
  for (const p of parts) {
    const mine = rows.filter(([part]) => part === p).map(([, , l, v]): [string, string] => [l, v]);
    let start = mine.findIndex(([l]) => l === TR.outcome);
    if (start < 0) start = mine.length;
    const tail = mine.slice(start); // sections V–VIII; drops section I's buyer id and 4.x part data
    const get = (key: keyof typeof TR) => tail.find(([l]) => is(l, key))?.[1] ?? null;
    const offers = get("offers");
    const head = firstByLabel(mine.slice(0, start)); // section IV of this part (or part 0): first occurrence wins
    const estimate = p ? head.get(TR.part_estimate) : head.get(TR.proc_estimate) || head.get(TR.estimate);
    notice.non_pln! += nonPln(estimate, get("lowest"), get("highest"), get("winning"), get("contract"));
    // one winner per part: for joint bids BZP lists only the pełnomocnik (0 multi-winner parts in the store)
    lots.push({
      bzp_number: m.bzp_number,
      part_no: p || 1,
      estimate_pln: parsePln(estimate),
      outcome: outcome(get("outcome")),
      cancel_reason: get("cancel_reason"),
      offers: offers && /^\d+$/.test(offers) ? Number(offers) : null,
      lowest_pln: parsePln(get("lowest")),
      highest_pln: parsePln(get("highest")),
      winning_pln: parsePln(get("winning")),
      winner_name: get("winner_name"),
      winner_id: winnerId(get("winner_id")),
      winner_size: get("winner_size"),
      contract_pln: parsePln(get("contract")),
    });
  }
  return [notice, lots];
}

const CHANGE = "Opis zmiany, w tym tekst, który należy dodać lub zmienić"; // one row per changed field
// the 8.1 label, not the phrase: other rows mention it in free text, and 8.3 has its own „Po zmianie” date
const DEADLINE_CHANGE = new RegExp(
  String.raw`^8\.1\.?\)?\s*Termin składania ofert${WORD_END}.*?Po zmianie:\s*(\d{4}-\d\d-\d\d)\s+(\d{1,2}:\d\d)`,
  "u",
);
const WARSAW = "Europe/Warsaw";

/** NoticeUpdateNotice record → notice row; `deadline_utc` = the first 8.1 change row's „Po zmianie” (Warsaw local). */
export function parseUpdate(raw: unknown): Notice {
  return update(BzpRecord.parse(raw));
}

function update(rec: BzpRecord): Notice {
  const changes = linearize(rec.htmlBody)
    .filter(([, , l]) => l === CHANGE)
    .map(([, , , v]) => v);
  let deadline: string | null = null;
  for (const c of changes) {
    const d = DEADLINE_CHANGE.exec(c);
    if (!d) continue;
    const local = Temporal.PlainDateTime.from(`${d[1]}T${d[2].padStart(5, "0")}`);
    deadline = local.toZonedDateTime(WARSAW).toInstant().toString(); // a gap or fold resolves as Python's fold=0
    break;
  }
  return { ...meta(rec), parsed: 1, deadline_utc: deadline, description: changes.join("\n") || null };
}

/** Every notice is parsed; the type alone picks the parser (ADR 0001 § 2.1). */
export function parse(raw: unknown): [Notice, Lot[], Criterion[]] {
  const rec = BzpRecord.parse(raw);
  if (rec.noticeType === "ContractNotice") return cn(rec);
  if (rec.noticeType === "NoticeUpdateNotice") return [update(rec), [], []];
  const [notice, lots] = result(rec);
  return [notice, lots, []];
}
