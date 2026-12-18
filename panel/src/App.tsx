import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";
import { Cards } from "@/components/cards.tsx";
import { Connect } from "@/components/connect.tsx";
import { Header } from "@/components/header.tsx";
import { Profile } from "@/components/profile.tsx";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { getState, type PanelState } from "@/lib/api.ts";

export const POLL_MS = 4000; // the connect step's live status: how often the state is asked until Claude has called

// the report's markdown renderer loads only when the tab opens
const Report = lazy(() => import("@/components/report.tsx").then((m) => ({ default: m.Report })));

type Tab = "polacz" | "karty" | "profil" | "raport";

/** The tab a visit opens on: connecting Claude while the person has no profile or no connected agent. */
const firstTab = (s: PanelState): Tab => (!s.profile || !s.connected ? "polacz" : "karty");

export function App() {
  const state = useQuery({
    queryKey: ["state"],
    queryFn: getState,
    // polled until this account's agent made its first call; then only on focus and after a change
    refetchInterval: (q) => (q.state.data?.connected ? false : POLL_MS),
  });
  return (
    <div className="min-h-svh bg-background">
      <Header account={state.data?.account} />
      <main className="mx-auto grid max-w-5xl gap-6 px-4 py-6">
        {state.data ? (
          <Panel state={state.data} />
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
    </div>
  );
}

function Panel({ state }: { state: PanelState }) {
  const [tab, setTab] = useState<Tab>(() => firstTab(state));
  return (
    <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
      <TabsList className="h-auto w-full flex-wrap justify-start sm:w-fit">
        <TabsTrigger value="polacz">Połącz Claude</TabsTrigger>
        <TabsTrigger value="karty">Karty</TabsTrigger>
        <TabsTrigger value="profil">Profil</TabsTrigger>
        <TabsTrigger value="raport">Raport niszy</TabsTrigger>
      </TabsList>
      <TabsContent value="polacz" className="pt-4">
        <Connect state={state} />
      </TabsContent>
      <TabsContent value="karty" className="pt-4">
        <Cards state={state} />
      </TabsContent>
      <TabsContent value="profil" className="pt-4">
        <Profile profile={state.profile} />
      </TabsContent>
      <TabsContent value="raport" className="pt-4">
        <Suspense fallback={<Skeleton className="h-40 w-full" />}>
          <Report report={state.report} />
        </Suspense>
      </TabsContent>
    </Tabs>
  );
}
