// Baza Konkurencyjności (ADR 0005): the open notices of EU-funded beneficiaries, read from the public BK2021 app's JSON
// API through platforms/http.ts `Http` (mode `auto`: the terms allow re-use with the Ministry named, the date and a
// note that the data were processed), parsed with zod into schema `bk` (the only module that reads or writes it, lint),
// matched against open BZP notices (a duplicate is shown once, as BZP), and handed to cards.ts as notice rows keyed
// `bk:<number>`. No contact person, uploader, e-mail or phone is read into a row (D-BK7).
import _ from "lodash";
import { z } from "zod";
import type { CriterionRow, LotRow, NoticeRow } from "./cards.ts";
import * as db from "./db.ts";
import { type Adapter, type Doc, Found, https, type Getter, type Mode, type Tender, Unsupported } from "./platforms/core.ts";
import { MIN, minute, pick, score, WARSAW } from "./platforms/match.ts";
import { PROVINCES } from "./report.ts";

export const HOST = "bazakonkurencyjnosci.funduszeeuropejskie.gov.pl";
export const DOMAINS: readonly string[] = [HOST]; // what the BK run's Http may reach (R7)
export const MODE: Mode = "auto"; // ADR 0005 D-BK1: no robots.txt, the terms do not forbid automated access
export const PREFIX = "bk:";
// one page holds every open notice (≈ 1 000 on 2026-12-18, 0.7 MB): the API sorts ties (one publication day) in no
// stable order, so pages of 50 lost 133 of 1 011 notices between requests; with more than a page, a short listing
// closes nothing (BK3)
export const PAGE_SIZE = 2000;
export const MAX_PAGES = 5;
export const MAX_DETAILS = 400; // detail requests per run (D-BK3): the backfill spreads over runs
export const SOURCE = "Baza Konkurencyjności, Ministerstwo Funduszy i Polityki Regionalnej";
const SEARCH = https(HOST, "/api/announcements/search");

/** The app's key of a BK notice: in every place a BZP number goes (card id, assessment, feedback). */
export const isBk = (key: string) => key.startsWith(PREFIX);
const numberOf = (key: string) => key.slice(PREFIX.length);
export const pageUrl = (id: number | string) => https(HOST, `/ogloszenia/${id}`);
export const detailUrl = (id: number) => https(HOST, `/api/announcements/${id}`);

/** The attribution the BK terms require (Rozdział II pkt 5.1–5.3): the Ministry's full name, the date the notice was
 * read (Warsaw), and that it was processed. */
export function attribution(fetchedAt: string): string {
  const day = Temporal.Instant.from(db.iso(fetchedAt)!).toZonedDateTimeISO(WARSAW).toPlainDate().toString();
  return `Źródło: ${SOURCE}; pobrano ${day}; dane przetworzone`;
}

// --- the API's answers (only the fields read; zod drops the rest, contact persons and uploaders included) ---

const text = z.string().nullish();
const LIST = z.object({
  status: z.literal("OK"),
  data: z.object({
    advertisements: z.array(z.object({ id: z.int().positive(), title: z.string(), submission_deadline: z.string() })),
    meta: z.object({ total: z.int().min(0) }),
  }),
});
export type Listed = z.infer<typeof LIST>["data"]["advertisements"][number];
const PLACE = z.object({ voivodeship: text, locality: text });
const ITEM = z.object({
  description: text,
  cpv_items: z.array(z.object({ code: z.string() })).nullish(),
  category: z.object({ name: z.string() }).nullish(),
  fulfillment_places: z.array(PLACE).nullish(),
  participation_conditions: z.array(z.object({ description: text })).nullish(),
});
const ORDER = z.object({
  title: text,
  estimated_value: z.union([z.number(), z.string()]).nullish(),
  order_items: z.array(ITEM),
  evaluation_criteria: z.array(z.object({ description: text, price_criterion: z.boolean().nullish() })).nullish(),
});
export const DETAIL = z.object({
  status: z.literal("OK"),
  data: z.object({
    advertisement: z.object({
      id: z.int().positive(),
      title: z.string(),
      publication_date: z.string(),
      submission_deadline: z.string(),
      modified_at: z.string(),
      advertiser_address_details: z
        .object({ name: text, identification_number_type: text, identification_number: text, address: PLACE.nullish() })
        .nullish(),
      advertisement: z.object({ id: z.int().positive(), number: z.string().min(1) }),
      orders: z.array(ORDER),
      attachments: z.array(z.object({ name: z.string() })).nullish(),
    }),
  }),
});

