/// <reference lib="esnext.temporal" />
// The market report as data (ADR 0006 § 7): the versioned zod schema of the report JSON (`MARKET`) and the questions of
// the panel's „Rynek” tab computed from the rows report.ts streams (contract notices and result lots the profile
// screens in). Every number is a `Fact`: value, unit, source, time window, n and whether it is an estimate. Pure: no
// DB, no clock (the report's time comes in). report.ts builds the whole document; markdown is rendered from it.
import _ from "lodash";
import { z } from "zod";
import * as db from "./db.ts";
import { cancelKind, MIN_N, RATIO_OK, type Tables, TOO_FEW, VAT } from "./report.ts";
import { median, mostCommon, counts, quantiles, roundHalfEven } from "./stats.ts";

export const MARKET_SCHEMA = 1;
export const SEGMENTS = ["all", "scale", "region"] as const;
export type SegmentKey = (typeof SEGMENTS)[number];
const WARSAW = "Europe/Warsaw";
const TOP = 5; // buyers and winners listed
const OPEN_PER_BUYER = 5;
export const PRICE_BUCKETS = ["<60%", "60–70%", "70–80%", "80–90%", "90–100%", ">100%"];
export const OFFER_BUCKETS = ["1", "2", "3", "4", "5", "6+"];
const MONTH_SHORT = ["sty", "lut", "mar", "kwi", "maj", "cze", "lip", "sie", "wrz", "paź", "lis", "gru"];

// --- the schema ---

/** Calendar days in Polish time, `to` exclusive. */
const Window = z.object({ from: z.string(), to: z.string() });
export const Fact = z.object({
  value: z.union([z.number(), z.array(z.number()), z.null()]),
  unit: z.enum(["count", "PLN", "%", "per_week", "offers", "pts"]),
  src: z.string().min(1),
  window: Window,
  n: z.int().min(0),
  estimate: z.boolean(),
});
export type Fact = z.infer<typeof Fact>;
const Answer = { answer: z.string(), so_what: z.string().nullable() };
const Listing = { src: z.string(), window: Window, n: z.int().min(0) };

export const Segment = z.object({
  key: z.enum(SEGMENTS),
  label: z.string(),
  headline: z.string(),
  open: Fact,
  work: z.object({ ...Answer, months: z.array(z.string()).length(12), per_month: Fact, per_week: Fact, value_median: Fact,
    value_quartiles: Fact }),
  trend: z.object({ ...Answer, quarters: z.array(z.string()).length(4), current: Fact, previous: Fact, change_pct: Fact }),
  price: z.object({ ...Answer, buckets: z.array(z.string()), shares: Fact, ratio_median: Fact, ratio_quartiles: Fact,
    price_weight_median: Fact }),
  competition: z.object({ ...Answer, buckets: z.array(z.string()), shares: Fact, offers_median: Fact, one_offer_share: Fact,
    cancelled_share: Fact, no_offer_share: Fact }),
  buyers: z.object({
    ...Answer, ...Listing,
    rows: z.array(z.object({
      id: z.string().nullable(), name: z.string().nullable(), notices: z.int(), value_median: z.number().nullable(),
      offers_median: z.number().nullable(),
      open: z.array(z.object({ bzp_number: z.string(), card_id: z.string(), title: z.string().nullable(), deadline_utc: z.string() })),
    })),
  }),
  winners: z.object({
    ...Answer, ...Listing,
    rows: z.array(z.object({ nip: z.string().nullable(), name: z.string().nullable(), wins: z.int(), share: z.number() })),
    top5_share: Fact,
  }),
});
export type Segment = z.infer<typeof Segment>;

/** The report document, version MARKET_SCHEMA: the questions per segment (all, ≤ the person's limit, the person's
 * region), and `tables`, every number of the markdown report (report.Tables). */
