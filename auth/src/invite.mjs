import { APIError } from "better-auth/api";
import { parseCookies } from "better-auth/cookies";

// The invite rule (hash and trim the code, normalise the address, check and mark) and the recording answer are app.sql's
// functions, the ones store.ts calls too (review M5): role `auth` has EXECUTE on them and no grant on the tables.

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
  const { rows } = await pool.query("SELECT app.invite_unused($1) AS unused", [code]);
  return rows[0].unused === true;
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
  const { rows } = await pool.query("SELECT app.use_invite($1, $2) AS used", [code, String(user.email)]);
  if (rows[0].used !== true) {
    throw new APIError("FORBIDDEN", { message: "invalid invite code", code: "INVITE_INVALID" });
  }
};

// databaseHooks.user.create.after (ADR 0004 § 3.5): the sign-up checkbox "Zgadzam się na zapis pełnego przebiegu
// rozmów", unchecked by default. Checked: the yes goes into app.recording through app.record_signup_consent (a first
// answer only: it never overwrites one the person gave through set_recording, review m2). Unchecked:
// nothing (no row = not asked, which counts as no; the person may turn it on later, set_recording). A failed write
// loses only the answer, never the account.
export const recordConsent = (pool) => async (user, ctx) => {
  const yes = ctx?.body?.recording === true || cookiesOf(ctx).get(RECORDING_COOKIE) === "tak";
  if (!yes) return;
  await pool.query("SELECT app.record_signup_consent($1, true)", [user.id]).catch((e) => console.error(`auth: the recording consent of a new account was not stored: ${e.message}`));
};
