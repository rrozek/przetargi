// Help with one bid (ADR 0003): the lines of a tracked tender, the quoted law, and the plan `bid_plan` serves. Pure: the
// caller reads the index and `store.UserStore`; nothing here is stored.
import _ from "lodash";
import { z } from "zod";
import * as bzp from "./bzp.ts";
import * as cards from "./cards.ts";
import type { Documents, Json, Num, Update } from "./cards.ts";
import * as profile from "./profile.ts";
import type { Dossier } from "./profile.ts";

export const STATUSES = ["rozwazana", "w_przygotowaniu", "zlozona", "wygrana", "przegrana", "wycofana"] as const;
export const LETTER_KINDS = ["wezwanie_do_uzupelnienia", "wezwanie_do_wyjasnien", "wyjasnienia_tresci_swz", "zmiana_swz", "wynik",
  "inne"] as const;
export const MAX_NOTE = 1000;
export const MAX_LETTER = 5000;
const DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const WARSAW = "Europe/Warsaw";

/** One line of app.bid: a status the person states, or a letter they forward. */
export const LINE = z.discriminatedUnion("rodzaj", [
  z.strictObject({ rodzaj: z.literal("status"), status: z.enum(STATUSES), notatka: z.string().max(MAX_NOTE).optional() }),
  z.strictObject({
    rodzaj: z.literal("pismo"),
    typ: z.enum(LETTER_KINDS),
    otrzymane: z.string().regex(DATE),
    termin: z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2})?[+-][0-9]{2}:[0-9]{2}$/).optional(),
    tekst: z.string().max(MAX_LETTER),
  }),
]);
export type Line = z.infer<typeof LINE>;

