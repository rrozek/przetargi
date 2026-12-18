import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CheckIcon, CopyIcon, InfoIcon, LoaderCircleIcon, UnplugIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { postRevoke, type Client, type PanelState } from "@/lib/api.ts";
import { when } from "@/lib/format.ts";

/** The first message to send once Claude is connected (the start guide's step 2 and the invite e-mail's). */
export const FIRST_PROMPT = "Skonfiguruj mój profil przetargów";

// the first conversation (the landing page's prompts): what to paste into Claude once connected
const PROMPTS: [string, string][] = [
  [FIRST_PROMPT, "Claude zada dwa pytania o Twoją firmę, zapisze profil i od razu pokaże pierwsze przetargi."],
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

export function CopyRow({ text, label }: { text: string; label?: string }) {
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

/** The account model, said once and plainly: one account is one company, any number of Claude apps see the same. */
export function AccountModel({ email }: { email: string | null }) {
  return (
    <Alert role="note">
      <InfoIcon />
      <AlertTitle>Jedno konto = jedna firma</AlertTitle>
      <AlertDescription>
        <p>
          Jeden profil, jedna lista przetargów, dane Twojej firmy. Możesz połączyć z nim dowolnie wiele aplikacji Claude
          (claude.ai, aplikacja na komputer, Claude Code): wszystkie widzą to samo.
        </p>
        <p>
          Przy łączeniu zaloguj się tym samym kontem, na którym jesteś teraz:{" "}
          <b className="text-foreground">{email ?? "to konto"}</b>. Inne konto to osobny profil i osobna lista.
        </p>
      </AlertDescription>
    </Alert>
  );
}

/** Where to click: copy the address, add the custom connector, sign in with this account and allow access. */
export function ConnectSteps({ state }: { state: PanelState }) {
  const email = state.account.email ?? "tym samym kontem";
  return (
    <ol className="grid">
      <Step n={1} done={state.connected} title="Skopiuj adres serwera">
        <CopyRow text={state.mcp_url} label="Kopiuj adres" />
      </Step>
      <Step n={2} done={state.connected} title="Dodaj konektor w Claude">
        <p>
          W claude.ai albo w aplikacji Claude na komputer otwórz <b>Ustawienia</b> → <b>Konektory</b> →{" "}
          <b>Dodaj własny konektor</b> (Settings → Connectors → Add custom connector). Nazwa: <code>przetargi</code>,
          adres: wklej skopiowany. W Claude Code: <code>claude mcp add --transport http przetargi {state.mcp_url}</code>.
        </p>
        <p>Na planie Team lub Enterprise konektor dodaje właściciel organizacji, w ustawieniach organizacji.</p>
      </Step>
      <Step n={3} done={state.connected} title="Zaloguj się tym kontem i zezwól na dostęp">
        <p>
          Kliknij przy konektorze <b>Połącz</b> (Connect). Na stronie logowania użyj konta{" "}
          <b className="text-foreground">{email}</b>, potem kliknij <b>Zezwól</b>.
        </p>
      </Step>
      <Step n={4} done={state.connected} title="Status połączenia">
        <Status state={state} />
      </Step>
    </ol>
  );
}

/** The live status: waiting for the first call of this account's Claude, then which app called and when. */
export function Status({ state }: { state: PanelState }) {
  const called = state.clients.filter((c) => c.last_call);
  if (!state.connected) {
    return (
      <div className="grid gap-3">
        <output className="flex items-center gap-2">
          <LoaderCircleIcon className="size-4 animate-spin" aria-hidden />
          Czekam na pierwsze wywołanie Twojego Claude… Sprawdzam co chwilę.
        </output>
        {state.clients.length > 0 && (
          <p>
            Zgoda jest już udzielona ({state.clients.map((c) => c.name ?? c.client_id).join(", ")}); wyślij teraz wiadomość
            w czacie z włączonym konektorem <code>przetargi</code>.
          </p>
        )}
      </div>
    );
  }
  return (
    <Alert className="border-green-600/40 text-green-800 dark:text-green-300">
      <CheckIcon />
      <AlertTitle>Połączono z kontem {state.account.email}</AlertTitle>
      <AlertDescription>
        {called.length > 0
          ? called.map((c) => (
              <span key={c.client_id} className="block">
                <span className="font-medium text-foreground">{c.name ?? "Aplikacja bez nazwy"}</span>: ostatnie wywołanie{" "}
                {c.last_call ? `${c.last_call.tool}, ${when(c.last_call.at)}` : "—"}
              </span>
            ))
          : "Twój Claude już korzysta z przetargów."}
      </AlertDescription>
    </Alert>
  );
}

/** One connected app with „Odłącz”: a second click confirms; the auth service drops its consent and tokens. */
function ConnectedApp({ client }: { client: Client }) {
  const queryClient = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const revoke = useMutation({
    mutationFn: () => postRevoke({ client_id: client.client_id }),
    onSuccess: (r) => {
      toast.success(r.text);
      void queryClient.invalidateQueries({ queryKey: ["state"] });
      void queryClient.invalidateQueries({ queryKey: ["connection"] });
    },
    onError: (e) => toast.error("Nie odłączono aplikacji.", { description: e.message }),
    onSettled: () => setConfirm(false),
  });
  const name = client.name ?? "Aplikacja bez nazwy";
  return (
    <li className="flex flex-col gap-2 border-t py-3 first:border-t-0 sm:flex-row sm:items-center sm:justify-between">
      <div className="grid gap-0.5 text-sm">
        <span className="flex flex-wrap items-center gap-2 font-medium">
          {name}
          <Badge variant="secondary">{client.last_call ? "połączona" : "zgoda udzielona"}</Badge>
        </span>
        <span className="text-muted-foreground">
          zgoda: {when(client.consented_at)} · ostatnie wywołanie:{" "}
          {client.last_call ? `${client.last_call.tool}, ${when(client.last_call.at)}` : "jeszcze żadnego"}
        </span>
      </div>
      <div className="flex gap-2">
        {confirm && (
          <Button variant="ghost" size="sm" onClick={() => setConfirm(false)} disabled={revoke.isPending}>
            Anuluj
          </Button>
        )}
        <Button
          variant={confirm ? "destructive" : "outline"}
          size="sm"
          disabled={revoke.isPending}
          aria-label={confirm ? `Potwierdź odłączenie: ${name}` : `Odłącz: ${name}`}
          onClick={() => (confirm ? revoke.mutate() : setConfirm(true))}
        >
          <UnplugIcon data-icon="inline-start" />
          {confirm ? "Na pewno odłączyć?" : "Odłącz"}
        </Button>
      </div>
    </li>
  );
}

/** The apps this account authorised, each with „Odłącz”. */
function ConnectedApps({ clients }: { clients: Client[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Połączone aplikacje</CardTitle>
        <CardDescription>
          Aplikacje Claude, którym dałeś dostęp do tego konta. Odłączona aplikacja traci dostęp najpóźniej po 15
          minutach; połączysz ją ponownie, dodając konektor jeszcze raz.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {clients.length ? (
          <ul>
            {clients.map((c) => (
              <ConnectedApp key={c.client_id} client={c} />
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">Żadna aplikacja nie jest jeszcze połączona.</p>
        )}
      </CardContent>
    </Card>
  );
}

/** „Połącz Claude”: the account model, where to click with the live status, the connected apps, the first prompts. */
export function Connect({ state, onOpenGuide }: { state: PanelState; onOpenGuide: () => void }) {
  return (
    <div className="grid gap-6">
      <Card>
        <CardHeader>
          <CardTitle>Połącz Claude z tym kontem</CardTitle>
          <CardDescription>
            Claude łączy się z przetargami przez konektor (MCP): czyta przetargi, pyta Cię na start o firmę i robi analizę
            AI przetargów na Twoim koncie. Ten panel pokazuje wyniki.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-6">
          <AccountModel email={state.account.email} />
          <ConnectSteps state={state} />
          <div>
            <Button variant="outline" size="sm" onClick={onOpenGuide}>
              Otwórz przewodnik startowy
            </Button>
          </div>
        </CardContent>
      </Card>
      <ConnectedApps clients={state.clients} />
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
