// Procurement platforms where tender documents live (ADR 0002). One module per platform, each exactly `DOMAINS`
// (registrable domains; the first is its politeness key), `MODE` (one of MODES: how its documents may be read, D11) and
// `find(t, http, now): Promise<Found>`, throwing `Unsupported(reason)`. The interface types live in core.ts.
import _ from "lodash";
import * as eb2b from "./eb2b.ts";
import * as ezamawiajacy from "./ezamawiajacy.ts";
import * as ezamowienia from "./ezamowienia.ts";
import * as logintrade from "./logintrade.ts";
import * as platformazakupowa from "./platformazakupowa.ts";
import { hostIn, https, type Adapter } from "./core.ts";

export * from "./core.ts";

export const ADAPTERS: readonly Adapter[] = [ezamowienia, platformazakupowa, ezamawiajacy, logintrade, eb2b];
// every platform a notice may link: what `normalise` and `adapterFor` recognise
export const KNOWN_DOMAINS: readonly string[] = ADAPTERS.flatMap((a) => a.DOMAINS);
// every host Http may reach (R7): never a `link` platform's (ADR 0002 D11), so no code path can send it a request
export const DOMAINS: readonly string[] = ADAPTERS.filter((a) => a.MODE !== "link").flatMap((a) => a.DOMAINS);

// every URL-like token: optional (broken) scheme, a dotted host, an optional path up to a separator (a comma
// followed by a space separates two addresses; logintrade's own paths hold commas)
const URL_TOKEN = /(?:https?:\/{1,2}\s*)?((?:[a-z0-9-]+\.)+[a-z]{2,})(\/(?:[^\s;,]|,(?=[^\s,]))*)?/gi;
const PLACEHOLDER = ["xx"]; // 'https://xx.eb2b.com.pl' stands for "the buyer's subdomain"

/** The https URL on some adapter's domain in BZP's free-text `platform_url` (scheme missing or broken, several
 * addresses, prose around it, all upper case), preferring the longest path; null when there is none. */
export function normalise(platformUrl: string | null | undefined): string | null {
  if (!platformUrl) return null;
  const text = platformUrl === platformUrl.toUpperCase() ? platformUrl.toLowerCase() : platformUrl;
  const found: string[] = [];
  for (const m of text.matchAll(URL_TOKEN)) {
    const host = m[1].toLowerCase().replace(/\.+$/, "");
    const path = (m[2] ?? "/").replace(/\.+$/, "");
    if (hostIn(host, KNOWN_DOMAINS) && !PLACEHOLDER.includes(host.split(".")[0])) found.push(https(host, path));
  }
  return _.maxBy(found, (u) => new URL(u).pathname.length) ?? null; // the first of the longest
}

/** The adapter of `adapters` (a test's stub list, else ADAPTERS) whose DOMAINS hold `url`'s host, else null. */
export function adapterFor(url: string | null | undefined, adapters: readonly Adapter[] = ADAPTERS): Adapter | null {
  const host = URL.parse(url ?? "")?.hostname ?? "";
  return adapters.find((a) => hostIn(host, a.DOMAINS)) ?? null;
}
