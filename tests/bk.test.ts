// Baza Konkurencyjności (ADR 0005) over recorded API answers (fixtures/bk, personal data replaced by placeholders),
// replayed through Http on a scripted transport: no network. Each test name says the regression it catches.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as bk from "../src/bk.ts";
import * as cards from "../src/cards.ts";
import * as db from "../src/db.ts";
import { REMOVED, scrub } from "../src/platforms/html.ts";
import { ROOT } from "../src/paths.ts";
import * as service from "../src/service.ts";
import * as store from "../src/store.ts";
import { withConn } from "./helpers/db.ts";
import { response, scripted } from "./helpers/platforms.ts";
import { example } from "./helpers/profile.ts";

type Conn = Parameters<Parameters<typeof withConn>[0]>[0];

const NOW = Temporal.Instant.from("2026-11-10T12:00:00Z");
const load = (name: string) => JSON.parse(readFileSync(ROOT + `fixtures/bk/${name}.json`, "utf8"));
const SERVICES = load("announcement_detail_297392"); // Usługi IT, Gmina Bulkowo, 4 parts, deadline 2026-11-23 10:00
const DELIVERY = load("announcement_detail_301484_delivery"); // Dostawa, pomorskie, deadline 2027-01-19 23:59:59
const WORKS = load("announcement_detail_300513_works_6parts"); // Roboty budowlane, 6 parts, deadline 2027-01-08 11:00
const DETAILS: Record<number, unknown> = { 297392: SERVICES, 301484: DELIVERY, 300513: WORKS };
const KEY = "bk:2026-128181-297392";

/** The listing entries of the three recorded notices, as the search answers them (newest first). */
const ENTRIES = [
  ...load("search_published_page1_limit5").data.advertisements.filter((a: { id: number }) => [300513, 301484].includes(a.id)),
  ...load("announcements_search_page1_limit2").data.advertisements.filter((a: { id: number }) => a.id === 297392),
];
const listing = (entries: unknown[], total: number) => ({ status: "OK", data: { advertisements: entries, meta: { total } } });

/** The BK host as a transport: robots.txt is the app's HTML (no rules), the search pages of `entries` by `size`, the
 * recorded details; `failPage` answers 500. */
function bkServer(entries: unknown[], o: { size?: number; total?: number; failPage?: number } = {}) {
  const size = o.size ?? 5;
  return async (url: string) => {
    const u = new URL(url);
    if (u.pathname === "/robots.txt") return response(200, "<!DOCTYPE html><html><body></body></html>", { "content-type": "text/html" });
    if (u.pathname === "/api/announcements/search") {
      const page = Number(u.searchParams.get("page"));
      assert.equal(u.searchParams.get("status[0]"), "PUBLISHED");
      assert.equal(Number(u.searchParams.get("limit")), size);
      if (page === o.failPage) return response(500, "");
      const body = listing(entries.slice((page - 1) * size, page * size), o.total ?? entries.length);
      return response(200, JSON.stringify(body), { "content-type": "application/json" });
    }
    const m = /^\/api\/announcements\/(\d+)$/.exec(u.pathname);
    if (m && DETAILS[Number(m[1])]) return response(200, JSON.stringify(DETAILS[Number(m[1])]), { "content-type": "application/json" });
    return response(404, "{}", { "content-type": "application/json" });
  };
}

const run = (c: Conn, entries: unknown[], o: { size?: number; total?: number; failPage?: number; now?: Temporal.Instant } = {}) => {
  const { http, log } = scripted(bkServer(entries, o), bk.DOMAINS);
  return { log, stats: bk.fetch(c, http, { now: o.now ?? NOW, pageSize: o.size ?? 5 }) };
};
const status = async (c: Conn) =>
  Object.fromEntries((await db.rows<{ id: string; status: string }>(c, "SELECT id, status FROM bk.notice")).map((r) => [Number(r.id), r.status]));

test("parse reads a services, a delivery and a six-part works notice into the card's fields (D-BK8)", () => {
  const s = bk.parse(SERVICES);
  assert.equal(s.number, "2026-128181-297392");
  assert.equal(s.order_type, "Services");
  assert.equal(s.main_cpv, "72224200"); // the check digit dropped, 8 digits as BZP stores them
  assert.ok(s.cpvs!.split(" ").every((x) => /^\d{8}$/.test(x)));
  assert.equal(s.province, "PL14");
  assert.equal(s.buyer_id, "nip:7743138099");
  assert.equal(s.deadline_utc, "2026-11-23T09:00:00Z"); // 10:00 Warsaw, winter time
  assert.equal(s.published_at, "2026-11-06T23:00:00Z");
  assert.equal(s.parts.length, 4);
  assert.ok(s.parts.every((p) => p.estimate_pln === null));
  assert.ok(s.criteria.some((k) => k.is_price && /Cena/.test(k.name ?? "")));
  assert.ok(s.conditions_text.length > 0);
  assert.ok(s.attachments.length > 0 && s.attachments.every((a) => Object.keys(a).join() === "name"));
  const d = bk.parse(DELIVERY);
  assert.deepEqual([d.order_type, d.province, d.deadline_utc], ["Delivery", "PL22", "2027-01-19T22:59:59Z"]);
  const w = bk.parse(WORKS);
  assert.equal(w.order_type, "Works");
  assert.equal(w.parts.length, 6);
  assert.match(w.description, /Zadanie I - GPZ Kiekrz/); // each part's title heads its description
  assert.throws(() => bk.parse({ status: "OK", data: { advertisement: { id: 1 } } })); // the API changed: loud
});

