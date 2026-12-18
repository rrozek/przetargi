// The one failure line on stderr, shared by modules that cannot import telemetry.ts (it imports store.ts, which
// imports profile.ts).

/** One line on stderr for a failed call: where, the error's class and code (a SQLSTATE, a node errno), never its
 * message, detail or stack, which can quote a row's values or the caller's arguments (review M7). */
export function logFailure(where: string, e: unknown): void {
  const kind = e instanceof Error ? e.constructor.name : typeof e;
  const code = (e as { code?: unknown } | null)?.code;
  console.error(`${where} failed: ${kind}${typeof code === "string" || typeof code === "number" ? ` (${code})` : ""}`);
}
