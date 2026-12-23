import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { PanelCommon } from "@/lib/api.ts";
import { cn } from "@/lib/utils.ts";

/** What the other site saved about the company (ADR 0008 § 4a), read-only: the assistant uses it here too, so nothing is said twice. */
export function SharedFacts({ state, from }: { state: Pick<PanelCommon, "shared" | "other_panel">; from: "przetargi" | "dotacje" }) {
  if (!state.shared.length) return null;
  const [of, at] = from === "dotacje" ? ["dotacji", "dotacjach"] : ["przetargów", "przetargach"];
  return (
    <Card>
      <CardHeader>
        <CardTitle>Z {of}: co asystent już wie o firmie</CardTitle>
        <CardDescription>
          Zapisane przy {at} (to samo konto). Asystent korzysta z tego także tutaj, żeby nie pytać drugi raz.
          {state.other_panel ? (
            <>
              {" "}Zmienisz to w <a href={state.other_panel} className="underline underline-offset-4">panelu {of}</a> albo w rozmowie z asystentem.
            </>
          ) : (
            " Zmienisz to w rozmowie z asystentem."
          )}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
          {state.shared.map((f) => (
            <div key={f.label} className={cn("min-w-0", f.values.length > 1 && "sm:col-span-2")}>
              <dt className="text-muted-foreground">{f.label}</dt>
              {f.values.map((v, i) => (
                <dd key={i} className="break-words">
                  {v}
                </dd>
              ))}
            </div>
          ))}
        </dl>
      </CardContent>
    </Card>
  );
}
