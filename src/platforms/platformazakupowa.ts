// platformazakupowa.pl (Open Nexus) adapter (ADR 0002). A notice links either a transaction page, `/transakcja/<id>`,
// or a buyer's profile, `/pn/<slug>[/proceedings]`, resolved through the buyer's JSON search by title and deadline.
// The transaction page shows the offer deadline and lists every public file in `table#allAttachmentsTable`; a first
// visit without a session cookie passes an anonymous OAuth `prompt=none` bounce through accounts.opennexus.com, which
// `Http` follows with its cookie jar.
//
// A page is this tender only when `match.pick` takes it (deadline equal, title unambiguous); a later platform deadline
// is never taken: an extension not in BZP is `not_found` until a BZP update notice moves the tender's deadline. Markup
// or JSON without the expected skeleton throws an Error (recorded as an error and retried), never a final
// `Unsupported`.
import { isComment, isText, type Document } from "domhandler";
import { filter, nextElementSibling, textContent } from "domutils";
import { z } from "zod";
import { Found, hostIn, Unsupported, type Doc, type Getter, type Mode, type Tender } from "./core.ts";
import { all, dom, one, text } from "./html.ts";
import * as match from "./match.ts";

export const DOMAINS = ["platformazakupowa.pl", "opennexus.com"]; // the anonymous SSO bounce on a first visit
// its operator refused in writing (2026-12-18) any automated retrieval beyond its public CSV: never a request; `find`
// stays for a future paid API agreement and is unreachable in this mode (ADR 0002 D11)
export const MODE: Mode = "link";