// --- parsing ---

const ORDER_TYPES: Record<string, string> = {
  usługa: "Services", usługi: "Services", dostawa: "Delivery", dostawy: "Delivery",
  "roboty budowlane": "Works", "robota budowlana": "Works",
};
const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
const PHONE = /(tel(?:efon|\.)?\s*(?:kom\.?|komórkowy)?\s*:?\s*)\+?\d[\d \-()]{6,}\d/giu;
export const REMOVED = "[usunięto]";

/** Free text with e-mail addresses and the numbers written after „tel”/„telefon” replaced (D-BK7). */
export function scrub(s: string): string {
  return s.replace(EMAIL, REMOVED).replace(PHONE, (_m, head: string) => head + REMOVED);
}

/** A naive Warsaw time as BK writes it ('YYYY-MM-DD HH:MM:SS' or a day) → an instant. */
export function warsaw(s: string): Temporal.Instant {
  const t = s.trim().replace(" ", "T");
  return Temporal.PlainDateTime.from(t.length === 10 ? t + "T00:00" : t).toZonedDateTime(WARSAW).toInstant();
}

/** A money amount as BK may write it (a number, „12 345,67”), else null. */
function money(v: number | string | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  const x = typeof v === "number" ? v : Number(v.replace(/[\s\u00a0]/gu, "").replace(",", "."));
  return Number.isFinite(x) && x > 0 ? x : null;
}

const joined = (xs: (string | null | undefined)[], sep: string) =>
  xs.map((x) => (x ?? "").trim()).filter(Boolean).join(sep);

/** One notice as stored: the fields of ADR 0005 § 4, its parts and criteria. */
export interface Rec {
  id: number;
  number: string;
  version_id: number;
  published_at: string;
  modified_at: string;
  deadline_utc: string;
  title: string;
  buyer_name: string | null;
  buyer_id: string | null;
  province: string | null;
  place: string | null;
  order_type: string | null;
  main_cpv: string | null;
  cpvs: string | null;
  description: string;
  conditions_text: string;
  attachments: { name: string }[];
  parts: { part_no: number; title: string | null; estimate_pln: number | null }[];
  criteria: { part_no: number; idx: number; name: string | null; is_price: boolean }[];
}

/** A detail answer → the row to store (throws on an answer off DETAIL: the API changed). */
export function parse(json: unknown): Rec {
  const a = DETAIL.parse(json).data.advertisement;
  const items = a.orders.flatMap((o) => o.order_items);
  const codes = _.uniq(items.flatMap((i) => (i.cpv_items ?? []).map((c) => c.code.trim().replace(/-\d$/, ""))).filter((c) => /^\d{8}$/.test(c)));
  const who = a.advertiser_address_details;
  const nip = who?.identification_number_type?.toLowerCase() === "nip" ? (who.identification_number ?? "").replace(/\D/g, "") : "";
  const region = (who?.address?.voivodeship ?? items[0]?.fulfillment_places?.[0]?.voivodeship ?? "").trim().toLowerCase();
  const where = items[0]?.fulfillment_places?.[0] ?? who?.address ?? null;
  const multi = a.orders.length > 1;
  const description = a.orders
    .map((o) => joined([multi ? o.title : null, ...o.order_items.map((i) => i.description)], "\n"))
    .filter(Boolean)
    .join("\n\n");
  const conditions = _.uniq(items.flatMap((i) => (i.participation_conditions ?? []).map((p) => (p.description ?? "").trim())).filter(Boolean));
  return {
    id: a.advertisement.id,
    number: a.advertisement.number,
    version_id: a.id,
    published_at: warsaw(a.publication_date).toString(),
    modified_at: warsaw(a.modified_at).toString(),
    deadline_utc: warsaw(a.submission_deadline).toString(),
    title: a.title.trim(),
    buyer_name: who?.name?.trim() || null,
    buyer_id: nip.length === 10 ? `nip:${nip}` : null,
    province: _.findKey(PROVINCES, (v) => v === region) ?? null,
    place: joined([where?.locality, where?.voivodeship], ", ") || null,
    order_type: ORDER_TYPES[(items[0]?.category?.name ?? "").trim().toLowerCase()] ?? null,
    main_cpv: codes[0] ?? null,
    cpvs: codes.length ? codes.join(" ") : null,
    description: scrub(description),
    conditions_text: scrub(conditions.join("\n")),
    attachments: (a.attachments ?? []).map((x) => ({ name: x.name })),
    parts: a.orders.map((o, i) => ({ part_no: i + 1, title: o.title?.trim() || null, estimate_pln: money(o.estimated_value) })),
    criteria: a.orders.flatMap((o, i) =>
      (o.evaluation_criteria ?? []).map((k, j) => ({ part_no: i + 1, idx: j + 1, name: k.description?.trim() || null, is_price: !!k.price_criterion })),
    ),
  };
}

