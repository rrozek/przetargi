/// <reference lib="esnext.temporal" />
// Niche statistics („wspólny klucz”), `comparables`, the niche report (docs/architecture.md). Reads the DB only. The
// report is data (ADR 0006 § 7): `build` gives each profile its market.Market document, whose `tables` hold every
// number of the markdown; `toMarkdown` renders the markdown from them.
import _ from "lodash";
import * as db from "./db.ts";
import { logFailure } from "./log.ts";
import * as market from "./market.ts";
import { capOf, type Folded, matches, POOLS, type Pool, PROVINCES, pyRegex, screen } from "./profile.ts";
import { counts, fixed, median, mostCommon, roundHalfEven } from "./stats.ts";

export const MIN_N = 5; // below this a statistic is „za mało danych” (architecture.md decision 4)
export const MIN_NICHE = 3; // a niche is listed from this many result lots
export const TOP = 20; // rows per niche table in the report
export const BUCKETS = ["100%", "80–99%", "60–79%", "<60%"] as const;
type Bucket = (typeof BUCKETS)[number];
const NO_OFFERS = pyRegex("żadn\\w* ofert|brak\\w*(?:\\s+(?!ważn)\\w+)?\\s+ofert|nie złożono ofert|nie wpłynęł\\w* ofert", "i");
const OVER_BUDGET = pyRegex("(?:przewyższa|przekracza)\\w*\\s+kwot", "i");
export const CANCEL_KINDS = ["brak_ofert", "cena_ponad_budzet", "wszystkie_odrzucone", "inne"] as const;
export type CancelKind = (typeof CANCEL_KINDS)[number];
export { PROVINCES };
export const TOO_FEW = "za mało danych";
export const VAT = 1.23; // a winning price is usually brutto, the estimate and the cap netto
export const MIN_NICHE_TIP = 10; // a niche named in „Wnioski” needs this many result lots
export const CHUNK = 1; // profiles screened per pass over result_lot in `render`: the peak memory holds this many pools
const FETCH = 200; // rows per cursor fetch: a CN description runs up to 300 KB
// the columns the report's tables read: a pool row keeps only these (risk 2)
const POOL_COLUMNS = ["outcome", "offers", "cancel_reason", "winning_pln", "lowest_pln", "estimate_pln", "price_weight",
  "winner_id", "winner_name", "criteria", "order_type", "main_cpv", "province", "buyer_id", "buyer_name", "published_at",
  "bzp_number", "part_no"] as const;
// the columns of a comparable or a buyer's lot its consumers read (cards' metrics, niche_stats' table via `stats`)
const COLUMNS = ["published_at", "buyer_id", "outcome", "offers", "cancel_reason", "winning_pln", "lowest_pln",
  "estimate_pln", "price_weight", "winner_id", "winner_name"] as const;
export const RATIO_OK = [0.3, 3] as const; // outside: unit-price tenders or a typo, not a price level (Kraków 7135 00169871: 0,10)

/** What `stats`, `cells` and `cancelKind` read of a result lot. */
export interface StatRow {
  outcome: string | null;
  offers: number | null;
  cancel_reason?: string | null;
  winning_pln: number | null;
  lowest_pln: number | null;
  estimate_pln: number | null;
  price_weight: number | null;
  winner_id: string | null;
  winner_name: string | null;
  criteria: [string, number | null][]; // [label, share of all weights in %, or null]
}
/** A comparable or a buyer's lot: COLUMNS. */
export type HistoryLot = Omit<StatRow, "criteria"> & { published_at: string; buyer_id: string | null; cancel_reason: string | null };
/** A result lot of `lots`: every column of result_lot, the joined CN's texts (for screening), the join check. */
export interface Lot extends StatRow {
  bzp_number: string;
  tender_id: string;
  published_at: string;
  part_no: number;
  main_cpv: string | null;
  cpvs: string | null;
  title: string | null;
  order_type: string | null;
  province: string | null;
  buyer_id: string | null;
  buyer_name: string | null;
  cn_bzp_number: string | null;
  cn_same_tender: boolean;
  estimate_src: "cn" | "result" | null;
  contract_pln: number | null;
  description: string | null;
  conditions_text: string | null;
  [column: string]: unknown;
}
type PoolRow = Pick<Lot, (typeof POOL_COLUMNS)[number]>;

export function bucket(w: number | null): Bucket | null {
  if (w === null) return null;
  return w >= 100 ? BUCKETS[0] : w >= 80 ? BUCKETS[1] : w >= 60 ? BUCKETS[2] : BUCKETS[3];
}

// Non-price criteria named many ways → one label; true = scored on the bidder's own declaration (cheap points).
// Order matters: "skrócenie terminu usunięcia awarii" is a response time, "termin gwarancji" a warranty.
const KINDS: [string, RegExp, boolean][] = [
  ["gwarancja / rękojmia", pyRegex("gwaranc|rękojm"), true],
  ["czas reakcji / usunięcia awarii", pyRegex("reakcj|usunięci|napraw"), true],
  ["termin płatności", pyRegex("płatnoś"), true],
  ["termin realizacji / dostawy", pyRegex("termin|czas\\w* (dostaw|realizac|wykonani)"), true],
  ["dostosowanie", pyRegex("dostosow"), true],
  ["doświadczenie", pyRegex("doświadcz"), false],
  ["aspekty społeczne", pyRegex("społeczn"), false],
];
const DECLARED = new Set(KINDS.filter(([, , d]) => d).map(([k]) => k));
const NUMBERING = pyRegex("^\\W*\\w{1,2}[).]\\s*");

/** A criterion's name → its kind's label, else the name without its numbering, at most 60 characters. */
export const criterionLabel = _.memoize((name: string | null): string => {
  const lower = (name ?? "").toLowerCase().split(/\s+/u).filter(Boolean).join(" ");
  const t = KINDS.find(([, rx]) => rx.test(lower))?.[0] ?? _.trim(lower.replace(NUMBERING, ""), " .:;–-");
  const chars = [...t];
  return chars.slice(0, 60).join("") + (chars.length > 60 ? "…" : "");
});

/** Why a part was cancelled (one of CANCEL_KINDS), null when it was not. Nobody bid: offers = 0, or with the count
 * unknown the reason says so ("żadnej oferty niepodlegającej odrzuceniu" is all offers rejected). The price over
 * budget is checked before a rejection: its reason often names the best offer "niepodlegającej odrzuceniu". */
export function cancelKind(r: Pick<StatRow, "outcome" | "offers" | "cancel_reason">): CancelKind | null {
  if (r.outcome !== "cancelled") return null;
  const t = r.cancel_reason ?? "";
  if (r.offers === 0) return "brak_ofert";
  if (OVER_BUDGET.test(t)) return "cena_ponad_budzet";
  if (t.toLowerCase().includes("odrzuc")) return "wszystkie_odrzucone";
  if (r.offers === null && NO_OFFERS.test(t)) return "brak_ofert";
  return "inne";
}

