// The panel's addresses (no DOM: tests/panel-deep-link.test.ts runs it under Node). Every view has its own path under
// /panel (the router's basename; the server serves index.html for each: server.PANEL_VIEW): a tab, or one tender on
// the list, `/panel/tenders/<card_id, URI-encoded>` (service.panelLink gives it to the agent). The hash links the
// agent gave before (`#karty`, `#card=<id>`) still open, redirected to the path form.

export type Tab = "polacz" | "karty" | "profil" | "raport" | "rozmowa";

/** Each tab's path below the basename, in English like every path of the app (owner 2026-12-18). */
export const TAB_PATH: Record<Tab, string> = {
  polacz: "/connect",
  karty: "/tenders",
  profil: "/profile",
  raport: "/market",
  rozmowa: "/share",
};

/** One tender's path on the list. */
export const cardPath = (cardId: string) => `${TAB_PATH.karty}/${encodeURIComponent(cardId)}`;

export type View = { tab: Tab | null; card: string | null };

/** What a path below the basename shows: a tab (null: `/`, the panel picks), and on the list maybe one tender. The
 * tender is the rest of the path, decoded once (a router may hand it over encoded or not; card ids carry no `%`). */
export function viewOf(pathname: string): View {
  const path = pathname.replace(/\/+$/, "") || "/";
  const list = TAB_PATH.karty + "/";
  if (path.startsWith(list)) {
    try {
      const card = decodeURIComponent(path.slice(list.length));
      return { tab: "karty", card: card || null };
    } catch {
      return { tab: "karty", card: null }; // a malformed escape: the list
    }
  }
  const tab = (Object.keys(TAB_PATH) as Tab[]).find((t) => TAB_PATH[t] === path) ?? null;
  return { tab, card: null };
}

/** A hash link from before the paths (`#karty`, `#card=<id>`) as the path it means; null for anything else. */
export function legacyLink(hash: string): string | null {
  if (hash === "#karty") return TAB_PATH.karty;
  if (!hash.startsWith("#card=")) return null;
  try {
    const card = decodeURIComponent(hash.slice("#card=".length));
    return card ? cardPath(card) : null;
  } catch {
    return null; // a malformed escape: open as usual
  }
}
