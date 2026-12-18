// How values read in the panel: times in Europe/Warsaw, numbers and amounts in Polish, the data's codes in words.
import type { PanelCard } from "./api.ts";

const WARSAW = "Europe/Warsaw";
const dateTime = new Intl.DateTimeFormat("pl-PL", { timeZone: WARSAW, dateStyle: "medium", timeStyle: "short" });
const number = new Intl.NumberFormat("pl-PL", { maximumFractionDigits: 1 });
const pln = new Intl.NumberFormat("pl-PL", { style: "currency", currency: "PLN", maximumFractionDigits: 0 });

/** A UTC instant (ISO) as Polish wall-clock time; an unreadable value as it is. */
export function when(iso: string | null | undefined): string {
  if (!iso) return "—";
  const t = Date.parse(iso);
  return Number.isNaN(t) ? iso : dateTime.format(t);
}

type Num = PanelCard["metrics"][string];

const UNIT: Record<string, string> = { "%": "%", h: " h", days: " dni", pts: " pkt", count: "", "0-10": "/10" };

/** One metric with its unit („—” when missing). */
export function num(n: Num | null | undefined): string {
  if (!n || n.value === null) return "—";
  const one = (v: number) => (n.unit === "PLN" ? pln.format(v) : number.format(v) + (UNIT[n.unit] ?? (n.unit ? " " + n.unit : "")));
  if (typeof n.value === "number") return one(n.value);
  if (Array.isArray(n.value)) return `${one(n.value[0])} – ${one(n.value[1])}`;
  return n.value;
}

/** „3 dni”, „1 dzień”, „22 dni”: Polish plural of a day count. */
export function days(n: number): string {
  return n === 1 ? "1 dzień" : `${number.format(n)} dni`;
}

export const DECISION: Record<string, string> = {
  go: "Warto startować",
  rozwaz: "Do przemyślenia",
  do_oceny: "Czeka na analizę AI",
  no_go: "Odpuść",
};
export const ELIGIBILITY: Record<string, string> = {
  brak_warunku: "Bez wymagań doświadczenia",
  spelniasz: "Spełniasz wymagania",
  niejasne: "Sprawdź wymagania",
  brakuje: "Brakuje doświadczenia",
};
export const ORDER_TYPE: Record<string, string> = { Services: "usługi", Delivery: "dostawy", Works: "roboty budowlane" };
export const POOL: Record<string, string> = { core: "Twoja specjalność", explore: "nowe obszary" };
export const CONDITIONS: Record<string, string> = {
  stated: "podane w ogłoszeniu",
  pointer_only: "tylko odesłanie do SWZ, niezweryfikowane",
  none: "brak",
};
// BZP's organizationProvince: PL + the TERYT voivodeship code
export const PROVINCE: Record<string, string> = {
  PL02: "dolnośląskie", PL04: "kujawsko-pomorskie", PL06: "lubelskie", PL08: "lubuskie", PL10: "łódzkie",
  PL12: "małopolskie", PL14: "mazowieckie", PL16: "opolskie", PL18: "podkarpackie", PL20: "podlaskie",
  PL22: "pomorskie", PL24: "śląskie", PL26: "świętokrzyskie", PL28: "warmińsko-mazurskie", PL30: "wielkopolskie",
  PL32: "zachodniopomorskie",
};
export const VERDICT: Record<string, string> = { good: "Interesuje mnie", bad: "Nie interesuje" };
export const CAN_BID: Record<string, string> = { tak: "Mogę startować", nie: "Nie mogę", nie_wiem: "Nie wiem" };

export const say = (map: Record<string, string>, v: string | null | undefined) => (v ? (map[v] ?? v) : "—");

/** The platform link only when it is http(s): BZP text is untrusted. */
export function safeUrl(url: string | null): string | null {
  return url && /^https?:\/\//i.test(url) ? url : null;
}

/** The platform's name for the person: the link's host without „www.” (the offer process runs there). */
export function platformName(url: string): string {
  return (URL.parse(url)?.hostname ?? url).replace(/^www\./, "");
}

const MONTH_SHORT = ["sty", "lut", "mar", "kwi", "maj", "cze", "lip", "sie", "wrz", "paź", "lis", "gru"];
const MONTH_FULL = ["styczeń", "luty", "marzec", "kwiecień", "maj", "czerwiec", "lipiec", "sierpień", "wrzesień",
  "październik", "listopad", "grudzień"];
/** „2026-03” as „mar 2026” (`full`: „marzec 2026”). */
export function month(ym: string, full = false): string {
  const [y, m] = ym.split("-").map(Number);
  return `${(full ? MONTH_FULL : MONTH_SHORT)[m - 1]} ${y}`;
}
/** A report window ({from, to}: days, `to` exclusive) as months: „gru 2025 – lis 2026”. */
export function span(w: { from: string; to: string }): string {
  const [y, m] = w.to.split("-").map(Number);
  const last = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
  return `${month(w.from.slice(0, 7))} – ${month(last)}`;
}
/** An amount the Polish way: „148 tys. zł”, „1,2 mln zł”. */
export function amount(x: number | null | undefined): string {
  if (x === null || x === undefined) return "—";
  if (x >= 1_000_000) return `${number.format(Math.round(x / 100_000) / 10)} mln zł`;
  return `${number.format(Math.round(x / 1000))} tys. zł`;
}
/** A whole number with Polish grouping: „300 000”. */
export const whole = (x: number) => new Intl.NumberFormat("pl-PL").format(x);
