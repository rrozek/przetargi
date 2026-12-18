// The panel's address from a conversation (no DOM: tests/panel-deep-link.test.ts runs it under Node). The agent gives
// the person `<BASE_URL>/panel#karty` (the list) or `<BASE_URL>/panel#card=<card_id, URI-encoded>` (one card on it):
// service.panelLink on the server.

export type DeepLink = { tab: "karty"; card: string | null };

/** What `location.hash` asks the panel to open: the list, one card on it, or null (open as usual). */
export function deepLink(hash: string): DeepLink | null {
  if (hash === "#karty") return { tab: "karty", card: null };
  if (!hash.startsWith("#card=")) return null;
  try {
    const card = decodeURIComponent(hash.slice("#card=".length));
    return card ? { tab: "karty", card } : null;
  } catch {
    return null; // a malformed escape: open as usual
  }
}
