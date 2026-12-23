// The panel's HTTP API (ADR 0004 § 3.3, 3.4, 3.6): what `GET /panel/api/state` and `/connection` answer and what the POSTs take
// and answer, as zod schemas. The panel app (panel/) builds against these types; server.ts serves them and its tests
// parse every answer with them. Times are ISO strings (UTC); the panel shows them in Europe/Warsaw.
import { z } from "zod";
import { Segment } from "./market.ts";
import { CAN_BID, CHIPS, PROVINCES, REGION_OUTSIDE, VERDICTS } from "./profile.ts";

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

/** A line of company data to read: a label and its values. */
export const Fact = z.object({ label: z.string(), values: z.array(z.string()) });

/** The part of `GET /panel/api/state` that both sites' panels have. */
export const PanelCommon = z.object({
  /** The signed-in account (the panel's header). */
  account: z.object({
    email: z.string().nullable(),
    /** Google sign-in: `enabled` when the auth service has it (the panel then offers „Połącz konto Google”),
     * `linked` once this account is linked to Google. */
    google: z.object({ enabled: z.boolean(), linked: z.boolean() }),
  }),
  /** The OAuth clients (Claude, ChatGPT) this account authorised, newest token first, each with its latest tool call. */
  clients: z.array(
    z.object({
      client_id: z.string(),
      name: z.string().nullable(),
      consented_at: z.string().nullable(),
      last_token_at: z.string().nullable(),
      /** Whether it was allowed on this site; false also when the auth service cannot tell (the consent is one for both sites). */
      here: z.boolean(),
      last_call: z.object({ tool: z.string(), at: z.string() }).nullable(),
    }),
  ),
  /** True once any agent of this account made a tool call: the connect step's live status. */
  connected: z.boolean(),
  /** The MCP endpoint to connect the assistant to. */
  mcp_url: z.string(),
  /** The other site's panel, when this account may open it too (ADR 0008 § 4); else null. */
  other_panel: z.string().nullable(),
  /** Whether the account's conversations are recorded in full: on unless the person switched it off. */
  recording: z.boolean(),
  /** What the other site saved about the company (ADR 0008 § 4a), as lines to read; empty when nothing. */
  shared: z.array(Fact),
});
export type PanelCommon = z.infer<typeof PanelCommon>;
/** The keys server.ts fills for both sites; a site's own `state` gives the rest. */
export type Served = Exclude<keyof PanelCommon, "recording" | "shared">;

/** `GET /panel/api/state` of the tenders site. */
export const PanelState = PanelCommon.extend({
  /** The latest profile (ADR 0006 § 5): who wrote it and when, per key path where its value comes from, the exclusions
   * learned from ratings (each with its card), and the questions still open. */
  profile: z
    .object({
      version: z.number(),
      doc: z.record(z.string(), z.unknown()),
      author: z.enum(["agent", "panel"]),
      at: z.string(),
      sources: z.record(z.string(), z.enum(["agent", "panel", "domyslne"])),
      rules: z.array(
        z.object({
          card_id: z.string(),
          kind: z.enum(CHIPS),
          value: z.string(),
          reason: z.string(),
          at: z.string(),
          /** The card's title when it is on one of the last two lists, else null. */
          title: z.string().nullable(),
          /** Notices of the latest list's run that this rule hid. */
          hidden: z.number(),
        }),
      ),
      questions: z.array(z.object({ id: z.string(), pytanie: z.string() })),
    })
    .nullable(),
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
  /** The latest niche report, markdown (escape before rendering): the rendering of `market`'s tables. */
  report: z.object({ md: z.string(), profile_version: z.number(), at: z.string() }).nullable(),
  /** The latest market report as data (ADR 0006 § 7, market.MARKET without its tables): the „Rynek” tab's questions per
   * segment, every number with its source, window, n and estimate flag. BZP text in it (names, titles): escape. */
  market: z.object({
    schema: z.number(),
    generated_at: z.string(),
    data_as_of: z.string().nullable(),
    profile_version: z.number(),
    segments: z.array(Segment),
  }).nullable(),
});
export type PanelState = z.infer<typeof PanelState>;

