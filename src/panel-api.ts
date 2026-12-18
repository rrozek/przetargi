// The panel's HTTP API (ADR 0004 § 3.3, 3.4, 3.6): what `GET /panel/api/state` and `/connection` answer and what the two POSTs take
// and answer, as zod schemas. The panel app (panel/) builds against these types; server.ts serves them and its tests
// parse every answer with them. Times are ISO strings (UTC); the panel shows them in Europe/Warsaw.
import { z } from "zod";
import { CAN_BID, VERDICTS } from "./profile.ts";

/** One value with its source (cards.Num as stored). */
export const Num = z.object({
  value: z.union([z.number(), z.tuple([z.number(), z.number()]), z.string(), z.null()]),
  unit: z.string(),
  src: z.string(),
  estimate: z.boolean(),
});

/** The person's latest rating of a card: „interesuje mnie” (verdict) and „mogę startować” (can_bid). */
export const Rating = z.object({
  verdict: z.enum(VERDICTS).nullable(),
  can_bid: z.enum(CAN_BID).nullable(),
  reason: z.string(),
  at: z.string(),
});

/** One card of the latest served set (cards.Card as stored, every metric kept) with the person's latest rating. Keys
 * the panel does not read pass through. */
export const PanelCard = z.looseObject({
  card_id: z.string(),
  bzp_number: z.string(),
  rank: z.number(),
  pool: z.string(),
  title: z.string().nullable(),
  buyer: z.object({ name: z.string().nullable(), id: z.string().nullable(), province: z.string().nullable() }),
  order_type: z.string().nullable(),
  main_cpv: z.string().nullable(),
  deadline_utc: z.string(),
  platform_url: z.string().nullable(),
  description: z.string(),
  conditions: z.object({ status: z.string(), text: z.string() }),
  kwalifikacja: z.object({ werdykt: z.string(), powod: z.string(), warunki: z.string() }),
  wadium: z.object({ required: z.boolean().nullable(), text: z.string().nullable(), amount: Num.nullable() }),
  decision: z.object({ value: z.string(), reasons: z.array(z.string()) }),
  judgement: z.enum(["agent", "awaiting_agent"]),
  metrics: z.record(z.string(), Num),
  scope: z.array(z.string()),
  risks: z.array(z.string()),
  chips: z.object({ cpv: z.array(z.string()), buyer_id: z.array(z.string()), keyword: z.array(z.string()) }),
  ocena: Rating.nullable(),
});

/** `GET /panel/api/state`. */
export const PanelState = z.object({
  /** The signed-in account (the panel's header). */
  account: z.object({
    email: z.string().nullable(),
    /** Google sign-in: `enabled` when the auth service has it (the panel then offers „Połącz konto Google”),
     * `linked` once this account is linked to Google. */
    google: z.object({ enabled: z.boolean(), linked: z.boolean() }),
  }),
  /** The OAuth clients (Claude) this account authorised, newest token first, each with its latest tool call. */
  clients: z.array(
    z.object({
      client_id: z.string(),
      name: z.string().nullable(),
      consented_at: z.string().nullable(),
      last_token_at: z.string().nullable(),
      last_call: z.object({ tool: z.string(), at: z.string() }).nullable(),
    }),
  ),
  /** True once any agent of this account made a tool call: the connect step's live status. */
  connected: z.boolean(),
  /** The MCP endpoint to connect Claude to. */
  mcp_url: z.string(),
  profile: z.object({ version: z.number(), doc: z.record(z.string(), z.unknown()) }).nullable(),
  card_set: z
    .object({
      run_id: z.string(),
      generated_at: z.string(),
      data_as_of: z.string().nullable(),
      judgements: z.object({ assessed: z.number(), awaiting: z.number() }),
      excluded_counts: z.record(z.string(), z.number()),
      cards: z.array(PanelCard),
    })
    .nullable(),
  /** The latest niche report, markdown (escape before rendering). */
  report: z.object({ md: z.string(), profile_version: z.number(), at: z.string() }).nullable(),
  /** The account's answer to full recording: true, false, or null (not given). */
  recording: z.boolean().nullable(),
});
export type PanelState = z.infer<typeof PanelState>;

/** `GET /panel/api/connection`: the connect step's live status alone (one telemetry query and the auth service's client
 * list, no tool-call row), which the panel polls with a growing interval until `connected` (review M2). */
export const PanelConnection = PanelState.pick({ clients: true, connected: true });
export type PanelConnection = z.infer<typeof PanelConnection>;

/** `POST /panel/api/feedback` (JSON, ≤ 16 KB): one rating of a card of the latest sets; `verdict` and/or `can_bid`.
 * `run_id` and `at` are the server's; other keys are ignored. */
export const FeedbackBody = z.object({
  card_id: z.string(),
  verdict: z.enum(VERDICTS).optional(),
  can_bid: z.enum(CAN_BID).optional(),
  reason: z.string().optional(),
  exclude: z.record(z.string(), z.array(z.string())).optional(),
  boost: z.record(z.string(), z.array(z.string())).optional(),
});
export type FeedbackBody = z.infer<typeof FeedbackBody>;

/** The answer of both POSTs (`/panel/api/feedback`, `/panel/api/recommendations`): the service's text. */
export const PanelReply = z.object({ text: z.string() });
/** Any refusal: 400 (the service's message), 401 (signed out), 403 (account deleted, foreign origin), 413, 429 (two
 * calls of this account in flight), 503 (server busy, statement too long). */
export const PanelError = z.object({ error: z.string() });
