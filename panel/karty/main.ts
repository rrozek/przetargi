// The card list of `recommendations` (ADR 0004 § 3.9): the cards the server puts in the tool result's `_meta` (never in
// structuredContent, which a host may hand the model unfenced: review M1), rendered with textContent only; each button
// sends one rating through the host (record_feedback), with the comment as its reason. Built by Vite into one
// self-contained page (vite.karty.config.ts), which the app server serves as `ui://przetargi/karty`.
import { App } from "@modelcontextprotocol/ext-apps/app-with-deps";

const VIEW_META = "przetargi/karty"; // src/server.ts VIEW_META (tests/web.test.ts checks the built page carries it)
const NO_META = "Host nie przekazał listy przetargów: poproś agenta, żeby wywołał recommendations jeszcze raz.";

interface Karta {
  card_id: string;
  rank: number;
  title: string | null;
  buyer: string | null;
  deadline_utc: string | null;
  decision: string;
  kwalifikacja: string | null;
  previous_verdict: string | null;
  can_bid: string | null;
}
type Key = "verdict" | "can_bid";

const list = document.getElementById("karty")!;
const app = new App({ name: "przetargi-karty", version: "1.0.0" });
const DECISION: Record<string, string> = { go: "Warto startować", rozwaz: "Do przemyślenia",
  do_oceny: "Czeka na analizę AI", no_go: "Odpuść" };
const KWALIFIKACJA: Record<string, string> = { brak_warunku: "Bez wymagań doświadczenia",
  spelniasz: "Spełniasz wymagania", niejasne: "Sprawdź wymagania", brakuje: "Brakuje doświadczenia" };
const when = (iso: string) =>
  new Date(iso).toLocaleString("pl-PL", { timeZone: "Europe/Warsaw", dateStyle: "medium", timeStyle: "short" });

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, cls?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  if (cls) e.className = cls;
  return e;
}

function card(k: Karta): HTMLElement {
  const box = el("article");
  box.append(el("h2", `${k.rank}. ${k.title ?? k.card_id}`));
  box.append(el("div", [k.buyer, k.deadline_utc && `termin: ${when(k.deadline_utc)}`].filter(Boolean).join(" · "), "meta"));
  box.append(el("div", [DECISION[k.decision] ?? k.decision, k.kwalifikacja && (KWALIFIKACJA[k.kwalifikacja] ?? k.kwalifikacja)]
    .filter(Boolean).join(" · "), "meta"));
  const comment = el("textarea");
  comment.placeholder = "Komentarz (opcjonalnie): dlaczego tak albo nie";
  comment.maxLength = 1000;
  const status = el("div", "", "status");
  const state: Record<Key, string | null> = { verdict: k.previous_verdict ?? null, can_bid: k.can_bid ?? null };
  const buttons: [HTMLButtonElement, Key, string][] = [];
  const paint = () => buttons.forEach(([b, key, value]) => b.setAttribute("aria-pressed", String(state[key] === value)));
  async function send(key: Key, value: string) {
    buttons.forEach(([b]) => (b.disabled = true));
    status.textContent = "Zapisuję…";
    try {
      const res = await app.callServerTool({ name: "record_feedback",
        arguments: { card_id: k.card_id, [key]: value, reason: comment.value.trim() } });
      const text = (res.content ?? []).flatMap((c) => (c.type === "text" ? [c.text] : [])).join(" ");
      if (!res.isError) state[key] = value;
      status.textContent = text || (res.isError ? "Nie zapisano." : "Zapisano.");
    } catch (e) {
      status.textContent = "Nie zapisano: " + (e instanceof Error ? e.message : String(e));
    }
    buttons.forEach(([b]) => (b.disabled = false));
    paint();
  }
  const row = (pairs: [string, string][], key: Key) => {
    const r = el("div", undefined, "row");
    for (const [label, value] of pairs) {
      const b = el("button", label);
      b.type = "button";
      b.addEventListener("click", () => void send(key, value));
      buttons.push([b, key, value]);
      r.append(b);
    }
    return r;
  };
  box.append(row([["Interesuje mnie", "good"], ["Nie interesuje", "bad"]], "verdict"));
  box.append(row([["Mogę startować", "tak"], ["Nie mogę", "nie"]], "can_bid"));
  box.append(comment, status);
  paint();
  return box;
}

function show(result: { _meta?: Record<string, unknown> }) {
  const view = result._meta?.[VIEW_META] as { karty?: Karta[] } | undefined;
  const karty = view?.karty;
  list.replaceChildren();
  if (view === undefined) {
    // a host that drops the result's _meta: not an empty set, and asking again may help
    list.append(el("p", NO_META, "muted"));
    return;
  }
  if (!Array.isArray(karty) || !karty.length) {
    list.append(el("p", "Nie ma przetargów na liście.", "muted"));
    return;
  }
  for (const k of karty) list.append(card(k));
}

app.ontoolresult = show;
await app.connect();
