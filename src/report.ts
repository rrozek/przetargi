/// <reference lib="esnext.temporal" />
// Niche statistics („wspólny klucz”), `comparables`, the niche report (docs/architecture.md). Reads the DB only.
import _ from "lodash";
import * as db from "./db.ts";
import { logFailure } from "./log.ts";
import { capOf, type Folded, matches, POOLS, type Pool, pyRegex, screen } from "./profile.ts";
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
export const PROVINCES: Record<string, string> = {
  PL02: "dolnośląskie", PL04: "kujawsko-pomorskie", PL06: "lubelskie", PL08: "lubuskie", PL10: "łódzkie",
  PL12: "małopolskie", PL14: "mazowieckie", PL16: "opolskie", PL18: "podkarpackie", PL20: "podlaskie",
  PL22: "pomorskie", PL24: "śląskie", PL26: "świętokrzyskie", PL28: "warmińsko-mazurskie", PL30: "wielkopolskie",
  PL32: "zachodniopomorskie",
};
export const TOO_FEW = "za mało danych";
export const VAT = 1.23; // a winning price is usually brutto, the estimate and the cap netto
export const MIN_NICHE_TIP = 10; // a niche named in „Wnioski” needs this many result lots
export const CHUNK = 1; // profiles screened per pass over result_lot in `render`: the peak memory holds this many pools
const FETCH = 200; // rows per cursor fetch: a CN description runs up to 300 KB
// the columns the report's tables read: a pool row keeps only these (risk 2)
const POOL_COLUMNS = ["outcome", "offers", "cancel_reason", "winning_pln", "lowest_pln", "estimate_pln", "price_weight",
  "winner_id", "winner_name", "criteria", "order_type", "main_cpv", "province", "buyer_id", "buyer_name"] as const;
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

type Profiles = Record<string, Pick<Folded, "limits" | "pools" | "exclude" | "rules">>;

/** {key: report markdown} for every effective profile of `profiles`, from one streamed pass over `result_lot` per
 * CHUNK profiles: each lot is screened against the chunk's profiles and kept only for the pools it falls in (ADR 0001
 * S5); a chunk's pools are dropped before the next pass, so the peak memory does not grow with the number of
 * profiles (risk 2). A profile that throws (screening or rendering) is left out of the result and logged: the other
 * users still get theirs. */
export async function render(c: db.Conn, profiles: Profiles): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const keys of _.chunk(Object.keys(profiles), CHUNK)) Object.assign(out, await renderChunk(c, _.pick(profiles, keys)));
  return out;
}

