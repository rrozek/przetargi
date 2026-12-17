// eb2b.com.pl (ADR 0002): one multi-tenant application on `<buyer>.eb2b.com.pl`, auction ids global to all buyers.
// The platform keeps no BZP number, so an auction is the notice's only by `match.pick` (one of its offer deadlines
// equals the notice's current one, and its name is the clear best title). A `/…-preview-auction.html/<id>` link names
// a candidate, checked on its public preview page; without one, or when it does not match, the buyer's auction list
// is searched by a title fragment, else `not_found`. The documents are the auction's anonymous attachment list. An
// answer of any other shape throws an Error: a changed platform shows as an error, not as a miss. [recon 2026-12-10]
import _ from "lodash";
import { z } from "zod";
import { Found, hostIn, https, Unsupported, type Doc, type Getter, type Mode, type Page, type Tender } from "./core.ts";
import * as match from "./match.ts";

// downloads answer 302 to a presigned S3 URL valid for 20 minutes on this exact host (its own politeness key)
export const DOMAINS = ["eb2b.com.pl", "eb2b-platforma.s3.eu-central-1.amazonaws.com"];
export const MODE: Mode = "auto";

const AGGREGATOR = "platforma"; // serves every buyer's auctions; also used for a missing subdomain
const NOT_BUYER = ["platforma", "www"];
const PAGE = 50;
const AUCTION_ID = /\/(?:open|bidder|organizer|admin)-preview-auction\.html\/(\d+)/;
const PREVIEW = /App\.initController\("AuctionPreviewOpen",\s*/; // the preview page's embedded auction JSON (a script)
const NOT_FOUND = "Nie odnaleziono postępowania"; // the page any route answers for an unknown auction id
const SPLIT = /[",;:()„”–\-.]+/;

const Stage = z.looseObject({ end_date: z.unknown().optional(), is_deleted: z.unknown().optional() });
const Auction = z.looseObject({
  id: z.unknown().optional(),
  name: z.string().nullish(),
  stage: Stage.nullish(),
  Stages: z.array(Stage).nullish(),
  participation_requests_deadline: z.unknown().optional(),
});
type Auction = z.infer<typeof Auction>;
const Attachment = z.looseObject({
  id: z.unknown().optional(),
  name: z.string(),
  extension: z.string().nullish(),
  is_current: z.unknown().optional(),
  is_active: z.unknown().optional(),
  is_public: z.unknown().optional(),
});
const Answer = z.looseObject({ success: z.literal(true), data: z.array(z.unknown()) });

export async function find(t: Tender, http: Getter): Promise<Found> {
  match.needDeadline(t);
  const host = buyerHost(t.url);
  const m = AUCTION_ID.exec(new URL(t.url).pathname);
  const linked = m ? Number(m[1]) : null;
  let auction: number;
  if (linked !== null && match.pick(t, rows(await preview(host, linked, http), linked))) auction = linked;
  else auction = await search(t, host, http);
  const files = answer(await http.get(https(host, "/auction/auction/list-attachment"), { id: auction, deleted: 0 }));
  if (files === null) throw new Unsupported("not_found", `auction ${auction}: no attachment list`);
  return new Found(https(host, `/open-preview-auction.html/${auction}`), docs(host, files)); // none: no_documents
}

/** The buyer's subdomain in `u`, or the aggregator for www, the bare domain or a host not under eb2b.com.pl. */
export function buyerHost(u: string): string {
  const host = URL.parse(u)?.hostname ?? "";
  // 'www.amwsinevia.eb2b.com.pl' -> 'amwsinevia'
  const label = hostIn(host, DOMAINS.slice(0, 1))
    ? _.trimEnd(host.slice(0, host.length - DOMAINS[0].length), ".").split(".").at(-1)!
    : "";
  return `${label && !NOT_BUYER.includes(label) ? label : AGGREGATOR}.${DOMAINS[0]}`;
}

/** The `data` rows of a JSON answer {"success": true, "data": [...]}, or null for the "no such auction" page. */
function answer(r: Page): unknown[] | null {
  const type = r.headers.get("content-type") ?? "";
  if (r.status === 200 && type.includes("html") && r.text.includes(NOT_FOUND)) return null;
  let d: unknown = null;
  try {
    d = r.status === 200 && type.includes("json") ? r.json() : null;
  } catch {
    d = null;
  }
  const ok = Answer.safeParse(d);
  if (!ok.success) throw new Error(`unexpected answer from ${r.url}: HTTP ${r.status} ${JSON.stringify(r.text.slice(0, 100))}`);
  return ok.data.data;
}

/** The JSON value `text` holds from `start` up to a closing parenthesis (the script's call), else undefined. */
function argument(text: string, start: number): unknown {
  for (let end = text.indexOf(")", start); end >= 0; end = text.indexOf(")", end + 1)) {
    try {
      return JSON.parse(text.slice(start, end));
    } catch {
      // the ')' is inside the value: try the next one
    }
  }
  return undefined;
}

/** The auction embedded in its public preview page, or null for an unknown id. */
async function preview(host: string, auction: number, http: Getter): Promise<Auction | null> {
  const r = await http.get(https(host, `/open-preview-auction.html/${auction}`));
  const m = r.status === 200 ? PREVIEW.exec(r.text) : null;
  if (m === null) {
    if (r.status === 200 && r.text.includes(NOT_FOUND)) return null;
    throw new Error(`unexpected preview of auction ${auction}: HTTP ${r.status}`);
  }
  const embedded = z.looseObject({ auction: Auction }).safeParse(argument(r.text, m.index + m[0].length));
  if (!embedded.success) throw new Error(`no auction JSON in the preview of auction ${auction}`);
  return embedded.data.auction;
}

/** The current, public attachments in listing order, named as the listing shows them. */
export function docs(host: string, rows: unknown[]): Doc[] {
  const out = new Map<string, Doc>();
  for (const a of z.array(Attachment).parse(rows)) {
    if (a.is_current === false || a.is_active === false || a.is_public === false) continue; // replaced or withdrawn
    const u = https(host, `/auction/auction/download-attachment/id/${a.id}`);
    const name = a.extension ? `${a.name}.${a.extension}` : a.name;
    if (!out.has(u)) out.set(u, { name: name.split(/\s+/u).filter(Boolean).join(" "), url: u });
  }
  return [...out.values()];
}

/** The id of the one auction in the buyer's list, filtered by title fragments, that matches the notice. */
async function search(t: Tender, host: string, http: Getter): Promise<number> {
  const seen: match.Row<unknown>[] = [];
  for (const term of searchTerms(t.title)) {
    // the platform's ExtJS filter, spaced as the recorded requests send it
    const filter = `[{"property": "name", "value": ${JSON.stringify(term)}}]`;
    const q = { page: 1, start: 0, limit: PAGE, filter };
    const listed = answer(await http.get(https(host, "/auction/auction/list"), q));
    if (listed === null) throw new Error(`no auction list on ${host}`);
    seen.push(...z.array(Auction).parse(listed).flatMap((a) => rows(a)));
    const found = match.pick(t, seen);
    if (found !== null) return Number(found.key);
  }
  throw new Unsupported("not_found", `no single auction on ${host} matches ${t.bzpNumber} on deadline and title`);
}

/** One row per offer deadline of an auction (a list row's `stage`, a preview's `Stages`, the participation-requests
 * deadline); none for an unknown auction. */
function rows(auction: Auction | null, key: unknown = null): match.Row<unknown>[] {
  if (!auction) return [];
  const stages = [auction.stage ?? {}, ...(auction.Stages ?? []).filter((s) => !s.is_deleted)] as { end_date?: unknown }[];
  const ends = [...stages.map((s) => s.end_date), auction.participation_requests_deadline];
  return ends
    .filter(Boolean)
    .map((d) => ({ key: key === null ? auction.id : key, title: auction.name ?? "", deadline: String(d) }));
}

/** The title without a leading case mark, quotes or extra whitespace (the name filter is a literal substring). */
function cleanTitle(title: string): string {
  return _.trim(title.split(/\s+/u).filter(Boolean).join(" ").replace(match.CASE_MARK, ""), " \"„”,'’`");
}

/** Name-filter fragments for the list's case-insensitive substring filter: the first five words of the longest piece
 * of the title between punctuation, then its last three words when it is longer than six. */
export function searchTerms(title: string): string[] {
  const pieces = _.orderBy(
    cleanTitle(title)
      .split(SPLIT)
      .map((p) => p.trim())
      .filter(Boolean),
    (p) => p.length,
    "desc",
  );
  if (pieces.length === 0) return [];
  const words = pieces[0].split(/\s+/u).filter(Boolean);
  return _.uniq([words.slice(0, 5).join(" "), ...(words.length > 6 ? [words.slice(-3).join(" ")] : [])]);
}
