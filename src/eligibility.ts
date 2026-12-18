// Eligibility (ADR 0004 § 3.7, I16): which dossier references count towards an experience condition, and the verdict
// on a card. The one implementation: cards ask here, nothing else decides `spelniasz`.
import { z } from "zod";
import type { ConditionsStatus } from "./bzp.ts";
import type { Dossier } from "./profile.ts";
import { pln } from "./report.ts";

/** The verdicts, in the order cards are ranked by (a tier before fit and interest). */
export const VERDICTS = ["brak_warunku", "spelniasz", "niejasne", "brakuje"] as const;
export type Verdict = (typeof VERDICTS)[number];

/** Kinds of reference that count: work done for a buyer, directly or as a subcontractor. An own product or pro bono
 * work never counts (owner, 2026-12-17). */
export const COUNTED_KINDS: readonly string[] = ["zamowienie", "podwykonawstwo"];
const KIND_LABEL: Record<string, string> = { wlasny_produkt: "własny produkt", pro_bono: "pro bono" };

/** Years back a reference counts: works 5, deliveries and services 3 (rozporządzenie w sprawie podmiotowych środków
 * dowodowych § 9 ust. 1 pkt 1–2; ADR 0004 § 3.7, proposal). */
export function years(orderType: string | null | undefined): 3 | 5 {
  return orderType === "Works" ? 5 : 3;
}

export const MAX_REFERENCES = 30; // profile.DOSSIER: referencje .max(30)
const WARSAW = "Europe/Warsaw";

/** The agent's reading of the experience condition (part of the answer schema, cards.ANSWER): what the condition
 * says and which dossier references match its subject; the server decides whether they suffice. */
export const CONDITION = z.strictObject({
  jest: z.enum(["tak", "nie", "niejasne"]),
  cytat: z.string().max(1000),
  min_wartosc_pln: z.number().min(0).max(1e10).nullable(),
  liczba: z.int().min(1).max(100).nullable(),
  referencje: z.array(z.int().min(1).max(MAX_REFERENCES)).max(MAX_REFERENCES),
});
export type Condition = z.infer<typeof CONDITION>;

export type Reference = NonNullable<Dossier["referencje"]>[number];

/** Why one reference does not count for a notice of `orderType` whose offers are due at `deadline` (kind, a protocol
 * or a contract, a value, and the 3/5-year window, which the rozporządzenie counts back from the offer deadline: its
 * end month no earlier than the deadline's month in Warsaw less 3/5 years; no end month = still running), or null when
 * it counts. */
export function whyNot(ref: Reference, orderType: string | null | undefined, deadline: Temporal.Instant): string | null {
  if (ref.rodzaj === undefined) return "rodzaj nieznany (zamówienie czy podwykonawstwo? uzupełnij w teczce)";
  if (!COUNTED_KINDS.includes(ref.rodzaj)) return KIND_LABEL[ref.rodzaj];
  if (!ref.protokol_odbioru && !ref.umowa) return "bez protokołu odbioru i bez umowy";
  if (ref.wartosc_pln === undefined) return "bez wartości";
  const y = years(orderType);
  const since = deadline.toZonedDateTimeISO(WARSAW).toPlainDate().toPlainYearMonth().subtract({ years: y });
  if (ref.do !== undefined && Temporal.PlainYearMonth.compare(Temporal.PlainYearMonth.from(ref.do), since) < 0)
    return `zakończona ${ref.do}, ponad ${y} ${y === 5 ? "lat" : "lata"} przed terminem składania ofert`;
  return null;
}

export interface Eligibility {
  verdict: Verdict;
  why: string;
}

const quoted = (cytat: string) => (cytat ? ` (warunek: „${cytat}”)` : "");

/** The verdict on one card from the notice's `conditionsStatus`, the agent's `condition` (null: no answer yet), the
 * dossier's references (`references` null: no dossier) and the offer `deadline` (the references' window). Before an answer: no conditions → brak_warunku, otherwise
 * niejasne (pointer-only conditions are never „no conditions”, I11). After it: no experience condition → brak_warunku
 * (never for pointer-only conditions: the SWZ is unread there); unclear → niejasne; a condition → spelniasz when at
 * least `liczba` (1 if not given) of the references the agent names count and reach `min_wartosc_pln`, else
 * brakuje naming what is missing. A notice without conditions stays brak_warunku unless the agent quotes one from the
 * documents. */
export function eligibility(
  conditionsStatus: ConditionsStatus | null | undefined,
  condition: Condition | null,
  references: Reference[] | null,
  orderType: string | null | undefined,
  deadline: Temporal.Instant,
): Eligibility {
  const status = conditionsStatus ?? "none";
  if (condition === null) {
    if (status === "none") return { verdict: "brak_warunku", why: "ogłoszenie nie stawia warunków udziału" };
    if (status === "pointer_only")
      return { verdict: "niejasne", why: "warunki tylko w SWZ (ogłoszenie do niej odsyła), niezweryfikowane; czeka na ocenę agenta" };
    return { verdict: "niejasne", why: "czeka na ocenę agenta" };
  }
  if (condition.jest !== "tak" && status === "none")
    return { verdict: "brak_warunku", why: "ogłoszenie nie stawia warunków udziału" };
  if (condition.jest === "nie") {
    if (status === "pointer_only")
      return { verdict: "niejasne", why: "warunki tylko w SWZ; agent nie wskazał warunku doświadczenia, niezweryfikowane" };
    return { verdict: "brak_warunku", why: "brak warunku doświadczenia (agent)" };
  }
  if (condition.jest === "niejasne")
    return { verdict: "niejasne", why: "agent nie rozstrzyga warunku doświadczenia" + quoted(condition.cytat) };
  if (references === null)
    return { verdict: "niejasne", why: "brak teczki: uzupełnij referencje (update_dossier), żeby sprawdzić warunek" + quoted(condition.cytat) };
  const need = condition.liczba ?? 1;
  const min = condition.min_wartosc_pln;
  const named = [...new Set(condition.referencje)];
  const unknown = named.filter((i) => i > references.length);
  const rejected: string[] = [];
  const ok: number[] = [];
  for (const i of named.filter((x) => x <= references.length)) {
    const ref = references[i - 1];
    const why =
      whyNot(ref, orderType, deadline) ??
      (min !== null && ref.wartosc_pln! < min ? `wartość ${pln(ref.wartosc_pln!)} zł < ${pln(min)} zł` : null);
    if (why) rejected.push(`nr ${i}: ${why}`);
    else ok.push(i);
  }
  if (ok.length >= need) return { verdict: "spelniasz", why: `referencje nr ${ok.join(", ")}` + quoted(condition.cytat) };
  const what = [
    `${need - ok.length} z ${need} wymaganych referencji` + (min !== null ? ` o wartości ≥ ${pln(min)} zł` : ""),
    ...(named.length ? [] : ["agent nie wskazał w teczce referencji o tym przedmiocie"]),
    ...(rejected.length ? [`nie liczą się: ${rejected.join("; ")}`] : []),
    ...(unknown.length ? [`brak w teczce referencji nr ${unknown.join(", ")}`] : []),
  ];
  return { verdict: "brakuje", why: what.join("; ") + quoted(condition.cytat) };
}