async function renderChunk(c: db.Conn, profiles: Profiles): Promise<Record<string, string>> {
  const t = totals();
  const pools = _.mapValues(profiles, () => ({ core: [], explore: [] }) as Record<Pool, PoolRow[]>);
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
  const out: Record<string, string> = {};
  for (const [k, p] of Object.entries(profiles)) {
    if (failed.has(k)) continue;
    try {
      out[k] = await renderOne(c, p, pools[k], t);
    } catch (e) {
      fail(k, e);
    }
  }
  return out;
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
         SELECT k.c4, k.o, left(r.main_cpv, 4) = k.c4 AS is4, ${SELECT}, r.bzp_number, r.part_no,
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

/** „Wnioski”: one sentence per topic over segs = [[name, rows]]; the advice („→ …”) follows the numbers of the LAST
 * segment and is given only when its numbers support it. */
export function conclusions(segs: [string, (StatRow & Keyed)[]][], label: (k: string) => string = String): string[] {
  const st = segs.map(([name, rows]) => [name, stats(rows)] as [string, Stats]);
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
  for (const [n, rows] of segs) {
    const [tab, nCrit] = criteriaTable(rows);
    top = _.orderBy(tab.filter(([, c, w, d]) => d && c >= MIN_N && w !== null).map(([k, c, w]) => [k, c, w!] as [string, number, number]),
      ([, , w]) => w, "desc").slice(0, 3);
    parts.push(`${n}: ` + (top.map(([k, c, w]) => `${k} — mediana ${num(w, 0)} pkt (w ${c} z ${nCrit} części)`).join(", ") ||
      `${TOO_FEW} (kryteria znane dla ${nCrit} części)`));
  }
  line("Punkty za samą deklarację (najwięcej punktów)", parts,
    top.length ? "to tanie punkty: deklaruj maksimum, jeśli udźwigniesz kary z umowy" : null); // top = last segment's

  const [name, rows] = segs.at(-1)!;
  const nichesFound = _.sortBy(
    [byProvince, byBuyer].flatMap((key) => niches(rows, key)).filter(([, s]) => s.n >= MIN_NICHE_TIP && s.n_offers >= MIN_N),
    [([, s]) => s.offers_median, ([, s]) => -s.one_offer / Math.max(s.n_some_offer, 1), ([, s]) => -s.n],
  );
  line(`Obszary z najmniejszą konkurencją (${name}, CPV × województwo lub zamawiający, n ≥ ${MIN_NICHE_TIP})`,
    [nichesFound.slice(0, 5).map(([k, s]) => `${label(k)}: mediana ofert ${num(s.offers_median)}, 1 oferta w ` +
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

/** The report markdown of one profile from its pool members and the shared counters. */
async function renderOne(c: db.Conn, profile: Profiles[string], pools: Record<Pool, PoolRow[]>, tot: Totals): Promise<string> {
  const cap = capOf(profile.limits);
  const label = cpvLabel(await cpv4Names(c));
  // the limit is a capacity the person set, never a minimum; without one the report has no „w Twojej skali” segments
  const scale = cap === null ? null : `w Twojej skali (≤ ${pln(cap)} zł)`;
  const core = pools.core.filter((r) => r.order_type === "Services");
  const md = ["# Rynek w Twojej branży — kto wygrywa jakie przetargi (BZP)", "", "## Wnioski", "",
    `Liczone z danych przy każdym raporcie, nie pisane ręcznie; n = liczba części (poniżej ${MIN_N}: „${TOO_FEW}”). ` +
    (cap === null
      ? "W profilu nie masz limitu wartości kontraktu, więc liczymy przetargi każdej wielkości. "
      : `„${scale}” = szacunek zamawiającego ≤ ${pln(cap)} zł netto (Twój limit z profilu: największy kontrakt, jaki ` +
        `udźwigniesz), a gdy szacunku brak: cena zwycięzcy ≤ ${pln(cap * VAT)} zł (limit × ${num(VAT, 2)}, bo cena jest ` +
        "zwykle brutto). ") +
    `Rada po „→” wynika z liczb segmentu ${scale ?? "wszystkich przetargów"}.`, ""];
  md.push(...conclusions([[`${POOL_WORDS.core} — usługi`, core], ...(scale === null ? [] : [[scale, core.filter((r) => inScale(r, cap))] as [string, PoolRow[]]])], label), "");
  md.push(...(await coverage(c, tot)));
  md.push(...legend(tot, cap));
  for (const p of POOLS) {
    const prow = pools[p];
    for (const t of types(prow)) {
      const trow = prow.filter((r) => (r.order_type || "?") === t);
      const kind = TYPES[t] ?? t;
      const segs = [[`${POOL_WORDS[p]} — ${kind}`, trow] as const,
        ...(scale === null ? [] : [[`${POOL_WORDS[p]} — ${kind}, ${scale}`, trow.filter((r) => inScale(r, cap))] as const])];
      for (const [seg, srow] of segs) {
        md.push(`## ${seg} (${srow.length} części)`, "",
          "Cały ten wycinek w jednym wierszu (kolumny jak w „Jak czytać”); to punkt odniesienia dla obszarów poniżej.", "");
        md.push(...table("wycinek", [[seg, stats(srow)]]), "");
        md.push(...criteriaMd(srow));
        for (const [title, key, where] of [["CPV × województwo", byProvince, "w jednym województwie"],
          ["CPV × zamawiający", byBuyer, "u jednego zamawiającego"]] as const) {
          const nf = niches(srow, key);
          md.push(`### ${seg}: ${title}`, "",
            `Jeden wiersz to jeden kod CPV (4 cyfry, z nazwą) ${where}, od największych, z co najmniej ${MIN_NICHE} ` +
            `częściami; pokazano ${Math.min(TOP, nf.length)} z ${nf.length}.`, "");
          md.push(...table("obszar", nf.slice(0, TOP), label), "");
        }
      }
    }
  }
  md.push(...(await discovery(c, profile)));
  return md.join("\n") + "\n";
}

function criteriaMd(rows: PoolRow[]): string[] {
  const [tab, nCrit] = criteriaTable(rows);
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

function legend(t: Totals, cap: number | null): string[] {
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
  const md = ["## Zakres danych", "", "Tabela mówi, jakie ogłoszenia są w bazie i z jakiego okresu.", "",
    "| typ ogłoszenia | od | do | ogłoszeń |", "|---|---|---|---|"];
  for (const r of await db.rows<{ notice_type: string; lo: string; hi: string; k: number }>(c, "SELECT notice_type, min(published_at) AS lo, max(published_at) AS hi, count(*) AS k " +
    "FROM notice GROUP BY 1 ORDER BY 1"))
    md.push(`| ${r.notice_type} | ${r.lo.slice(0, 10)} | ${r.hi.slice(0, 10)} | ${r.k} |`);
  const { rows: n, joined, check, src } = t;
  const unknown = src.get(null) ?? 0;
  const w = (await db.one<{ wad: number; wad_none: number }>(c, "SELECT count(*) FILTER (WHERE wadium_required = 1) AS wad, count(*) FILTER (WHERE " +
    "wadium_required = 1 AND wadium_pln IS NULL AND non_pln = 0) AS wad_none FROM notice " +
    "WHERE notice_type = 'ContractNotice'"))!;
  md.push("", `- Części z wynikiem: **${n}**; połączone z ogłoszeniem o zamówieniu: **${joined}** ` +
    `(${pct(joined, n)}) — tylko te mają wagi kryteriów.`,
  `- Kontrola połączenia: w ${check} z ${joined} (${pct(check, joined)}) numer ogłoszenia podany w wyniku ` +
    "(pkt 2.14) wskazuje ogłoszenie tego samego postępowania.",
  `- Szacunek zamawiającego znany dla ${n - unknown} z ${n} części (${pct(n - unknown, n)}): ${src.get("cn") ?? 0} z ` +
    `ogłoszenia o zamówieniu, ${src.get("result") ?? 0} z ogłoszenia o wyniku (gdy brak w ogłoszeniu o zamówieniu).`,
  `- Wadium „Tak” bez kwoty w PLN: ${w.wad_none} z ${w.wad} ogłoszeń o zamówieniu z wadium ` +
    "(kwota tylko w SWZ albo zapis, którego nie umiemy odczytać; waluty obce liczone osobno).", "");
  return md;
}

/** Profile keywords over the titles of all contract notices → which main CPV4 such tenders use. */
async function discovery(c: db.Conn, profile: Pick<Folded, "pools">): Promise<string[]> {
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
  const md = ["## Odkrywanie CPV", "",
    "Tabela mówi, pod jakimi kodami CPV zamawiający publikują przetargi, których tytuł zawiera słowo z Twojego " +
    "profilu; ✱ = kod już jest w Twoim profilu, reszta to kandydaci do dodania (albo do świadomego pominięcia). " +
    "n = liczba ogłoszeń o zamówieniu.", "",
    "| słowo (gdzie w profilu) | n | najczęstsze CPV (4 cyfry, n) |", "|---|---|---|"];
  for (const [k, [p, cnt]] of kws) {
    const top = mostCommon(cnt, 5).map(([c4, m]) => `${c4}${poolCpv.some((x) => c4.startsWith(x)) ? "✱" : ""} (${m})`).join(", ");
    md.push(`| ${k} (${POOL_WORDS[p]}) | ${_.sum([...cnt.values()])} | ${top || "–"} |`);
  }
  return [...md, ""];
}