export const MARKET = z.object({
  schema: z.literal(MARKET_SCHEMA),
  generated_at: z.string(),
  data_as_of: z.string().nullable(),
  profile_version: z.int().min(0),
  pool: z.literal("core"),
  segments: z.array(Segment).min(1),
  // report.Tables, every number of the markdown report: checked as an object, its shape is report.ts's
  tables: z.custom<Tables>((v) => typeof v === "object" && v !== null && !Array.isArray(v)),
});
export type Market = z.infer<typeof MARKET>;

// --- the rows ---

/** A contract notice the profile's core pool screens in (published in the 24 months, or open at the report's time). */
export interface CnRow {
  bzp_number: string;
  published_at: string;
  deadline_utc: string | null;
  province: string | null;
  buyer_id: string | null;
  buyer_name: string | null;
  title: string | null;
  estimate_pln: number | null; // netto, the sum of its parts' estimates
}

/** A result lot the profile's core pool screens in. */
export interface LotRow {
  bzp_number: string;
  part_no: number;
  published_at: string;
  province: string | null;
  buyer_id: string | null;
  buyer_name: string | null;
  outcome: string | null;
  offers: number | null;
  cancel_reason?: string | null;
  winning_pln: number | null;
  estimate_pln: number | null;
  price_weight: number | null;
  winner_id: string | null;
  winner_name: string | null;
}

// --- windows ---

const instant = (t: string) => Temporal.Instant.from(db.iso(t)!);
const monthOf = (t: string) => instant(t).toZonedDateTimeISO(WARSAW).toPlainDate().toPlainYearMonth();

/** The 24 months before the report's month: [previous 12, last 12], oldest first. */
export function months(now: Temporal.Instant): Temporal.PlainYearMonth[] {
  const m0 = now.toZonedDateTimeISO(WARSAW).toPlainDate().toPlainYearMonth();
  return _.range(24, 0, -1).map((k) => m0.subtract({ months: k }));
}
const windowOf = (ms: Temporal.PlainYearMonth[]) => ({
  from: ms[0].toPlainDate({ day: 1 }).toString(),
  to: ms.at(-1)!.add({ months: 1 }).toPlainDate({ day: 1 }).toString(),
});
const label = (m: Temporal.PlainYearMonth) => `${MONTH_SHORT[m.month - 1]} ${m.year}`;

// --- numbers ---

const pct = (k: number, n: number) => (n ? roundHalfEven((100 * k) / n) : 0);
const few = (n: number, src: string) => `${TOO_FEW} (n=${n}): ${src}`;

function fact(value: Fact["value"], unit: Fact["unit"], src: string, window: Fact["window"], n: number, estimate = false,
  need = MIN_N): Fact {
  return n < need ? { value: null, unit, src: few(n, src), window, n, estimate } : { value, unit, src, window, n, estimate };
}

/** An amount the Polish way: „148 tys. zł”, „1,2 mln zł”. */
export function amount(x: number): string {
  if (x >= 1_000_000) return `${String(roundHalfEven(x / 100_000) / 10).replace(".", ",")} mln zł`;
  return `${roundHalfEven(x / 1000)} tys. zł`;
}

const SRC_CN = "BZP, ogłoszenia o zamówieniu w Twojej specjalności (pula „core” profilu)";
const SRC_LOT = "BZP, ogłoszenia o wyniku w Twojej specjalności (części postępowań)";