export const PZP_SRC = "Dz.U. 2026 poz. 793, tekst jednolity, stan na 2026-05-25";
// quoted verbatim; revisit on a new tekst jednolity or an amendment of these articles (ADR 0003, open risks)
const PZP_TEXT: Record<string, [string, string]> = {
  art_284_2: ["art. 284 ust. 2 Pzp", "Zamawiający jest obowiązany udzielić wyjaśnień niezwłocznie, jednak nie później " +
    "niż na 2 dni przed upływem terminu składania odpowiednio ofert albo ofert podlegających negocjacjom, pod " +
    "warunkiem że wniosek o wyjaśnienie treści odpowiednio SWZ albo opisu potrzeb i wymagań wpłynął do " +
    "zamawiającego nie później niż na 4 dni przed upływem terminu składania odpowiednio ofert albo ofert " +
    "podlegających negocjacjom."],
  art_284_4: ["art. 284 ust. 4 Pzp", "W przypadku gdy wniosek o wyjaśnienie treści SWZ albo opisu potrzeb i wymagań " +
    "nie wpłynął w terminie, o którym mowa w ust. 2, zamawiający nie ma obowiązku udzielania odpowiednio " +
    "wyjaśnień SWZ albo opisu potrzeb i wymagań oraz obowiązku przedłużenia terminu składania odpowiednio " +
    "ofert albo ofert podlegających negocjacjom."],
  art_284_5: ["art. 284 ust. 5 Pzp", "Przedłużenie terminu składania ofert, o których mowa w ust. 4, nie wpływa na " +
    "bieg terminu składania wniosku o wyjaśnienie treści odpowiednio SWZ albo opisu potrzeb i wymagań."],
  // wadium (ADR 0004 § 3.12): art. 97 ust. 1–10, art. 98 ust. 1–6, art. 281 ust. 4
  art_97_1: ["art. 97 ust. 1 Pzp", "Zamawiający może żądać od wykonawców wniesienia wadium."],
  art_97_2: ["art. 97 ust. 2 Pzp", "Zamawiający określa kwotę wadium w wysokości nie większej niż 3 % wartości zamówienia."],
  art_97_3: ["art. 97 ust. 3 Pzp", "Jeżeli zamawiający dopuszcza składanie ofert częściowych lub udziela zamówienia w " +
    "częściach, określa kwotę wadium dla każdej z części. Przepis ust. 2 stosuje się odpowiednio."],
  art_97_4: ["art. 97 ust. 4 Pzp", "Jeżeli zamawiający przewiduje udzielenie zamówień, o których mowa w art. 214 ust. 1 " +
    "pkt 7 i 8 lub art. 388 pkt 2 lit. b i c, lub art. 415 ust. 2 pkt 5 i 6, określa kwotę wadium dla wartości " +
    "zamówienia podstawowego."],
  art_97_5: ["art. 97 ust. 5 Pzp", "Wadium wnosi się przed upływem terminu składania ofert i utrzymuje nieprzerwanie " +
    "do dnia upływu terminu związania ofertą, z wyjątkiem przypadków, o których mowa w art. 98 ust. 1 pkt 2 " +
    "i 3 oraz ust. 2."],
  art_97_6: ["art. 97 ust. 6 Pzp", "Przedłużenie terminu związania ofertą jest dopuszczalne tylko z jednoczesnym " +
    "przedłużeniem okresu ważności wadium albo, jeżeli nie jest to możliwe, z wniesieniem nowego wadium na przedłużony " +
    "okres związania ofertą."],
  art_97_7: ["art. 97 ust. 7 Pzp", "Wadium może być wnoszone według wyboru wykonawcy w jednej lub kilku następujących " +
    "formach: 1) pieniądzu; 2) gwarancjach bankowych; 3) gwarancjach ubezpieczeniowych; 4) poręczeniach " +
    "udzielanych przez podmioty, o których mowa w art. 6b ust. 5 pkt 2 ustawy z dnia 9 listopada 2000 r. o " +
    "utworzeniu Polskiej Agencji Rozwoju Przedsiębiorczości (Dz. U. z 2025 r. poz. 98)."],
  art_97_8: ["art. 97 ust. 8 Pzp", "Wadium wnoszone w pieniądzu wpłaca się przelewem na rachunek bankowy wskazany przez " +
    "zamawiającego."],
  art_97_9: ["art. 97 ust. 9 Pzp", "Wadium wniesione w pieniądzu zamawiający przechowuje na rachunku bankowym."],
  art_97_10: ["art. 97 ust. 10 Pzp", "Jeżeli wadium jest wnoszone w formie gwarancji lub poręczenia, o których mowa " +
    "w ust. 7 pkt 2–4, wykonawca przekazuje zamawiającemu oryginał gwarancji lub poręczenia, w postaci " +
    "elektronicznej."],
  art_98_1: ["art. 98 ust. 1 Pzp", "Zamawiający zwraca wadium niezwłocznie, nie później jednak niż w terminie 7 dni od " +
    "dnia wystąpienia jednej z okoliczności: 1) upływu terminu związania ofertą; 2) zawarcia umowy w sprawie " +
    "zamówienia publicznego; 3) unieważnienia postępowania o udzielenie zamówienia, z wyjątkiem sytuacji gdy nie " +
    "zostało rozstrzygnięte odwołanie na czynność unieważnienia albo nie upłynął termin do jego wniesienia."],
  art_98_2: ["art. 98 ust. 2 Pzp", "Zamawiający, niezwłocznie, nie później jednak niż w terminie 7 dni od dnia złożenia " +
    "wniosku zwraca wadium wykonawcy: 1) który wycofał ofertę przed upływem terminu składania ofert; 2) którego " +
    "oferta została odrzucona; 3) po wyborze najkorzystniejszej oferty, z wyjątkiem wykonawcy, którego oferta " +
    "została wybrana jako najkorzystniejsza; 4) po unieważnieniu postępowania, w przypadku gdy nie zostało " +
    "rozstrzygnięte odwołanie na czynność unieważnienia albo nie upłynął termin do jego wniesienia."],
  art_98_3: ["art. 98 ust. 3 Pzp", "Złożenie wniosku o zwrot wadium, o którym mowa w ust. 2, powoduje rozwiązanie " +
    "stosunku prawnego z wykonawcą wraz z utratą przez niego prawa do korzystania ze środków ochrony prawnej, o " +
    "których mowa w dziale IX."],
  art_98_4: ["art. 98 ust. 4 Pzp", "Zamawiający zwraca wadium wniesione w pieniądzu wraz z odsetkami wynikającymi z " +
    "umowy rachunku bankowego, na którym było ono przechowywane, pomniejszone o koszty prowadzenia rachunku " +
    "bankowego oraz prowizji bankowej za przelew pieniędzy na rachunek bankowy wskazany przez wykonawcę."],
  art_98_5: ["art. 98 ust. 5 Pzp", "Zamawiający zwraca wadium wniesione w innej formie niż w pieniądzu poprzez złożenie " +
    "gwarantowi lub poręczycielowi oświadczenia o zwolnieniu wadium."],
  art_98_6: ["art. 98 ust. 6 Pzp", "Zamawiający zatrzymuje wadium wraz z odsetkami, a w przypadku wadium wniesionego w " +
    "formie gwarancji lub poręczenia, o których mowa w art. 97 ust. 7 pkt 2–4, występuje odpowiednio do gwaranta " +
    "lub poręczyciela z żądaniem zapłaty wadium, jeżeli: 1) wykonawca w odpowiedzi na wezwanie, o którym mowa w " +
    "art. 107 ust. 2 lub art. 128 ust. 1, z przyczyn leżących po jego stronie, nie złożył podmiotowych środków " +
    "dowodowych lub przedmiotowych środków dowodowych potwierdzających okoliczności, o których mowa w art. 57 lub " +
    "art. 106 ust. 1, oświadczenia, o którym mowa w art. 125 ust. 1, innych dokumentów lub oświadczeń lub nie " +
    "wyraził zgody na poprawienie omyłki, o której mowa w art. 223 ust. 2 pkt 3, co spowodowało brak możliwości " +
    "wybrania oferty złożonej przez wykonawcę jako najkorzystniejszej; 2) wykonawca, którego oferta została " +
    "wybrana: a) odmówił podpisania umowy w sprawie zamówienia publicznego na warunkach określonych w ofercie, b) " +
    "nie wniósł wymaganego zabezpieczenia należytego wykonania umowy; 3) zawarcie umowy w sprawie zamówienia " +
    "publicznego stało się niemożliwe z przyczyn leżących po stronie wykonawcy, którego oferta została wybrana."],
  art_281_4: ["art. 281 ust. 4 Pzp", "Kwota wadium, o której mowa w ust. 2 pkt 10, nie może być większa niż 1,5 % " +
    "wartości zamówienia."],
  art_63_2: ["art. 63 ust. 2 Pzp", "W postępowaniu o udzielenie zamówienia lub konkursie o wartości mniejszej niż " +
    "progi unijne ofertę, wniosek o dopuszczenie do udziału w postępowaniu o udzielenie zamówienia lub w " +
    "konkursie, oświadczenie, o którym mowa w art. 125 ust. 1, składa się, pod rygorem nieważności, w formie " +
    "elektronicznej lub w postaci elektronicznej opatrzonej podpisem zaufanym lub podpisem osobistym."],
  art_266: ["art. 266 Pzp", "Do przygotowania i prowadzenia przez zamawiających publicznych postępowania o " +
    "udzielenie zamówienia klasycznego o wartości mniejszej niż progi unijne stosuje się przepisy działu II, z " +
    "wyjątkiem przepisów art. 83, art. 86, art. 87 ust. 3, art. 88–90, art. 97 ust. 2, art. 124 ust. 1, art. " +
    "125 ust. 2 i 6, art. 126, art. 127 ust. 1, art. 129, art. 130, art. 132–188, art. 220, art. 227 ust. 1, " +
    "art. 257, art. 264 i art. 265, chyba że przepisy niniejszego działu stanowią inaczej."],
};
export type Provision = { przepis: string; tekst: string; zrodlo: string };
export const PZP: Record<string, Provision> = {
  ..._.mapValues(PZP_TEXT, ([przepis, tekst], k) => ({
    przepis,
    tekst,
    zrodlo: PZP_SRC + (k === "art_266" ? ", w brzmieniu od 2026-07-12" : ""),
  })),
  kc_78_1_1: {
    przepis: "art. 78¹ § 1 KC",
    tekst: "Do zachowania elektronicznej formy czynności prawnej wystarcza złożenie oświadczenia woli w postaci " +
      "elektronicznej i opatrzenie go kwalifikowanym podpisem elektronicznym.",
    zrodlo: "Dz.U. 2026 poz. 795, tekst jednolity, stan na 2026-05-19",
  },
};
/** The provisions a plan quotes when the notice requires a wadium (ADR 0004 § 3.12). */
export const WADIUM_LAW = [..._.range(1, 11).map((i) => `art_97_${i}`), ..._.range(1, 7).map((i) => `art_98_${i}`), "art_281_4", "art_266"];
export const WADIUM_CAP =
  "Zamówienie poniżej progów unijnych (tryb podstawowy): kwota wadium najwyżej 1,5 % wartości zamówienia (art. 281 " +
  "ust. 4 Pzp); art. 97 ust. 2 (najwyżej 3 %) nie ma tu zastosowania (art. 266 Pzp).";

