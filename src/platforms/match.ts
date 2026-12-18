// The one rule that says a platform's row is the tender (ADR 0002 §9 risk 2, D12), for every adapter that looks a
// tender up on a list or checks a direct link. Platforms carry no BZP number, so the keys are the offer deadline and
// the title: among the rows whose deadline equals the tender's current one (Europe/Warsaw, to the minute) the best
// title must be acceptable (MIN) and unambiguous, either the only one equal to the tender's or ahead of the runner-up
// by MARGIN. Anything else is no row, and the adapter answers `not_found`. A later deadline or a title alone is never
// enough: a cancelled and re-announced tender has the same title and a new deadline. Adapters only produce rows.
import difflib from "difflib";
import _ from "lodash";
import { Unsupported, type Tender } from "./core.ts";

export const WARSAW = "Europe/Warsaw"; // every platform shows naive Warsaw times
// measured on the recorded rows of every list-based platform: the lowest true match
// 0.86 (a title the buyer reworded), the highest other tender sharing the deadline 0.83 (bread vs meat, one buyer)
export const MIN = 0.85;
export const MARGIN = 0.1; // the best title's lead over the runner-up with the same deadline (siblings share one)
const COVER_WORDS = 4; // a title shorter than this is compared as a whole, never by the share of its words in the other
const ABBREVIATION = 3; // a BZP word of at least this many letters written with a '.' stands for a platform word it starts
// a leading case mark ('DZP.UR.261.547.2026', 'ZP/1/2026:', 'Numer postępowania: X:'): a word with a digit and . or /
export const CASE_MARK = /^(?:(?:numer|nr\.?)\s+post[eę]powania\s*:?\s*)?\S*(?:\d\S*[./]|[./]\S*\d)\S*\s*:?\s+/iu;

export interface Row<K = unknown> {
  key: K; // what the adapter needs back: an id, a URL
  title: string; // as the platform shows it
  deadline: string | null; // as the platform shows it: 'YYYY-MM-DD HH:MM', seconds allowed, Warsaw time
}

export interface Score {
  accept: number; // agreement when one title is cut short, abbreviated or drops a clause: max(ratio, word coverage)
  rank: number; // symmetric closeness: max(ratio, Dice); a wider title of a sibling ranks below an equal one
  equal: boolean; // the same words in the same order
}

/** A UTC deadline as the platforms show it: 'YYYY-MM-DD HH:MM' in Warsaw time. */
export function minute(d: Temporal.Instant | null): string | null {
  if (d === null) return null;
  return d.toZonedDateTimeISO(WARSAW).toPlainDateTime().toString({ smallestUnit: "minute" }).replace("T", " ");
}

/** A naive Warsaw 'YYYY-MM-DD HH:MM' as an instant, or null when it is not one. */
export function parseWarsaw(s: string): Temporal.Instant | null {
  if (!/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(s)) return null;
  try {
    return Temporal.PlainDateTime.from(s.replace(" ", "T")).toZonedDateTime(WARSAW).toInstant();
  } catch {
    return null;
  }
}

/** The tender's deadline minute; a tender without one cannot be matched, so no request is made for it. */
export function needDeadline(t: Tender): string {
  if (t.deadline === null) throw new Unsupported("not_found", `${t.bzpNumber}: no offer deadline to match on`);
  return minute(t.deadline)!;
}

/** Lower case, no diacritics (ł too), alphanumeric words, a leading case mark dropped. A word written with a
 * trailing '.' and at least ABBREVIATION letters keeps the '.': it may be an abbreviation. */
export function words(title: string): string[] {
  const t = title
    .split(/\s+/u)
    .filter(Boolean)
    .join(" ")
    .replace(CASE_MARK, "")
    .toLowerCase()
    .replaceAll("ł", "l")
    .normalize("NFKD")
    .replace(/\p{Mn}/gu, "");
  return [...t.matchAll(/([a-z0-9]+)(\.?)/g)].map(([, w, dot]) => (dot && w.length >= ABBREVIATION ? w + "." : w));
}

const numbers = (ws: string[]) => new Set(ws.flatMap((w) => (w.match(/\d+/g) ?? []).map((n) => BigInt(n).toString())));

/** How well a platform title matches the BZP one; an abbreviation in the BZP title ('oprogram.', 'sys.') counts
 * as the platform word it starts ('oprogramowania', 'systemu'). */
export function score(bzp: string, platform: string): Score {
  const b = words(platform).map((w) => _.trimEnd(w, "."));
  const a = words(bzp).map((w) => (w.endsWith(".") ? (b.find((p) => p.startsWith(w.slice(0, -1))) ?? w.slice(0, -1)) : w));
  if (a.length === 0 || b.length === 0) return { accept: 0, rank: 0, equal: false };
  if (_.isEqual(a, b)) return { accept: 1, rank: 1, equal: true };
  const [na, nb] = [numbers(a), numbers(b)];
  const sibling = na.size > 0 && nb.size > 0 && na.isDisjointFrom(nb); // road no. 1234 vs 1235, the year 2026 vs 2027
  const ratio = new difflib.SequenceMatcher(null, a.join(" "), b.join(" ")).ratio();
  const [sa, sb] = [new Set(a), new Set(b)];
  const shared = sa.intersection(sb).size;
  const cover = Math.max(0, ...[sa, sb].filter((s) => s.size >= COVER_WORDS).map((s) => shared / s.size));
  const rank = Math.max(ratio, (2 * shared) / (sa.size + sb.size));
  // A sibling is never accepted but keeps its rank, so it still stands as a runner-up within MARGIN.
  return { accept: sibling ? 0 : Math.max(ratio, cover), rank: Math.min(rank, 0.999), equal: false }; // 1 kept for equal
}

/** Python's tuple order on (accept, rank, equal). */
const ahead = (x: Score, y: Score) =>
  x.accept !== y.accept ? x.accept > y.accept : x.rank !== y.rank ? x.rank > y.rank : x.equal && !y.equal;

/** The one row that is tender `t`, else null: no row with its deadline, a best title below MIN, or a runner-up as
 * close (two equal titles, two parts or regions of one title, a sibling within MARGIN). A key seen in several rows
 * (an auction with several stages) counts once, with its best title score. */
export function pick<K>(t: Tender, rows: readonly Row<K>[]): Row<K> | null {
  const want = minute(t.deadline);
  const best = new Map<K, [Score, Row<K>]>();
  for (const r of rows) {
    if (want !== null && (r.deadline ?? "").slice(0, 16) === want) {
      const s = score(t.title, r.title);
      const seen = best.get(r.key);
      if (seen === undefined || ahead(s, seen[0])) best.set(r.key, [s, r]);
    }
  }
  const ranked = _.orderBy([...best.values()], ([s]) => s.rank, "desc");
  if (ranked.length === 0 || ranked[0][0].accept < MIN) return null;
  const [top, row] = ranked[0];
  if (ranked.length > 1) {
    const second = ranked[1][0];
    if (!(top.equal && !second.equal) && top.rank - second.rank < MARGIN) return null;
  }
  return row;
}
