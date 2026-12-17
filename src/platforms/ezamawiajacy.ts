// ezamawiajacy.pl (Marketplanet eZam), one subdomain per buyer. A tender's public page,
// /pn/<client>/demand/notice/public/<notice>/details, is server-rendered and lists its files. BZP's platform_url is
// either a direct demand link (/pn/<client>/demand/<demand>/notice/public/details, a redirect to the notice page) or
// only the buyer's root, HomeServlet or /app/login. Neither the pages nor the lists carry the BZP number, so identity
// is `match.pick` on deadline and title. A direct link is taken when its page passes it (buyers copy last year's link
// into this year's notice); else, and for a root, the buyer's public lists of PZP proceedings (open, in progress,
// archive) are all read and `match.pick` chooses among every row read. Unexpected markup throws an Error, never a
// final reason. Download tokens are bound to the session that rendered the page: the URLs are only valid in the same
// Http run.
import type { Document, Element } from "domhandler";
import { nextElementSibling } from "domutils";
import _ from "lodash";
import { Found, Unsupported, type Doc, type Getter, type Mode, type Page, type Tender } from "./core.ts";
import { all, dom, one, text } from "./html.ts";
import * as match from "./match.ts";

export const DOMAINS = ["ezamawiajacy.pl"];
export const MODE: Mode = "auto";

const PAGE_SIZE = 100;
const LISTS = ["current", "during", "expired"]; // open, in progress (W toku), archive (cancelled ones go there at once)
const PAGES = 3; // per list; the archive (newest publication first) is read only back to about the notice
const ARCHIVE_REACH = { days: 30 }; // archive pages are read until their rows are this much older than the notice
const SHARED = "Dokumenty udostępnione"; // folders: some hold the design documents
const NOT_TENDER_FOLDERS = ["Informacja z otwarcia ofert", "Informacje o wynikach", "Kwota przeznaczona na sfinansowanie zamówienia"];
const NOT_TENDER_FOLDER_PREFIX = "Publiczna Sesja Otwarcia Ofert"; // "… - <bidder>"
const UP = "W górę"; // the row leading out of a folder
const DEADLINE_LABEL = "Data składania ofert";

const DEMAND = /\/pn\/[^/]+\/demand\/(?:\d+\/notice\/public|notice\/public\/\d+)\/details/;
const NOTICE = /\/pn\/[^/]+\/demand\/notice\/public\/\d+\/details$/;
const CLIENT_PATH = /^\/pn\/([^/]+)\//;
const CLIENT_LINK = /\/pn\/([^/"'?]+)\/demand\/notice\/publicpzp\/current\/list/;
// in a file row's inline script: what the row opens
const FILE_URL = /downloadPostUrl:\s*'(\/repository\/download\/[A-Za-z0-9]+)'/;
const FOLDER_URL = /enterFolderUrl:\s*'(\/pn\/[^']*\?folder=[0-9a-fA-F]+)&?'/;
const GENERATED = /downloadUrl:\s*'\/pn\//; // contact data / notice print-out, not a file

/** An element written without attributes (`<h2>`): the platform's own headings, not a widget's. */
const bare = (el: Element) => Object.keys(el.attribs).length === 0;

export type ListRow = Record<string, string> & { id: string };

/** The rows of a public list: {id, number, name, publicationDate, stageEndDate, ...} by grid column. */
export function parseList(body: string): ListRow[] {
  const doc = dom(body);
  const cols = all("th[data-mpgrid-id]", doc)
    .map((th) => th.attribs["data-mpgrid-id"])
    .filter((c) => /^\w+$/.test(c));
  if (cols.length === 0) {
    if (all('div[class="no_content_info"]', doc).some((d) => text(d) === "Brak wyników")) return [];
    throw new Error("list page without its grid header or the empty-list note");
  }
  if (!["name", "stageEndDate", "publicationDate"].every((c) => cols.includes(c))) {
    throw new Error(`list columns changed: ${cols.join(", ")}`);
  }
  return all('tr[class="dataRow"][id]', doc)
    .filter((tr) => /^\d+$/.test(tr.attribs.id))
    .map((tr) => ({ ..._.zipObject(cols, all(":scope > td", tr).map(text)), id: tr.attribs.id }) as ListRow);
}

/** The files (in page order) and the tender-document folder URLs on a notice page, only under the `sections`
 * headings when given. */
export function parsePage(body: string, pageUrl: string, sections?: readonly string[]): [Doc[], string[]] {
  const docs: Doc[] = [];
  const folders: string[] = [];
  let section = "";
  for (const el of all('h2, tr[class="fileDataRow"][id]', dom(body))) {
    if (el.name === "h2") {
      if (bare(el)) section = text(el);
      continue;
    }
    if (sections && !sections.includes(section)) continue;
    const cell = one('td[class="text long"]', el);
    const name = cell ? text(cell) : "";
    const script = all("script", el).map(text).join(" ");
    const f = FILE_URL.exec(script);
    const d = FOLDER_URL.exec(script);
    if (f && name) {
      docs.push({ name, url: new URL(f[1] + "?openInBrowser=true", pageUrl).href });
    } else if (d && name) {
      if (section === SHARED && !NOT_TENDER_FOLDERS.includes(name) && !name.startsWith(NOT_TENDER_FOLDER_PREFIX)) {
        folders.push(new URL(d[1], pageUrl).href);
      }
    } else if (name && name !== UP && !GENERATED.test(script)) {
      throw new Error(`file row ${JSON.stringify(name)} without a download, folder or preview link on ${pageUrl}`);
    }
  }
  return [docs, folders];
}

