// The invite rule's one test vector (review M5): app.sql's app.invite_hash / app.invite_email are the only
// implementation, called by store.ts (`przetargi invite`, revocation) and by the auth service's sign-up hook (through
// app.join) and account deletion. tests/store.test.ts pins the functions and store's side with it, tests/auth/service.test.ts the hook's.
import { createHash } from "node:crypto";

/** A code as a person pastes it (surrounding whitespace) and an address as they type it. */
export const VECTOR = {
  typedCode: "  Kod-Testowy_1\t\n",
  code: "Kod-Testowy_1",
  hash: createHash("sha256").update("Kod-Testowy_1").digest("hex"),
  typedEmail: " Osoba.Testowa@Example.TEST ",
  email: "osoba.testowa@example.test",
} as const;