export const BRIEF =
  "Terminy i lista do oferty. Zrób z tego listę zadań z datami (terminy: każda data ma źródło; szacunek oznacz jako szacunek) " +
  "i projekty pism, gdy osoba o nie poprosi. Warunki udziału i doświadczenie z dokumentów (warunki_udzialu, " +
  "doswiadczenie) porównaj z danymi „Twoja firma”: „Spełniasz wymagania (…)” albo „Brakuje doświadczenia: …”. Dane " +
  "firmy w projektach bierz tylko z „Twoja firma”. Stan według osoby i wynik z BZP to dwie różne rzeczy: nie łącz ich. Ani serwer, ani Ty nie wysyłasz, " +
  "nie podpisujesz i nie składasz niczego za osobę: pokazujesz projekt, osoba podpisuje i wysyła.";
export const QUESTION_SRC =
  "art. 284 ust. 2 Pzp (Dz.U. 2026 poz. 793); tylko tryb podstawowy; liczone ostrożnie: koniec dnia D−5 czasu polskiego";

/** A stored time in Polish time, ISO with its offset. */
const local = (t: string) => cards.instant(t).toZonedDateTimeISO(WARSAW).toString({ timeZoneName: "never" });

/** The last day to send a question about the SWZ (art. 284 ust. 2), counted cautiously: the end of day D−5 in Polish
 * time, D being the offer deadline's Polish date. An interpretation, served as an estimate. ISO with offset. */
