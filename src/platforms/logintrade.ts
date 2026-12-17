// logintrade.net (ADR 0002): one subdomain per buyer (a broker subdomain may host several). A tender's public page is
// `/zapytania_email,<id>,<hash32>.html`; BZP's `platform_url` is that page, or the buyer's root or a list page. The
// buyer's statutory proceedings are on `/rejestracja/ustawowe.html` (newest first, `?szukaj=` searches title and case
// mark); `/rejestracja/przetargi.html` lists non-statutory ones and is never where a BZP tender is. Few pages carry the
// BZP number, so identity is `match.pick` on deadline and title, on list rows or on the tender page itself (one buyer
// had six tenders with one deadline and titles that contain each other). Documents are the `#attachmentList` and
// `#attachmentListQuestion` entries, downloaded through `DocumentService,getAttachmentUnlogged,<token>.html`; a link
// without `Unlogged` or an access pre-check (`data-sprawdz-dostep`) is a login wall. A wrong id or hash redirects to
// the buyer's root. A page whose known skeleton is there but yields nothing throws an Error (a layout change, recorded
// as an error), never a final not_found.
import type { Element } from "domhandler";
import { textContent } from "domutils";
import { Found, https, Unsupported, type Doc, type Getter, type Mode, type Tender } from "./core.ts";
import { all, dom, leading, squash } from "./html.ts";
import * as match from "./match.ts";

export const DOMAINS = ["logintrade.net"];
export const MODE: Mode = "on_demand"; // robots.txt disallows /DocumentService; no term forbids it (ADR 0002 D11)

const DETAIL = /zapytania_email,(\d+),([0-9a-f]{32})/;
export const LIST_PATH = "/rejestracja/ustawowe.html";
const SECTIONS = ["attachmentList", "attachmentListQuestion"];
const UNLOGGED = "DocumentService,getAttachmentUnlogged,";
const SEARCH_WORDS = 4;

export interface ListRow {
  url: string;
  title: string;
  znak: string;
  deadline: string;
}

export async function find(t: Tender, http: Getter): Promise<Found> {
  const host = new URL(t.url).hostname;
  if (host.split(".").length < 3 || host.startsWith("www.")) throw new Unsupported("bad_url", t.url); // no buyer subdomain
  match.needDeadline(t);
  const m = DETAIL.exec(t.url);
  let direct: string | null = null;
  let d: Detail | null = null;
  if (m) {
    // a direct link counts only if its page is this tender; else (bad hash, another tender) the buyer's list
    direct = detailUrl(host, m[1], m[2]);
    d = await fetchDetail(http, direct);
    if (d !== null && match.pick(t, [d.row(direct)])) return d.found(direct);
  }
  const page = await resolve(t, host, http);
  // the list row that names `page` passed `pick` on its own title and deadline: when that is the direct link whose
  // header did not, the list decides and the page already fetched is used
  if (page !== direct) d = await fetchDetail(http, page);
  if (d === null) throw new Unsupported("not_found", `${page} is not a tender page`);
  return d.found(page);
}

const detailUrl = (host: string, id: string, hash: string) => https(host, `/zapytania_email,${id},${hash}.html`);

/** The parsed tender page, or null when the URL does not answer with it (a bad id or hash redirects to root). */
async function fetchDetail(http: Getter, page: string): Promise<Detail | null> {
  const r = await http.get(page);
  if (r.status !== 200 || r.url !== page) return null;
  return parseDetail(r.text, page);
}

/** The detail URL of `t` on the buyer's statutory list: `match.pick` over page 1 and, unless page 1 holds a row with
 * an equal title and the notice's deadline, the search by title words (page 1 holds only the 30 newest rows, and a
 * wider title of another tender may be among them). */
export async function resolve(t: Tender, host: string, http: Getter): Promise<string> {
  const lst = https(host, LIST_PATH);
  const r = await http.get(lst);
  if (r.status !== 200) throw new Unsupported("not_found", `${lst} answered ${r.status}`);
  const rows = parseList(r.text).map(row);
  const query = searchQuery(t.title);
  let found = match.pick(t, rows);
  if (!(found && match.score(t.title, found.title).equal) && query.split(" ").filter(Boolean).length >= 2) {
    const s = await http.get(lst, { szukaj: query });
    if (s.status === 200) found = match.pick(t, [...rows, ...parseList(s.text).map(row)]);
  }
  if (found === null) throw new Unsupported("not_found", `no single row on ${lst} matches title and deadline`);
  const m = DETAIL.exec(found.key)!;
  return detailUrl(host, m[1], m[2]);
}

/** A list row or a tender page as a row for `match.pick`: the title without the buyer's case mark in front. */
export function row(x: ListRow): match.Row<string> {
  const title = x.znak && x.title.startsWith(x.znak) ? x.title.slice(x.znak.length) : x.title;
  return { key: x.url, title, deadline: x.deadline };
}

// --- list page ---

const classes = (el: Element) => (el.attribs.class ?? "").split(/\s+/).filter(Boolean);