/** The notice's title: the bare h2 opening the page's box header. */
const title = (doc: Document) => all('div[class="box-header"] > h2:first-child', doc).find(bare) ?? null;

async function noticePage(http: Getter, url: string): Promise<Page> {
  const r = await http.get(url);
  if (r.status !== 200 || !NOTICE.test(new URL(r.url).pathname)) {
    throw new Unsupported("not_found", `HTTP ${r.status} for ${url}, ended on ${new URL(r.url).pathname}`);
  }
  const doc = dom(r.text);
  const documents = all("h2", doc).some((h) => bare(h) && /[Dd]okumenty/.test(text(h)));
  if (!documents || title(doc) === null) {
    throw new Error(`notice page without its title or a documents section: ${r.url}`);
  }
  return r;
}

/** The notice page's files, and those of its tender-document folders (one request each). */
async function documents(http: Getter, r: Page): Promise<Found> {
  const [docs, folders] = parsePage(r.text, r.url);
  for (const folder of folders) {
    const f = await http.get(folder);
    if (f.status !== 200) throw new Error(`HTTP ${f.status} for the folder ${folder}`);
    const [inside, sub] = parsePage(f.text, r.url, [SHARED]);
    if (sub.length > 0) throw new Error(`a folder inside the folder ${folder}`);
    docs.push(...inside);
  }
  return new Found(r.url, _.uniqBy(docs, (d) => d.url));
}

/** A notice page as a row for `match.pick`: its title and its offer deadline. */
function pageRow(r: Page): match.Row<string> {
  const doc = dom(r.text);
  const m = all("span", doc)
    .filter((s) => text(s).includes(DEADLINE_LABEL))
    .map((s) => nextElementSibling(s))
    .map((el) => el?.name === "section" && bare(el) && /^\d{4}-\d\d-\d\d \d\d:\d\d/.exec(text(el)))
    .find(Boolean);
  if (!m) throw new Error(`notice page without the offer deadline: ${r.url}`);
  return { key: r.url, title: text(title(doc)!), deadline: m[0] };
}

/** The buyer's client name (not always the subdomain), from a /pn/<client>/ path or its HomeServlet links. */
async function clientName(http: Getter, t: Tender): Promise<string> {
  const m = CLIENT_PATH.exec(new URL(t.url).pathname);
  if (m) return m[1];
  const r = await http.get(new URL("/servlet/HomeServlet", t.url).href);
  if (r.status === 404) throw new Unsupported("not_found", `no buyer at ${new URL(t.url).hostname}`);
  const link = r.status === 200 ? all("a[href]", dom(r.text)).map((a) => CLIENT_LINK.exec(a.attribs.href)).find(Boolean) : null;
  if (!link) throw new Error(`HTTP ${r.status}, no link to the PZP list on ${r.url}`);
  return link[1];
}

/** Every row of the buyer's PZP lists (the archive back to about the notice), de-duplicated by notice id. */
async function listed(http: Getter, t: Tender, client: string): Promise<ListRow[]> {
  const rows = new Map<string, ListRow>();
  const reach = t.publishedAt.toZonedDateTimeISO("UTC").subtract(ARCHIVE_REACH).toInstant();
  for (const kind of LISTS) {
    let page = 0;
    for (; page < PAGES; page++) {
      const r = await http.get(new URL(`/pn/${client}/demand/notice/publicpzp/${kind}/list`, t.url).href, {
        GD_pagesize: PAGE_SIZE,
        GD_pagestart: page * PAGE_SIZE,
      });
      if (r.status !== 200) throw new Error(`HTTP ${r.status} for the ${kind} list of ${client}`);
      const got = parseList(r.text);
      for (const x of got) if (!rows.has(x.id)) rows.set(x.id, x);
      const dates = got.map((x) => match.parseWarsaw(x.publicationDate ?? "")).filter((p) => p !== null);
      const oldest = _.minBy(dates, (p) => p.epochNanoseconds);
      const past = oldest === undefined || Temporal.Instant.compare(oldest, reach) < 0;
      if (got.length < PAGE_SIZE || (kind === "expired" && past)) break;
    }
    if (page === PAGES) throw new Error(`the ${kind} list of ${client} is longer than ${PAGES} pages`);
  }
  return [...rows.values()];
}

export async function find(t: Tender, http: Getter): Promise<Found> {
  const want = match.needDeadline(t);
  if (DEMAND.test(new URL(t.url).pathname)) {
    const r = await noticePage(http, t.url);
    if (match.pick(t, [pageRow(r)])) return documents(http, r);
  }
  const client = await clientName(http, t);
  const rows = (await listed(http, t, client)).map((x) => ({ key: x.id, title: x.name ?? "", deadline: x.stageEndDate ?? null }));
  const row = match.pick(t, rows);
  if (row === null) {
    throw new Unsupported("not_found", `${client}: no single listed proceeding with the deadline ${want} and this title`);
  }
  return documents(http, await noticePage(http, new URL(`/pn/${client}/demand/notice/public/${row.key}/details`, t.url).href));
}
