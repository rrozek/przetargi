// e-Zamówienia (ezamowienia.gov.pl), the public procurement platform of UZP (ADR 0002).
//
// The tender page `/mp-client/search/list/<ocds id>` is an Angular shell with no data; the SPA reads a public JSON API
// under `/mp-readmodels/api` with no login, cookie or token. Every tender is keyed by its OCDS id, which BZP carries as
// the notice's `tender_id` and which is the last segment of the tender page URL, so one request lists the documents:
//
//     GET /mp-readmodels/api/Search/GetTenderDocuments?tenderId=<ocds>
//
// answers a JSON array, newest first, of `{objectId, name, url, tenderDocumentState, fileName, publishedDate, ...}`.
// Only `Published` items are public documents (the others are Added, Deleted, Archived, DeletedAutomatically,
// DeleteCandidate). An amended file is a new item, so the same file name may appear twice with distinct objectIds:
// both are kept. A file downloads from `/mp-readmodels/api/Tender/DownloadDocument/<ocds>/<objectId>`; the item's
// `url` is an SPA route, not the file. An unknown id answers HTTP 400 with `{"error": ...}`.
import { z } from "zod";
import { Found, Unsupported, type Doc, type Getter, type Mode, type Tender } from "./core.ts";

export const DOMAINS = ["ezamowienia.gov.pl"];
export const MODE: Mode = "auto";

const OCDS = /^ocds-148610-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const API = "/mp-readmodels/api";

const Item = z.looseObject({
  objectId: z.unknown().optional(),
  name: z.string().nullish(),
  fileName: z.string().nullish(),
  tenderDocumentState: z.unknown().optional(),
});
type Item = z.infer<typeof Item>;

/** The tender's OCDS id: the notice's tender_id, else the last segment of its platform URL. */
export function ocdsId(t: Tender): string | null {
  if (OCDS.test(t.tenderId ?? "")) return t.tenderId;
  const last = new URL(t.url).pathname.replace(/\/+$/, "").split("/").at(-1)!.toLowerCase();
  return OCDS.test(last) ? last : null;
}

/** The buyer's label plus the file name when they differ ('Załącznik nr 3 – Umowa.pdf'), else the file name. */
function label(x: Item): string {
  const name = (x.name ?? "").trim();
  const fileName = x.fileName!.trim();
  const stem = fileName.includes(".") ? fileName.slice(0, fileName.lastIndexOf(".")) : fileName;
  return ["", fileName, stem].includes(name) ? fileName : `${name} – ${fileName}`;
}

/** The published files of a GetTenderDocuments answer, in its order. */
function docs(items: Item[], ocds: string, base: string): Doc[] {
  return items
    .filter((x) => x.tenderDocumentState === "Published" && x.fileName)
    .map((x) => ({
      name: label(x),
      url: new URL(`${API}/Tender/DownloadDocument/${ocds}/${encodeURIComponent(String(x.objectId))}`, base).href,
    }));
}

export async function find(t: Tender, http: Getter): Promise<Found> {
  const ocds = ocdsId(t);
  if (ocds === null) throw new Unsupported("not_found", `no OCDS id in ${JSON.stringify(t.tenderId)} or ${t.url}`);
  const r = await http.get(new URL(`${API}/Search/GetTenderDocuments`, t.url).href, { tenderId: ocds });
  const body = r.status === 200 || r.status === 400 ? r.json() : undefined; // not JSON: SyntaxError
  if (r.status === 400 && isError(body)) throw new Unsupported("not_found", `${ocds}: ${String(body.error)}`);
  const items = z.array(Item).safeParse(body);
  if (r.status !== 200 || !items.success) {
    throw new Error(`HTTP ${r.status} listing the documents of ${ocds}: ${r.text.slice(0, 200)}`);
  }
  return new Found(new URL(`/mp-client/search/list/${ocds}`, t.url).href, docs(items.data, ocds, t.url));
}

const isError = (b: unknown): b is { error: unknown } => typeof b === "object" && b !== null && !Array.isArray(b) && "error" in b;
