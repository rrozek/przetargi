import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "next-themes";
import { StrictMode, type ReactNode } from "react";
import { ErrorBoundary } from "react-error-boundary";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { Toaster } from "@/components/ui/sonner";
import { SiteContext, type Site } from "@/lib/site.ts";
import "./index.css";

// a refused request is the person's to retry (the toasts say so): no silent retries behind the server's bounds
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: true } } });

/** Starts one site's panel in its page (index.html, grants.html). */
export function mount(site: Site, app: ReactNode) {
  const root = document.getElementById("root");
  if (!root) throw new Error("the page has no #root");
  createRoot(root).render(
    <StrictMode>
      <ThemeProvider attribute="class" defaultTheme="system" enableSystem disableTransitionOnChange>
        <QueryClientProvider client={queryClient}>
          {/* a render error shows a sentence and a reload, never a blank page */}
          <ErrorBoundary
            fallback={
              <main className="mx-auto max-w-xl p-6 text-sm">
                <p>Coś poszło nie tak przy wyświetlaniu panelu.</p>
                <p>
                  <a className="underline" href="/panel">Odśwież stronę</a>. Jeśli to się powtarza, napisz na adres kontaktowy
                  z <a className="underline" href="/privacy">polityki prywatności</a>.
                </p>
              </main>
            }
          >
            {/* every view has its own address under /panel (lib/deep-link.ts; the server serves each: Panel.view in server.ts) */}
            <BrowserRouter basename="/panel">
              <SiteContext value={site}>{app}</SiteContext>
            </BrowserRouter>
          </ErrorBoundary>
          <Toaster richColors position="top-center" />
        </QueryClientProvider>
      </ThemeProvider>
    </StrictMode>,
  );
}
