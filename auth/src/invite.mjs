import { APIError } from "better-auth/api";
import { parseCookies } from "better-auth/cookies";
import TERMS from "./terms.json" with { type: "json" };

// The invite rule (hash and trim the code, normalise the address, check and mark) and the record of the accepted terms
// are app.sql's functions, the ones store.ts calls too (review M5): role `auth` has EXECUTE on them and no grant on
// the tables.

// The versions of /terms and /privacy a sign-up accepts (the documents' dates): one file, which the app server
// also reads to print them on the pages (src/web.ts)
export { TERMS };

// The product whose codes open an account here and which the account then may use (ADR 0008)
const PRODUCT = "tenders";

// Sign-up through Google (ADR 0004 § 3.2): /sign-up checks the code and the ticked acceptance of the terms and keeps
// both in these HttpOnly cookies for the round trip through Google; the user-create hook below reads them from the
// callback request (Better Auth 1.7.30 runs the hooks inside the callback endpoint's context: db/with-hooks.mjs,
// tryGetCurrentAuthEndpointContext). Sent only to the OAuth callback, for 10 minutes.
export const INVITE_COOKIE = "przetargi_invite";
export const TERMS_COOKIE = "przetargi_terms";
export const SIGNUP_COOKIE_PATH = "/api/auth/callback/";
export const SIGNUP_COOKIE_SECONDS = 600;

const cookiesOf = (ctx) => parseCookies((ctx?.request?.headers ?? ctx?.headers)?.get?.("cookie") ?? "");

/** The invite code of a sign-up: the body's (the e-mail form) or the cookie /sign-up set before Google. */
const inviteCodeOf = (ctx) => {
  const body = ctx?.body?.inviteCode;
  if (typeof body === "string" && body.trim()) return body;
  return cookiesOf(ctx).get(INVITE_COOKIE);
};

/** Whether the sign-up ticked „Akceptuję Regulamin i Politykę prywatności”: the body's `acceptTerms` (the e-mail form)
 * or the cookie /sign-up set before Google. */
export const termsAccepted = (ctx) => ctx?.body?.acceptTerms === true || cookiesOf(ctx).get(TERMS_COOKIE) === "tak";

/** Whether `code` is an unused invite, without using it (/sign-up before it sends the person to Google). */
export async function inviteIsUnused(pool, code) {
  if (typeof code !== "string" || !code.trim()) return false;
  const { rows } = await pool.query("SELECT app.invite_unused($1, $2) AS unused", [code, PRODUCT]);
  return rows[0].unused === true;
}

// databaseHooks.user.create.before: the one enforcement point of "sign-up only with the terms accepted and an unused
// code, under any email" (ADR 0001 § 4, Invite; owner decisions 2026-12-13 and 2026-12-18). The acceptance is checked
// first, so a refused sign-up never uses the code. app.join marks the code, gives access to PRODUCT and records the
// accepted versions, all or nothing (ADR 0008 § 3); two sign-ups racing on one code cannot both pass. The invite's row
// then holds the account's email, not the one the code was sent to: account deletion finds and erases it by that
// email, and no address the person did not sign up with stays behind.
// The account's id is chosen here (Better Auth's own generator; the adapter keeps a given id) so its access and
// acceptance are recorded before the account exists: no account without them. The statement runs on its own pool
// connection, not in Better Auth's sign-up transaction: a sign-up that fails after it (a database error, or a
// concurrent sign-up of the same email) leaves the code used and the rows of an id no account has.
export const requireInvite = (pool) => async (user, ctx) => {
  if (!termsAccepted(ctx)) {
    throw new APIError("FORBIDDEN", { message: "accept the terms and the privacy policy", code: "TERMS_REQUIRED" });
  }
  const code = inviteCodeOf(ctx);
  if (typeof code !== "string" || !code.trim()) {
    throw new APIError("FORBIDDEN", { message: "invite code required", code: "INVITE_REQUIRED" });
  }
  const id = user.id ?? ctx.context.generateId({ model: "user" });
  const { rows } = await pool.query("SELECT app.join($1, $2, $3, $4, $5, $6) AS joined",
    [code, PRODUCT, id, String(user.email), TERMS.terms, TERMS.privacy]);
  if (rows[0].joined !== true) {
    throw new APIError("FORBIDDEN", { message: "invalid invite code", code: "INVITE_INVALID" });
  }
  return { data: { id } };
};
