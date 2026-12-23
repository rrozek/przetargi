import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ChevronDownIcon, ExternalLinkIcon, InfoIcon, LoaderCircleIcon, MessageCircleQuestionIcon, SearchIcon, XIcon } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { postCalls, type CallsBody, type GrantCall, type PanelCalls } from "@/lib/api.ts";
import { PROVINCE, safeUrl } from "@/lib/format.ts";
import { COMPANY, DEBOUNCE_MS, KIND, amountOf, askAbout, retryBusy, count, deadlineWords, longDay } from "@/lib/grants.ts";
import { cn } from "@/lib/utils.ts";

const STEP = 10; // calls shown at first and added by „Pokaż kolejne”
const SELECT = "h-9 w-full rounded-md border border-input bg-card px-2.5 text-sm outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50";
// words that find several calls whichever sources are on (2026-12-21, without BGK: 24, 7, 66, 64, 34); „eksport” found 2
const EXAMPLES = ["maszyny", "cyfryzacja", "badania", "szkolenia", "targi"];
const calls = (n: number) => count(n, "nabór", "nabory", "naborów");

/** „Nabory”: the calls a company may apply to, by the same rule as the assistant's find_grants, with what is left out and why. */
export function Calls({ filters, onFilters, connected, lends }: { filters: CallsBody; onFilters: (f: CallsBody) => void; connected: boolean; lends: boolean }) {
  // the server answers a few requests of one person at a time (429): quick changes of the filters are asked once, after a pause
  const [asked, setAsked] = useState(filters);
  useEffect(() => {
    const t = window.setTimeout(() => setAsked(filters), DEBOUNCE_MS);
    return () => window.clearTimeout(t);
  }, [filters]);
  const found = useQuery({
    queryKey: ["calls", asked],
    queryFn: () => postCalls(asked),
    retry: retryBusy,
    retryDelay: 1500,
    placeholderData: keepPreviousData, // the list stays while a filter loads
    staleTime: 10 * 60_000, // the sources are read once a day
    refetchOnWindowFocus: false,
  });
  return (
    <div className="grid gap-5">
      <div className="grid gap-1.5">
        <h1 className="text-xl font-semibold tracking-tight">Nabory dla firm</h1>
        <p className="max-w-prose text-sm text-muted-foreground">
          Nabór to ogłoszenie, w którym instytucja przyjmuje wnioski o pieniądze. Tu są te, do których firma może się zgłosić, albo źródło nie mówi
          tego jasno.{" "}
          {!connected && (
            <>
              Gdy coś Cię zainteresuje,{" "}
              <Link to="/connect" className="text-foreground underline underline-offset-4">
                połącz asystenta AI
              </Link>
              : sprawdzi warunki i pomoże przygotować wniosek.
            </>
          )}
        </p>
      </div>
      <Filters filters={filters} onFilters={onFilters} lends={lends} />
      {found.isError ? (
        <Alert variant="destructive">
          <AlertTitle>Nie udało się wczytać naborów</AlertTitle>
          <AlertDescription>
            <p>{found.error.message}</p>
            <Button variant="outline" size="sm" className="mt-2" onClick={() => void found.refetch()}>
              Spróbuj ponownie
            </Button>
          </AlertDescription>
        </Alert>
      ) : found.data ? (
        // a new filter starts the list from its beginning again
        <Found key={JSON.stringify(asked)} found={found.data} loading={found.isPlaceholderData || asked !== filters} filtered={Object.keys(filters).length > 0} connected={connected}
          onClear={() => onFilters({})} />
      ) : (
        <div className="grid gap-3" aria-busy>
          <Skeleton className="h-36 w-full" />
          <Skeleton className="h-36 w-full" />
          <Skeleton className="h-36 w-full" />
        </div>
      )}
    </div>
  );
}