const TRANSACTION = /^\/transakcja\/(\d+)\/?$/;
const BUYER = /^\/pn\/([^/?#]+)/;
const BUYER_LINK = /^\/pn\/([^/?#]+)$/; // the buyer's profile, linked from every transaction page
const PAGE_ID = /^ID:[ \t\r\n]*(\d+)\s*$/; // the h1's info box; the proceeding's reference and name follow it
const DUE_MARK = "OFFERS SUBMITTING DEADLINE"; // the comment before the deadline's list item
const ENDS_AT = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;
const LATE_STATUSES = ["closed", "canceled"]; // searched only when nothing at all came back
const QUERY_WORDS = 4; // the search is a literal substring match: a short prefix survives small title differences
const CUT = /[:\-–—„”"()]/;
const MAX_PAGES = 3; // 20 results each; one request per page costs the platform's Crawl-delay

type Origin = string; // the tender URL's origin: 'https://platformazakupowa.pl'

export async function find(t: Tender, http: Getter, now: Temporal.Instant): Promise<Found> {
  const want = match.needDeadline(t);
  const u = new URL(t.url);
  const origin = u.origin;
  let tid: number | null = null;
  let html: string | null = null;
  let page = "";
  let slug: string;
  const m = TRANSACTION.exec(u.pathname);
  const b = BUYER.exec(u.pathname);
  if (m) {
    tid = Number(m[1]);
    [page, html] = await transaction(http, origin, tid);
    const doc = dom(html);
    if (match.pick(t, [pageRow(tid, doc)])) return new Found(page, attachments(doc, page));
    const link = buyerLink(doc);
    if (link === null) throw new Unsupported("not_found", `${page} is not this tender and names no buyer profile`);
    slug = link; // a wrong link on the notice: look the tender up on its buyer's profile
  } else if (b) {
    slug = b[1];
  } else {
    throw new Unsupported("bad_url", t.url);
  }
  const found = await search(t, slug, http, origin, now);
  if (found !== tid) [page, html] = await transaction(http, origin, found);
  const doc = dom(html!);
  if (found === tid || !match.pick(t, [pageRow(found, doc)])) {
    throw new Unsupported("not_found", `${page} does not confirm the deadline ${want} and title`);
  }
  return new Found(page, attachments(doc, page));
}

async function transaction(http: Getter, origin: Origin, tid: number): Promise<[string, string]> {
  const page = new URL(`/transakcja/${tid}`, origin).href;
  const r = await http.get(page);
  if (r.status !== 200 || !TRANSACTION.test(new URL(r.url).pathname)) {
    throw new Unsupported("not_found", `HTTP ${r.status} for ${page} (final ${r.url})`);
  }
  const id = pageId(dom(r.text));
  if (id === null) throw new Error(`no 'ID:' marker on ${page}`);
  if (Number(id[0]) !== tid) throw new Unsupported("not_found", `${page} shows ID ${id[0]}`);
  return [page, r.text];
}

/** The h1's [id, proceeding reference and name]: the info box's ID and the text right after it. */
function pageId(doc: Document): [string, string] | null {
  for (const box of all("span.info-box", doc)) {
    const m = PAGE_ID.exec(textContent(box).trim());
    if (!m) continue;
    const after = box.next && isText(box.next) ? box.next.data : "";
    return [m[1], after.replace(/^\s*:?/, "")];
  }
  return null;
}

function buyerLink(doc: Document): string | null {
  for (const el of all("[href]", doc)) {
    const m = BUYER_LINK.exec(el.attribs.href);
    if (m) return m[1];
  }
  return null;
}

/** The transaction page as a row for `match.pick`: the h1's proceeding name and the offer deadline it shows. */
function pageRow(tid: number, doc: Document): match.Row<number> {
  return { key: tid, title: pageId(doc)![1], deadline: due(doc) };
}

/** The offer deadline the page shows, 'YYYY-MM-DD HH:MM' in Europe/Warsaw: the list item after DUE_MARK. */
function due(doc: Document): string {
  const [mark] = filter((n) => isComment(n) && n.data.trim() === DUE_MARK, doc, true, 1);
  const item = mark && nextElementSibling(mark);
  const day = item && one(".proceeding-info-date", item);
  const time = item && one(".proceeding-info-time", item);
  const d = day && /^\d{4}-\d{2}-\d{2}$/.exec(text(day));
  const h = time && /^\d{2}:\d{2}/.exec(text(time));
  if (!d || !h) throw new Error("no offer deadline on the transaction page");
  return `${d[0]} ${h[0]}`;
}

// --- buyer search -------------------------------------------------------------------------------------------------

/** The search prefix: whitespace collapsed, leading quotes dropped, cut at the first punctuation, first words. */
export function query(title: string): string {
  const t = title.split(/\s+/u).filter(Boolean).join(" ").replace(/^[ :\-–—„”"()]+/, "");
  return t.split(CUT)[0].split(/\s+/u).filter(Boolean).slice(0, QUERY_WORDS).join(" ");
}

/** The transaction id of the tender on the buyer's profile: `match.pick` over the results, status by status, deciding
 * at the first status that lists a result with the notice's deadline; `closed` and `canceled` are read only when
 * nothing at all came back, and `ended` only for a deadline in the past (an ended proceeding's always is). */
export async function search(t: Tender, slug: string, http: Getter, origin: Origin, now: Temporal.Instant): Promise<number> {
  const q = query(t.title);
  const want = match.minute(t.deadline);
  if (!q) throw new Unsupported("not_found", `no search words in ${JSON.stringify(t.title)}`);
  const statuses = Temporal.Instant.compare(t.deadline!, now) > 0 ? ["active"] : ["active", "ended"];
  const rows: match.Row<number>[] = [];
  let seen = false;
  for (const status of [...statuses, ...LATE_STATUSES]) {
    if (LATE_STATUSES.includes(status) && seen) break;
    for (let n = 1; n <= MAX_PAGES; n++) {
      const [auctions, last] = await searchPage(http, origin, slug, status, n, q);
      seen ||= auctions.length > 0;
      rows.push(...auctions.map((a) => ({ key: a.id, title: a.name, deadline: a.ends_at })));
      if (n >= last) break;
    }
    if (rows.some((r) => r.deadline === want)) break;
  }
  const found = match.pick(t, rows);
  if (found === null) {
    throw new Unsupported(
      "not_found",
      `${rows.length} results for ${JSON.stringify(q)} on /pn/${slug}: none alone due ${want} with this title`,
    );
  }
  return found.key;
}

const SearchAnswer = z.looseObject({
  auctions: z.array(z.looseObject({ id: z.unknown().optional(), name: z.unknown().optional(), ends_at: z.unknown().optional() })),
  page: z.looseObject({ last: z.unknown().optional() }).nullish(),
});

async function searchPage(
  http: Getter, origin: Origin, slug: string, status: string, n: number, q: string,
): Promise<[{ id: number; name: string; ends_at: string }[], number]> {
  const params = { status, page: n, query: q, "sort-field": "", "sort-type": "" };
  const r = await http.get(new URL(`/pn/${slug}/proceedings/ajax`, origin).href, params);
  if (r.status !== 200) throw new Unsupported("not_found", `HTTP ${r.status} for the search on /pn/${slug}`);
  const type = r.headers.get("content-type");
  if (!(type ?? "").includes("json")) throw new Error(`the search on /pn/${slug} answered ${type}, not JSON`);
  const data = SearchAnswer.safeParse(r.json());
  if (!data.success) throw new Error(`no 'auctions' list in the search answer on /pn/${slug}`);
  const auctions = data.data.auctions.filter((a) => a.id && a.name) as { id: number; name: string; ends_at: unknown }[];
  for (const a of auctions) {
    if (!ENDS_AT.test(typeof a.ends_at === "string" ? a.ends_at : "")) {
      throw new Error(`ends_at ${JSON.stringify(a.ends_at)} of ${a.id} on /pn/${slug} is not 'YYYY-MM-DD HH:MM'`);
    }
  }
  return [auctions as { id: number; name: string; ends_at: string }[], Number(data.data.page?.last || 1)];
}

// --- attachment list ----------------------------------------------------------------------------------------------

/** Rows of table#allAttachmentsTable's tbody: (text of each cell, href of the row's a.proceeding-file-download). */
function table(doc: Document): [string[], string | null][] {
  const t = one("table#allAttachmentsTable", doc);
  if (t === null) throw new Error("no table#allAttachmentsTable on the transaction page");
  const rows = all(":scope > tbody > tr", t).map((tr): [string[], string | null] => [
    all(":scope > td", tr).map(text),
    all("a.proceeding-file-download", tr).at(-1)?.attribs.href ?? null,
  ]);
  if (rows.length > 0 && !rows.some(([, href]) => href)) {
    throw new Error("no a.proceeding-file-download in any attachment row");
  }
  return rows;
}

/** The listed files in platform order, de-duplicated by URL; a row without a download link (withdrawn) is skipped,
 * and so is a link off the platform's domains or not https. */
export function attachments(html: string | Document, page: string): Doc[] {
  const docs: Doc[] = [];
  const seen = new Set<string>();
  for (const [cells, href] of table(typeof html === "string" ? dom(html) : html)) {
    const name = cells[0] ?? "";
    if (!name || !href) continue;
    const u = URL.parse(href.trim(), page);
    if (!u || u.protocol !== "https:" || !hostIn(u.hostname, DOMAINS) || seen.has(u.href)) continue;
    seen.add(u.href);
    docs.push({ name, url: u.href });
  }
  return docs;
}
