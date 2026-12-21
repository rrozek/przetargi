// What „Połącz Claude” may say about the apps of an account (no DOM): one consent table serves both sites.
import type { PanelCommon } from "../../../src/panel-api.ts"; // not ./api.ts: the root tests import this file without the DOM

type Client = PanelCommon["clients"][number];

/** The apps allowed on this site: a consent given only on the other site says nothing about this site's connector. */
export const allowedHere = (clients: Client[]) => clients.filter((c) => c.here);

/** What „Odłącz” ends, said in its confirmation: for an account of both sites (`otherPanel` set) both, as one consent serves them. */
export const loses = (connect: { loses: string; losesBoth: string }, otherPanel: string | null) => (otherPanel === null ? connect.loses : connect.losesBoth);