export function questionDay(deadlineUtc: string): string {
  const day = cards.instant(deadlineUtc).toZonedDateTimeISO(WARSAW).toPlainDate().subtract({ days: 5 });
  return day.toZonedDateTime({ timeZone: WARSAW, plainTime: "23:59" }).toString({ timeZoneName: "never" });
}

const date = (value: string, src: string, estimate: boolean) => cards.num(value, "data", src, estimate);

/** A result_lot row as the plan reads it. */
export interface ResultRow {
  bzp_number: string;
  part_no: number;
  outcome: string | null;
  winner_name: string | null;
  winner_id: string | null;
}

function outcome(results: ResultRow[], dossier: Dossier | null) {
  const firma = dossier?.firma;
  return {
    ogloszenie: results[0]?.bzp_number ?? null,
    czesci: results.map((r) => {
      const [mine, why] = dossier ? bzp.namesCompany(r.winner_id, firma?.nip, firma?.regon) : [null, "brak danych „Twoja firma”"];
      return { czesc: r.part_no, rozstrzygniecie: r.outcome, wykonawca: r.winner_name, to_ty: mine, dlaczego: why };
    }),
    uwaga: "przy ofercie wspólnej BZP podaje tylko pełnomocnika",
  };
}

function todo(wadiumRequired: boolean | null, dossier: Dossier | null): string[] {
  if (dossier === null) return ["brak danych „Twoja firma”: uzupełnij je (get_dossier), żeby plan sprawdził wadium, podpis i wynik z BZP"];
  const out: string[] = [];
  const w = dossier.wadium;
  if (wadiumRequired && w === undefined) out.push("wadium wymagane, a „Twoja firma” nie mówi, jak je wniesiesz");
  else if (wadiumRequired && !(w!.pieniadz || w!.gwarancja))
    out.push("wadium wymagane, a „Twoja firma” nie przewiduje ani pieniądza, ani gwarancji");
  if (!(dossier.podpis ?? []).some((s) => (profile.SIGNATURES as readonly string[]).includes(s)))
    out.push("w danych „Twoja firma” brak podpisu przyjmowanego przez art. 63 ust. 2");
  if (!dossier.firma.regon) out.push("brak REGON w danych „Twoja firma”: wynik z BZP podany REGON-em nie wskaże Twojej wygranej");
  return out;
}

/** The CN row fields the plan reads (its own deadline in `deadline_utc`). */
export type PlanNotice = Pick<cards.NoticeRow, "bzp_number" | "tender_id" | "title" | "buyer_name" | "buyer_id" | "main_cpv" |
  "platform_url" | "wadium_required" | "wadium_text" | "wadium_pln"> & { deadline_utc: string | null };