/** `GET /panel/api/connection`: the connect step's live status alone (one telemetry query and the auth service's client
 * list, no tool-call row), which the panel polls with a growing interval until `connected` (review M2). */
export const PanelConnection = PanelCommon.pick({ clients: true, connected: true });
export type PanelConnection = z.infer<typeof PanelConnection>;

// --- the grants site ---

/** A deadline's last day in Warsaw (YYYY-MM-DD), its hour when the source gives one, and the days left (negative: it passed). */
export const Deadline = z.object({ day: z.string(), time: z.string().nullable(), days_left: z.number() });

/** One call in „Nabory”. Its texts are the source's: escape. */
export const GrantCall = z.object({
  id: z.string(),
  title: z.string(),
  url: z.string(),
  /** `credit`: a bank credit partly repaid by the subsidy, won in a call (the source names it „Kredyt …”); the rest is paid back. */
  kind: z.enum(["grant", "credit", "loan", "guarantee"]),
  planned: z.boolean(),
  opens_on: z.string().nullable(),
  deadline: Deadline.nullable(),
  regions: z.string(),
  /** `check`: the source does not say clearly whether a company may apply. */
  company: z.enum(["yes", "check"]),
  /** Why: the source's tag or a fragment of its description. */
  who: z.string(),
  what: z.string().nullable(),
  /** „Ile można otrzymać”: the source's own words, cut on whole words; null when it gives none (the panel says „źródło nie podaje”). */
  amount: z.string().nullable(),
  /** The money for the whole call, when the source states it: not what one company gets. */
  pool: z.string().nullable(),
  source: z.string(),
  licence: z.string(),
  /** The day (YYYY-MM-DD, Warsaw) the source was read. */
  read_on: z.string(),
  /** A searched word is only in the call's documents, not in its announcement. */
  only_in_documents: z.boolean(),
});
export type GrantCall = z.infer<typeof GrantCall>;

/** `POST /panel/api/calls` (JSON): the filters of „Nabory”; a missing one does not filter. */
export const CallsBody = z.strictObject({
  region: z.enum(Object.keys(PROVINCES) as [string, ...string[]]).optional(),
  query: z.string().max(200).optional(),
  kind: z.enum(["dotacje", "pozyczki"]).optional(),
});
export type CallsBody = z.infer<typeof CallsBody>;

/** Its answer: every call that fits, the best first; the ones left out, counted by reason; the sources not read for days. */
export const PanelCalls = z.object({
  calls: z.array(GrantCall),
  left_out: z.array(z.object({ reason: z.string(), count: z.number() })),
  stale: z.array(z.object({ source: z.string(), listed_on: z.string().nullable() })),
  /** What is not in the base, so that a short list is not read as everything there is. */
  missing: z.array(z.string()),
});
export type PanelCalls = z.infer<typeof PanelCalls>;

const Count = z.object({ done: z.number(), total: z.number() });
/** One application in „Moje wnioski”, read-only: the person prepares it with the assistant. */
export const GrantApplication = z.object({
  id: z.string(),
  title: z.string(),
  url: z.string(),
  status: z.string(),
  /** The call takes no applications any more, or the source took it down. */
  closed: z.boolean(),
  deadline: Deadline.nullable(),
  /** What changed in the announcement since it was last read; null: nothing. */
  changed: z.string().nullable(),
  requirements: Count,
  questions: Count,
  open: z.array(z.object({ kind: z.enum(["requirement", "question"]), text: z.string(), missing: z.string().nullable(), who: z.string().nullable(),
    due: z.string().nullable(), unmet: z.boolean() })),
});
export type GrantApplication = z.infer<typeof GrantApplication>;

/** `GET /panel/api/state` of the grants site. */
export const GrantsPanelState = PanelCommon.extend({
  /** Whether loans and guarantees are read too: the filter by kind. */
  lends: z.boolean(),
  /** The company data saved for grants, as lines to read. */
  company: z.array(Fact),
  applications: z.array(GrantApplication),
});
export type GrantsPanelState = z.infer<typeof GrantsPanelState>;

