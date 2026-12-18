import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { PanelState } from "@/lib/api.ts";
import { ORDER_TYPE, say } from "@/lib/format.ts";

const SECTIONS: Record<string, string> = {
  company: "Firma",
  pools: "Czego szukasz",
  limits: "Limity",
  exclude: "Wykluczenia",
  rank: "Kolejność na liście",
};
// profile keys (src/profile.ts) in Polish; a key not listed shows as it is
const KEY: Record<string, string> = {
  executor: "Kto wykonuje",
  competences: "Kompetencje",
  interests: "Co ciekawi, co nudzi",
  references: "Twoje referencje",
  core: "Twoja specjalność",
  explore: "Nowe obszary",
  share: "Udział na liście",
  main_cpv_only: "Tylko główny kod CPV",
  cpv: "Kody CPV",
  keywords: "Słowa kluczowe",
  max_contract_pln: "Największy kontrakt, jaki udźwigniesz (zł netto)",
  rate_pln_h: "Stawka (zł/h)",
  hours_per_month: "Godzin w miesiącu",
  min_days_left: "Min. dni do terminu",
  max_cards: "Przetargów na liście",
  order_types: "Rodzaje zamówień",
  order_types_unless_main_cpv_in_pool: "Rodzaje zamówień, chyba że główny CPV jest wśród Twoich kodów",
  main_cpv: "Główny kod CPV",
  phrases: "Wymagania w ogłoszeniu",
  penalty_cpv: "Niżej: główny kod CPV",
  penalty_order_types: "Niżej: rodzaje zamówień",
  penalty_title_keywords: "Niżej: słowa w tytule",
  penalty_unless_title_keywords: "…chyba że tytuł zawiera",
  domyslne: "Pytania na później",
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
// no max_contract_pln = no limit: say so, so the panel never reads as if a value were required (src/profile.ts)
const NO_CAP = "bez limitu (mniejsze przetargi widzisz zawsze)";

/** A section as the panel shows it: the limits always name the contract limit, set or not. */
function shown(name: string, v: unknown): unknown {
  if (name !== "limits" || !isRecord(v)) return v;
  return { max_contract_pln: NO_CAP, ...Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null)) };
}

function Value({ k, v }: { k?: string; v: unknown }) {
  if (Array.isArray(v)) {
    if (!v.length) return <span className="text-muted-foreground">—</span>;
    if (v.every((x) => typeof x !== "object")) {
      const words = k?.includes("order_types") ? v.map((x) => say(ORDER_TYPE, String(x))) : v.map(String);
      return <span>{words.join(", ")}</span>;
    }
    return (
      <ul className="list-disc space-y-1 pl-5">
        {v.map((x, i) => (
          <li key={i}>
            <Value v={x} />
          </li>
        ))}
      </ul>
    );
  }
  if (isRecord(v)) {
    return (
      <dl className="grid gap-x-4 gap-y-1.5 sm:grid-cols-[minmax(8rem,14rem)_1fr]">
        {Object.entries(v).map(([key, x]) => (
          <div key={key} className="contents">
            <dt className="text-muted-foreground break-words">{say(KEY, key)}</dt>
            <dd className="mb-1 break-words sm:mb-0">
              <Value k={key} v={x} />
            </dd>
          </div>
        ))}
      </dl>
    );
  }
  if (v === "" || v === null || v === undefined) return <span className="text-muted-foreground">—</span>;
  if (typeof v === "boolean") return <span>{v ? "tak" : "nie"}</span>;
  return <span className="whitespace-pre-wrap">{String(v)}</span>;
}

/** „Profil”: the stored profile, read-only; it changes in the conversation with Claude. */
export function Profile({ profile }: { profile: PanelState["profile"] }) {
  if (!profile) {
    return (
      <Alert>
        <AlertTitle>Nie masz jeszcze profilu</AlertTitle>
        <AlertDescription>Napisz do Claude: „Skonfiguruj mój profil przetargów”.</AlertDescription>
      </Alert>
    );
  }
  const doc = profile.doc;
  const order = [...Object.keys(SECTIONS).filter((k) => k in doc), ...Object.keys(doc).filter((k) => !(k in SECTIONS))];
  return (
    <div className="grid gap-4">
      <p className="text-sm text-muted-foreground">
        Wersja {profile.version}. Profil zmieniasz w rozmowie z Claude („zmień mój profil przetargów”); każda zmiana to
        nowa wersja.
      </p>
      {order.map((name) => (
        <Card key={name} size="sm">
          <CardHeader>
            <CardTitle>{SECTIONS[name] ?? say(KEY, name)}</CardTitle>
          </CardHeader>
          <CardContent className="text-sm">
            <Value k={name} v={shown(name, doc[name])} />
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
