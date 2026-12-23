import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CheckIcon, CopyIcon, InfoIcon, LoaderCircleIcon, UnplugIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { postRevoke, type Client, type PanelCommon } from "@/lib/api.ts";
import { when } from "@/lib/format.ts";
import { allowedHere, loses } from "@/lib/consent.ts";
import { lastUsed } from "@/lib/last-used.ts";
import { useSite } from "@/lib/site.ts";

/** How long the connect step waits for the first call before it lists the usual reasons (review 2026-12-18). */
export const NO_CONNECTION_HINT_MS = 2 * 60 * 1000;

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
    <>
      <Button variant="outline" size="sm" onClick={copy}>
        {done ? <CheckIcon data-icon="inline-start" /> : <CopyIcon data-icon="inline-start" />}
        {done ? "Skopiowano" : label}
      </Button>
      {/* its own live region: only the confirmation is announced, not every label of the button */}
      <output className="sr-only">{done ? "Skopiowano do schowka." : ""}</output>
    </>
  );
}

export function CopyRow({ text, label }: { text: string; label?: string }) {
  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
      <code className="min-w-0 flex-1 rounded-md border bg-muted px-3 py-2 font-mono text-sm wrap-anywhere select-all">{text}</code>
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

/** The account model, said once and plainly: one account is one company, any number of assistants see the same. */
export function AccountModel({ email }: { email: string | null }) {
  const site = useSite();
  return (
    <Alert role="note">
      <InfoIcon />
      <AlertTitle>Jedno konto = jedna firma</AlertTitle>
      <AlertDescription>
        <p>
          {site.connect.holds} Możesz połączyć z nim kilka asystentów (np. Claude i ChatGPT): każdy widzi to samo.
        </p>
        <p>
          Przy łączeniu zaloguj się tym samym {site.account}, na którym jesteś teraz:{" "}
          <b className="text-foreground">{email ?? "to konto"}</b>. {site.connect.another}
        </p>
        <p>
          Konto u asystenta może być na inny adres e-mail: to bez znaczenia. Asystent łączy się z kontem {site.brand}, którym
          zalogujesz się w oknie otwartym po kliknięciu <b>Połącz</b>.
        </p>
      </AlertDescription>
    </Alert>
  );
}

/** Where to click: copy the address, add the custom connector, sign in with this account and allow access. */
export function ConnectSteps({ state }: { state: PanelCommon }) {
  const site = useSite();
  const email = <b className="text-foreground">{state.account.email ?? "to samo konto"}</b>;
  return (
    <ol className="grid">
      <Step n={1} done={state.connected} title="Skopiuj adres do wklejenia u asystenta">
        <CopyRow text={state.mcp_url} label="Kopiuj adres" />
      </Step>
      <Step n={2} done={state.connected} title="Dodaj konektor u asystenta">
        <Tabs defaultValue="claude">
          <TabsList aria-label="Twój asystent">
            <TabsTrigger value="claude">Claude</TabsTrigger>
            <TabsTrigger value="chatgpt">ChatGPT</TabsTrigger>
          </TabsList>
          <TabsContent value="claude" className="grid gap-2 pt-2">
            <p>
              W claude.ai albo w aplikacji Claude na komputer otwórz <b>Ustawienia</b> → <b>Konektory</b> →{" "}
              <b>Dodaj własny konektor</b> (Settings → Connectors → Add custom connector). Nazwa: <code>{site.brand}</code>,
              adres: wklej skopiowany. Wystarczy darmowe konto; mieści jeden własny konektor.
            </p>
            <p>
              Na planie Team lub Enterprise: poproś administratora o dodanie konektora {site.brand} z tym adresem, potem kliknij{" "}
              <b>Połącz</b>.
            </p>
          </TabsContent>
          <TabsContent value="chatgpt" className="grid gap-2 pt-2">
            <p>
              W przeglądarce, na chatgpt.com, otwórz <b>Plugins</b> → <b>Add</b> → <b>Add custom MCP server</b>. Name:{" "}
              <code>{site.brand}</code>, Server URL: wklej skopiowany adres, Authentication: <b>OAuth</b>. Zaznacz „I understand and
              want to continue” i kliknij <b>Create as a plugin</b>.
            </p>
            <p>Sprawdziliśmy płatny plan Plus, darmowego jeszcze nie. Na planie firmowym serwer dodaje zwykle administrator.</p>
          </TabsContent>
        </Tabs>
      </Step>
      <Step n={3} done={state.connected} title={`Zaloguj się ${site.account} i zezwól na dostęp`}>
        {/* an account made with Google has no password: the e-mail fields of the sign-in page are not its way in */}
        {state.account.google.linked ? (
          <p>
            Kliknij przy konektorze <b>Połącz</b> (w ChatGPT: Connect {site.brand}). Otworzy się logowanie {site.signInTo}: kliknij{" "}
            <b>Kontynuuj z Google</b> i wybierz {email}, potem kliknij <b>Zezwól</b>. Adres konta u asystenta nie
            ma znaczenia.
          </p>
        ) : (
          <p>
            Kliknij przy konektorze <b>Połącz</b> (w ChatGPT: Connect {site.brand}). Otworzy się logowanie {site.signInTo}: zaloguj się kontem{" "}
            {email}, potem kliknij <b>Zezwól</b>. Adres konta u asystenta nie ma znaczenia.
          </p>
        )}
      </Step>
      <Step n={4} done={state.connected} title="Czy asystent jest połączony">
        <Status state={state} />
      </Step>
    </ol>
  );
}

/** The usual reasons a connection does not show up, after NO_CONNECTION_HINT_MS of waiting. */
function NoConnectionHint({ email }: { email: string | null }) {
  const site = useSite();
  return (
    <Alert role="note">
      <InfoIcon />
      <AlertTitle>Nadal nic? Najczęstsze powody:</AlertTitle>
      <AlertDescription>
        <ol className="list-decimal pl-5">
          <li>
            przy łączeniu zalogowano się innym {site.account} niż <b className="text-foreground">{email ?? "to konto"}</b>: u asystenta usuń
            konektor i dodaj go ponownie;
          </li>
          <li>
            konektor nie jest włączony w czacie: w Claude przycisk <b>+</b> pod polem wiadomości, w ChatGPT wpisz{" "}
            <code>@{site.brand}</code>.
          </li>
        </ol>
      </AlertDescription>
    </Alert>
  );
}

/** The live status: waiting for the first call of this account's assistant (after a while, the usual reasons), then
 * which app was used and when. Screen readers hear only its changes (one live region that stays mounted), not the
 * polling. */
export function Status({ state }: { state: PanelCommon }) {
  const site = useSite();
  const allowed = allowedHere(state.clients);
  const called = state.clients.filter((c) => c.last_call);
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (state.connected) return;
    const t = window.setTimeout(() => setLate(true), NO_CONNECTION_HINT_MS);
    return () => window.clearTimeout(t);
  }, [state.connected]);
  const announce = state.connected
    ? `Asystent jest połączony z kontem ${state.account.email ?? ""}.`
    : late
      ? "Nadal brak połączenia. Poniżej najczęstsze powody."
      : "";
  return (
    <div className="grid gap-3">
      <output className="sr-only">{announce}</output>
      {state.connected ? (
        <Alert className="border-green-600/40 text-green-800 dark:text-green-300">
          <CheckIcon />
          <AlertTitle>Połączono z kontem {state.account.email}</AlertTitle>
          <AlertDescription>
            {called.length > 0
              ? called.map((c) => (
                  <span key={c.client_id} className="block">
                    <span className="font-medium text-foreground">{c.name ?? "Aplikacja bez nazwy"}</span>: Ostatnio użyty{" "}
                    {lastUsed(c.last_call?.at)}
                  </span>
                ))
              : `Twój asystent już korzysta z ${site.using}.`}
          </AlertDescription>
        </Alert>
      ) : (
        <>
          <p className="flex items-center gap-2">
            <LoaderCircleIcon className="size-4 animate-spin" aria-hidden />
            Czekam, aż Twój asystent pierwszy raz użyje {site.using}… Sprawdzam co chwilę.
          </p>
          {allowed.length > 0 && (
            <p>
              Zgoda jest już udzielona ({allowed.map((c) => c.name ?? c.client_id).join(", ")}); wyślij teraz
              wiadomość w czacie z włączonym konektorem <code>{site.brand}</code>.
            </p>
          )}
          {late && <NoConnectionHint email={state.account.email} />}
        </>
      )}
    </div>
  );
}

