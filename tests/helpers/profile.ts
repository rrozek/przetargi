// Profile tests read the tracked profile.example.toml, folded with the feedback lines a test passes.
import * as profile from "../../src/profile.ts";

/** The effective profile from profile.example.toml and `rows` (feedback lines, oldest first), as the server folds a
 * stored profile with the user's feedback. */
export function example(...rows: unknown[]): profile.Folded {
  return profile.foldFeedback(profile.example(), rows.map(profile.checkFeedback));
}