/** `fn` on every row of `sql`, read through a cursor: one pass without holding all rows (risk 2). */
async function eachRow<T>(c: db.Conn, name: string, sql: string, fn: (r: T) => void): Promise<void> {
  await db.tx(c, async () => {
    await c.query(`DECLARE ${name} NO SCROLL CURSOR FOR ${sql}`);
    try {
      for (let rows = await db.rows<T>(c, `FETCH ${FETCH} FROM ${name}`); rows.length; rows = await db.rows<T>(c, `FETCH ${FETCH} FROM ${name}`))
        rows.forEach(fn);
    } finally {
      await c.query(`CLOSE ${name}`).catch(() => {});
    }
  });
}

// sorted before the CN texts are joined; price_weight is NULL when weights are a ranking, not shares; criteria in
// notice order: ties in criteriaTable keep it; cn_same_tender: architecture.md, same tender_id, not string equality
const LOTS =
  "SELECT s.*, c.description, c.conditions_text, k.names, k.shares FROM (SELECT rl.*, " +
  "t.tender_id IS NOT DISTINCT FROM rl.tender_id AS cn_same_tender FROM result_lot rl " +
  "LEFT JOIN notice t ON t.bzp_number = rl.cn_number " +
  "ORDER BY rl.published_at, rl.bzp_number, rl.part_no) s " +
  "LEFT JOIN notice c ON c.bzp_number = s.cn_bzp_number " +
  "LEFT JOIN LATERAL (SELECT array_agg(name ORDER BY idx) AS names, array_agg(CASE WHEN " +
  "s.price_weight IS NOT NULL THEN weight * 100.0 / NULLIF(total, 0) END ORDER BY idx) AS shares " +
  "FROM (SELECT idx, name, weight, is_price, sum(weight) OVER () AS total FROM criterion " +
  "WHERE bzp_number = s.cn_bzp_number AND part_no = s.cn_part_no) x WHERE is_price = 0) k ON true " +
  "ORDER BY s.published_at, s.bzp_number, s.part_no"; // order: ties in mostCommon

/** Every result lot of `result_lot`, plus the joined CN's description/conditions_text (for screening) and `criteria`
 * = [label, share of all weights in % or null] of the non-price criteria of its CN part; streamed into `fn`. */
async function streamLots(c: db.Conn, fn: (r: Lot) => void): Promise<void> {
  await eachRow<Lot & { names: string[] | null; shares: (number | null)[] | null }>(c, "result_lots", LOTS, (x) => {
    const { names, shares, ...r } = x;
    fn({ ...r, criteria: (names ?? []).map((n, i) => [criterionLabel(n), shares?.[i] ?? null]) });
  });
}

/** Every result lot (see `streamLots`). */
export async function lots(c: db.Conn): Promise<Lot[]> {
  const out: Lot[] = [];
  await streamLots(c, (r) => out.push(r));
  return out;
}

export interface Totals {
  rows: number;
  joined: number;
  check: number;
  src: Map<string | null, number>;
  vat: number;
  same: number;
  c23: number;
  c08: number;
}

/** The profile-independent counters of the coverage and the legend, over `rows` and any later `count`. */
export function totals(rows: Lot[] = []): Totals {
  const t: Totals = { rows: 0, joined: 0, check: 0, src: new Map(), vat: 0, same: 0, c23: 0, c08: 0 };
  for (const r of rows) count(t, r);
  return t;
}

function count(t: Totals, r: Lot): void {
  t.rows += 1;
  t.src.set(r.estimate_src, (t.src.get(r.estimate_src) ?? 0) + 1);
  if (r.cn_bzp_number) {
    t.joined += 1;
    t.check += +r.cn_same_tender; // 2.14 may name the CN's update notice
  }
  if (r.outcome === "award" && r.winning_pln && r.estimate_pln) {
    t.vat += +(Math.abs(r.winning_pln / r.estimate_pln - VAT) < 0.005);
    t.same += +(Math.abs(r.winning_pln / r.estimate_pln - 1) < 0.005);
  }
  if (r.contract_pln && r.winning_pln) {
    t.c23 += +(Math.abs(r.contract_pln / r.winning_pln - VAT) < 0.005);
    t.c08 += +(Math.abs(r.contract_pln / r.winning_pln - 1.08) < 0.005);
  }
}

type Profiles = Record<string, Pick<Folded, "limits" | "pools" | "exclude" | "rules" | "region">>;

/** One profile's report: the document and the keys of its raw inputs per segment (ADR 0006 § 7). */
export interface Built {
  doc: market.Market;
  inputs: Record<string, { cn: string[]; lots: [string, number][] }>;
}

/** {key: report markdown} for every effective profile of `profiles`: `build`'s documents rendered (`toMarkdown`). */
export async function render(c: db.Conn, profiles: Profiles): Promise<Record<string, string>> {
  return _.mapValues(await build(c, profiles), (b) => toMarkdown(b.doc.tables));
}

/** The index's newest notice (ISO), null for an empty index. */
async function dataAsOf(c: db.Queryable): Promise<string | null> {
  return db.iso((await db.one<{ at: string | null }>(c, "SELECT max(published_at) AS at FROM notice"))?.at ?? null);
}

/** {key: report} for every effective profile of `profiles`, from one streamed pass over `result_lot` and one over the
 * contract notices per CHUNK profiles: each row is screened against the chunk's profiles and kept only for the pools
 * it falls in (ADR 0001 S5); a chunk's rows are dropped before the next pass, so the peak memory does not grow with the
 * number of profiles (risk 2). A profile that throws (screening or building) is left out of the result and logged: the
 * other users still get theirs. `now`: the report's time (the windows, what is open), else the newest notice's;
 * `versions`: each profile's version, written into its document. */
export async function build(c: db.Conn, profiles: Profiles, now?: Temporal.Instant, versions: Record<string, number> = {}):
  Promise<Record<string, Built>> {
  const asOf = await dataAsOf(c);
  const at = now ?? (asOf ? Temporal.Instant.from(asOf) : Temporal.Instant.fromEpochMilliseconds(0));
  const out: Record<string, Built> = {};
  for (const keys of _.chunk(Object.keys(profiles), CHUNK))
    Object.assign(out, await buildChunk(c, _.pick(profiles, keys), at, asOf, versions));
  return out;
}

// the contract notices the market's questions read: published in the 24 months, or open at the report's time
const CNS = (from: string, now: string) =>
  "SELECT n.bzp_number, n.published_at, n.deadline_utc, n.order_type, n.main_cpv, n.cpvs, n.buyer_id, n.buyer_name, " +
  "n.province, n.title, n.description, n.conditions_text, " +
  "(SELECT sum(l.estimate_pln) FROM lot l WHERE l.bzp_number = n.bzp_number) AS estimate_pln FROM notice n " +
  `WHERE n.notice_type = 'ContractNotice' AND (n.published_at >= ${from} OR n.deadline_utc > ${now}) ` +
  "ORDER BY n.published_at, n.bzp_number";

const after = (t: string, from: Temporal.Instant) => Temporal.Instant.compare(Temporal.Instant.from(db.iso(t)!), from) >= 0;

