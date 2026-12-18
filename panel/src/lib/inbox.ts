// The tender inbox's rules without the DOM (tests/panel-inbox.test.ts runs them under Node): what a signal means
// (its colour), which filter keeps a card, the list's two groups and where „po ocenie” moves next.
// the contract itself, as types only: lib/api.ts reads the browser's window, which the Node tests have not
import type { PanelState } from "../../../src/panel-api.ts";

type PanelCard = NonNullable<PanelState["card_set"]>["cards"][number];

/** A signal's meaning: ok (spełniasz, warto), warn (sprawdź, do przemyślenia), bad (brakuje, odpuść), muted (waits). */
export type Tone = "ok" | "warn" | "bad" | "muted";

export const ELIGIBILITY_TONE: Record<string, Tone> = { brak_warunku: "ok", spelniasz: "ok", niejasne: "warn", brakuje: "bad" };
export const DECISION_TONE: Record<string, Tone> = { go: "ok", rozwaz: "warn", no_go: "bad", do_oceny: "muted" };
/** An unknown code (a card stored by another version) reads as „sprawdź”, never as „spełniasz”. */
export const tone = (map: Record<string, Tone>, v: string | null | undefined): Tone => (v ? (map[v] ?? "warn") : "warn");

/** Days left at which the deadline tile turns orange. */
export const URGENT_DAYS = 5;

/** The person gave this card an opinion (either rating). */
export const isRated = (c: PanelCard) => Boolean(c.ocena?.verdict || c.ocena?.can_bid);

export const FILTERS = {
  all: { label: "Wszystkie", keep: (c: PanelCard) => c !== null },
  todo: { label: "Bez Twojej opinii", keep: (c: PanelCard) => !isRated(c) },
  good: { label: "Interesujące", keep: (c: PanelCard) => c.ocena?.verdict === "good" },
  can: { label: "Mogę startować", keep: (c: PanelCard) => c.ocena?.can_bid === "tak" },
} as const;
export type Filter = keyof typeof FILTERS;

/** The list as shown: the filter's cards, those waiting for an opinion first, each group in the set's order. */
export function groups(cards: readonly PanelCard[], filter: Filter): { todo: PanelCard[]; done: PanelCard[] } {
  const kept = cards.filter(FILTERS[filter].keep);
  return { todo: kept.filter((c) => !isRated(c)), done: kept.filter(isRated) };
}

/** After rating `from`: the next card without an opinion in the shown order, wrapping around; null when none is left.
 * `from` itself is skipped (its new rating may not be in `cards` yet). */
export function nextUnrated(order: readonly PanelCard[], from: string): string | null {
  const i = order.findIndex((c) => c.card_id === from);
  const rest = i < 0 ? order : [...order.slice(i + 1), ...order.slice(0, i)];
  return rest.find((c) => c.card_id !== from && !isRated(c))?.card_id ?? null;
}

/** One step up or down the shown order, stopping at either end. */
export function step(order: readonly PanelCard[], from: string | null, dir: 1 | -1): string | null {
  if (order.length === 0) return null;
  const i = order.findIndex((c) => c.card_id === from);
  if (i < 0) return order[0].card_id;
  return order[Math.min(order.length - 1, Math.max(0, i + dir))].card_id;
}

const VERDICT_SAID: Record<string, string> = { good: "Interesuje mnie", bad: "Nie interesuje" };
const CAN_BID_SAID: Record<string, string> = { tak: "Mogę startować", nie: "Nie mogę startować", nie_wiem: "Nie wiem, czy mogę" };

/** The person's opinion in a few words („Interesuje mnie · Mogę startować”); empty without one. */
export function opinionSummary(o: PanelCard["ocena"]): string {
  if (!o) return "";
  return [o.verdict && VERDICT_SAID[o.verdict], o.can_bid && CAN_BID_SAID[o.can_bid]].filter(Boolean).join(" · ");
}

/** The deadline tile: the days left as a number and its word, or „po terminie”; urgent at {@link URGENT_DAYS} or less. */
export function deadlineTile(left: unknown): { big: string; small: string; urgent: boolean } {
  if (typeof left !== "number") return { big: "—", small: "dni", urgent: false };
  if (left < 0) return { big: "!", small: "po terminie", urgent: true };
  const n = Math.floor(left);
  return { big: String(n), small: n === 1 ? "dzień" : "dni", urgent: n <= URGENT_DAYS };
}
