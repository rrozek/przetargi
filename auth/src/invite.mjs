import { createHash } from "node:crypto";
import { APIError } from "better-auth/api";
import { parseCookies } from "better-auth/cookies";

const sha256 = (code) => createHash("sha256").update(code.trim()).digest("hex");

// Sign-up through Google (ADR 0004 § 3.2): /sign-up checks the code and keeps it, and the recording answer, in these
// HttpOnly cookies for the round trip through Google; the user-create hooks below read them from the callback request
// (Better Auth 1.7.30 runs the hooks inside the callback endpoint's context: db/with-hooks.mjs,
// tryGetCurrentAuthEndpointContext). Sent only to the OAuth callback, for 10 minutes.
export const INVITE_COOKIE = "przetargi_invite";
export const RECORDING_COOKIE = "przetargi_recording";
export const SIGNUP_COOKIE_PATH = "/api/auth/callback/";
export const SIGNUP_COOKIE_SECONDS = 600;

const cookiesOf = (ctx) => parseCookies((ctx?.request?.headers ?? ctx?.headers)?.get?.("cookie") ?? "");

/** The invite code of a sign-up: the body's (the e-mail form) or the cookie /sign-up set before Google. */
const inviteCodeOf = (ctx) => {
  const body = ctx?.body?.inviteCode;
  if (typeof body === "string" && body.trim()) return body;
  return cookiesOf(ctx).get(INVITE_COOKIE);
};

/** Whether `code` is an unused invite, without using it (/sign-up before it sends the person to Google). */
export async function inviteIsUnused(pool, code) {
  if (typeof code !== "string" || !code.trim()) return false;
  const { rowCount } = await pool.query("SELECT 1 FROM app.invite WHERE code_hash = $1 AND used_at IS NULL", [sha256(code)]);
  return rowCount === 1;
}

// databaseHooks.user.create.before: the one enforcement point of "sign-up only with an unused code, under any email"
// (ADR 0001 § 4, Invite; owner decision 2026-12-13). Check and mark are one UPDATE, so two sign-ups racing on one code
// cannot both pass. The row then holds the account's email, not the one the code was sent to: account deletion finds
// and erases it by that email, and no address the person did not sign up with stays behind.
// It runs on its own pool connection, not in Better Auth's sign-up transaction: a sign-up that fails after this
// statement (a database error, or a concurrent sign-up of the same email) leaves the code used.
export const requireInvite = (pool) => async (user, ctx) => {
  const code = inviteCodeOf(ctx);
  if (typeof code !== "string" || !code.trim()) {
    throw new APIError("FORBIDDEN", { message: "invite code required", code: "INVITE_REQUIRED" });
  }
  const { rowCount } = await pool.query(
    `UPDATE app.invite SET used_at = now(), email = $2
      WHERE code_hash = $1 AND used_at IS NULL`,  // trimmed, lower-case: as store.invite stores it, as deletion finds it
    [sha256(code), String(user.email).trim().toLowerCase()],
  );
  if (rowCount !== 1) {
    throw new APIError("FORBIDDEN", { message: "invalid invite code", code: "INVITE_INVALID" });
  }
};

// databaseHooks.user.create.after (ADR 0004 § 3.5): the sign-up checkbox "Zgadzam się na zapis pełnego przebiegu
// rozmów", unchecked by default. Checked: the yes goes into app.recording as store.ts setRecording writes it. Unchecked:
// nothing (no row = not asked, which counts as no; the person may turn it on later, set_recording). A failed write
// loses only the answer, never the account.
export const recordConsent = (pool) => async (user, ctx) => {
  const yes = ctx?.body?.recording === true || cookiesOf(ctx).get(RECORDING_COOKIE) === "tak";
  if (!yes) return;
  await pool.query(
    "INSERT INTO app.recording(user_id, enabled, at) VALUES ($1, true, now()) ON CONFLICT DO NOTHING",
    [user.id],
  ).catch((e) => console.error(`auth: the recording consent of a new account was not stored: ${e.message}`));
};