function Filters({ filters, onFilters, lends }: { filters: CallsBody; onFilters: (f: CallsBody) => void; lends: boolean }) {
  const [words, setWords] = useState(filters.query ?? "");
  const [applied, setApplied] = useState(filters.query);
  if (applied !== filters.query) {
    setApplied(filters.query); // cleared from outside („Wyczyść filtry”)
    setWords(filters.query ?? "");
  }
  const set = (change: CallsBody) => onFilters(Object.fromEntries(Object.entries({ ...filters, ...change }).filter(([, v]) => v)) as CallsBody);
  const search = (e: FormEvent) => {
    e.preventDefault();
    set({ query: words.trim() });
  };
  return (
    <div className={cn("grid items-start gap-3 sm:grid-cols-2", lends ? "lg:grid-cols-[2fr_1fr_1fr]" : "lg:grid-cols-[2fr_1fr]")}>
      <search className="grid gap-2 sm:max-lg:col-span-2">
      <form onSubmit={search} className="grid gap-1.5">
        <Label htmlFor="calls-words">Na co szukasz pieniędzy</Label>
        <div className="flex gap-2">
          <Input id="calls-words" className="h-9 bg-card" placeholder="np. maszyny, szkolenia, targi" maxLength={200} value={words} onChange={(e) => setWords(e.target.value)} />
          <Button type="submit" className="h-9">
            <SearchIcon data-icon="inline-start" />
            Szukaj
          </Button>
        </div>
      </form>
      <fieldset aria-label="Przykładowe wyszukiwania" className="flex flex-wrap items-center gap-1.5 text-sm">
        <span className="text-muted-foreground">Przykłady:</span>
        {EXAMPLES.map((word) => (
          <Button key={word} variant="outline" size="sm" aria-pressed={filters.query === word} className="font-normal aria-pressed:bg-accent"
            onClick={() => set({ query: word })}>
            {word}
          </Button>
        ))}
      </fieldset>
      </search>
      <div className="grid gap-1.5">
        <Label htmlFor="calls-region">Województwo</Label>
        <select id="calls-region" className={SELECT} value={filters.region ?? ""} onChange={(e) => set({ region: e.target.value })}>
          <option value="">wszystkie</option>
          {Object.entries(PROVINCE).map(([code, name]) => (
            <option key={code} value={code}>
              {name}
            </option>
          ))}
        </select>
      </div>
      {lends && (
        <div className="grid gap-1.5">
          <Label htmlFor="calls-kind">Rodzaj</Label>
          <select id="calls-kind" className={SELECT} value={filters.kind ?? ""} onChange={(e) => set({ kind: (e.target.value || undefined) as CallsBody["kind"] })}>
            <option value="">dotacje i pożyczki</option>
            <option value="dotacje">tylko dotacje</option>
            <option value="pozyczki">tylko pożyczki i gwarancje</option>
          </select>
        </div>
      )}
    </div>
  );
}

function Found(p: { found: PanelCalls; loading: boolean; filtered: boolean; connected: boolean; onClear: () => void }) {
  const [shown, setShown] = useState(STEP);
  const { found } = p;
  const planned = found.calls.filter((k) => k.planned).length;
  const unsure = found.calls.filter((k) => k.company === "check").length;
  const out = found.left_out.reduce((n, x) => n + x.count, 0);
  const sources = [...new Map(found.calls.map((k) => [k.source, k.licence]))];
  return (
    <div className={cn("grid gap-4 transition-opacity", p.loading && "opacity-60")} aria-busy={p.loading}>
      {found.stale.length > 0 && (
        <Alert role="note" className="border-warn/40 text-warn">
          <InfoIcon />
          <AlertTitle>Część listy może być nieaktualna</AlertTitle>
          <AlertDescription>
            {found.stale.map((s) => `${s.source}: ${s.listed_on ? `ostatni raz sprawdzone ${longDay(s.listed_on)}` : "jeszcze nie pobrane"}`).join("; ")}.
          </AlertDescription>
        </Alert>
      )}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
        <output className="flex items-center gap-2 font-medium">
          {p.loading && <LoaderCircleIcon className="size-4 animate-spin" aria-hidden />}
          {found.calls.length ? calls(found.calls.length) : "Brak naborów dla tych filtrów"}
        </output>
        {found.calls.length > 0 && (planned > 0 || unsure > 0) && (
          <p className="text-muted-foreground">
            {[unsure > 0 && `${unsure} do sprawdzenia, czy firma może się zgłosić`, planned > 0 && `${planned} dopiero planowanych`].filter(Boolean).join(", ")}
          </p>
        )}
        {p.filtered && (
          <Button variant="ghost" size="sm" onClick={p.onClear}>
            <XIcon data-icon="inline-start" />
            Wyczyść filtry
          </Button>
        )}
      </div>
      {found.calls.length > 0 && (
        <ul className="grid gap-3">
          {found.calls.slice(0, shown).map((k) => (
            <CallRow key={k.id} call={k} connected={p.connected} />
          ))}
        </ul>
      )}
      {!found.calls.length && p.filtered && (
        <p className="max-w-prose text-sm text-muted-foreground">Spróbuj jednego, ogólniejszego słowa albo wszystkich województw.</p>
      )}
      {found.calls.length > shown && (
        <div>
          <Button variant="outline" onClick={() => setShown(shown + STEP)}>
            Pokaż kolejne ({shown} z {found.calls.length})
          </Button>
        </div>
      )}
      {sources.length > 0 && (
        <p className="max-w-prose text-xs text-muted-foreground">
          Źródła: {sources.map(([source, licence]) => (licence ? `${source} (${licence})` : source)).join("; ")}.
        </p>
      )}
      {out > 0 && (
        <Collapsible className="border-t pt-3 text-sm">
          <CollapsibleTrigger className="group flex items-center gap-1.5 text-left text-muted-foreground hover:text-foreground">
            <ChevronDownIcon className="size-4 shrink-0 transition-transform group-data-[panel-open]:rotate-180" aria-hidden />
            Nie pokazujemy {count(out, "naboru", "naborów", "naborów")}. Zobacz dlaczego
          </CollapsibleTrigger>
          <CollapsibleContent className="grid gap-2 pt-2 pl-5.5 text-muted-foreground">
            <ul className="grid gap-1">
              {found.left_out.map((x) => (
                <li key={x.reason}>
                  <span className="font-medium text-foreground tabular-nums">{x.count}</span>: {x.reason}
                </li>
              ))}
            </ul>
            <p className="max-w-prose">
              Czego tu nie ma: {found.missing.join("; ")}. Bezpłatnie doradzi o tym najbliższy Punkt Informacyjny Funduszy Europejskich.
            </p>
          </CollapsibleContent>
        </Collapsible>
      )}
    </div>
  );
}

