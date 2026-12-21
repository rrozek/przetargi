import { useMutation } from "@tanstack/react-query";
import { LogOutIcon, MoonIcon, SunIcon } from "lucide-react";
import { useTheme } from "next-themes";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { linkGoogle, signOut, type PanelCommon } from "@/lib/api.ts";
import { useSite } from "@/lib/site.ts";

/** The site, a link to the other one for an account of both, who is signed in, Google linking when the auth service has it, the theme and sign-out. */
export function Header({ state }: { state: PanelCommon | undefined }) {
  const site = useSite();
  const account = state?.account;
  const { resolvedTheme, setTheme } = useTheme();
  // a failed sign-out keeps the person here and says so: on a shared computer a silent failure leaves the session live
  const out = useMutation({
    mutationFn: signOut,
    onSuccess: () => window.location.assign("/"),
    onError: (e) => toast.error("Nie udało się wylogować. Spróbuj jeszcze raz; do tego czasu jesteś zalogowany.", { description: e.message }),
  });
  const google = useMutation({
    mutationFn: linkGoogle,
    onSuccess: ({ url }) => window.location.assign(url),
    onError: (e) => toast.error("Nie udało się połączyć konta Google.", { description: e.message }),
  });
  return (
    <header className="border-b bg-background/95">
      <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
        <div className="flex flex-wrap items-baseline gap-x-4">
          <a href="/" className="text-lg font-semibold tracking-tight">
            {site.brand}
          </a>
          {state?.other_panel && (
            <a href={state.other_panel} className="text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground">
              {site.other}
            </a>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {account && (
            <span className="text-muted-foreground">
              Zalogowano jako <span className="font-medium text-foreground">{account.email ?? "—"}</span>
            </span>
          )}
          {account?.google.linked && <Badge variant="secondary">Google połączone</Badge>}
          {account?.google.enabled && !account.google.linked && (
            <Button variant="outline" size="sm" disabled={google.isPending} onClick={() => google.mutate()}>
              Połącz konto Google
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={resolvedTheme === "dark" ? "Jasny motyw" : "Ciemny motyw"}
            onClick={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}
          >
            {resolvedTheme === "dark" ? <SunIcon /> : <MoonIcon />}
          </Button>
          <Button variant="outline" size="sm" disabled={out.isPending} onClick={() => out.mutate()}>
            <LogOutIcon data-icon="inline-start" />
            Wyloguj
          </Button>
        </div>
      </div>
    </header>
  );
}