// --- storage ---

/** Writes one notice's latest version (its parts and criteria replaced), listed as of `now`. */
export async function save(c: db.Queryable, r: Rec, now: Temporal.Instant): Promise<void> {
  await db.tx(c, async () => {
    await c.query(
      `INSERT INTO bk.notice AS n (id, number, version_id, status, published_at, modified_at, deadline_utc, title,
         buyer_name, buyer_id, province, place, order_type, main_cpv, cpvs, description, conditions_text, attachments,
         fetched_at, listed_at)
       VALUES ($1, $2, $3, 'listed', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $18)
       ON CONFLICT (id) DO UPDATE SET number = EXCLUDED.number, version_id = EXCLUDED.version_id, status = 'listed',
         published_at = EXCLUDED.published_at, modified_at = EXCLUDED.modified_at, deadline_utc = EXCLUDED.deadline_utc,
         title = EXCLUDED.title, buyer_name = EXCLUDED.buyer_name, buyer_id = EXCLUDED.buyer_id,
         province = EXCLUDED.province, place = EXCLUDED.place, order_type = EXCLUDED.order_type,
         main_cpv = EXCLUDED.main_cpv, cpvs = EXCLUDED.cpvs, description = EXCLUDED.description,
         conditions_text = EXCLUDED.conditions_text, attachments = EXCLUDED.attachments,
         fetched_at = EXCLUDED.fetched_at, listed_at = EXCLUDED.listed_at`,
      [r.id, r.number, r.version_id, r.published_at, r.modified_at, r.deadline_utc, r.title, r.buyer_name, r.buyer_id,
        r.province, r.place, r.order_type, r.main_cpv, r.cpvs, r.description, r.conditions_text,
        JSON.stringify(r.attachments), now.toString()],
    );
    await c.query("DELETE FROM bk.part WHERE id = $1", [r.id]);
    await c.query("DELETE FROM bk.criterion WHERE id = $1", [r.id]);
    await c.query(
      "INSERT INTO bk.part (id, part_no, title, estimate_pln) SELECT $1, * FROM unnest($2::int[], $3::text[], $4::numeric[])",
      [r.id, r.parts.map((p) => p.part_no), r.parts.map((p) => p.title), r.parts.map((p) => p.estimate_pln)],
    );
    await c.query(
      "INSERT INTO bk.criterion (id, part_no, idx, name, is_price) SELECT $1, * FROM unnest($2::int[], $3::int[], $4::text[], $5::bool[])",
      [r.id, r.criteria.map((k) => k.part_no), r.criteria.map((k) => k.idx), r.criteria.map((k) => k.name), r.criteria.map((k) => k.is_price)],
    );
  });
}

/** After a complete listing (BK3): its notices are listed as of `now`, every other one is gone. Returns how many went. */
export async function relist(c: db.Queryable, ids: number[], now: Temporal.Instant): Promise<number> {
  return db.tx(c, async () => {
    await c.query("UPDATE bk.notice SET status = 'listed', listed_at = $2 WHERE id = ANY($1)", [ids, now.toString()]);
    return (await c.query("UPDATE bk.notice SET status = 'gone' WHERE status = 'listed' AND NOT (id = ANY($1))", [ids])).rowCount ?? 0;
  });
}

// --- the run ---

export type Stats = Record<string, number>;

export interface FetchOptions {
  now: Temporal.Instant;
  maxDetails?: number;
  pageSize?: number;
  maxPages?: number;
  log?: (line: string) => void;
}

/** Answer of a GET as JSON, or an error naming the request. */
async function json(http: Getter, url: string, params?: Record<string, string | number>): Promise<unknown> {
  const r = await http.get(url, params);
  if (r.status !== 200) throw new Error(`BK ${new URL(url).pathname}: HTTP ${r.status}`);
  return r.json();
}