async function buildChunk(c: db.Conn, profiles: Profiles, now: Temporal.Instant, asOf: string | null,
  versions: Record<string, number>): Promise<Record<string, Built>> {
  const t = totals();
  const pools = _.mapValues(profiles, () => ({ core: [], explore: [] }) as Record<Pool, PoolRow[]>);
  const cns = _.mapValues(profiles, () => [] as market.CnRow[]);
  const seen = new Map<string, string>(); // one string per distinct value (buyers, winners, CPVs): a third less per row
  const intern = (v: unknown) => (typeof v === "string" ? (seen.get(v) ?? (seen.set(v, v), v)) : v);
  const failed = new Set<string>(); // one user's profile that throws loses that user's report, not everyone's (review M-b)
  const fail = (k: string, e: unknown) => {
    failed.add(k);
    logFailure("report of one user", e);
  };
  await streamLots(c, (r) => {
    count(t, r);
    let kept: PoolRow | undefined;
    for (const [k, p] of Object.entries(profiles)) {
      if (failed.has(k)) continue;
      let pool: Pool | null;
      try {
        [pool] = screen(r, p); // with the joined CN's description/conditions, as for cards
      } catch (e) {
        fail(k, e);
        continue;
      }
      if (pool) {
        kept ??= Object.fromEntries(POOL_COLUMNS.map((col) => [col, intern(r[col])])) as PoolRow;
        pools[k][pool].push(kept);
      }
    }
  });
  const from = market.months(now)[0].toPlainDate({ day: 1 }).toZonedDateTime("Europe/Warsaw").toInstant();
  await eachRow<market.CnRow & Lot>(c, "market_cns", CNS(c.escapeLiteral(from.toString()), c.escapeLiteral(now.toString())), (r) => {
    let row: market.CnRow | undefined;
    for (const [k, p] of Object.entries(profiles)) {
      if (failed.has(k)) continue;
      let pool: Pool | null;
      try {
        [pool] = screen(r, p);
      } catch (e) {
        fail(k, e);
        continue;
      }
      if (pool !== "core") continue;
      row ??= _.mapValues(_.pick(r, ["bzp_number", "published_at", "deadline_utc", "province", "buyer_id", "buyer_name", "title",
        "estimate_pln"]), intern) as market.CnRow;
      cns[k].push(row);
    }
  });
  const shared = { coverage: await coverageData(c, t), names: await cpv4Names(c) };
  const out: Record<string, Built> = {};
  for (const [k, p] of Object.entries(profiles)) {
    if (failed.has(k)) continue;
    try {
      const lots: market.LotRow[] = pools[k].core.filter((r) => after(r.published_at, from));
      const [segments, inputs] = segmentsOf(p, cns[k], lots, now);
      const tables = await tablesOne(c, p, pools[k], t, shared);
      const doc = market.report({ generatedAt: now, dataAsOf: asOf, profileVersion: versions[k] ?? 0, segments, tables });
      out[k] = { doc: market.MARKET.parse(doc), inputs };
    } catch (e) {
      fail(k, e);
    }
  }
  return out;
}

/** The segments of one profile's report (all; ≤ its contract limit; its region) and their inputs' keys. */
function segmentsOf(p: Profiles[string], cns: market.CnRow[], lots: market.LotRow[], now: Temporal.Instant):
  [market.Segment[], Built["inputs"]] {
  const cap = capOf(p.limits);
  const region = p.region?.provinces ?? [];
  const parts: [market.SegmentKey, string, market.CnRow[], market.LotRow[]][] = [["all", "Wszystkie przetargi", cns, lots]];
  if (cap !== null)
    parts.push(["scale", `Do ${market.amount(cap)} (Twój limit)`, cns.filter((r) => r.estimate_pln !== null && r.estimate_pln <= cap),
      lots.filter((r) => inScale(r, cap))]);
  if (region.length)
    parts.push(["region", `Twój region: ${region.map((x) => PROVINCES[x] ?? x).join(", ")}`,
      cns.filter((r) => r.province !== null && region.includes(r.province)), lots.filter((r) => r.province !== null && region.includes(r.province))]);
  return [
    parts.map(([key, name, cs, ls]) => market.segment(key, name, cs, ls, now)),
    Object.fromEntries(parts.map(([key, , cs, ls]) => [key, { cn: cs.map((r) => r.bzp_number), lots: ls.map((r) => [r.bzp_number, r.part_no]) }])),
  ];
}

export interface Stats {
  n: number;
  n_award: number;
  offers_median: number | null;
  n_offers: number;
  one_offer: number;
  n_some_offer: number;
  cancel: Map<CancelKind, number>;
  lowest_wins: Record<Bucket, [number, number]>;
  ratio_median: number | null;
  n_est: number;
  n_ratio_out: number;
  price_weight_median: number | null;
  criteria: [string, number][];
  top_winner: string | null;
  top_winner_k: number;
}

/** Raw numbers of one group of result lots; each ratio carries its own n. */
export function stats(rows: StatRow[]): Stats {
  const award = rows.filter((r) => r.outcome === "award");
  const offers = rows.flatMap((r) => (r.offers === null ? [] : [r.offers]));
  // a lone bidder is the cheapest by definition: only lots with ≥ 2 offers say whether price decides
  const priced = award.filter((r) => r.winning_pln !== null && r.lowest_pln !== null && (r.offers ?? 0) >= 2 && bucket(r.price_weight));
  const lowestWins = Object.fromEntries(BUCKETS.map((b) => {
    const v = priced.filter((r) => bucket(r.price_weight) === b).map((r) => Math.abs(r.winning_pln! - r.lowest_pln!) < 0.01);
    return [b, [_.sumBy(v, Number), v.length]];
  })) as Record<Bucket, [number, number]>;
  const ratio = award.flatMap((r) => (r.winning_pln && r.estimate_pln ? [r.winning_pln / r.estimate_pln] : []));
  const kept = ratio.filter((x) => RATIO_OK[0] <= x && x <= RATIO_OK[1]);
  const winners = counts(award.flatMap((r) => (r.winner_id || r.winner_name ? [r.winner_id || r.winner_name] : [])));
  const [topId, topK] = mostCommon(winners, 1)[0] ?? [null, 0];
  // labels counted once per lot, in their order of appearance: equal counts rank the same in every run
  const names = counts(rows.flatMap((r) => _.uniq(r.criteria.map(([k]) => k))));
  return {
    n: rows.length,
    n_award: award.length,
    offers_median: median(offers),
    n_offers: offers.length,
    one_offer: offers.filter((o) => o === 1).length,
    n_some_offer: offers.filter((o) => o >= 1).length,
    cancel: counts(rows.map(cancelKind).filter((k) => k !== null)),
    lowest_wins: lowestWins,
    ratio_median: median(kept),
    n_est: kept.length,
    n_ratio_out: ratio.length - kept.length,
    price_weight_median: median(rows.flatMap((r) => (r.price_weight === null ? [] : [r.price_weight]))),
    criteria: mostCommon(names, 3),
    top_winner: award.find((r) => (r.winner_id || r.winner_name) === topId)?.winner_name ?? null,
    top_winner_k: topK,
  };
}

