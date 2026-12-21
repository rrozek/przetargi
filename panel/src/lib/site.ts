// What the two sites' panels say differently in the parts they share (the header, „Połącz Claude”, „Prześlij rozmowę”): one record per
// site, given once at the root (`SiteContext`), so no shared component asks which site it is on.
import { createContext, useContext } from "react";

export interface Site {
  /** The site's name, also the connector's in Claude. */
  brand: string;
  /** The link to the other site's panel, for an account that may open both. */
  other: string;
  /** „Zaloguj się ___”, „logowanie do ___”, „pierwszy raz użyje ___”. */
  account: string;
  signInTo: string;
  using: string;
  connect: {
    intro: string;
    /** What one account holds, and what another account would be. */
    holds: string;
    another: string;
    /** What a disconnected app no longer sees. */
    loses: string;
    /** The same for an account of both sites: one consent serves both, so „Odłącz” ends both. */
    losesBoth: string;
    /** For an account of both sites, beside the steps; null: nothing to say. */
    both: { title: string; text: string } | null;
    /** The first conversation: what to paste into Claude, and what it does. */
    prompts: [string, string][];
    promptsHint: string;
  };
  /** „Rozmowa z Claude o ___”. */
  about: string;
}

/** The first message to send once Claude is connected (the start guide's step 2 and the invite e-mail's). */
export const FIRST_PROMPT = "Skonfiguruj mój profil przetargów";

export const TENDERS: Site = {
  brand: "przetargi",
  other: "Przejdź do dotacji",
  account: "kontem przetargi",
  signInTo: "do przetargi",
  using: "przetargów",
  connect: {
    intro:
      "Claude łączy się z przetargami przez konektor: czyta przetargi, pyta Cię na start o firmę i robi analizę AI przetargów na Twoim koncie. Ten panel pokazuje wyniki.",
    holds: "Jeden profil, jedna lista przetargów, dane Twojej firmy.",
    another: "Inne konto przetargi to osobny profil i osobna lista.",
    loses: "Claude w tej aplikacji przestanie widzieć Twoje przetargi.",
    losesBoth: "Zgoda jest wspólna dla obu serwisów: Claude w tej aplikacji przestanie widzieć Twoje przetargi i Twoje dotacje.",
    both: null,
    // the landing page's prompts
    prompts: [
      [FIRST_PROMPT, "Claude zada dwa pytania o Twoją firmę, zapisze profil i od razu pokaże pierwsze przetargi."],
      ["Pokaż mi rekomendacje przetargów na ten tydzień", "Claude pobierze listę na dziś i przeanalizuje każdy przetarg; wynik zobaczysz też w zakładce Przetargi."],
      ["Znajdź otwarte przetargi na [czego szukasz] w [województwo]", "Claude przeszuka otwarte ogłoszenia z BZP."],
      ["Ten przetarg mi nie pasuje, bo [powód]", "Claude zapisze Twoją opinię; podobne przetargi nie wrócą."],
      ["Jak wygląda rynek w mojej branży?", "Rynek w Twojej branży z ostatnich 24 miesięcy: liczba ofert, ceny, zwycięzcy."],
    ],
    promptsHint: "Wklej do Claude po kolei; słowa w nawiasach zastąp swoimi.",
  },
  about: "przetargach",
};

export const GRANTS: Site = {
  brand: "dotacje",
  other: "Przejdź do przetargów",
  account: "kontem dotacje",
  signInTo: "do serwisu dotacje",
  using: "dotacji",
  connect: {
    intro:
      "Nabory przejrzysz bez Claude. Podłącz go, gdy chcesz sprawdzić, czy firma spełnia warunki, i przygotować wniosek: przeczyta zasady naboru, zapyta o firmę i pomoże napisać odpowiedzi.",
    holds: "Jedne dane firmy i jedna lista wniosków.",
    another: "Inne konto to osobne dane i osobne wnioski.",
    loses: "Claude w tej aplikacji przestanie widzieć nabory, dane Twojej firmy i wnioski.",
    losesBoth: "Zgoda jest wspólna dla obu serwisów: Claude w tej aplikacji przestanie widzieć Twoje dotacje i Twoje przetargi.",
    both: {
      title: "Masz też konto w przetargach",
      text:
        "Dotacje to w Claude osobny konektor, więc dodaj go, nawet jeśli przetargi już tam działają. Na darmowym planie Claude mieści się tylko jeden własny konektor. Zgoda jest wspólna: „Odłącz” poniżej odłącza aplikację od obu serwisów.",
    },
    prompts: [
      ["Znajdź dotację dla mojej firmy", "Claude zapyta o firmę i plany, a potem pokaże nabory, które do nich pasują."],
      ["Szukam pieniędzy na [co chcesz kupić albo zrobić] w [województwo]", "Claude przeszuka nabory i ich dokumenty."],
      ["Pomóż mi przygotować wniosek do naboru [nazwa]", "Claude spisze wymagania i pytania wniosku. Postęp zobaczysz w zakładce Moje wnioski."],
    ],
    promptsHint: "Wklej jedno z tych zdań do Claude; słowa w nawiasach zastąp swoimi.",
  },
  about: "dotacjach",
};

export const SiteContext = createContext<Site | null>(null);
export function useSite(): Site {
  const site = useContext(SiteContext);
  if (!site) throw new Error("SiteContext has no site");
  return site;
}