/** [{url, title, znak, deadline}] for every tender row of `table.przetargi`; the deadline as on the page (Warsaw,
 * minutes). Throws when the list table is missing, or has tender rows of which none parses (a layout change). */
export function parseList(html: string): ListRow[] {
  const tables = all("table.przetargi", dom(html));
  if (tables.length === 0) throw new Error("no table.przetargi on the list page");
  const rows: ListRow[] = [];
  let tenderRows = 0;
  for (const tr of all("tr", tables)) {
    const by = new Map<string, [string, string | null][]>();
    for (const td of all(":scope > td", tr)) {
      const cell: [string, string | null] = [squash(textContent(td)), all("a[href]", td)[0]?.attribs.href ?? null];
      for (const c of ["przetarg", "przetarg_znak", "data"]) {
        if (classes(td).includes(c)) by.set(c, [...(by.get(c) ?? []), cell]);
      }
    }
    if (!by.get("przetarg")?.length) continue;
    tenderRows++;
    const [title, href] = by.get("przetarg")![0];
    const data = by.get("data") ?? [];
    if (!href || !DETAIL.test(href) || data.length < 2) continue;
    rows.push({ url: href, title, znak: by.get("przetarg_znak")?.[0][0] ?? "", deadline: data[1][0] });
  }
  if (tenderRows > 0 && rows.length === 0) throw new Error(`${tenderRows} list rows, none parsed`);
  return rows;
}

// --- search ---

/** Words 2–5 of the title, quotes removed, words with abbreviation or list punctuation skipped. */
export function searchQuery(title: string): string {
  const words = title
    .replace(/[„”"'«»“]/g, " ")
    .split(/\s+/u)
    .filter((w) => w && !/[.:;()/]/.test(w));
  return (words.length > SEARCH_WORDS + 1 ? words.slice(1, 1 + SEARCH_WORDS) : words).join(" ");
}

// --- detail page ---

export class Detail {
  readonly title: string;
  readonly znak: string;
  readonly deadline: string;
  readonly docs: Doc[];
  readonly wall: string; // why a document needs a logged-in user, or ""

  constructor(title: string, znak: string, deadline: string, docs: Doc[], wall: string) {
    this.title = title;
    this.znak = znak;
    this.deadline = deadline;
    this.docs = docs;
    this.wall = wall;
  }

  row(page: string): match.Row<string> {
    return row({ url: page, title: this.title, znak: this.znak, deadline: this.deadline });
  }

  found(page: string): Found {
    if (this.wall) throw new Unsupported("login", `${this.wall} on ${page}`);
    return new Found(page, this.docs);
  }
}

/** The tender page: header fields and the documents in page order, de-duplicated by URL. Throws when the header or
 * the attachment list is missing, or an entry has no name or no document link (a layout change). */
export function parseDetail(html: string, page: string): Detail {
  const doc = dom(html);
  // the header: the first h2 from the first div.content-block-header on, and each h4.label's next div.value
  const order = all("div.content-block-header, h2, h4.label, div.value", doc);
  const start = order.findIndex((el) => el.name === "div" && classes(el).includes("content-block-header"));
  const title = start < 0 ? "" : (order.slice(start).filter((el) => el.name === "h2").map(leading).find(Boolean) ?? "");
  const labels = new Map<string, string>();
  let label: string | null = null;
  for (const el of order) {
    if (el.name === "h4" && leading(el)) label = leading(el);
    else if (el.name === "div" && classes(el).includes("value") && label && leading(el)) {
      if (!labels.has(label)) labels.set(label, leading(el));
      label = null;
    }
  }
  const deadline = labels.get("Termin składania");
  const sections = all("div[id]", doc).filter((el) => SECTIONS.includes(el.attribs.id));
  if (!title || !deadline || !sections.some((s) => s.attribs.id === "attachmentList")) {
    throw new Error(`tender page skeleton missing on ${page}`);
  }
  let wall = all("[data-sprawdz-dostep]", doc).some((el) => el.attribs["data-sprawdz-dostep"].trim())
    ? "access pre-check"
    : "";
  const docs: Doc[] = [];
  const seen = new Set<string>();
  for (const e of all(SECTIONS.map((s) => `div#${s} div.attachment`).join(", "), doc)) {
    const name = all("span.attachment-name", e).map(textContent).join("").trim();
    const hrefs = all("a[href]", e)
      .map((a) => a.attribs.href)
      .filter((h) => h.includes("DocumentService,"));
    if (hrefs.length === 0 || !name) {
      throw new Error(`attachment entry without ${hrefs.length ? "a name" : "a link"} on ${page}`);
    }
    if (hrefs.some((h) => !h.includes(UNLOGGED))) wall ||= "document link without anonymous access";
    const url = new URL(hrefs[0], page);
    if (url.protocol !== "https:") throw new Error(`document link ${url.href} on ${page}`);
    if (!seen.has(url.href)) {
      seen.add(url.href);
      docs.push({ name, url: url.href });
    }
  }
  return new Detail(title, labels.get("Znak sprawy") ?? "", deadline, docs, wall);
}
