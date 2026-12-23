// The panel's one door to the server: the app's JSON API (src/panel-api.ts is the contract, imported as types only:
// its zod schemas stay on the server) and Better Auth's sign-out and Google linking. Every request goes through
// `request`; components never call fetch (the lint config refuses it outside this file).
import type {
  CallsBody, FeedbackBody, GrantApplication, GrantCall, GrantsPanelState, PanelCalls, PanelCommon, PanelConnection, PanelState, ProfilePatch, RecordingBody, RevokeBody, RuleBody, SharedBody,
} from "../../../src/panel-api.ts";

export type { CallsBody, FeedbackBody, GrantApplication, GrantCall, GrantsPanelState, PanelCalls, PanelCommon, PanelConnection, PanelState, ProfilePatch, RecordingBody, RevokeBody, RuleBody, SharedBody };
export type Profile = NonNullable<PanelState["profile"]>;
export type Market = NonNullable<PanelState["market"]>;
export type Segment = Market["segments"][number];
export type Fact = Segment["open"];
export type PanelCard = NonNullable<PanelState["card_set"]>["cards"][number];
export type Rating = NonNullable<PanelCard["ocena"]>;
export type Client = PanelCommon["clients"][number];

/** A refused request: the HTTP status and the message to show. */
export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// what a refusal means to the person, by status (architecture.md § Landing and panel); a 400 shows the server's text
const STATUS_TEXT: Record<number, string> = {
  401: "Sesja wygasła. Zaloguj się ponownie.",
  403: "Odmowa: konto zostało usunięte albo żądanie nie przyszło z tej strony.",
  413: "Za długi tekst: skróć komentarz.",
  429: "Masz już inne wywołania w toku (np. Twój asystent). Poczekaj chwilę i spróbuj ponownie.",
  503: "Serwer jest zajęty. Spróbuj za chwilę.",
};

async function request<T>(path: string, init: { method?: "GET" | "POST"; body?: unknown } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: init.method ?? "GET",
      credentials: "same-origin",
      headers: init.body === undefined ? {} : { "content-type": "application/json" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch {
    throw new ApiError(0, "Brak połączenia z serwerem. Sprawdź internet i spróbuj ponownie.");
  }
  const out: unknown = await res.json().catch(() => null);
  if (res.status === 401 && path.startsWith("/panel/api/")) {
    window.location.assign("/sign-in"); // the session ended: the sign-in page brings the person back to /panel
  }
  if (!res.ok) {
    const server = out && typeof out === "object" && "error" in out && typeof out.error === "string" ? out.error : null;
    const message = res.status === 400 && server ? server : (STATUS_TEXT[res.status] ?? server ?? `Błąd serwera (${res.status}).`);
    throw new ApiError(res.status, message);
  }
  return out as T;
}

/** `GET /panel/api/state`: everything the site's panel shows (PanelState or GrantsPanelState). */
export const getState = <S extends PanelCommon>() => request<S>("/panel/api/state");

/** `POST /panel/api/calls` (the grants site): the calls that fit the filters. */
export const postCalls = (body: CallsBody) => request<PanelCalls>("/panel/api/calls", { method: "POST", body });

/** `GET /panel/api/connection`: the connect step's live status alone (clients, connected), cheap to poll. */
export const getConnection = () => request<PanelConnection>("/panel/api/connection");

/** `POST /panel/api/feedback`: one rating of a card (`verdict` and/or `can_bid`, the comment). */
export const postFeedback = (body: FeedbackBody) =>
  request<{ text: string }>("/panel/api/feedback", { method: "POST", body });

/** `POST /panel/api/profile`: the keys edited in „Twoja firma”, on top of `base_version` (409 when the assistant saved
 * meanwhile). */
export const postProfile = (body: ProfilePatch) => request<{ text: string }>("/panel/api/profile", { method: "POST", body });

/** `POST /panel/api/rule`: „Cofnij regułę” / „Przywróć” of one exclusion learned from a rating. */
export const postRule = (body: RuleBody) => request<{ text: string }>("/panel/api/rule", { method: "POST", body });

/** `POST /panel/api/recommendations`: a new card set for the profile. */
export const postRecommendations = () =>
  request<{ text: string }>("/panel/api/recommendations", { method: "POST", body: {} });

/** `POST /panel/api/recording`: the switch of full recording. */
export const postRecording = (body: RecordingBody) =>
  request<{ text: string }>("/panel/api/recording", { method: "POST", body });

/** `POST /panel/api/shared`: a Claude or ChatGPT share link of a conversation, with an optional comment. */
export const postShared = (body: SharedBody) => request<{ text: string }>("/panel/api/shared", { method: "POST", body });

/** `POST /panel/api/revoke`: „Odłącz” one connected app of this account. */
export const postRevoke = (body: RevokeBody) => request<{ text: string }>("/panel/api/revoke", { method: "POST", body });

/** Better Auth's sign-out; resolves only when the server ended the session. */
export const signOut = () => request<unknown>("/api/auth/sign-out", { method: "POST", body: {} });

/** Better Auth's account linking: the Google URL to go to, back to /panel afterwards. */
export const linkGoogle = () =>
  request<{ url: string; redirect: boolean }>("/api/auth/link-social", {
    method: "POST",
    body: { provider: "google", callbackURL: "/panel" },
  });
