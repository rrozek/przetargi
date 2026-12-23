// What „Połącz asystenta AI” may say about the apps of an account (no DOM): one consent table serves both sites.
import type { PanelCommon } from "../../../src/panel-api.ts"; // not ./api.ts: the root tests import this file without the DOM

type Client = PanelCommon["clients"][number];

/** The apps allowed on this site: a consent given only on the other site says nothing about this site's connector. */
export const allowedHere = (clients: Client[]) => clients.filter((c) => c.here);

/** What „Odłącz” ends, said in its confirmation: for an account of both sites (`otherPanel` set) both, as one consent serves them. */
export const loses = (connect: { loses: string; losesBoth: string }, otherPanel: string | null) => (otherPanel === null ? connect.loses : connect.losesBoth);

/** Said under the recording switch to an account of both sites: the switch is one per account (a legal control: the
 * owner's words of 2026-12-21, exactly). Null for an account of one site. */
export const recordingCovers = (otherPanel: string | null) => (otherPanel === null ? null : "Ustawienie działa dla obu serwisów: przetargi i dotacje.");