/** One segment's questions over its rows: `cns` and `lots` already screened and filtered to the segment. */
export function segment(key: SegmentKey, name: string, cns: CnRow[], lots: LotRow[], now: Temporal.Instant): Segment {
  const ms = months(now);
  const [prev12, last12] = [ms.slice(0, 12), ms.slice(12)];
  const [w12, wPrev, w24] = [windowOf(last12), windowOf(prev12), windowOf(ms)];
  const keyOf = (m: Temporal.PlainYearMonth) => m.toString();
  const in12 = new Set(last12.map(keyOf));
  const inPrev = new Set(prev12.map(keyOf));
  const cn12 = cns.filter((r) => in12.has(keyOf(monthOf(r.published_at))));
  const cnPrev = cns.filter((r) => inPrev.has(keyOf(monthOf(r.published_at))));
  const lots12 = lots.filter((r) => in12.has(keyOf(monthOf(r.published_at))));
  const open = cns.filter((r) => r.deadline_utc !== null && Temporal.Instant.compare(instant(r.deadline_utc), now) > 0);
  const nowDay = now.toZonedDateTimeISO(WARSAW).toPlainDate().toString();
  const openWindow = { from: nowDay, to: nowDay };

  // 1. work: notices per month, value
  const byMonth = counts(cn12.map((r) => keyOf(monthOf(r.published_at))));
  const perMonth = last12.map((m) => byMonth.get(keyOf(m)) ?? 0);
  const days = Temporal.PlainDate.from(w12.from).until(Temporal.PlainDate.from(w12.to)).days;
  const perWeek = Math.round((cn12.length / days) * 7 * 10) / 10;
  const values = cn12.flatMap((r) => (r.estimate_pln ? [r.estimate_pln] : []));
  const valueSrc = `${SRC_CN}: szacunek zamawiającego netto, suma części`;
  const q = values.length >= 2 ? quantiles(values, 4) : [];
  const work = {
    months: last12.map(keyOf),
    per_month: fact(perMonth, "count", SRC_CN, w12, cn12.length, false, 1),
    per_week: fact(perWeek, "per_week", `${SRC_CN}: liczba z 12 miesięcy na tydzień`, w12, cn12.length, false, 1),
    value_median: fact(median(values), "PLN", valueSrc, w12, values.length),
    value_quartiles: fact(q.length ? [q[0], q[2]] : null, "PLN", `${valueSrc}; połowa przetargów między tymi wartościami`, w12, values.length),
  };
  const avg = Math.round(cn12.length / 12);
  const workAnswer = cn12.length
    ? `${avg} ${avg === 1 ? "przetarg" : "przetargów"} miesięcznie` +
      (work.value_median.value !== null ? `, zwykle po ${amount(work.value_median.value as number)}` : "")
    : "W ostatnich 12 miesiącach nie było przetargów w Twojej specjalności.";
  const workSoWhat = !cn12.length ? null : perWeek >= 1
    ? `co tydzień pojawia się ok. ${String(perWeek).replace(".", ",")} nowych przetargów dla Ciebie: wystarczy jedna przeglądka tygodniowo.`
    : "nowe przetargi pojawiają się rzadziej niż co tydzień: przeglądaj listę raz na dwa tygodnie, nic nie przepadnie.";

  // 2. trend: quarters, this year vs the year before
  const quarter = (rows: CnRow[], from: Temporal.PlainYearMonth[]) =>
    _.range(4).map((i) => rows.filter((r) => from.slice(i * 3, i * 3 + 3).some((m) => keyOf(m) === keyOf(monthOf(r.published_at)))).length);
  const cur = quarter(cn12, last12);
  const prv = quarter(cnPrev, prev12);
  const change = cnPrev.length ? roundHalfEven(((cn12.length - cnPrev.length) / cnPrev.length) * 100) : null;
  const trend = {
    quarters: _.range(4).map((i) => `${MONTH_SHORT[last12[i * 3].month - 1]}–${MONTH_SHORT[last12[i * 3 + 2].month - 1]}`),
    current: fact(cur, "count", SRC_CN, w12, cn12.length, false, 1),
    previous: fact(prv, "count", SRC_CN, wPrev, cnPrev.length, false, 1),
    change_pct: fact(change, "%", `${SRC_CN}: zmiana liczby przetargów rok do roku`, w24, Math.min(cn12.length, cnPrev.length)),
  };
  const sign = (x: number) => (x > 0 ? `+${x}%` : `${x}%`.replace("-", "−"));
  const peak = cur.indexOf(Math.max(...cur));
  const trendAnswer = trend.change_pct.value === null
    ? "Za mało danych, żeby powiedzieć, czy rynek rośnie."
    : (change! >= 10 ? "Tak: " : change! <= -10 ? "Nie: " : "Bez większych zmian: ") + `${sign(change!)} rok do roku` +
      (cn12.length ? `, najwięcej w okresie ${trend.quarters[peak]}` : "");
  const trendSoWhat = cn12.length >= MIN_N
    ? `najwięcej ogłoszeń jest w okresie ${trend.quarters[peak]}: referencje i ofertę wzorcową przygotuj wcześniej.`
    : null;

  // 3. price: winning less VAT over the netto estimate
  const award12 = lots12.filter((r) => r.outcome === "award");
  const ratios = award12.flatMap((r) => (r.winning_pln && r.estimate_pln ? [r.winning_pln / r.estimate_pln] : []))
    .filter((x) => RATIO_OK[0] <= x && x <= RATIO_OK[1]).map((x) => (x / VAT) * 100);
  const bucketOf = (x: number): number => (x < 60 ? 0 : x < 70 ? 1 : x < 80 ? 2 : x < 90 ? 3 : x <= 100 ? 4 : 5);
  const byBucket = counts(ratios.map(bucketOf));
  const rq = ratios.length >= 2 ? quantiles(ratios, 4) : [];
  const priceSrc = `${SRC_LOT}: cena zwycięzcy bez VAT 23% wobec szacunku netto, rozstrzygnięte części ze znanym szacunkiem ` +
    `(poza ${String(RATIO_OK[0]).replace(".", ",")}–${RATIO_OK[1]} pominięte: ceny jednostkowe)`;
  const weights = lots12.flatMap((r) => (r.price_weight === null ? [] : [r.price_weight]));
  const price = {
    buckets: PRICE_BUCKETS,
    shares: fact(_.range(6).map((i) => pct(byBucket.get(i) ?? 0, ratios.length)), "%", priceSrc, w12, ratios.length, true),
    ratio_median: fact(ratios.length ? roundHalfEven(median(ratios)!) : null, "%", priceSrc, w12, ratios.length, true),
    ratio_quartiles: fact(rq.length ? [roundHalfEven(rq[0]), roundHalfEven(rq[2])] : null, "%", priceSrc, w12, ratios.length, true),
    price_weight_median: fact(median(weights), "pts", `${SRC_LOT}: waga ceny w kryteriach (punkty na 100)`, w12, weights.length),
  };
  const priceAnswer = price.ratio_median.value === null
    ? "Za mało rozstrzygnięć ze znanym szacunkiem, żeby podać typową cenę."
    : `Zwycięzca bierze zwykle ok. ${price.ratio_median.value}% szacunku zamawiającego (netto)`;
  const priceSoWhat = price.ratio_quartiles.value === null ? null
    : `celuj w ${(price.ratio_quartiles.value as number[]).join("–")}% szacunku netto` +
      (price.price_weight_median.value !== null ? `; cena waży zwykle ${price.price_weight_median.value} pkt na 100.` : ".");

  // 4. competition: offers, cancellations
  const withOffers = lots12.flatMap((r) => (r.offers !== null && r.offers >= 1 ? [r.offers] : []));
  const byOffers = counts(withOffers.map((o) => Math.min(o, 6) - 1));
  const cancelled = lots12.filter((r) => r.outcome === "cancelled");
  const noOffer = cancelled.filter((r) => cancelKind(r) === "brak_ofert").length;
  const offersSrc = `${SRC_LOT}: liczba ofert, części z co najmniej jedną ofertą`;
  const one = byOffers.get(0) ?? 0;
  const competition = {
    buckets: OFFER_BUCKETS,
    shares: fact(_.range(6).map((i) => pct(byOffers.get(i) ?? 0, withOffers.length)), "%", offersSrc, w12, withOffers.length),
    offers_median: fact(median(withOffers), "offers", offersSrc, w12, withOffers.length),
    one_offer_share: fact(pct(one, withOffers.length), "%", offersSrc, w12, withOffers.length),
    cancelled_share: fact(pct(cancelled.length, lots12.length), "%", `${SRC_LOT}: unieważnione części`, w12, lots12.length),
    no_offer_share: fact(pct(noOffer, cancelled.length), "%", `${SRC_LOT}: unieważnione z braku ofert, wśród unieważnionych`, w12,
      cancelled.length),
  };
  const oneShare = competition.one_offer_share.value as number | null;
  const compAnswer = competition.offers_median.value === null
    ? "Za mało wyników, żeby policzyć konkurencję."
    : `Zwykle ${String(competition.offers_median.value).replace(".", ",")} ${offersWord(competition.offers_median.value as number)}` +
      `; ${oneShare}% przetargów ma tylko jedną`;
  const compSoWhat = competition.offers_median.value === null ? null
    : (oneShare !== null && oneShare >= 25 ? "poprawna oferta często wystarcza. " : "") +
      (competition.cancelled_share.value !== null
        ? `${competition.cancelled_share.value}% części unieważniono` +
          (competition.no_offer_share.value !== null ? `, w tym ${competition.no_offer_share.value}% z braku ofert: tam zamawiający zwykle ogłasza je ponownie.` : ".")
        : "");

  // 5. buyers: most notices
  const buyerKey = (r: { buyer_id: string | null; buyer_name: string | null }) => r.buyer_id ?? r.buyer_name ?? "";
  const byBuyer = _.groupBy(cn12.filter((r) => buyerKey(r)), buyerKey);
  const top = _.orderBy(Object.entries(byBuyer), [([, rs]) => rs.length, ([k]) => k], ["desc", "asc"]).slice(0, TOP);
  const lotsBy = _.groupBy(lots12, buyerKey);
  const openBy = _.groupBy(open, buyerKey);
  const buyers = {
    src: `${SRC_CN} (liczba, szacunek) i ${SRC_LOT} (oferty); otwarte: termin składania ofert po chwili raportu`,
    window: w12,
    n: cn12.length,
    rows: top.map(([k, rs]) => ({
      id: rs[0].buyer_id,
      name: rs[0].buyer_name,
      notices: rs.length,
      value_median: median(rs.flatMap((r) => (r.estimate_pln ? [r.estimate_pln] : []))),
      offers_median: median((lotsBy[k] ?? []).flatMap((r) => (r.offers === null ? [] : [r.offers]))),
      open: _.sortBy(openBy[k] ?? [], "deadline_utc").slice(0, OPEN_PER_BUYER).map((r) => ({
        bzp_number: r.bzp_number, card_id: `bzp:${r.bzp_number}`, title: r.title, deadline_utc: db.iso(r.deadline_utc)!,
      })),
    })),
  };
  const withOpen = buyers.rows.filter((b) => b.open.length).length;
  const buyersAnswer = buyers.rows.length
    ? `${buyers.rows.length === 5 ? "Pięciu" : buyers.rows.length} zamawiających, którzy kupują w Twojej specjalności najczęściej`
    : "Brak zamawiających w Twojej specjalności w ostatnich 12 miesiącach.";
  const buyersSoWhat = buyers.rows.length
    ? (withOpen ? `${withOpen} z nich ma teraz otwarte przetargi. ` : "") +
      "Zapytaj asystenta o historię zamawiającego przed ofertą: ile płacił i kto u niego wygrywał."
    : null;

  // 6. winners
  const wonBy = counts(award12.flatMap((r) => (r.winner_id || r.winner_name ? [JSON.stringify([r.winner_id, r.winner_name])] : [])));
  const nAward = _.sum([...wonBy.values()]);
  const leaders = mostCommon(wonBy, TOP).map(([k, wins]) => {
    const [nip, name] = JSON.parse(k) as [string | null, string | null];
    return { nip, name, wins, share: pct(wins, nAward) };
  });
  const winners = {
    src: `${SRC_LOT}: wybrany wykonawca, rozstrzygnięte części`,
    window: w12,
    n: nAward,
    rows: nAward >= MIN_N ? leaders : [],
    top5_share: fact(pct(_.sumBy(leaders, "wins"), nAward), "%", `${SRC_LOT}: udział pięciu firm z największą liczbą wygranych`, w12, nAward),
  };
  const topShare = winners.rows[0]?.share ?? null;
  const winnersAnswer = topShare === null ? "Za mało rozstrzygnięć, żeby powiedzieć, kto wygrywa."
    : topShare < 10 ? `Nikt nie dominuje: największy ma ${topShare}% wygranych`
    : topShare >= 25 ? `Jedna firma bierze ${topShare}% wygranych` : `Największy wykonawca ma ${topShare}% wygranych`;
  const winnersSoWhat = winners.top5_share.value === null ? null
    : `pięciu największych bierze razem ${winners.top5_share.value}% wygranych` +
      (topShare !== null && topShare < 10 ? ": rynek jest otwarty dla nowych firm." : topShare !== null && topShare >= 25
        ? ": szukaj zamawiających, u których ta firma nie startuje." : ".");

  const openFact = fact(open.length, "count", `${SRC_CN}: otwarte teraz (termin składania ofert po chwili raportu)`, openWindow,
    open.length, false, 0);
  const headline = [cn12.length ? `${avg} ${avg === 1 ? "przetarg" : "przetargów"} miesięcznie` : null,
    competition.offers_median.value !== null ? `zwykle ${String(competition.offers_median.value).replace(".", ",")} ${offersWord(competition.offers_median.value as number)}` : null,
    price.ratio_median.value !== null ? `zwycięzca bierze ok. ${price.ratio_median.value}% szacunku` : null].filter(Boolean).join(", ");
  return {
    key,
    label: name,
    headline: headline ? headline + "." : "Za mało danych o tym rynku.",
    open: openFact,
    work: { answer: workAnswer, so_what: workSoWhat, ...work },
    trend: { answer: trendAnswer, so_what: trendSoWhat, ...trend },
    price: { answer: priceAnswer, so_what: priceSoWhat, ...price },
    competition: { answer: compAnswer, so_what: compSoWhat || null, ...competition },
    buyers: { answer: buyersAnswer, so_what: buyersSoWhat, ...buyers },
    winners: { answer: winnersAnswer, so_what: winnersSoWhat, ...winners },
  };
}

