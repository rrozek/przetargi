import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, type ReactNode } from "react";
import { Header } from "@/components/header.tsx";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { getConnection, getState, type PanelCommon } from "@/lib/api.ts";

// the connect step's live status: asked after 2 s, then twice as long each time up to 30 s, until the assistant has called
const pollMs = (polls: number) => Math.min(2000 * 2 ** polls, 30_000);

/** What both sites' panels are built in: the header, the state with its loading and error, the footer. `children` draws the tabs. */
export function Shell<S extends PanelCommon>({ children }: { children: (state: S) => ReactNode }) {
  const queryClient = useQueryClient();
  // the whole state on load, on focus and after a change; never polled
  const state = useQuery({ queryKey: ["state"], queryFn: getState<S> });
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
      <Header state={state.data} />
      <main className="mx-auto grid max-w-7xl gap-6 px-4 py-6">
        {shown ? (
          children(shown)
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
        {/* the auth service's /merge (ADR 0008 § 5): quiet, as it is rarely needed */}
        <a href="/merge" className="ml-auto underline underline-offset-4 hover:text-foreground">
          Mam drugie konto: połącz
        </a>
      </footer>
    </div>
  );
}