/** [[label, n lots, median share %, declared]] of non-price criteria, most frequent first; plus n lots with criteria. */
export function criteriaTable(rows: Pick<StatRow, "criteria">[]): [[string, number, number | null, boolean][], number] {
  const by = new Map<string, (number | null)[]>();
  for (const r of rows) {
    const perLot = new Map<string, number | null>(); // "gwarancja" + "rękojmia" in one lot = one label, shares summed
    for (const [k, share] of r.criteria) {
      const sofar = perLot.has(k) ? perLot.get(k)! : 0;
      perLot.set(k, share === null || sofar === null ? null : sofar + share);
    }
    for (const [k, share] of perLot) by.set(k, [...(by.get(k) ?? []), share]);
  }
  const table = _.orderBy(
    [...by].map(([k, v]) => [k, v.length, median(v.filter((x) => x !== null)), DECLARED.has(k)] as [string, number, number | null, boolean]),
    (x) => x[1],
    "desc",
  );
  return [table, rows.filter((r) => r.criteria.length).length];
}

/** [[key, stats]] for groups with ≥ MIN_NICHE result lots, largest first. */
export function niches<R extends StatRow>(rows: R[], key: (r: R) => string | null): [string, Stats][] {
  const groups = new Map<string, R[]>();
  for (const r of rows) {
    const k = key(r);
    if (k) groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  return _.orderBy(
    [...groups].filter(([, v]) => v.length >= MIN_NICHE).map(([k, v]) => [k, stats(v)] as [string, Stats]),
    ([, s]) => s.n,
    "desc",
  );
}

// --- history of one CN (cards' metrics, niche_stats) ---

export interface Comparables {
  src: string;
  n: number;
  n_buyer: number;
  lots: HistoryLot[];
}
export interface ComparableKey {
  main_cpv: string | null;
  buyer_id: string | null;
  order_type?: string | null;
}

/** The first day of the 24 months before `now`. */
const since = (now: Temporal.Instant) => now.subtract({ hours: 730 * 24 }).toString().slice(0, 10);
const SELECT = COLUMNS.map((c) => `r.${c}`).join(", ");
// an awarded lot's columns with its two constants as literals: the rest is in the index result_lot_award_read (indexes.sql)
const AWARDED = COLUMNS.map((c) => (c === "outcome" ? "'award'::text AS outcome" : c === "cancel_reason" ? "NULL::text AS cancel_reason" : `r.${c}`)).join(", ");
const ORDER = "r.published_at, r.bzp_number, r.part_no";

// one statement per prefix length with the length as a literal: a prepared (generic) plan keeps the partial index on
// left(main_cpv, k) (schema.sql) for awarded lots; CPV4 first, then CPV2
const COMPARABLES = (k: 4 | 2, awarded: boolean) =>
  `SELECT ${SELECT} FROM result_lot r WHERE ${awarded ? "r.outcome = 'award' AND " : ""}left(r.main_cpv, ${k}) = $1 ` +
  `AND r.published_at >= $2 AND ($3::text IS NULL OR r.order_type = $3) ORDER BY ${ORDER}`;

function found(prefix: string, rows: HistoryLot[], key: ComparableKey, awarded: boolean): Comparables {
  const kind = key.order_type ? ` ${key.order_type}` : "";
  const scope = awarded ? "" : "wszystkie wyniki, ";
  const day = (r: HistoryLot) => r.published_at.slice(0, 10);
  return {
    src: `comparables CPV ${prefix}${kind}, ${scope}n=${rows.length}, ${day(rows[0])}..${day(rows.at(-1)!)}`,
    n: rows.length,
    n_buyer: rows.filter((r) => r.buyer_id === key.buyer_id).length,
    lots: rows,
  };
}

/** History for one CN: result lots (awarded only, or every outcome) of the last 24 months with the same CPV4, else
 * CPV2, and the same order type when given; n ≥ MIN_N else null. n_buyer = lots of the same buyer. */
export async function comparables(c: db.Queryable, key: ComparableKey, now: Temporal.Instant, awarded = true):
  Promise<Comparables | null> {
  for (const k of [4, 2] as const) {
    const prefix = (key.main_cpv ?? "").slice(0, k);
    if (prefix.length < k) return null;
    const rows = await db.rows<HistoryLot>(c, COMPARABLES(k, awarded), [prefix, since(now), key.order_type ?? null]);
    if (rows.length >= MIN_N) return found(prefix, rows, key, awarded);
  }
  return null;
}

/** `comparables` of every key of a card set in one statement (ADR 0004 § 3.14), in the order of `keys`: each distinct
 * (CPV4, order type) is answered once, with its CPV2 rows only when its CPV4 has fewer than MIN_N. */
export async function comparablesMany(c: db.Queryable, keys: ComparableKey[], now: Temporal.Instant, awarded = true):
  Promise<(Comparables | null)[]> {
  const valid = keys.filter((k) => (k.main_cpv ?? "").length >= 4);
  const rows = valid.length
    ? await db.rows<HistoryLot & { c4: string; o: string | null; is4: boolean }>(
      c,
      `WITH k AS (SELECT DISTINCT c4, left(c4, 2) AS c2, o FROM unnest($1::text[], $2::text[]) AS u(c4, o))
       SELECT c4, o, is4, ${COLUMNS.join(", ")} FROM (
         SELECT k.c4, k.o, left(r.main_cpv, 4) = k.c4 AS is4, ${awarded ? AWARDED : SELECT}, r.bzp_number, r.part_no,
           count(*) FILTER (WHERE left(r.main_cpv, 4) = k.c4) OVER (PARTITION BY k.c4, k.o) AS n4
         FROM k JOIN result_lot r ON left(r.main_cpv, 2) = k.c2 AND r.published_at >= $3
           AND (k.o IS NULL OR r.order_type = k.o)${awarded ? " AND r.outcome = 'award'" : ""}) x
       WHERE is4 OR n4 < $4 ORDER BY c4, o, published_at, bzp_number, part_no`,
      [valid.map((k) => k.main_cpv!.slice(0, 4)), valid.map((k) => k.order_type ?? null), since(now), MIN_N],
    )
    : [];
  const byKey = _.groupBy(rows, (r) => JSON.stringify([r.c4, r.o]));
  return keys.map((key) => {
    const c4 = (key.main_cpv ?? "").slice(0, 4);
    if (c4.length < 4) return null;
    const all = byKey[JSON.stringify([c4, key.order_type ?? null])] ?? [];
    const four = all.filter((r) => r.is4);
    const strip = (xs: typeof all): HistoryLot[] => xs.map((r) => _.omit(r, ["c4", "o", "is4"]));
    if (four.length >= MIN_N) return found(c4, strip(four), key, awarded);
    if (all.length >= MIN_N) return found(c4.slice(0, 2), strip(all), key, awarded);
    return null;
  });
}

/** Every result lot of one buyer in the last 24 months, any CPV and outcome: its history next to a niche's. */
export function buyerLots(c: db.Queryable, buyerId: string, now: Temporal.Instant): Promise<HistoryLot[]> {
  return db.rows(c, `SELECT ${SELECT} FROM result_lot r WHERE r.buyer_id = $1 AND r.published_at >= $2 ORDER BY ${ORDER}`, [
    buyerId,
    since(now),
  ]);
}

// --- formatting (plain Polish, for a programmer who is not a statistician) ---

/** A number the Polish way: decimal comma, a trailing ",0" dropped; null is „–”. */
export function num(x: number | null, digits = 1): string {
  if (x === null) return "–";
  const s = fixed(x, digits).replace(".", ",");
  return s.endsWith(",0") ? s.slice(0, -2) : s;
}

/** Whole złoty with a space between thousands. */
export const pln = (x: number) => roundHalfEven(x).toLocaleString("en-US").replaceAll(",", " ");

const share = (k: number, n: number) => (n < MIN_N ? `${TOO_FEW} (n=${n})` : `${roundHalfEven((100 * k) / n)}% (${k} z ${n})`);
const pct = (k: number, n: number) => (n ? `${roundHalfEven((100 * k) / n)}%` : "–");

function cancelled(s: Stats): string {
  return `${share(_.sum([...s.cancel.values()]), s.n)}: ` + CANCEL_KINDS.map((k) => s.cancel.get(k) ?? 0).join(" / ");
}

/** Table cells for one stats object; the whole row is „za mało danych” when n < MIN_N. */
export function cells(s: Stats): string[] {
  if (s.n < MIN_N) return [String(s.n), TOO_FEW, ...Array(8).fill("")];
  const lw = Object.entries(s.lowest_wins)
    .filter(([, [, n]]) => n >= MIN_N)
    .map(([b, [k, n]]) => `cena ${b} → ${roundHalfEven((100 * k) / n)}% (${k}/${n})`)
    .join(" · ");
  const out = s.n_ratio_out ? `; ${s.n_ratio_out} poza 0,3–3 pominięte` : "";
  return [
    String(s.n),
    String(s.n_award),
    s.n_offers >= MIN_N ? num(s.offers_median) : `${TOO_FEW} (n=${s.n_offers})`,
    share(s.one_offer, s.n_some_offer),
    cancelled(s),
    lw || TOO_FEW,
    s.n_est >= MIN_N ? `${num(s.ratio_median, 2)} (${s.n_est} z ${s.n_award}${out})` : `${TOO_FEW} (${s.n_est} z ${s.n_award}${out})`,
    num(s.price_weight_median, 0),
    s.criteria.map(([c, k]) => `${c} (${k})`).join(", ") || "–",
    s.top_winner && s.n_award >= MIN_N ? `${s.top_winner} — ${share(s.top_winner_k, s.n_award)}` : TOO_FEW,
  ];
}

export const HEAD = ["części", "rozstrzygnięte", "mediana ofert", "dokładnie 1 oferta",
  "unieważnione (brak ofert / cena ponad budżet / wszystkie odrzucone / inne)",
  "najtańsza wygrywa (części z ≥2 ofertami)", "wygrana / szacunek", "mediana wagi ceny", "top kryteria pozacenowe",
  "top zwycięzca (udział w wygranych)"];
const TYPES: Record<string, string> = { Services: "usługi", Delivery: "dostawy", Works: "roboty budowlane" }; // services first

function table(first: string, rows: [string, Stats][], label: (k: string) => string = String): string[] {
  const out = ["| " + [first, ...HEAD].join(" | ") + " |", "|" + "---|".repeat(HEAD.length + 1)];
  for (const [k, s] of rows) out.push("| " + [label(k), ...cells(s)].map((c) => c.replaceAll("|", "/")).join(" | ") + " |");
  return out;
}

type Keyed = Pick<Lot, "main_cpv" | "province" | "buyer_id" | "buyer_name">;
export const byProvince = (r: Keyed) =>
  r.main_cpv && r.province ? `${r.main_cpv.slice(0, 4)} × ${PROVINCES[r.province] ?? r.province}` : null;
const byBuyer = (r: Keyed) => (r.main_cpv && r.buyer_id ? `${r.main_cpv.slice(0, 4)} × ${r.buyer_name}` : null);

/** CPV4 → name as BZP spells it: the name of the lowest code with that prefix (`xxxx0000` when it was seen). */
export async function cpv4Names(c: db.Queryable): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  for (const { code, name } of await db.rows<{ code: string; name: string }>(c, "SELECT code, name FROM cpv ORDER BY code"))
    if (!names.has(code.slice(0, 4))) names.set(code.slice(0, 4), name);
  return names;
}