/** A tracked tender's stored line (store.bidLines). */
export type BidLineRow = { tender_id: string; line: unknown; at: string };
type Terminy = Record<string, Num | Num[]>;

/** The plan of one tender. `n`: its CN row (its own deadline); `deadline`: [deadline_utc, deadline_src] of the
 * tender from `cards.openCns` while it is open, else null; `updates`: `cards.updates`; `docs`: docs.forTender (null:
 * never looked at; {}: not read for this reply); `dossier`: the latest dossier or null; `lines`: this user's lines of
 * the tender, oldest first; `results`: the tender's `result_lot` rows. Dates are `cards.Num`; the whole plan is Json
 * (ADR 0004 § 3.13: a stamp from the documents can no longer break the reply). */
export function plan(n: PlanNotice, deadline: [string, string] | null, updates: Update[], docs: Documents | Record<string, never> | null,
  dossier: Dossier | null, lines: BidLineRow[], results: ResultRow[]) {
  const terminy: Terminy = {};
  if (deadline) {
    const [due, src] = deadline;
    const kind = src === n.bzp_number ? "ogłoszenie o zamówieniu" : "ogłoszenie o zmianie";
    terminy.skladanie_ofert = date(local(due), `${src} (${kind})`, false);
    terminy.pytania_do_zamawiajacego = date(questionDay(due), QUESTION_SRC, true);
    if (n.deadline_utc && Temporal.Instant.compare(cards.instant(n.deadline_utc), cards.instant(due)) < 0)
      terminy.pytania_od_pierwotnego_terminu = date(
        questionDay(n.deadline_utc),
        `art. 284 ust. 5 Pzp; wcześniejsza z dwóch dat, bezpieczna; pierwotny termin z ${n.bzp_number}`,
        true,
      );
  }
  const history = [...lines].reverse().map(({ line, at }) => ({ ...(line as Line), zapisano: local(at) }));
  terminy.pisma = history.flatMap((x) =>
    x.rodzaj === "pismo" && x.termin ? [date(x.termin, `pismo z ${x.otrzymane} (${x.typ}), termin podany przez osobę`, false)] : [],
  );
  const w = cards.wadium(n);
  const wadium = {
    wymagane: w.required,
    kwota: w.amount,
    tekst: w.text,
    ...(w.required
      ? {
        formy: "art. 97 ust. 7",
        gwarancja: "art. 97 ust. 10",
        ...(deadline ? { wniesc_przed: date(local(deadline[0]), "art. 97 ust. 5 Pzp", false) } : {}),
        limit: WADIUM_CAP,
        przepisy: WADIUM_LAW.map((k) => PZP[k]),
      }
      : {}),
  };
  const status = history.find((x) => x.rodzaj === "status");
  return {
    przetarg: {
      bzp_number: n.bzp_number,
      tender_id: n.tender_id,
      tytul: n.title,
      zamawiajacy: { nazwa: n.buyer_name, id: n.buyer_id },
      main_cpv: n.main_cpv,
      strona_postepowania: n.platform_url,
      otwarty: Boolean(deadline),
      dlaczego_zamkniety: deadline ? null : results.length ? "jest ogłoszenie o wyniku" : "termin minął",
    },
    terminy,
    aktualizacje: updates,
    wadium,
    podpis: { przyjmowane: [...profile.SIGNATURES], przepisy: ["art. 63 ust. 2 Pzp", "art. 78¹ § 1 KC (Dz.U. 2026 poz. 795)"] },
    do_zrobienia: todo(w.required, dossier),
    dokumenty: docs,
    teczka: dossier,
    oferta: {
      stan_wg_ciebie: status ? { status: status.status, od: status.zapisano, notatka: status.notatka ?? "" } : null,
      historia: history,
      wynik_bzp: outcome(results, dossier),
    },
  } satisfies Json;
}
export type Plan = ReturnType<typeof plan>;

/** The earliest date of a plan's `terminy` that is not past, or null (`bid_plan` without a number sorts by it). */
export function nearest(terminy: Terminy, now: Temporal.Instant): Num | null {
  const dates = Object.values(terminy).flat().filter((x) => typeof x.value === "string");
  const at = (x: Num) => Temporal.Instant.from(x.value as string);
  return _.minBy(dates.filter((x) => Temporal.Instant.compare(at(x), now) >= 0), (x) => at(x).epochMilliseconds) ?? null;
}