const offersWord = (x: number) => (x === 1 ? "oferta" : x > 1 && x < 5 ? "oferty" : "ofert");

/** The whole document (`tables`: report.Tables, the markdown's numbers). */
export function report(o: { generatedAt: Temporal.Instant; dataAsOf: string | null; profileVersion: number; segments: Segment[];
  tables: Tables }): Market {
  return {
    schema: MARKET_SCHEMA,
    generated_at: o.generatedAt.toString({ smallestUnit: "second" }),
    data_as_of: o.dataAsOf,
    profile_version: o.profileVersion,
    pool: "core",
    segments: o.segments,
    tables: o.tables,
  };
}

/** The short text the MCP tool sends beside one segment's JSON: what it is, when, which segments there are. */
export function summary(doc: Market, key: SegmentKey): string {
  const s = doc.segments.find((x) => x.key === key) ?? doc.segments[0];
  const ms = s.work.months.map((m) => Temporal.PlainYearMonth.from(m));
  return `Rynek w Twojej specjalności (${s.label}), ${label(ms[0])} – ${label(ms.at(-1)!)}: ${s.headline} ` +
    `Raport z ${doc.generated_at.slice(0, 10)} dla profilu w wersji ${doc.profile_version}; wycinki: ` +
    doc.segments.map((x) => `${x.key} (${x.label})`).join(", ") + ". Każda liczba ma źródło (src), okno czasu (window), " +
    "n i znacznik estimate (przybliżenie); value null = za mało danych.";
}
