// The few statistics Python's stdlib gave the report and the usage summary, with Python's results: `round` half to
// even, `Counter.most_common` ties in order of first appearance, `statistics.median` and inclusive quantiles.
import _ from "lodash";

/** Python's round(x): to the nearest integer, a tie to the even one. */
export function roundHalfEven(x: number): number {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

/** Python's f"{x:.{digits}f}": a tie (an exactly representable half) rounds to even, as Python does; JS's toFixed
 * would round it up. */
export function fixed(x: number, digits: number): string {
  const y = x * 10 ** digits;
  if (Number.isInteger(y * 2) && !Number.isInteger(y)) return (roundHalfEven(y) / 10 ** digits).toFixed(digits);
  return x.toFixed(digits);
}

/** How often each value occurs, in order of first appearance (a Map: "7226" stays in place, an object would hoist it). */
export function counts<T>(xs: Iterable<T>): Map<T, number> {
  const m = new Map<T, number>();
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
  return m;
}

/** Python's Counter.most_common(n): highest count first, ties in order of first appearance. */
export function mostCommon<T>(c: Map<T, number>, n = Infinity): [T, number][] {
  return _.orderBy([...c], ([, k]) => k, "desc").slice(0, n);
}

/** Python's statistics.median; null for no values. */
export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = _.sortBy(xs);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Python's statistics.quantiles(xs, n, method="inclusive"): the n - 1 cut points (at least two values). */
export function quantiles(xs: number[], n: number): number[] {
  const s = _.sortBy(xs);
  const m = s.length - 1;
  return _.range(1, n).map((i) => {
    const j = Math.floor((i * m) / n);
    const delta = i * m - j * n;
    return j + 1 < s.length ? (s[j] * (n - delta) + s[j + 1] * delta) / n : s[j];
  });
}