/** One connected app with „Odłącz”: a second click confirms; the auth service drops its consent and tokens. */
function ConnectedApp({ client, otherPanel }: { client: Client; otherPanel: string | null }) {
  const site = useSite();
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
          zgoda: {when(client.consented_at)} · Ostatnio użyty: {lastUsed(client.last_call?.at)}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {confirm && <span className="text-sm text-muted-foreground">{loses(site.connect, otherPanel)}</span>}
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
function ConnectedApps({ clients, otherPanel }: { clients: Client[]; otherPanel: string | null }) {
  const site = useSite();
  return (
    <Card>
      <CardHeader>
        <CardTitle>Połączone aplikacje</CardTitle>
        <CardDescription>
          Asystenci, którym dałeś dostęp do tego konta. Odłączona aplikacja traci dostęp w ciągu 15 minut. Żeby
          połączyć ją znowu, kliknij u asystenta <b>Połącz</b> (Connect) przy konektorze {site.brand}.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {clients.length ? (
          <ul>
            {clients.map((c) => (
              <ConnectedApp key={c.client_id} client={c} otherPanel={otherPanel} />
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">Żadna aplikacja nie jest jeszcze połączona.</p>
        )}
      </CardContent>
    </Card>
  );
}

/** „Połącz asystenta AI”: the account model, where to click with the live status, the connected apps, the first prompts. */
export function Connect({ state, onOpenGuide }: { state: PanelCommon; onOpenGuide?: () => void }) {
  const { connect } = useSite();
  return (
    <div className="grid gap-6">
      <Card>
        <CardHeader>
          <CardTitle>Połącz asystenta AI z tym kontem</CardTitle>
          <CardDescription>
            {connect.intro}
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-6">
          <AccountModel email={state.account.email} />
          {connect.both && state.other_panel && (
            <Alert role="note">
              <InfoIcon />
              <AlertTitle>{connect.both.title}</AlertTitle>
              <AlertDescription>{connect.both.text}</AlertDescription>
            </Alert>
          )}
          <ConnectSteps state={state} />
          {onOpenGuide && (
            <div>
              <Button variant="outline" size="sm" onClick={onOpenGuide}>
                Otwórz przewodnik startowy
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
      <ConnectedApps clients={state.clients} otherPanel={state.other_panel} />
      <Card>
        <CardHeader>
          <CardTitle>Pierwsza rozmowa</CardTitle>
          <CardDescription>{connect.promptsHint}</CardDescription>
        </CardHeader>
        <CardContent>
          <ol className="grid gap-4">
            {connect.prompts.map(([prompt, what]) => (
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