function AskAssistant({ id, connected }: { id: string; connected: boolean }) {
  const text = askAbout(id);
  const navigate = useNavigate();
  const copy = () =>
    navigator.clipboard.writeText(text).then(
      () =>
        connected
          ? toast.success("Pytanie skopiowane", { description: "Wklej je w czacie asystenta z włączonym konektorem dotacje." })
          : toast.success("Pytanie skopiowane", {
              description: "Najpierw połącz asystenta AI, potem wklej pytanie w czacie.",
              duration: 10_000,
              action: { label: "Połącz asystenta AI", onClick: () => void navigate("/connect") },
            }),
      () => toast.error("Nie udało się skopiować. Wpisz w czacie:", { description: text, duration: 20_000 }),
    );
  return (
    <Button variant="outline" size="sm" onClick={() => void copy()}>
      <MessageCircleQuestionIcon data-icon="inline-start" />
      Zapytaj asystenta
    </Button>
  );
}

function CallRow({ call: k, connected }: { call: GrantCall; connected: boolean }) {
  const url = safeUrl(k.url);
  const due = deadlineWords(k.deadline);
  return (
    <li className="grid gap-3 rounded-lg border bg-card p-4 sm:p-5">
      <div className="grid gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline" className={k.kind === "grant" ? "border-ok/40 bg-ok-soft text-ok" : "border-warn/40 bg-warn-soft text-warn"}>
            {KIND[k.kind]}
          </Badge>
          {k.planned && <Badge variant="secondary">{k.opens_on ? `Rusza ${longDay(k.opens_on)}` : "Planowany"}</Badge>}
          {k.only_in_documents && <Badge variant="secondary">Szukane słowa są w dokumentach</Badge>}
        </div>
        <h2 className="leading-snug font-semibold break-words">{k.title}</h2>
      </div>
      <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-muted-foreground">Termin</dt>
          <dd>
            {due ? (
              <>
                {due.until} <span className={cn("whitespace-nowrap", due.soon ? "font-semibold text-urgent" : "text-muted-foreground")}>({due.left})</span>
              </>
            ) : k.kind === "grant" ? (
              "źródło nie podaje"
            ) : (
              "bez terminu; czy są jeszcze pieniądze, wie instytucja"
            )}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Gdzie</dt>
          <dd>{k.regions}</dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="text-muted-foreground">Czy firma może się zgłosić</dt>
          <dd className="grid justify-items-start gap-1 break-words">
            <span className={k.company === "yes" ? "text-ok" : "text-warn"}>{COMPANY[k.company]}</span>
            <details>
              <summary className="cursor-pointer text-muted-foreground underline underline-offset-4 hover:text-foreground">Pokaż fragment</summary>
              <p className="pt-1">{k.who}</p>
            </details>
          </dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="text-muted-foreground">Ile można otrzymać</dt>
          <dd className="break-words">{amountOf(k)}</dd>
        </div>
        {k.what && (
          <div className="sm:col-span-2">
            <dt className="text-muted-foreground">Na co</dt>
            <dd className="line-clamp-3 break-words">{k.what}</dd>
          </div>
        )}
      </dl>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">
          {k.source}, stan na {longDay(k.read_on)}
        </p>
        <div className="flex flex-wrap gap-2">
          <AskAssistant id={k.id} connected={connected} />
          {url && (
            <a className={cn(buttonVariants({ variant: "outline", size: "sm" }))} href={url} target="_blank" rel="noopener noreferrer">
              Strona naboru
              <ExternalLinkIcon data-icon="inline-end" />
              <span className="sr-only"> (nowa karta)</span>
            </a>
          )}
        </div>
      </div>
    </li>
  );
}