function cpvLabel(names: Map<string, string>) {
  return (k: string) => {
    const name = names.get(k.slice(0, 4));
    if (!name) return k;
    const chars = [...name];
    return `${k.slice(0, 4)} ${chars.slice(0, 45).join("")}${chars.length > 45 ? "…" : ""}${k.slice(4)}`;
  };
}

function types(rows: PoolRow[]): string[] {
  const present = new Set(rows.map((r) => r.order_type));
  const known = Object.keys(TYPES).filter((t) => present.has(t));
  return [...known, ...[...present].filter((t) => !(t && t in TYPES)).map((t) => t || "?").sort()];
}

/** The user's contract size: netto estimate ≤ cap, or without an estimate a (brutto) winning price ≤ cap × VAT; no
 * cap (the person set no limit): every part. */
export function inScale(r: Pick<StatRow, "estimate_pln" | "winning_pln">, cap: number | null): boolean {
  if (cap === null) return true;
  if (r.estimate_pln !== null) return r.estimate_pln <= cap;
  return r.winning_pln !== null && r.winning_pln <= cap * VAT;
}

// --- the report's tables as data (ADR 0006 § 7) and their markdown ---

/** Stats as JSON (`cancel` a record, not a Map). */
export type StatsData = Omit<Stats, "cancel"> & { cancel: Partial<Record<CancelKind, number>> };
const toData = (s: Stats): StatsData => ({ ...s, cancel: Object.fromEntries(s.cancel) });
const fromData = (s: StatsData): Stats => ({
  ...s,
  cancel: new Map(CANCEL_KINDS.filter((k) => s.cancel[k] !== undefined).map((k) => [k, s.cancel[k]!])),
});
type CriteriaData = { table: [string, number, number | null, boolean][]; n: number };
const criteriaData = (rows: Pick<StatRow, "criteria">[]): CriteriaData => {
  const [table, n] = criteriaTable(rows);
  return { table, n };
};

/** One segment of „Wnioski”: its stats, criteria and least-contested niches (n ≥ MIN_NICHE_TIP, offers known). */
export interface SegData {
  name: string;
  stats: StatsData;
  criteria: CriteriaData;
  niches: [string, StatsData][];
}
export function segData(name: string, rows: (StatRow & Keyed)[]): SegData {
  const found = _.sortBy(
    [byProvince, byBuyer].flatMap((key) => niches(rows, key)).filter(([, s]) => s.n >= MIN_NICHE_TIP && s.n_offers >= MIN_N),
    [([, s]) => s.offers_median, ([, s]) => -s.one_offer / Math.max(s.n_some_offer, 1), ([, s]) => -s.n],
  );
  return { name, stats: toData(stats(rows)), criteria: criteriaData(rows), niches: found.slice(0, 5).map(([k, x]) => [k, toData(x)]) };
}