test("the stored row holds no contact person, uploader, e-mail or phone (BK2, D-BK7)", async () => {
  for (const doc of [SERVICES, DELIVERY, WORKS]) {
    const text = JSON.stringify(bk.parse(doc));
    for (const word of ["Przykładowy", "kontakt@example.test", "000000000", "000 000 000"]) assert.ok(!text.includes(word), word);
  }
  const s = scrub("Pytania: jan.kowalski@gmina-x.pl, tel. 600 123 456 lub telefon: +48 22 123 45 67. Cena 123 456 zł.");
  assert.equal(scrub("Kontakt: 22 123 45 67, tel.: (22) 123 45 67, +48 600 700 800. Hotel 12 000 000 zł, 600 700 800 zł"),
    "Kontakt: [usunięto], tel.: [usunięto], [usunięto]. Hotel 12 000 000 zł, 600 700 800 zł"); // an amount is never a phone
  assert.equal(scrub("Pod numerem 600 700 800 albo +32 2 123 45 67, umowa numer 2026/123, kontakt: 600-700-800, o 600 700 800 900 zł"),
    "Pod numerem [usunięto] albo [usunięto], umowa numer 2026/123, kontakt: [usunięto], o 600 700 800 900 zł");
  assert.equal(s, `Pytania: ${REMOVED}, tel. ${REMOVED} lub telefon: ${REMOVED}. Cena 123 456 zł.`);
  await withConn(async (c) => {
    await bk.save(c, bk.parse(SERVICES), NOW);
    const row = JSON.stringify(await db.rows(c, "SELECT n.*, p.*, k.* FROM bk.notice n JOIN bk.part p USING (id) JOIN bk.criterion k USING (id)"));
    assert.ok(!row.includes("Przykładowy") && !row.includes("kontakt@example.test"));
  });
});

test("bk-fetch reads the listing, then only new or changed details, only from the BK host through Http (BK5, D-BK3)", async () => {
  await withConn(async (c) => {
    const first = run(c, ENTRIES);
    assert.deepEqual(await first.stats, { listed: 3, total: 3, new: 3, changed: 0, details: 3, invalid: 0, missing: 0, waiting: 0, gone: 0 });
    assert.ok(first.log.every(([, url]) => url.startsWith(`https://${bk.HOST}/`)));
    assert.deepEqual(first.log.map(([, url]) => new URL(url).pathname),
      ["/robots.txt", "/api/announcements/search", "/api/announcements/300513", "/api/announcements/301484", "/api/announcements/297392"]);
    assert.ok(first.log.slice(1).every(([t], i) => t - first.log[i][0] >= 2)); // ≥ 2 s apart
    const again = run(c, ENTRIES);
    assert.equal((await again.stats).details, 0); // nothing changed: the listing only
    assert.equal(again.log.length, 2);
    const moved = run(c, ENTRIES.map((e) => (e.id === 297392 ? { ...e, submission_deadline: "2026-11-24 10:00:00" } : e)));
    assert.deepEqual([(await moved.stats).changed, (await moved.stats).details], [1, 1]); // a new deadline re-reads it
    const capped = await run(c, ENTRIES, { size: 2 }).stats; // two pages
    assert.equal(capped.listed, 3);
  });
});

test("the backfill spreads over runs: at most maxDetails details, newest first", async () => {
  await withConn(async (c) => {
    const { http, log } = scripted(bkServer(ENTRIES), bk.DOMAINS);
    const s = await bk.fetch(c, http, { now: NOW, pageSize: 5, maxDetails: 1 });
    assert.deepEqual([s.details, s.waiting], [1, 2]);
    assert.equal(new URL(log.at(-1)![1]).pathname, "/api/announcements/300513");
  });
});

test("a failed listing page marks nothing gone (BK3); a complete listing without a notice does", async () => {
  await withConn(async (c) => {
    await run(c, ENTRIES).stats;
    await assert.rejects(run(c, ENTRIES.slice(0, 2), { size: 2, total: 3, failPage: 2 }).stats);
    assert.deepEqual(Object.values(await status(c)), ["listed", "listed", "listed"]);
    const short = await run(c, ENTRIES.slice(0, 2), { total: 3 }).stats; // the API says 3, the pages held 2
    assert.equal(short.gone, 0);
    const done = await run(c, ENTRIES.slice(0, 2)).stats;
    assert.equal(done.gone, 1);
    assert.equal((await status(c))[297392], "gone");
    assert.deepEqual((await bk.open(c, NOW)).map((n) => n.bzp_number).sort(), ["bk:2026-100033-301484", "bk:2026-56237-300513"]);
  });
});