// --- the POSTs ---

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

const text = (most: number) => z.string().max(most);
const list = z.array(z.string().max(200)).max(50);
const poolPatch = z.strictObject({ cpv: list.optional(), keywords: list.optional(), share: z.number().optional() });

/** `POST /panel/api/profile` (JSON, ≤ 16 KB): the keys the panel edits (ADR 0006 § 3), applied to the latest profile
 * when it is still `base_version`; `max_contract_pln: null` and `region: null` remove the key. The server validates
 * the result as it validates `update_profile`. */
export const ProfilePatch = z.strictObject({
  base_version: z.int().min(1),
  limits: z
    .strictObject({
      max_contract_pln: z.number().nullable().optional(),
      rate_pln_h: z.number().optional(),
      hours_per_month: z.number().optional(),
      min_days_left: z.int().optional(),
      max_cards: z.int().optional(),
    })
    .optional(),
  region: z
    .strictObject({ provinces: z.array(z.enum(Object.keys(PROVINCES) as [string, ...string[]])), outside: z.enum(REGION_OUTSIDE) })
    .nullable()
    .optional(),
  company: z
    .strictObject({
      executor: text(4000).optional(),
      competences: text(4000).optional(),
      interests: text(4000).optional(),
      references: z.array(text(1000)).max(20).optional(),
    })
    .optional(),
  pools: z.strictObject({ core: poolPatch.optional(), explore: poolPatch.optional() }).optional(),
  exclude: z.strictObject({ order_types: z.array(z.enum(["Services", "Delivery", "Works"])).optional() }).optional(),
});
export type ProfilePatch = z.infer<typeof ProfilePatch>;

/** `POST /panel/api/rule` (JSON): „Cofnij regułę” (`undo`: a new rating of the card without that exclude value) and,
 * right after it, „Przywróć” (`restore`: the value back, while the card is on one of the last lists). */
export const RuleBody = z.strictObject({
  card_id: z.string().max(100),
  kind: z.enum(CHIPS),
  value: z.string().max(200),
  action: z.enum(["undo", "restore"]),
});
export type RuleBody = z.infer<typeof RuleBody>;

/** `POST /panel/api/recording` (JSON): the switch „Zapisywanie przebiegu rozmów do ulepszania aplikacji”. */
export const RecordingBody = z.object({ enabled: z.boolean() });
export type RecordingBody = z.infer<typeof RecordingBody>;

/** `POST /panel/api/revoke` (JSON): „Odłącz” one connected app (an OAuth client of `clients`). */
export const RevokeBody = z.object({ client_id: z.string().min(1).max(2048) });
export type RevokeBody = z.infer<typeof RevokeBody>;

/** A public share link of a conversation in Claude or ChatGPT, nothing else: no query, no fragment. */
export const SHARE_LINK = /^https:\/\/(claude\.ai|chatgpt\.com)\/share\/[A-Za-z0-9-]{8,64}$/;
export const MAX_SHARE_COMMENT = 2000;

/** `POST /panel/api/shared` (JSON): a conversation the person sends us („Prześlij nam rozmowę”), with an optional
 * comment. */
export const SharedBody = z.object({
  url: z.string().trim().regex(SHARE_LINK, "To nie jest link do udostępnionej rozmowy (https://claude.ai/share/… albo https://chatgpt.com/share/…)."),
  comment: z.string().max(MAX_SHARE_COMMENT, `Komentarz: najwyżej ${MAX_SHARE_COMMENT} znaków.`).optional(),
});
export type SharedBody = z.infer<typeof SharedBody>;

/** The answer of every POST (`/panel/api/feedback`, `/recommendations`, `/recording`, `/shared`, `/revoke`, `/profile`,
 * `/rule`): the service's text. */
export const PanelReply = z.object({ text: z.string() });
/** Any refusal: 400 (the service's message), 401 (signed out), 403 (account deleted, no access, foreign origin), 409 (the profile
 * changed since the panel read it), 413, 429 (two calls of this account in flight), 503 (server busy, statement too
 * long). */
export const PanelError = z.object({ error: z.string() });