/** „Wnioski”: one sentence per topic over segs = [[name, rows]]; the advice („→ …”) follows the numbers of the LAST
 * segment and is given only when its numbers support it. */
export function conclusions(segs: [string, (StatRow & Keyed)[]][], label: (k: string) => string = String): string[] {
  return conclusionsFrom(segs.map(([name, rows]) => segData(name, rows)), label);
}

/** „Wnioski” from the segments' data (`segData`). */
export function conclusionsFrom(segs: SegData[], label: (k: string) => string = String): string[] {
  const st = segs.map((g) => [g.name, fromData(g.stats)] as [string, Stats]);
  const last = st.at(-1)![1];
  const out: string[] = [];
  const line = (topic: string, parts: string[], tip: string | null) =>
    out.push(`- **${topic}** — ` + parts.join("; ") + "." + (tip ? ` → ${tip}.` : ""));

  line("Konkurencja", st.map(([n, s]) => s.n_offers >= MIN_N
    ? `${n}: mediana ofert ${num(s.offers_median)} (n=${s.n_offers}), dokładnie 1 oferta w ${share(s.one_offer, s.n_some_offer)}`
    : `${n}: ${TOO_FEW} (n=${s.n_offers})`),
  last.n_some_offer >= MIN_N && last.one_offer / last.n_some_offer >= 0.3 ? "często wystarczy złożyć poprawną ofertę" : null);

  const byBucket = (s: Stats) =>
    Object.entries(s.lowest_wins).filter(([, [, n]]) => n).map(([b, [k, n]]) => `cena ${b} → ${share(k, n)}`).join(", ") ||
    `${TOO_FEW} (n=0)`;
  const ok = Object.entries(last.lowest_wins).filter(([, [, n]]) => n >= MIN_N).map(([b, [k, n]]) => [b, k / n] as const);
  const hi = ok.filter(([, x]) => x >= 0.8).map(([b]) => b);
  const lo = ok.filter(([, x]) => x <= 0.5).map(([b]) => b);
  const tips = [...(hi.length ? [`przy wadze ceny ${hi.join(", ")} decyduje cena: licz koszt, nie jakość`] : []),
    ...(lo.length ? [`przy wadze ceny ${lo.join(", ")} kryteria pozacenowe realnie decydują`] : [])];
  line("Czy wygrywa najtańsza (części z ≥ 2 ofertami)", st.map(([n, s]) => `${n}: ${byBucket(s)}`), tips.join("; ") || null);

  line("Wygrana / szacunek (mediana)", st.map(([n, s]) => s.n_est >= MIN_N
    ? `${n}: ${num(s.ratio_median, 2)} (z ${s.n_est} rozstrzygnięć)` : `${n}: ${TOO_FEW} (n=${s.n_est})`),
  last.n_est >= MIN_N
    ? `wyceniając, celuj ok. ${num(last.ratio_median, 2)} × szacunek netto (${num(VAT, 2)} = równo szacunek z VAT)` : null);

  const parts: string[] = [];
  let top: [string, number, number][] = [];
  for (const g of segs) {
    const { table: tab, n: nCrit } = g.criteria;
    top = _.orderBy(tab.filter(([, c, w, d]) => d && c >= MIN_N && w !== null).map(([k, c, w]) => [k, c, w!] as [string, number, number]),
      ([, , w]) => w, "desc").slice(0, 3);
    parts.push(`${g.name}: ` + (top.map(([k, c, w]) => `${k} — mediana ${num(w, 0)} pkt (w ${c} z ${nCrit} części)`).join(", ") ||
      `${TOO_FEW} (kryteria znane dla ${nCrit} części)`));
  }
  line("Punkty za samą deklarację (najwięcej punktów)", parts,
    top.length ? "to tanie punkty: deklaruj maksimum, jeśli udźwigniesz kary z umowy" : null); // top = last segment's

  const { name, niches: nichesFound } = segs.at(-1)!;
  line(`Obszary z najmniejszą konkurencją (${name}, CPV × województwo lub zamawiający, n ≥ ${MIN_NICHE_TIP})`,
    [nichesFound.map(([k, s]) => `${label(k)}: mediana ofert ${num(s.offers_median)}, 1 oferta w ` +
      `${share(s.one_offer, s.n_some_offer)}, n=${s.n}`).join(", ") || TOO_FEW],
    nichesFound.length ? "zacznij szukać tutaj" : null);

  const topShare = last.n_award >= MIN_N ? last.top_winner_k / last.n_award : null;
  line("Koncentracja", st.map(([n, s]) => s.top_winner && s.n_award >= MIN_N
    ? `${n}: największy zwycięzca ${s.top_winner} wygrał ${share(s.top_winner_k, s.n_award)}` : `${n}: ${TOO_FEW} (n=${s.n_award})`),
  topShare === null ? null : topShare >= 0.25 ? "jeden gracz bierze dużą część: szukaj obszarów, gdzie go nie ma"
    : topShare < 0.1 ? "rynek rozdrobniony: nikt nie blokuje wejścia" : null);
  return out;
}

// the pools in the person's words (the report is the panel's „Rynek” tab)
const POOL_WORDS: Record<Pool, string> = { core: "Twoja specjalność", explore: "nowe obszary" };
const NICHE_KEYS = [["CPV × województwo", byProvince, "w jednym województwie"], ["CPV × zamawiający", byBuyer, "u jednego zamawiającego"]] as const;

/** One pool × order type (× the person's scale) section: its stats, criteria and the two niche tables (top TOP rows). */
interface SectionData {
  name: string;
  n: number;
  stats: StatsData;
  criteria: CriteriaData;
  niches: { title: string; where: string; total: number; rows: [string, StatsData][] }[];
}
export interface CoverageData {
  types: { notice_type: string; lo: string; hi: string; k: number }[];
  rows: number;
  joined: number;
  check: number;
  src_cn: number;
  src_result: number;
  unknown: number;
  wad: number;
  wad_none: number;
}
/** Every number of the markdown report (market.Market `tables`). */
export interface Tables {
  cap: number | null;
  conclusions: SegData[];
  coverage: CoverageData;
  legend: { vat: number; same: number; c23: number; c08: number };
  sections: SectionData[];
  discovery: { keyword: string; pool: Pool; n: number; top: [string, number, boolean][] }[];
  cpv_names: Record<string, string>;
}

