import { ExternalLinkIcon, InfoIcon } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import { CopyRow } from "@/components/connect.tsx";
import { SharedFacts } from "@/components/shared.tsx";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { GrantApplication, GrantsPanelState } from "@/lib/api.ts";
import { safeUrl } from "@/lib/format.ts";
import { deadlineWords, longDay } from "@/lib/grants.ts";
import { GRANTS } from "@/lib/site.ts";
import { cn } from "@/lib/utils.ts";

const OPEN = 5; // open items shown before „Pokaż wszystkie”

/** „Moje wnioski”, read-only: what the person prepares with the assistant, and the company data saved for it. */
export function Applications({ state }: { state: GrantsPanelState }) {
  return (
    <div className="grid gap-6">
      {state.applications.length ? (
        state.applications.map((a) => <Application key={a.id} application={a} />)
      ) : (
        <Empty connected={state.connected} />
      )}
      <Card>
        <CardHeader>
          <CardTitle>Dane firmy do wniosków</CardTitle>
          <CardDescription>
            {state.company.length
              ? "Zapisał je asystent z rozmowy z Tobą. Żeby coś zmienić albo usunąć, powiedz mu o tym w czacie."
              : "Jeszcze pusto. Asystent zapisze tu to, co powiesz mu o firmie i planach, żeby przy kolejnym wniosku nie pytać drugi raz."}
          </CardDescription>
        </CardHeader>
        {state.company.length > 0 && (
          <CardContent>
            <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
              {state.company.map((f) => (
                <div key={f.label} className={cn("min-w-0", f.values.length > 1 && "sm:col-span-2")}>
                  <dt className="text-muted-foreground">{f.label}</dt>
                  {f.values.map((v) => (
                    <dd key={v} className="break-words">
                      {v}
                    </dd>
                  ))}
                </div>
              ))}
            </dl>
          </CardContent>
        )}
      </Card>
      <SharedFacts state={state} from="przetargi" />
    </div>
  );
}

function Empty({ connected }: { connected: boolean }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Nie masz jeszcze wniosku</CardTitle>
        <CardDescription>
          Wniosek przygotowujesz w rozmowie z asystentem. Tutaj zobaczysz jego stan: co gotowe, czego brakuje, kto ma to zrobić i ile zostało czasu.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3 text-sm">
        <p>
          {connected ? (
            "Zacznij od tego zdania w czacie asystenta:"
          ) : (
            <>
              Najpierw{" "}
              <Link to="/connect" className="underline underline-offset-4">
                połącz asystenta AI
              </Link>
              , potem napisz do niego:
            </>
          )}
        </p>
        <CopyRow text={GRANTS.connect.prompts[0][0]} />
        <p className="text-muted-foreground">
          Możesz też wybrać nabór z{" "}
          <Link to="/calls" className="text-foreground underline underline-offset-4">
            listy
          </Link>{" "}
          i kliknąć przy nim „Zapytaj asystenta”.
        </p>
      </CardContent>
    </Card>
  );
}

function Application({ application: a }: { application: GrantApplication }) {
  const [all, setAll] = useState(false);
  const url = safeUrl(a.url);
  const due = deadlineWords(a.deadline);
  const progress = [
    ["Wymagania", a.requirements],
    ["Pytania wniosku", a.questions],
  ] as const;
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="secondary">{a.status.charAt(0).toUpperCase() + a.status.slice(1)}</Badge>
          {due && !a.closed && (
            <span className={cn("text-sm", due.soon ? "font-semibold text-urgent" : "text-muted-foreground")}>
              {due.until} ({due.left})
            </span>
          )}
        </div>
        <CardTitle className="leading-snug break-words">{a.title}</CardTitle>
      </CardHeader>
      <CardContent className="grid gap-4 text-sm">
        {a.closed && (
          <Alert role="note">
            <InfoIcon />
            <AlertTitle>Ten nabór nie przyjmuje już wniosków</AlertTitle>
            <AlertDescription>Minął termin albo źródło zdjęło ogłoszenie. Sprawdź stronę naboru; Twoje zapisane odpowiedzi zostają.</AlertDescription>
          </Alert>
        )}
        {a.changed && (
          <Alert role="note" className="border-warn/40 text-warn">
            <InfoIcon />
            <AlertTitle>Ogłoszenie się zmieniło</AlertTitle>
            <AlertDescription>{a.changed}. Poproś asystenta, żeby przeczytał zmiany.</AlertDescription>
          </Alert>
        )}
        <dl className="grid gap-3 sm:grid-cols-2">
          {progress.map(([label, c]) => (
            <div key={label} className="grid gap-1.5">
              <div className="flex justify-between gap-2">
                <dt>{label}</dt>
                <dd className="text-muted-foreground tabular-nums">{c.total ? `gotowe ${c.done} z ${c.total}` : "jeszcze nie spisane"}</dd>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
                <div className="h-full rounded-full bg-ok" style={{ width: `${c.total ? (100 * c.done) / c.total : 0}%` }} />
              </div>
            </div>
          ))}
        </dl>
        {a.open.length > 0 && (
          <div className="grid gap-2">
            <h3 className="font-medium">Do zrobienia</h3>
            <ul className="grid gap-2">
              {(all ? a.open : a.open.slice(0, OPEN)).map((i) => (
                <li key={i.kind + i.text} className="grid gap-0.5 border-l-2 pl-3">
                  <span className="break-words">
                    {i.kind === "question" && <span className="text-muted-foreground">Pytanie: </span>}
                    {i.text}
                  </span>
                  {i.unmet && <span className="font-medium text-bad">Firma tego nie spełnia</span>}
                  {(i.missing || i.who || i.due) && (
                    <span className="text-muted-foreground">
                      {[i.missing && `brakuje: ${i.missing}`, i.who && `kto: ${i.who}`, i.due && `do ${longDay(i.due)}`].filter(Boolean).join("; ")}
                    </span>
                  )}
                </li>
              ))}
            </ul>
            {a.open.length > OPEN && !all && (
              <div>
                <Button variant="ghost" size="sm" onClick={() => setAll(true)}>
                  Pokaż wszystkie ({a.open.length})
                </Button>
              </div>
            )}
          </div>
        )}
        {url && (
          <div>
            <a className={cn(buttonVariants({ variant: "outline", size: "sm" }))} href={url} target="_blank" rel="noopener noreferrer">
              Strona naboru
              <ExternalLinkIcon data-icon="inline-end" />
              <span className="sr-only"> (nowa karta)</span>
            </a>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
