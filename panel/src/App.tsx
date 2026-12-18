import { useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useState } from "react";
import { Navigate, useLocation, useNavigate } from "react-router";
import { Cards } from "@/components/cards.tsx";
import { Connect } from "@/components/connect.tsx";
import { Header } from "@/components/header.tsx";
import { Profile } from "@/components/profile.tsx";
import { Share } from "@/components/share.tsx";
import { Wizard } from "@/components/wizard.tsx";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { getConnection, getState, type PanelState } from "@/lib/api.ts";
import { TAB_PATH, legacyLink, viewOf, type Tab } from "@/lib/deep-link.ts";
import { DISMISSED_KEY, START_PARAM, wizardOpens } from "@/lib/wizard.ts";

// the connect step's live status: asked after 2 s, then twice as long each time up to 30 s, until Claude has called
const pollMs = (polls: number) => Math.min(2000 * 2 ** polls, 30_000);

// the market tab (and in it the report's markdown renderer) loads only when the tab opens
const Market = lazy(() => import("@/components/market.tsx").then((m) => ({ default: m.Market })));

/** The tab a visit opens on: connecting Claude while the person has no profile or no connected agent. */
const firstTab = (s: PanelState): Tab => (!s.profile || !s.connected ? "polacz" : "karty");

// the start guide's memory in this browser (lib/wizard.ts); storage may be off (private mode): then it is not kept
const dismissed = () => {
  try {
    return window.localStorage.getItem(DISMISSED_KEY) === "tak";
  } catch {
    return false;
  }
};
const remember = (closed: boolean) => {
  try {
    if (closed) window.localStorage.setItem(DISMISSED_KEY, "tak");
    else window.localStorage.removeItem(DISMISSED_KEY);
  } catch {
    // nothing to keep it in: the guide may open again on the next visit
  }
};

/** Whether the visit opens on the start guide; `/panel?start` (the sign-up's redirect) is read once and dropped from
 * the address, so a reload or a bookmark does not reopen it. */
function opensOnGuide(s: PanelState): boolean {
  const url = new URL(window.location.href);
  const start = url.searchParams.has(START_PARAM);
  if (start) {
    url.searchParams.delete(START_PARAM);
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    remember(false);
  }
  return wizardOpens({ start, dismissed: dismissed(), connected: s.connected, hasProfile: s.profile !== null });
}

export function App() {
  const queryClient = useQueryClient();
  // the whole state on load, on focus and after a change; never polled
  const state = useQuery({ queryKey: ["state"], queryFn: getState });
  // until this account's agent made its first call: only the light connection status, with a growing interval
  const connection = useQuery({
    queryKey: ["connection"],
    queryFn: getConnection,
    enabled: state.data !== undefined && !state.data.connected,
    refetchInterval: (q) => (q.state.data?.connected ? false : pollMs(q.state.dataUpdateCount)),
  });
  const connected = connection.data?.connected === true;
  useEffect(() => {
    if (connected) void queryClient.invalidateQueries({ queryKey: ["state"] }); // the first call: the rest of the state
  }, [connected, queryClient]);
  const shown = state.data && connection.data && !state.data.connected ? { ...state.data, ...connection.data } : state.data;
  return (
    <div className="min-h-svh bg-background">
      <Header account={state.data?.account} />
      <main className="mx-auto grid max-w-7xl gap-6 px-4 py-6">
        {shown ? (
          <Panel state={shown} />
        ) : state.isError ? (
          <Alert variant="destructive">
            <AlertTitle>Nie udało się wczytać panelu</AlertTitle>
            <AlertDescription>
              <p>{state.error.message}</p>
              <Button variant="outline" size="sm" className="mt-2" onClick={() => void state.refetch()}>
                Spróbuj ponownie
              </Button>
            </AlertDescription>
          </Alert>
        ) : (
          <div className="grid gap-3" aria-busy>
            <Skeleton className="h-8 w-80" />
            <Skeleton className="h-40 w-full" />
            <Skeleton className="h-40 w-full" />
          </div>
        )}
      </main>
      <footer className="mx-auto flex max-w-7xl gap-4 border-t px-4 py-4 text-sm text-muted-foreground">
        <a href="/terms" className="underline underline-offset-4 hover:text-foreground">
          Regulamin
        </a>
        <a href="/privacy" className="underline underline-offset-4 hover:text-foreground">
          Prywatność
        </a>
      </footer>
    </div>
  );
}

/** The tabs, each at its own address (lib/deep-link.ts): the address is the state, so back, forward, a reload and a link
 * pasted into notes all open the same view. */
function Panel({ state }: { state: PanelState }) {
  const location = useLocation();
  const navigate = useNavigate();
  // the tender the visit opened on (a link from Claude, also the older `#card=<id>` form), highlighted once
  const [arrived] = useState(() => viewOf(legacyLink(location.hash) ?? location.pathname).card);
  const [guide, setGuide] = useState(() => opensOnGuide(state));
  const legacy = legacyLink(location.hash);
  if (legacy) return <Navigate to={legacy} replace />;
  const view = viewOf(location.pathname);
  if (guide) {
    return (
      <Wizard
        state={state}
        onClose={(finished) => {
          remember(true);
          setGuide(false);
          void navigate(TAB_PATH[finished ? "karty" : (view.tab ?? firstTab(state))]);
        }}
      />
    );
  }
  if (!view.tab) return <Navigate to={TAB_PATH[firstTab(state)]} replace />;
  return (
    <Tabs value={view.tab} onValueChange={(v) => void navigate(TAB_PATH[v as Tab])}>
      <TabsList className="h-auto w-full flex-wrap justify-start sm:w-fit">
        <TabsTrigger value="polacz">Połącz Claude</TabsTrigger>
        <TabsTrigger value="karty">Przetargi</TabsTrigger>
        <TabsTrigger value="profil">Twoja firma</TabsTrigger>
        <TabsTrigger value="raport">Rynek</TabsTrigger>
        <TabsTrigger value="rozmowa">Prześlij rozmowę</TabsTrigger>
      </TabsList>
      <TabsContent value="polacz" className="max-w-5xl pt-4">
        <Connect state={state} onOpenGuide={() => setGuide(true)} />
      </TabsContent>
      <TabsContent value="karty" className="pt-4">
        <Cards state={state} card={view.card} arrived={arrived} />
      </TabsContent>
      <TabsContent value="profil" className="pt-4">
        <Profile profile={state.profile} />
      </TabsContent>
      <TabsContent value="raport" className="pt-4">
        <Suspense fallback={<Skeleton className="h-40 w-full" />}>
          <Market state={state} />
        </Suspense>
      </TabsContent>
      <TabsContent value="rozmowa" className="max-w-5xl pt-4">
        <Share state={state} />
      </TabsContent>
    </Tabs>
  );
}