/** The tables of one profile from its pool members, the shared counters and the CPV names. */
async function tablesOne(c: db.Conn, profile: Profiles[string], pools: Record<Pool, PoolRow[]>, tot: Totals,
  shared: { coverage: CoverageData; names: Map<string, string> }): Promise<Tables> {
  const cap = capOf(profile.limits);
  const scale = cap === null ? null : `w Twojej skali (≤ ${pln(cap)} zł)`;
  const core = pools.core.filter((r) => r.order_type === "Services");
  const conclusionSegs = [segData(`${POOL_WORDS.core} — usługi`, core),
    ...(scale === null ? [] : [segData(scale, core.filter((r) => inScale(r, cap)))])];
  const sections: SectionData[] = [];
  for (const p of POOLS) {
    const prow = pools[p];
    for (const t of types(prow)) {
      const trow = prow.filter((r) => (r.order_type || "?") === t);
      const kind = TYPES[t] ?? t;
      const segs = [[`${POOL_WORDS[p]} — ${kind}`, trow] as const,
        ...(scale === null ? [] : [[`${POOL_WORDS[p]} — ${kind}, ${scale}`, trow.filter((r) => inScale(r, cap))] as const])];
      for (const [name, srow] of segs) {
        sections.push({
          name, n: srow.length, stats: toData(stats(srow)), criteria: criteriaData(srow),
          niches: NICHE_KEYS.map(([title, key, where]) => {
            const nf = niches(srow, key);
            return { title, where, total: nf.length, rows: nf.slice(0, TOP).map(([k, x]) => [k, toData(x)] as [string, StatsData]) };
          }),
        });
      }
    }
  }
  const used = new Set([...conclusionSegs.flatMap((g) => g.niches.map(([k]) => k)),
    ...sections.flatMap((x) => x.niches.flatMap((n) => n.rows.map(([k]) => k)))].map((k) => k.slice(0, 4)));
  return {
    cap,
    conclusions: conclusionSegs,
    coverage: shared.coverage,
    legend: { vat: tot.vat, same: tot.same, c23: tot.c23, c08: tot.c08 },
    sections,
    discovery: await discovery(c, profile),
    cpv_names: Object.fromEntries([...used].sort().flatMap((k) => (shared.names.has(k) ? [[k, shared.names.get(k)!]] : []))),
  };
}

/** The markdown report, rendered from the tables alone (ADR 0006 § 7: the markdown is a rendering of the JSON). */
export function toMarkdown(t: Tables): string {
  const cap = t.cap;
  const label = cpvLabel(new Map(Object.entries(t.cpv_names)));
  // the limit is a capacity the person set, never a minimum; without one the report has no „w Twojej skali” segments
  const scale = cap === null ? null : `w Twojej skali (≤ ${pln(cap)} zł)`;
  const md = ["# Rynek w Twojej branży — kto wygrywa jakie przetargi (BZP)", "", "## Wnioski", "",
    `Liczone z danych przy każdym raporcie, nie pisane ręcznie; n = liczba części (poniżej ${MIN_N}: „${TOO_FEW}”). ` +
    (cap === null
      ? "W profilu nie masz limitu wartości kontraktu, więc liczymy przetargi każdej wielkości. "
      : `„${scale}” = szacunek zamawiającego ≤ ${pln(cap)} zł netto (Twój limit z profilu: największy kontrakt, jaki ` +
        `udźwigniesz), a gdy szacunku brak: cena zwycięzcy ≤ ${pln(cap * VAT)} zł (limit × ${num(VAT, 2)}, bo cena jest ` +
        "zwykle brutto). ") +
    `Rada po „→” wynika z liczb segmentu ${scale ?? "wszystkich przetargów"}.`, ""];
  md.push(...conclusionsFrom(t.conclusions, label), "");
  md.push(...coverageMd(t.coverage));
  md.push(...legend(t.legend, cap));
  for (const x of t.sections) {
    md.push(`## ${x.name} (${x.n} części)`, "",
      "Cały ten wycinek w jednym wierszu (kolumny jak w „Jak czytać”); to punkt odniesienia dla obszarów poniżej.", "");
    md.push(...table("wycinek", [[x.name, fromData(x.stats)]]), "");
    md.push(...criteriaMd(x.criteria));
    for (const nf of x.niches) {
      md.push(`### ${x.name}: ${nf.title}`, "",
        `Jeden wiersz to jeden kod CPV (4 cyfry, z nazwą) ${nf.where}, od największych, z co najmniej ${MIN_NICHE} ` +
        `częściami; pokazano ${Math.min(TOP, nf.total)} z ${nf.total}.`, "");
      md.push(...table("obszar", nf.rows.map(([k, s]) => [k, fromData(s)]), label), "");
    }
  }
  md.push(...discoveryMd(t.discovery));
  return md.join("\n") + "\n";
}

function criteriaMd({ table: tab, n: nCrit }: CriteriaData): string[] {
  const md = ["Tanie punkty poza ceną: każdy wiersz to rodzaj kryterium, w ilu częściach wystąpił i ile punktów (na 100) " +
    "zwykle daje; ✱ = punkty za samą deklarację w ofercie (np. dłuższa gwarancja, krótszy termin), czyli " +
    "punkty, które można wziąć bez przewagi jakościowej, za to z ryzykiem kar w umowie.", ""];
  if (nCrit < MIN_N) return [...md, `${TOO_FEW} (kryteria znane dla ${nCrit} części).`, ""];
  md.push(`| kryterium | części (z ${nCrit} ze znanymi kryteriami) | mediana wagi (pkt na 100) | za deklarację |`,
    "|---|---|---|---|");
  for (const [k, n, w, d] of tab.slice(0, 12))
    md.push(`| ${k.replaceAll("|", "/")} | ${n} (${pct(n, nCrit)}) | ${w !== null ? num(w, 0) : "–"} | ${d ? "✱" : ""} |`);
  return [...md, ""];
}