test("a notice is open only while listed, before its deadline and not a BZP duplicate (BK1, D-BK6)", async () => {
  await withConn(async (c) => {
    await bk.save(c, bk.parse(SERVICES), NOW);
    assert.deepEqual((await bk.open(c, NOW)).map((n) => n.bzp_number), [KEY]);
    assert.deepEqual(await bk.open(c, Temporal.Instant.from("2026-11-23T09:00:00Z")), []); // the deadline itself: closed
    // an open BZP notice of the same buyer, deadline minute and title: shown once, as BZP
    const bzp = { bzp_number: "2026/BZP 00000001", title: "„Cyberbezpieczne Wodociągi” - Gmina Bulkowo", buyer_name: "GMINA BULKOWO",
      deadline_utc: "2026-11-23 09:00:00+00" };
    assert.equal(await bk.dedup(c, [{ ...bzp, buyer_name: "Gmina Raciąż" }], NOW), 0); // another buyer: not a duplicate
    assert.equal(await bk.dedup(c, [{ ...bzp, deadline_utc: "2026-11-23 10:00:00+00" }], NOW), 0); // another minute
    assert.equal(await bk.dedup(c, [bzp], NOW), 1);
    assert.deepEqual(await bk.open(c, NOW), []);
    assert.deepEqual(await cards.openCns(c, NOW, [KEY]), []);
    assert.equal(await bk.dedup(c, [], NOW), 0); // the BZP notice closed: the BK notice is open again
    assert.equal((await cards.isOpen(c, [{ tender_id: KEY }, { tender_id: "x" }], NOW)).join(), "true,false");
    await bk.relist(c, [], NOW);
    assert.equal((await cards.isOpen(c, [{ tender_id: KEY }], NOW))[0], false); // gone from the listing
  });
});

test("a BK card names its source as the BK terms require and reads like a BZP one (BK4, D-BK8, D-BK9)", async () => {
  await withConn(async (c) => {
    await bk.save(c, bk.parse(SERVICES), NOW);
    await db.refresh(c); // result_lot as ingest leaves it
    const [set] = await cards.make(c, example(), {}, NOW, "r");
    const card = set.cards.find((x) => x.card_id === KEY)!;
    assert.ok(card, JSON.stringify(set.excluded_counts));
    assert.equal(card.zrodlo, "Źródło: Baza Konkurencyjności, Ministerstwo Funduszy i Polityki Regionalnej; pobrano 2026-11-10; dane przetworzone");
    assert.equal(card.platform_url, `https://${bk.HOST}/ogloszenia/297392`);
    assert.deepEqual([card.pool, card.order_type, card.buyer.province, card.conditions.status], ["core", "Services", "PL14", "stated"]);
    assert.equal(card.parts.length, 4);
    assert.ok(card.criteria.some((k) => k.is_price && k.weight.value === null));
    assert.equal(cards.summary(card).zrodlo, card.zrodlo);
    const n = (await cards.candidate(c, KEY, NOW))!;
    const [, tender] = cards.prompt(n, example(), card, null);
    assert.match(tender, /^Źródło: Baza Konkurencyjności/);
    assert.match(tender, /załączniki .* są w Bazie/);
    assert.deepEqual(Object.keys(await cards.basis(c, [KEY])), [KEY]); // an assessment holds while the version holds
    // a bad verdict hides it (I10)
    const bad = example({ card_id: KEY, run_id: "r", verdict: "bad", reason: "", at: "x" });
    const [hidden, reasons] = await cards.make(c, bad, {}, NOW, "r");
    assert.ok(!hidden.cards.some((x) => x.card_id === KEY));
    assert.equal(reasons[KEY], "odrzucone przez Ciebie");
  });
});

test("a BK card carries no BZP history: no comparables, so no offers or price band from BZP results (owner 2026-12-18)", async () => {
  await withConn(async (c) => {
    await bk.save(c, bk.parse(SERVICES), NOW);
    const n = (await cards.candidate(c, KEY, NOW))!;
    const ctx = (await cards.contexts(c, [n], NOW, null)).get(KEY)!;
    assert.equal(ctx.comparables, null);
  });
});

test("search_tenders lists a BK notice, fetch_documents queues its attachments, track_bid refuses it (D-BK9, § 10)", async () => {
  await withConn(async (c) => {
    await bk.save(c, bk.parse(SERVICES), NOW);
    const call = { conn: c, store: new store.UserStore(c, "user-a", NOW), client: "test", now: NOW };
    const found = await service.searchTenders(call, { province: "mazowieckie" });
    assert.deepEqual((found.untrusted as { card_id: string }[]).map((x) => x.card_id), [KEY]);
    assert.equal((await service.fetchDocuments(call, { bzp_number: KEY })).text, service.FETCH_REPLY.queued);
    await assert.rejects(service.trackBid(call, { bzp_number: KEY, status: "rozwazana" }), /tylko dla przetargów z BZP/);
  });
});
