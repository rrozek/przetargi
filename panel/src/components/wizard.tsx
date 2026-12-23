import { ArrowLeftIcon, ArrowRightIcon, CheckIcon, ExternalLinkIcon, LoaderCircleIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { AccountModel, ConnectSteps, CopyRow } from "@/components/connect.tsx";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import type { PanelState } from "@/lib/api.ts";
import { FIRST_PROMPT } from "@/lib/site.ts";
import { firstStep, type WizardStep } from "@/lib/wizard.ts";

const STEPS = ["Połącz asystenta AI", "Pierwsza rozmowa", "Gotowe"] as const;
/** A new chat in each assistant, the guide's last step: the person goes on there. */
const NEW_CHAT = [["Claude", "https://claude.ai/new"], ["ChatGPT", "https://chatgpt.com/"]] as const;

/** The step indicator: done steps ticked, the current one marked for screen readers (aria-current). On a phone only
 * the current step's label shows next to the numbers (the others stay for screen readers): three would be clipped. */
function Stepper({ step, done }: { step: WizardStep; done: boolean[] }) {
  return (
    <ol className="flex items-center gap-2 text-sm" aria-label="Kroki przewodnika">
      {STEPS.map((label, i) => (
        <li key={label} className={"flex min-w-0 items-center gap-2 " + (i === step ? "flex-1" : "sm:flex-1")} aria-current={i === step ? "step" : undefined}>
          <span
            aria-hidden
            className={
              "flex size-7 shrink-0 items-center justify-center rounded-full border text-xs font-semibold " +
              (done[i] ? "border-primary bg-primary text-primary-foreground" : i === step ? "border-foreground" : "text-muted-foreground")
            }
          >
            {done[i] ? <CheckIcon className="size-3.5" /> : i + 1}
          </span>
          <span className={"truncate " + (i === step ? "font-medium" : "sr-only text-muted-foreground sm:not-sr-only")}>
            {label}
            {done[i] && <span className="sr-only"> (zrobione)</span>}
          </span>
          {i < STEPS.length - 1 && <span aria-hidden className="hidden h-px flex-1 bg-border sm:block" />}
        </li>
      ))}
    </ol>
  );
}

function Check({ ok, children }: { ok: boolean; children: ReactNode }) {
  return (
    <li className="flex items-center gap-2">
      {ok ? <CheckIcon className="size-4 text-green-700 dark:text-green-400" aria-hidden /> : <span aria-hidden className="size-4 text-center">–</span>}
      <span className={ok ? "" : "text-muted-foreground"}>{children}</span>
      <span className="sr-only">{ok ? " (zrobione)" : " (jeszcze nie)"}</span>
    </li>
  );
}

/** The start guide after sign-up: connect the assistant (live status), the first conversation, done → the tenders.
 * `onClose(finished)` closes it for good in this browser (skipped or finished); the „Połącz asystenta AI” tab reopens it. */
export function Wizard({ state, onClose }: { state: PanelState; onClose: (finished: boolean) => void }) {
  const hasProfile = state.profile !== null;
  const [step, setStep] = useState<WizardStep>(() => firstStep({ connected: state.connected, hasProfile }));
  const done = [state.connected, hasProfile, state.connected && hasProfile];
  return (
    <Card className="mx-auto w-full max-w-3xl">
      <CardHeader className="gap-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="grid gap-1">
            <CardTitle className="text-xl">Witaj w przetargach</CardTitle>
            <CardDescription>Trzy kroki i Twój asystent zacznie wybierać przetargi dla Twojej firmy.</CardDescription>
          </div>
          <Button variant="ghost" size="sm" onClick={() => onClose(false)}>
            Pomiń przewodnik
          </Button>
        </div>
        <Stepper step={step} done={done} />
      </CardHeader>
      <CardContent className="grid gap-6">
        <h2 className="text-lg font-semibold">
          Krok {step + 1} z 3: {STEPS[step]}
        </h2>
        {step === 0 && (
          <>
            <AccountModel email={state.account.email} />
            <ConnectSteps state={state} />
          </>
        )}
        {step === 1 && (
          <div className="grid gap-4 text-sm">
            <p>
              Otwórz nowy czat i włącz w nim konektor <code>przetargi</code>: w Claude przyciskiem <b>+</b> pod polem wiadomości, w ChatGPT
              wpisz <code>@przetargi</code> i wybierz go z listy. Potem wyślij:
            </p>
            <CopyRow text={FIRST_PROMPT} label="Kopiuj wiadomość" />
            <p className="text-muted-foreground">
              Asystent zada dwa pytania o Twoją firmę (czym się zajmujesz, czego nie chcesz), zapisze profil i od razu pokaże
              pierwsze przetargi z analizą AI. Profil uzupełnisz później, oceniając przetargi.
            </p>
            {hasProfile ? (
              <Alert className="border-green-600/40 text-green-800 dark:text-green-300">
                <CheckIcon />
                <AlertTitle>Profil zapisany</AlertTitle>
                <AlertDescription>Asystent zna już Twoją firmę. Przejdź dalej.</AlertDescription>
              </Alert>
            ) : (
              <output className="flex items-center gap-2 text-muted-foreground">
                <LoaderCircleIcon className="size-4 animate-spin" aria-hidden />
                Po rozmowie wróć tutaj: profil pojawi się sam.
              </output>
            )}
          </div>
        )}
        {step === 2 && (
          <div className="grid gap-4 text-sm">
            <ul className="grid gap-2">
              <Check ok={state.connected}>Asystent połączony z kontem {state.account.email}</Check>
              <Check ok={hasProfile}>Profil Twojej firmy zapisany</Check>
            </ul>
            <p>
              Co dzień rano lista przetargów na dziś czeka w panelu i u asystenta („Pokaż mi rekomendacje przetargów”). Oceniaj
              przetargi: „pasuje” albo „nie pasuje, bo…”, a lista będzie coraz trafniejsza.
            </p>
            {!(state.connected && hasProfile) && (
              <p className="text-muted-foreground">
                Brakujący krok możesz zrobić później: przewodnik otworzysz ponownie w zakładce „Połącz asystenta AI”.
              </p>
            )}
          </div>
        )}
      </CardContent>
      <CardFooter className="flex justify-between gap-2">
        {step > 0 ? (
          <Button variant="outline" onClick={() => setStep((step - 1) as WizardStep)}>
            <ArrowLeftIcon data-icon="inline-start" />
            Wstecz
          </Button>
        ) : (
          <span />
        )}
        {step < 2 ? (
          <Button onClick={() => setStep((step + 1) as WizardStep)}>
            Dalej
            <ArrowRightIcon data-icon="inline-end" />
          </Button>
        ) : (
          <div className="flex flex-wrap justify-end gap-2">
            {NEW_CHAT.map(([name, url]) => (
              <a key={name} className={buttonVariants({ variant: "outline" })} href={url} target="_blank" rel="noopener noreferrer">
                Otwórz {name}
                <ExternalLinkIcon data-icon="inline-end" />
                <span className="sr-only"> (nowa karta)</span>
              </a>
            ))}
            <Button onClick={() => onClose(true)}>
              Zobacz przetargi
              <ArrowRightIcon data-icon="inline-end" />
            </Button>
          </div>
        )}
      </CardFooter>
    </Card>
  );
}
