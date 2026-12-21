// The MCP server of a product (tenders: server.ts TOOLS; grants: grants/tools.ts, ADR 0007; one per site, ADR 0008): a tool is a service operation with its
// Polish words, hints and input schema, and every call runs through the worker under the verified token's user.
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import _ from "lodash";
import { z } from "zod";
import * as auth from "./auth.ts";
import { type Call, Refused, render, type Reply } from "./service.ts";
import type { ProductId } from "./store.ts";
import * as telemetry from "./telemetry.ts";

export const FAILED = "Błąd serwera; spróbuj za chwilę.";
export const VIEW_META = "przetargi/karty"; // the result's `_meta` key the clickable cards are read from
/** The `kontekst` argument's description; `start` is the tool that says whether calls are recorded in full. */
export const contextHint = (start: string) =>
  `Prośba osoby jej słowami i po co to wywołanie (pomiń, gdy ${start} podaje: zapis przebiegu wyłączony).`;

type Op = (c: Call, args: Record<string, unknown>) => Promise<Reply>;

// A hint is a promise to the client about effects the person sees (audit Q2, Q8): reads are read-only and
// closed-world; recommendations stores the set it serves (what the panel shows), which the person never edits, so it
// counts as a read; fetch_documents makes the server reach the buyer's platform (open world)
export const READ = { readOnlyHint: true, openWorldHint: false };
export const WRITE = (destructive: boolean, idempotent: boolean) =>
  ({ readOnlyHint: false, openWorldHint: false, destructiveHint: destructive, idempotentHint: idempotent });
// enums and bounds the service checks itself (its own Polish refusal, never a validator's message quoting the value)
// but a client should see: in the JSON Schema only (audit Q8)
export const hint = <T extends z.ZodType>(schema: T, words: Record<string, unknown>) => schema.meta(words);
export const text = () => z.string();
export const maybe = () => z.string().nullish();
export const object = () => z.record(z.string(), z.unknown());

export interface Tool {
  title: string;
  hints: ToolAnnotations;
  description: string;
  input: Record<string, z.ZodType>;
  ui?: string; // the MCP Apps view the host shows with the result (`_meta.ui.resourceUri`)
  run: Op;
}

/** A tool whose operation takes the arguments its input schema gives (parsed again here: the SDK validated them, this
 * gives the operation their type). */
export function tool<S extends Record<string, z.ZodType>>(
  t: Omit<Tool, "input" | "run"> & { input: S; run: (c: Call, a: z.output<z.ZodObject<S>>) => Promise<Reply> },
): Tool {
  const schema = z.object(t.input);
  return { ...t, run: (c, args) => t.run(c, schema.parse(args)) };
}

/** What a site's MCP endpoint serves. */
export interface Product {
  id: ProductId; // the access its tools need (app.access)
  name: string;
  instructions: string;
  tools: Record<string, Tool>;
  start: string; // the tool a conversation starts with
  recordAs: string; // the prefix of its tools' names in the record of calls (telemetry)
  resources?: (server: McpServer) => void;
}

export interface Work<T> {
  args?: Record<string, unknown>; // the call's arguments, recorded cut down (telemetry.argsOf) and in full with consent
  context?: string | null; // the agent's `kontekst`
  reply?: (out: T) => string | null; // the rendered reply, recorded
  timings?: (out: T) => Record<string, number> | undefined;
}
export type Worker = <T>(user: string, client: string, tool: string, fn: (c: Call) => Promise<T>, o?: Work<T>) => Promise<T>;

/** auth.verifyToken in the SDK's shape, for the endpoint `resource`: the user is `extra.sub`, the agent `clientId` (its
 * `azp`). A token for another endpoint is refused. */
export const verifier = (resource: string): OAuthTokenVerifier => ({
  async verifyAccessToken(token) {
    const claims = await auth.verifyToken(token, resource);
    if (!claims) throw new InvalidTokenError("invalid token");
    return { token, clientId: claims.azp, scopes: (claims.scope ?? "").split(" ").filter(Boolean), expiresAt: claims.exp,
      extra: { sub: claims.sub } };
  },
});

type Rendered = { text: string; view?: Reply["view"]; timings?: Reply["timings"] };

/** One stateless MCP server of `product`. */
export function mcpServer(product: Product, worker: Worker): McpServer {
  const server = new McpServer({ name: product.name, version: "2.0.0" }, { instructions: product.instructions });
  for (const [name, t] of Object.entries(product.tools)) {
    const callback = async (args: Record<string, unknown>, extra: { authInfo?: { clientId: string; extra?: Record<string, unknown> } }) => {
      const user = extra.authInfo?.extra?.sub;
      if (typeof user !== "string" || !user) throw new Error("brak ważnego tokenu"); // the only source of the caller (H1)
      const { kontekst, ...rest } = args;
      const given = _.omitBy(rest, _.isUndefined);
      let out: Rendered;
      try {
        out = await worker(user, extra.authInfo!.clientId, product.recordAs + name, async (c) => {
          const r = await t.run(c, given);
          return { text: render(r), view: r.view, timings: r.timings }; // rendered in the call: its size is recorded
        }, { args: given, context: (kontekst as string | undefined) ?? null, reply: (o) => o.text, timings: (o) => o.timings });
      } catch (e) {
        if (e instanceof Refused) throw e; // the SDK answers isError with its message
        telemetry.logFailure(`tool ${name}`, e);
        throw new Error(FAILED, { cause: e });
      }
      // the model reads `content` (and a host may hand it structuredContent too, which has no fence): the view's data,
      // titles and buyers as BZP gives them, travels only in `_meta` (review M1)
      return { content: [{ type: "text" as const, text: out.text }], ...(out.view ? { _meta: { [VIEW_META]: out.view } } : {}) };
    };
    const config = {
      title: t.title,
      description: t.description,
      inputSchema: { ...t.input, kontekst: z.string().nullish().describe(contextHint(product.start)) },
      annotations: { title: t.title, ...t.hints },
    };
    if (t.ui) registerAppTool(server, name, { ...config, _meta: { ui: { resourceUri: t.ui } } }, callback);
    else server.registerTool(name, config, callback);
  }
  product.resources?.(server);
  return server;
}

