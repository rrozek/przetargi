import { useState } from "react";
import { Navigate, useLocation, useNavigate } from "react-router";
import { Applications } from "@/components/applications.tsx";
import { Calls } from "@/components/calls.tsx";
import { Connect } from "@/components/connect.tsx";
import { Share } from "@/components/share.tsx";
import { Shell } from "@/components/shell.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { CallsBody, GrantsPanelState } from "@/lib/api.ts";

/** The grants panel (ADR 0008 § 4): „Nabory” first, useful before an assistant is connected. */
export function GrantsApp() {
  return <Shell<GrantsPanelState>>{(state) => <Panel state={state} />}</Shell>;
}

// each tab's path below /panel, also its value (the server serves the page for each: GRANTS_PANEL in server.ts)
const TABS = [
  ["/calls", "Nabory"],
  ["/applications", "Moje wnioski"],
  ["/connect", "Połącz asystenta AI"],
  ["/share", "Prześlij rozmowę"],
] as const;

function Panel({ state }: { state: GrantsPanelState }) {
  const location = useLocation();
  const navigate = useNavigate();
  const [filters, setFilters] = useState<CallsBody>({}); // kept here, so a visit to another tab does not clear them
  const path = location.pathname.replace(/\/+$/, "");
  if (!TABS.some(([p]) => p === path)) return <Navigate to="/calls" replace />;
  return (
    <Tabs value={path} onValueChange={(v) => void navigate(v as string)}>
      <TabsList className="w-full max-sm:grid max-sm:h-auto! max-sm:grid-cols-2 sm:w-fit">
        {TABS.map(([p, label]) => (
          <TabsTrigger key={p} value={p}>
            {label}
          </TabsTrigger>
        ))}
      </TabsList>
      <TabsContent value="/calls" className="max-w-5xl pt-4">
        <Calls filters={filters} onFilters={setFilters} connected={state.connected} lends={state.lends} />
      </TabsContent>
      <TabsContent value="/applications" className="max-w-5xl pt-4">
        <Applications state={state} />
      </TabsContent>
      <TabsContent value="/connect" className="max-w-5xl pt-4">
        <Connect state={state} />
      </TabsContent>
      <TabsContent value="/share" className="max-w-5xl pt-4">
        <Share state={state} />
      </TabsContent>
    </Tabs>
  );
}
