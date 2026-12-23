// When the panel opens on its start guide (connect the assistant, the first conversation, done) instead of the tabs. Pure,
// so tests/panel-wizard.test.ts runs it under node:test; the component (components/wizard.tsx) only renders.

/** The query the auth service's sign-up sends a new account to: `/panel?start` (auth/src/server.mjs, WELCOME). */
export const START_PARAM = "start";
/** localStorage key: the person skipped or finished the guide in this browser. */
export const DISMISSED_KEY = "przetargi.start-guide.dismissed";

export interface WizardInput {
  /** The URL carries START_PARAM: the person just signed up. */
  start: boolean;
  /** The guide was skipped or finished in this browser. */
  dismissed: boolean;
  /** Any assistant of this account has called a tool. */
  connected: boolean;
  /** The account has a profile (the first conversation happened). */
  hasProfile: boolean;
}

/** The guide opens right after sign-up, and on later visits while no assistant is connected or there is no profile yet,
 * unless the person skipped it; the panel's „Połącz asystenta AI” tab reopens it any time. */
export function wizardOpens({ start, dismissed, connected, hasProfile }: WizardInput): boolean {
  if (start) return true;
  return !dismissed && (!connected || !hasProfile);
}

export type WizardStep = 0 | 1 | 2;

/** The step the guide opens on: connecting first, the first conversation once connected, done once both happened. */
export function firstStep({ connected, hasProfile }: Pick<WizardInput, "connected" | "hasProfile">): WizardStep {
  if (!connected) return 0;
  return hasProfile ? 2 : 1;
}
