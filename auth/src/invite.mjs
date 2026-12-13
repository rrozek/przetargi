import { createHash } from "node:crypto";
import { APIError } from "better-auth/api";

const sha256 = (code) => createHash("sha256").update(code.trim()).digest("hex");

// databaseHooks.user.create.before: the one enforcement point of "sign-up only with an unused code, under any email"
// (ADR 0001 § 4, Invite; owner decision 2026-12-13). Check and mark are one UPDATE, so two sign-ups racing on one code
// cannot both pass. The row then holds the account's email, not the one the code was sent to: account deletion finds
// and erases it by that email, and no address the person did not sign up with stays behind.
// It runs on its own pool connection, not in Better Auth's sign-up transaction: a sign-up that fails after this
// statement (a database error, or a concurrent sign-up of the same email) leaves the code used.
export const requireInvite = (pool) => async (user, ctx) => {
  const code = ctx?.body?.inviteCode;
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