/** One run (D-BK3): the whole open listing, then the details of the notices new or changed in it (newest first, at
 * most `maxDetails`), then the listing's open set marked when it was complete (BK3). A detail the API no longer
 * serves is skipped; one off DETAIL is counted as `invalid` (the run's caller fails on it) and the rest go on. */
export async function fetch(c: db.Queryable, http: Getter, o: FetchOptions): Promise<Stats> {
  const size = o.pageSize ?? PAGE_SIZE;
  const log = o.log ?? (() => {});
  const listed = new Map<number, Listed>();
  let total = 0;
  for (let page = 1; page <= (o.maxPages ?? MAX_PAGES); page++) {
    const l = LIST.parse(await json(http, SEARCH, { page, limit: size, sort: "publicationDate", "status[0]": "PUBLISHED" }));
    total = l.data.meta.total;
    for (const a of l.data.advertisements) if (!listed.has(a.id)) listed.set(a.id, a);
    // every open notice seen, or past the last page (a server cap below `size` still pages on to the total)
    if (l.data.advertisements.length === 0 || listed.size >= total) break;
  }
  const stats: Stats = { listed: listed.size, total, new: 0, changed: 0, details: 0, invalid: 0, missing: 0, waiting: 0, gone: 0 };
  const known = new Map(
    (await db.rows<{ id: string; deadline_utc: string; title: string }>(c, "SELECT id, deadline_utc, title FROM bk.notice WHERE id = ANY($1)", [[...listed.keys()]]))
      .map((r) => [Number(r.id), r]),
  );
  const todo: number[] = [];
  for (const [id, a] of listed) {
    const k = known.get(id);
    if (!k) stats.new++;
    else if (!warsaw(a.submission_deadline).equals(Temporal.Instant.from(db.iso(k.deadline_utc)!)) || a.title.trim() !== k.title) stats.changed++;
    else continue;
    todo.push(id); // listing order: newest published first
  }
  const max = o.maxDetails ?? MAX_DETAILS;
  for (const id of todo.slice(0, max)) {
    let answer: unknown;
    try {
      answer = await json(http, detailUrl(id));
    } catch (e) {
      if (e instanceof Error && /HTTP 404/.test(e.message)) {
        stats.missing++;
        continue;
      }
      throw e;
    }
    let rec: Rec;
    try {
      rec = parse(answer);
    } catch (e) {
      stats.invalid++;
      log(`bk-fetch: ${id}: ${e instanceof z.ZodError ? "off the expected shape" : String(e)}`);
      continue;
    }
    await save(c, rec, o.now);
    stats.details++;
  }
  stats.waiting = Math.max(0, todo.length - max);
  if (listed.size >= total) stats.gone = await relist(c, [...listed.keys()], o.now);
  else log(`bk-fetch: the listing held ${listed.size} of ${total} open notices: nothing marked gone this run`);
  return stats;
}

// --- dedup with BZP (D-BK6) ---

/** An open BZP notice as dedup reads it. */
export type BzpOpen = Pick<NoticeRow, "bzp_number" | "title" | "buyer_name" | "deadline_utc">;

/** Links every listed open BK notice to the open BZP notice it duplicates (same Warsaw deadline minute, `match.pick` on
 * the titles, the buyer names scored ≥ match.MIN), and unlinks one that no longer matches. Returns how many are
 * linked. */
export async function dedup(c: db.Queryable, bzp: BzpOpen[], now: Temporal.Instant): Promise<number> {
  const ours = await db.rows<{ id: string; number: string; title: string; buyer_name: string | null; deadline_utc: string; published_at: string }>(
    c,
    "SELECT id, number, title, buyer_name, deadline_utc, published_at FROM bk.notice WHERE status = 'listed' AND deadline_utc > $1",
    [now.toString()],
  );
  const at = (t: string) => Temporal.Instant.from(db.iso(t)!);
  const byMinute = _.groupBy(bzp.filter((n) => n.title), (n) => minute(at(n.deadline_utc)));
  const ids: string[] = [];
  const links: (string | null)[] = [];
  for (const b of ours) {
    const deadline = at(b.deadline_utc);
    const same = (byMinute[minute(deadline)!] ?? []).filter(
      (n) => b.buyer_name && n.buyer_name && score(n.buyer_name, b.buyer_name).accept >= MIN,
    );
    const t: Tender = { tenderId: PREFIX + b.number, bzpNumber: PREFIX + b.number, url: "", title: b.title, publishedAt: at(b.published_at), deadline };
    const row = same.length ? pick(t, same.map((n) => ({ key: n.bzp_number, title: n.title!, deadline: minute(deadline) }))) : null;
    ids.push(b.id);
    links.push(row?.key ?? null);
  }
  await c.query(
    "UPDATE bk.notice n SET bzp_number = u.b FROM unnest($1::bigint[], $2::text[]) AS u(id, b) WHERE n.id = u.id",
    [ids, links],
  );
  return links.filter(Boolean).length;
}

