import { CheckIcon, CopyIcon, LoaderCircleIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { PanelState } from "@/lib/api.ts";
import { when } from "@/lib/format.ts";

// the first conversation (the landing page's prompts): what to paste into Claude once connected
const PROMPTS: [string, string][] = [
  ["Skonfiguruj mój profil przetargów", "Claude zada trzy pytania o firmę i zapisze profil."],
  ["Pokaż mi rekomendacje przetargów na ten tydzień", "Claude pobierze listę na dziś i przeanalizuje każdy przetarg; wynik zobaczysz też w zakładce Przetargi."],
  ["Znajdź otwarte przetargi na [czego szukasz] w [województwo]", "Claude przeszuka otwarte ogłoszenia z BZP."],
  ["Ten przetarg mi nie pasuje, bo [powód]", "Claude zapisze Twoją opinię; podobne przetargi nie wrócą."],
  ["Jak wygląda rynek w mojej branży?", "Rynek w Twojej branży z ostatnich 24 miesięcy: liczba ofert, ceny, zwycięzcy."],
];

function CopyButton({ text, label = "Kopiuj" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  const copy = () =>
    navigator.clipboard.writeText(text).then(
      () => {
        setDone(true);
        window.setTimeout(() => setDone(false), 2000);
      },
      () => toast.error("Nie udało się skopiować. Zaznacz tekst i skopiuj go ręcznie."),
    );
  return (
    <Button variant="outline" size="sm" onClick={copy} aria-live="polite">
      {done ? <CheckIcon data-icon="inline-start" /> : <CopyIcon data-icon="inline-start" />}
      {done ? "Skopiowano" : label}
    </Button>
  );
}

function CopyRow({ text, label }: { text: string; label?: string }) {
  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
      <code className="min-w-0 flex-1 rounded-md border bg-muted px-3 py-2 font-mono text-sm break-all select-all">{text}</code>
      <CopyButton text={text} label={label} />
    </div>
  );
}

function Step({ n, done, title, children }: { n: number; done: boolean; title: string; children: ReactNode }) {
  return (
    <li className="group relative flex gap-4 pb-8 last:pb-0">
      {/* the line to the next step */}
      <span aria-hidden className="absolute top-9 bottom-1 left-4 w-px bg-border group-last:hidden" />
      <span
        aria-hidden
        className={
          "z-10 flex size-8 shrink-0 items-center justify-center rounded-full border text-sm font-semibold " +
          (done ? "border-primary bg-primary text-primary-foreground" : "bg-background")
        }
      >
        {done ? <CheckIcon className="size-4" /> : n}
      </span>
      <div className="grid min-w-0 flex-1 gap-2 pt-1">
        <h3 className="font-medium">
          <span className="sr-only">Krok {n}{done ? " (zrobione)" : ""}: </span>
          {title}
        </h3>
        <div className="grid gap-2 text-sm text-muted-foreground">{children}</div>
      </div>
    </li>
  );
}

/** „Połącz Claude”: copy the address, add the connector, sign in with this account, then the live status. */
export function Connect({ state }: { state: PanelState }) {
  const email = state.account.email ?? "tym samym kontem";
  return (
    <div className="grid gap-6">
      <Card>
        <CardHeader>
          <CardTitle>Połącz Claude z tym kontem</CardTitle>
          <CardDescription>
            Claude łączy się z przetargami przez konektor (MCP): czyta przetargi, zadaje Ci kilka pytań na start o firmę
            i analizuje przetargi na Twoim koncie. Ten panel pokazuje wyniki.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ol className="grid">
            <Step n={1} done={state.connected} title="Skopiuj adres serwera">
              <CopyRow text={state.mcp_url} label="Kopiuj adres" />
            </Step>
            <Step n={2} done={state.connected} title="Dodaj konektor w Claude">
              <p>
                W claude.ai albo aplikacji Claude otwórz <b>Ustawienia</b> → <b>Konektory</b> → <b>Dodaj własny konektor</b>{" "}
                (Settings → Connectors → Add custom connector). Nazwa: <code>przetargi</code>, adres: wklej skopiowany.
              </p>
              <p>Na planie Team lub Enterprise konektor dodaje właściciel organizacji, w ustawieniach organizacji.</p>
            </Step>
            <Step n={3} done={state.connected} title="Zaloguj się tym kontem i zgódź się na dostęp">
              <p>
                Kliknij <b>Połącz</b> (Connect). Na stronie logowania użyj konta <b className="text-foreground">{email}</b>,
                potem zgódź się na dostęp Claude. Inne konto połączy Claude z innym profilem.
              </p>
              <p>
                W nowym czacie włącz konektor <code>przetargi</code> (przycisk <b>+</b> albo menu narzędzi pod polem
                wiadomości) i wyślij pierwszą wiadomość, np. „Skonfiguruj mój profil przetargów”.
              </p>
            </Step>
            <Step n={4} done={state.connected} title="Status połączenia">
              <Status state={state} />
            </Step>
          </ol>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Pierwsza rozmowa</CardTitle>
          <CardDescription>Wklej do Claude po kolei; słowa w nawiasach zastąp swoimi.</CardDescription>
        </CardHeader>
        <CardContent>
          <ol className="grid gap-4">
            {PROMPTS.map(([prompt, what]) => (
              <li key={prompt} className="grid gap-1">
                <CopyRow text={prompt} />
                <p className="text-sm text-muted-foreground">{what}</p>
              </li>
            ))}
          </ol>
        </CardContent>
      </Card>
    </div>
  );
}

function Status({ state }: { state: PanelState }) {
  const agents = state.clients;
  if (!state.connected) {
    return (
      <div className="grid gap-3">
        <p className="flex items-center gap-2" role="status">
          <LoaderCircleIcon className="size-4 animate-spin" aria-hidden />
          Czekam na pierwsze wywołanie Twojego Claude… Sprawdzam co chwilę.
        </p>
        {agents.length > 0 && (
          <p>
            Zgoda jest już udzielona ({agents.map((c) => c.name ?? c.client_id).join(", ")}); wyślij teraz wiadomość w czacie
            z włączonym konektorem.
          </p>
        )}
      </div>
    );
  }
  return (
    <Alert>
      <CheckIcon />
      <AlertTitle>Połączono z kontem {state.account.email}</AlertTitle>
      <AlertDescription>
        <ul className="grid gap-2">
          {agents.map((c) => (
            <li key={c.client_id} className="grid gap-0.5">
              <span className="flex flex-wrap items-center gap-2 font-medium text-foreground">
                {c.name ?? "Klient bez nazwy"}
                <Badge variant="secondary">połączony</Badge>
              </span>
              <span>
                zgoda: {when(c.consented_at)} · ostatnie wywołanie:{" "}
                {c.last_call ? `${c.last_call.tool}, ${when(c.last_call.at)}` : "jeszcze żadnego"}
              </span>
            </li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  );
}