function legend(t: Tables["legend"], cap: number | null): string[] {
  return ["## Jak czytać tabele", "",
    "- **części** — wszystkie części postępowań z ogłoszonym wynikiem w grupie: wybrany wykonawca, unieważnione " +
    "i nierozstrzygnięte. Przy mniej niż 5 piszemy „za mało danych”.",
    "- **rozstrzygnięte** — części, w których wybrano wykonawcę.",
    "- **dokładnie 1 oferta** — procent części z jedną ofertą wśród części, do których wpłynęła co najmniej " +
    "jedna oferta.",
    "- **unieważnione** — procent unieważnionych części, a po dwukropku ich liczba według powodu: nikt nie " +
    "złożył oferty / cena najkorzystniejszej oferty ponad budżet zamawiającego / wszystkie oferty odrzucone / " +
    "inny powód. Powód czytamy z tekstu ogłoszenia o wyniku, więc nietypowo opisane trafiają do „inne”.",
    "- **najtańsza wygrywa** — tylko części z co najmniej 2 ofertami (przy jednej ofercie najtańsza wygrywa z " +
    "definicji). Zapis „cena 60–79% → 58% (7/12)” znaczy: w przetargach, gdzie cena waży 60–79 punktów na 100, " +
    "najtańsza oferta wygrała w 7 z 12 części. Niski procent = kryteria pozacenowe naprawdę decydują. Wynik poniżej 100% przy cenie 100% to szum: " +
    "najniższa cena podana w wyniku nie należy do zwycięzcy (np. najtańszą ofertę odrzucono).",
    "- **wygrana / szacunek** — mediana: cena zwycięzcy podzielona przez szacunek zamawiającego. Szacunek jest " +
    "netto, a cena oferty zwykle (nie zawsze) brutto, najczęściej z VAT 23%, bywa też 8% lub 0%: " +
    `w bazie ${t.vat} wygranych to dokładnie szacunek × ${num(VAT, 2)}, a ${t.same} dokładnie szacunek; ${t.c23} umów to ` +
    `wygrana × ${num(VAT, 2)}, a ${t.c08} wygrana × 1,08. Czyli ok. ${num(VAT, 2)} ≈ cena równa szacunkowi. W nawiasie: z ilu ` +
    "rozstrzygnięć dało się to policzyć; wyniki poza przedziałem 0,3–3 pomijamy i liczymy osobno (to zwykle " +
    "przetargi na ceny jednostkowe).",
    "- **mediana wagi ceny** — ile punktów na 100 daje cena (100 = liczy się tylko cena).",
    "- **CPV** — pierwsze 4 cyfry kodu głównego przedmiotu zamówienia, z nazwą taką, jak w BZP; województwo i " +
    "zamawiający pochodzą z ogłoszenia o wyniku.",
    ...(cap === null ? [] : [`- **w Twojej skali** — tylko części z szacunkiem ≤ ${pln(cap)} zł netto (Twój limit: ` +
      `największy kontrakt, jaki udźwigniesz; mniejsze przetargi są zawsze), a bez szacunku z ceną ` +
      `zwycięzcy ≤ ${pln(cap * VAT)} zł; części bez szacunku i bez ceny (np. unieważnione) tu nie wchodzą, ` +
      "więc „unieważnione” jest w tym segmencie zaniżone."]),
    "- Tabele są osobno dla usług i dostaw: dostawy w IT to zwykle odsprzedaż sprzętu i licencji, usługi to " +
    "programowanie i wdrożenia.", ""];
}

/** „Zakres danych”: which notices the index holds, the join check, estimate sources, wadium without a PLN amount. */
export async function coverage(c: db.Queryable, t: Totals): Promise<string[]> {
  return coverageMd(await coverageData(c, t));
}

async function coverageData(c: db.Queryable, t: Totals): Promise<CoverageData> {
  const types = await db.rows<{ notice_type: string; lo: string; hi: string; k: number }>(c, "SELECT notice_type, " +
    "min(published_at) AS lo, max(published_at) AS hi, count(*) AS k FROM notice GROUP BY 1 ORDER BY 1");
  const w = (await db.one<{ wad: number; wad_none: number }>(c, "SELECT count(*) FILTER (WHERE wadium_required = 1) AS wad, count(*) FILTER (WHERE " +
    "wadium_required = 1 AND wadium_pln IS NULL AND non_pln = 0) AS wad_none FROM notice " +
    "WHERE notice_type = 'ContractNotice'"))!;
  return {
    types: types.map((r) => ({ notice_type: r.notice_type, lo: r.lo.slice(0, 10), hi: r.hi.slice(0, 10), k: Number(r.k) })),
    rows: t.rows, joined: t.joined, check: t.check, src_cn: t.src.get("cn") ?? 0, src_result: t.src.get("result") ?? 0,
    unknown: t.src.get(null) ?? 0, wad: Number(w.wad), wad_none: Number(w.wad_none),
  };
}

function coverageMd(d: CoverageData): string[] {
  const md = ["## Zakres danych", "", "Tabela mówi, jakie ogłoszenia są w bazie i z jakiego okresu.", "",
    "| typ ogłoszenia | od | do | ogłoszeń |", "|---|---|---|---|"];
  for (const r of d.types) md.push(`| ${r.notice_type} | ${r.lo} | ${r.hi} | ${r.k} |`);
  const { rows: n, joined, check, unknown } = d;
  md.push("", `- Części z wynikiem: **${n}**; połączone z ogłoszeniem o zamówieniu: **${joined}** ` +
    `(${pct(joined, n)}) — tylko te mają wagi kryteriów.`,
  `- Kontrola połączenia: w ${check} z ${joined} (${pct(check, joined)}) numer ogłoszenia podany w wyniku ` +
    "(pkt 2.14) wskazuje ogłoszenie tego samego postępowania.",
  `- Szacunek zamawiającego znany dla ${n - unknown} z ${n} części (${pct(n - unknown, n)}): ${d.src_cn} z ` +
    `ogłoszenia o zamówieniu, ${d.src_result} z ogłoszenia o wyniku (gdy brak w ogłoszeniu o zamówieniu).`,
  `- Wadium „Tak” bez kwoty w PLN: ${d.wad_none} z ${d.wad} ogłoszeń o zamówieniu z wadium ` +
    "(kwota tylko w SWZ albo zapis, którego nie umiemy odczytać; waluty obce liczone osobno).", "");
  return md;
}

/** Profile keywords over the titles of all contract notices → which main CPV4 such tenders use. */
async function discovery(c: db.Conn, profile: Pick<Folded, "pools">): Promise<Tables["discovery"]> {
  const kws = new Map(POOLS.flatMap((p) => profile.pools[p].keywords.map((k) => [k, [p, new Map<string, number>()]] as const)));
  const poolCpv = POOLS.flatMap((p) => profile.pools[p].cpv);
  // streamed, not 730k titles at once
  await eachRow<{ title: string | null; main_cpv: string | null }>(c, "cn_titles",
    "SELECT title, main_cpv FROM notice WHERE notice_type = 'ContractNotice' ORDER BY published_at, bzp_number", (r) => {
      for (const [k, [, cnt]] of kws) {
        if (!matches({ title: r.title }, { cpv: [], keywords: [k] }).length) continue;
        const c4 = (r.main_cpv ?? "?").slice(0, 4);
        cnt.set(c4, (cnt.get(c4) ?? 0) + 1);
      }
    });
  return [...kws].map(([k, [p, cnt]]) => ({
    keyword: k, pool: p, n: _.sum([...cnt.values()]),
    top: mostCommon(cnt, 5).map(([c4, m]) => [c4, m, poolCpv.some((x) => c4.startsWith(x))] as [string, number, boolean]),
  }));
}

function discoveryMd(rows: Tables["discovery"]): string[] {
  const md = ["## Odkrywanie CPV", "",
    "Tabela mówi, pod jakimi kodami CPV zamawiający publikują przetargi, których tytuł zawiera słowo z Twojego " +
    "profilu; ✱ = kod już jest w Twoim profilu, reszta to kandydaci do dodania (albo do świadomego pominięcia). " +
    "n = liczba ogłoszeń o zamówieniu.", "",
    "| słowo (gdzie w profilu) | n | najczęstsze CPV (4 cyfry, n) |", "|---|---|---|"];
  for (const r of rows) {
    const top = r.top.map(([c4, m, mine]) => `${c4}${mine ? "✱" : ""} (${m})`).join(", ");
    md.push(`| ${r.keyword} (${POOL_WORDS[r.pool]}) | ${r.n} | ${top || "–"} |`);
  }
  return [...md, ""];
}
