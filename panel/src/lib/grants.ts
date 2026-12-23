// How a call for applications reads in the grants panel (no DOM). The days are the server's: Warsaw's, already computed.
import type { GrantCall } from "../../../src/panel-api.ts"; // not ./api.ts: the root tests import this file without the DOM

const plural = new Intl.PluralRules("pl-PL");
/** „1 nabór”, „2 nabory”, „5 naborów”: the number with the form Polish wants. */
export const count = (n: number, one: string, few: string, many: string) =>
  `${n.toLocaleString("pl-PL")} ${{ one, few }[plural.select(n) as "one" | "few"] ?? many}`;

const date = new Intl.DateTimeFormat("pl-PL", { timeZone: "UTC", day: "numeric", month: "long", year: "numeric" });
/** „2026-12-31” as „31 grudnia 2026”. */
export const longDay = (day: string) => date.format(Date.parse(day));

/** „do 31 grudnia 2026, godz. 16:00” and „zostały 3 dni”; null without a deadline. */
export function deadlineWords(d: GrantCall["deadline"]): { until: string; left: string; soon: boolean } | null {
  if (!d) return null;
  const n = d.days_left;
  const left = n < 0 ? "termin minął" : n === 0 ? "to dziś" : `${n === 1 ? "został" : plural.select(n) === "few" ? "zostały" : "zostało"} ${count(n, "dzień", "dni", "dni")}`;
  return { until: `do ${longDay(d.day)}${d.time ? `, godz. ${d.time}` : ""}`, left, soon: n <= 7 };
}

export const KIND: Record<GrantCall["kind"], string> = { grant: "Dotacja", credit: "Kredyt z dofinansowaniem", loan: "Pożyczka do spłaty", guarantee: "Gwarancja kredytu" };

/** How long the filters rest before the list is asked for: quick changes are asked once (the server limits each person's requests). */
export const DEBOUNCE_MS = 300;
/** Whether the list is asked again: once, after a refusal for too many requests at once (429; the person's assistant may be asking too). */
export const retryBusy = (failures: number, e: Error) => failures < 1 && e instanceof Error && (e as Error & { status?: number }).status === 429;

/** „Ile można otrzymać” in the source's words, with the pool of the whole call when it states one; never computed. */
export const amountOf = (k: Pick<GrantCall, "amount" | "pool">) =>
  [k.amount?.replace(/[.\s]+$/, "") ?? "źródło nie podaje", k.pool && `Pula na cały nabór, nie dla jednej firmy: ${k.pool}`].filter(Boolean).join(". ");

/** Whether a company may apply, in one plain sentence; the source's own words are behind „Pokaż fragment”. */
export const COMPANY: Record<GrantCall["company"], string> = {
  yes: "Tak, firmy są wśród wnioskodawców.",
  check: "Nie wiadomo: źródło nie mówi tego jasno. Sprawdź przed przygotowaniem wniosku.",
};

/** What „Zapytaj asystenta” copies. It names the call by its id alone: the title is the source's text, not ours to put in the person's
 * mouth. */
export const askAbout = (id: string) =>
  `Sprawdź w dotacjach nabór ${id}. Powiedz mi prostymi słowami, na co są pieniądze, czy moja firma może się zgłosić i co trzeba przygotować.`;
