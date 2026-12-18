import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "next-themes";
import { StrictMode } from "react";
import { ErrorBoundary } from "react-error-boundary";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { App } from "./App.tsx";
import { Toaster } from "@/components/ui/sonner";
import "./index.css";

// a refused request is the person's to retry (the toasts say so): no silent retries behind the server's bounds
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: true } } });

const root = document.getElementById("root");
if (!root) throw new Error("index.html has no #root");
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
          {/* every view has its own address under /panel (lib/deep-link.ts; the server serves each: server.PANEL_VIEW) */}
          <BrowserRouter basename="/panel">
            <App />
          </BrowserRouter>
        </ErrorBoundary>
        <Toaster richColors position="top-center" />
      </QueryClientProvider>
    </ThemeProvider>
  </StrictMode>,
);