// --- attachments (ADR 0005 § 10): docs.ts downloads them like a platform's documents ---

const FILES = z.object({
  data: z.object({
    advertisement: z.object({
      attachments: z.array(z.object({ file: z.object({ name: z.string(), uri: z.string() }).nullish() })).nullish(),
    }),
  }),
});
const FILE_PATH = /^\/api\/files\/\d+$/;

/** A detail answer's attachments as documents (D-BK11): every `/api/files/<digits>` file on the BK host, named by its
 * file name, in BK order, once; the uploader is never read. */
export function files(json: unknown): Doc[] {
  const all = (FILES.parse(json).data.advertisement.attachments ?? []).flatMap((a) =>
    a.file && FILE_PATH.test(a.file.uri) ? [{ name: a.file.name.trim() || "plik", url: https(HOST, a.file.uri) }] : []);
  return _.uniqBy(all, "url");
}

/** The BK notice of `key` (open or not) as docs.ts fetches it: the key as tender and BZP number, its page as the URL. */
export async function tender(c: db.Queryable, key: string): Promise<Tender | null> {
  if (!isBk(key)) return null;
  const r = await db.one<{ id: string; title: string; published_at: string; deadline_utc: string }>(
    c, "SELECT id, title, published_at, deadline_utc FROM bk.notice WHERE number = $1", [numberOf(key)]);
  if (!r) return null;
  const at = (t: string) => Temporal.Instant.from(db.iso(t)!);
  return { tenderId: key, bzpNumber: key, url: pageUrl(r.id), title: r.title, publishedAt: at(r.published_at), deadline: at(r.deadline_utc) };
}

/** BK as a document source (D-BK11): mode `auto` (D-BK1), only `DOMAINS`; picked by the `bk:` key, never by a URL, so
 * it is not in platforms.ADAPTERS. `find` re-reads the notice's detail: the attachments of its current version. */
export const ATTACHMENTS: Adapter = {
  DOMAINS,
  MODE,
  async find(t: Tender, http: Getter): Promise<Found> {
    const id = /^\/ogloszenia\/(\d+)$/.exec(URL.parse(t.url)?.pathname ?? "")?.[1];
    if (!id) throw new Unsupported("bad_url", t.url);
    const r = await http.get(detailUrl(Number(id)));
    if (r.status === 404) throw new Unsupported("not_found", t.url);
    if (r.status !== 200) throw new Error(`BK /api/announcements/${id}: HTTP ${r.status}`);
    return new Found(t.url, files(r.json()));
  },
};

// --- what cards.ts reads (the notice rows of the BK keys) ---

/** BK1: open ⇔ in the latest complete listing, before its deadline, not a BZP duplicate. `$2`: only these numbers. */
const OPEN = (filter: string) => `SELECT id, number, published_at, modified_at, deadline_utc, title, buyer_name, buyer_id,
  province, place, order_type, main_cpv, cpvs, description, conditions_text, attachments, fetched_at
  FROM bk.notice WHERE status = 'listed' AND deadline_utc > $1 AND bzp_number IS NULL${filter}`;

type OpenRow = {
  id: string; number: string; published_at: string; modified_at: string; deadline_utc: string; title: string;
  buyer_name: string | null; buyer_id: string | null; province: string | null; place: string | null;
  order_type: string | null; main_cpv: string | null; cpvs: string | null; description: string | null;
  conditions_text: string | null; attachments: { name: string }[]; fetched_at: string;
};

/** A BK notice as a card's notice row: the BK key for the BZP number, the tender and the deadline's notice; the page
 * link as the platform; its source line (`zrodlo`), place and attachment names besides. */
