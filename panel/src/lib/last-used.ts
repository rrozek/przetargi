// When a connected app was last used, as the panel says it (no DOM, no API types: tests/panel-last-used.test.ts runs it
// under Node). Times in Europe/Warsaw, like lib/format.ts.
const WARSAW = "Europe/Warsaw";
const dayKey = new Intl.DateTimeFormat("en-CA", { timeZone: WARSAW, year: "numeric", month: "2-digit", day: "2-digit" });
const clock = new Intl.DateTimeFormat("pl-PL", { timeZone: WARSAW, hour: "numeric", minute: "2-digit" });
const date = new Intl.DateTimeFormat("pl-PL", { timeZone: WARSAW, day: "numeric", month: "long" });
const DAY_MS = 24 * 60 * 60 * 1000;

/** When an app last used the service, as a person says it: „dziś 9:12”, „wczoraj 18:03”, „3 grudnia 14:00” (Warsaw);
 * none yet: „jeszcze nie”. Never the tool's name (review 2026-12-18). */
export function lastUsed(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return "jeszcze nie";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const day = dayKey.format(t);
  const label =
    day === dayKey.format(now) ? "dziś" : day === dayKey.format(now.getTime() - DAY_MS) ? "wczoraj" : date.format(t);
  return `${label} ${clock.format(t)}`;
}