function asNotice(r: OpenRow): NoticeRow {
  const key = PREFIX + r.number;
  return {
    bzp_number: key,
    tender_id: key,
    notice_type: "ContractNotice",
    published_at: r.published_at,
    deadline_utc: r.deadline_utc,
    deadline_src: key,
    title: r.title,
    buyer_name: r.buyer_name,
    buyer_id: r.buyer_id,
    province: r.province,
    order_type: r.order_type,
    main_cpv: r.main_cpv,
    cpvs: r.cpvs,
    description: r.description,
    conditions_text: r.conditions_text,
    conditions_status: r.conditions_text ? "stated" : "none",
    platform_url: pageUrl(r.id),
    wadium_required: null,
    wadium_text: null,
    wadium_pln: null,
    duration_days: null,
    zrodlo: attribution(r.fetched_at),
    miejsce: r.place,
    zalaczniki: r.attachments.map((x) => x.name),
  };
}

/** The open BK notices (of the keys `keys` when given) as card notice rows (BK1). */
export async function open(c: db.Queryable, now: Temporal.Instant, keys?: string[]): Promise<NoticeRow[]> {
  const rows = await db.rows<OpenRow>(c, OPEN(keys ? " AND number = ANY($2)" : ""), keys ? [now.toString(), keys.map(numberOf)] : [now.toString()]);
  return rows.map(asNotice);
}

/** The parts of the BK keys as lot rows (an estimate when BK gives one; no price weight). */
export async function parts(c: db.Queryable, keys: string[]): Promise<LotRow[]> {
  return db.rows<LotRow>(
    c,
    "SELECT $2::text || n.number AS bzp_number, p.part_no, p.estimate_pln, NULL::float8 AS price_weight, NULL::text AS weight_mode " +
      "FROM bk.part p JOIN bk.notice n USING (id) WHERE n.number = ANY($1) ORDER BY n.number, p.part_no",
    [keys.map(numberOf), PREFIX],
  );
}

/** The criteria of the BK keys as criterion rows: BK's text, the price flag, no weight. */
export async function criteria(c: db.Queryable, keys: string[]): Promise<CriterionRow[]> {
  return db.rows<CriterionRow>(
    c,
    "SELECT $2::text || n.number AS bzp_number, k.part_no, k.idx, k.name, NULL::float8 AS weight, k.is_price::int AS is_price " +
      "FROM bk.criterion k JOIN bk.notice n USING (id) WHERE n.number = ANY($1) ORDER BY n.number, k.part_no, k.idx",
    [keys.map(numberOf), PREFIX],
  );
}

/** {key: the version's change time}: an assessment of a BK notice holds while it is unchanged (cards.basis). */
export async function basis(c: db.Queryable, keys: string[]): Promise<Record<string, string>> {
  const rows = await db.rows<{ number: string; t: string }>(c, "SELECT number, modified_at AS t FROM bk.notice WHERE number = ANY($1)", [keys.map(numberOf)]);
  return Object.fromEntries(rows.map((r) => [PREFIX + r.number, r.t]));
}

/** The tender, buyer and title of the BK keys, open or not (a bad verdict hides its republished copies, I10). */
export async function known(c: db.Queryable, keys: string[]): Promise<{ tender_id: string; buyer_id: string | null; title: string | null }[]> {
  return db.rows(c, "SELECT $2::text || number AS tender_id, buyer_id, title FROM bk.notice WHERE number = ANY($1)", [keys.map(numberOf), PREFIX]);
}

/** What the agent's brief says of a BK notice's attachments before anything was read from them (§ 10): where they
 * are, that they are downloaded for card tenders or on request, and their names. */
export function documentsText(n: Pick<NoticeRow, "platform_url"> & { zalaczniki?: unknown }): string {
  const names = Array.isArray(n.zalaczniki) ? (n.zalaczniki as string[]).slice(0, 30) : [];
  return `Ogłoszenie z Bazy Konkurencyjności: załączniki (zapytanie ofertowe, opis przedmiotu zamówienia, wzory) są w ` +
    `Bazie, na stronie ogłoszenia ${n.platform_url ?? "brak"}; nic z nich jeszcze nie odczytaliśmy (pobieramy je w nocy ` +
    `dla kart, na prośbę osoby przez fetch_documents). Oferty składa się w Bazie Konkurencyjności.` +
    (names.length ? ` Załączniki: ${names.join(", ")}.` : "");
}
