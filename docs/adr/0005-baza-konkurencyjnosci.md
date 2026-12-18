# ADR 0005: Baza Konkurencyjności as a second notice source

Status: built 2026-12-18 under the owner's words "if Baza Konkurencyjności is a public base we have not downloaded yet,
design and build it" (relayed by the orchestrator). Everything below that those words do not decide is marked
**proposal (unapproved)** with the alternative; the orchestrator's brief is cited as "brief" where it named the choice.
The owner reviews the proposals; § 9 lists the ones that need an answer.

## 1. Context

Since 2026-01-01 the Pzp applies from 170 000 zł netto (`private/docs/research-below-threshold.md` § 0); purchases
below it are published only where a rule says so. EU-funded beneficiaries must publish every order from 80 000 zł
netto under the competitiveness principle in Baza Konkurencyjności (BK2021): „ogłoszenie zapytania ofertowego,
składanie ofert […] odbywa się pisemnie za pomocą BK2021” (Wytyczne kwalifikowalności 2021–2027, 3.2.3 pkt 1).
Orders given „na podstawie” Pzp are outside it (3.2.1 pkt 1 b), so BK and BZP overlap little. Minimum offer time:
7 days for deliveries and services, 14 for works (3.2.2 pkt 19). The app reads BZP only (architecture § Decisions 2).

## 2. Source facts (verified live 2026-12-18, 8 requests, User-Agent naming the service only)

- **API**: the public SPA's own JSON API, undocumented, no login, no key. `GET
  https://bazakonkurencyjnosci.funduszeeuropejskie.gov.pl/api/announcements/search?page=N&limit=100&sort=publicationDate&status[0]=PUBLISHED`
  → `{"status":"OK","data":{"advertisements":[…],"meta":{"total":1010}}}`. `limit=2000` is accepted: one answer of
  0.7 MB (0.8 s) holds every open notice. Pages are unsafe: the sort leaves ties (one publication day) in no stable
  order, so a live run with pages of 50 saw 878 of 1 011 notices. No Content-Type or other header is needed. Arrays
  are indexed (`status[0]`).
- **Open set**: `status[0]=PUBLISHED` holds exactly the open notices: 1 009–1 010 on 2026-12-18, the earliest
  deadline that day 23:59:59, a deadline filter from today changes nothing. The SPA's other statuses are `CLOSED`,
  `RESOLVED`, `CANCELLED`, `LOCKED`, `DRAFT`.
- **List entry**: `id` (the announcement; page `/ogloszenia/<id>`), `title`, `content` (cut at 220 characters),
  `advertiser_name`, `publication_date` (day), `submission_deadline` (`YYYY-MM-DD HH:MM:SS`, Warsaw time),
  `fulfillment_place`. No BZP number, no CPV, no value.
- **Detail**: `GET /api/announcements/<id>` → the current version: `advertisement.id` (version id),
  `advertisement.number` (`2026-128181-297392`), `all_available_version_ids`, `modified_at`, `submission_deadline`,
  `orders[]` (parts: `title`, `estimated_value` — null in every sample —, `order_items[]` with `description`,
  `cpv_items[].code` `72224200-3`, `category.name` `Usługa|Dostawa|Roboty budowlane`, `fulfillment_places[]`,
  `participation_conditions[].description`; `evaluation_criteria[]` as free text „Cena - 100 %” with
  `price_criterion`), `advertiser_address_details` (name, NIP or other id, address), `attachments[]` (name,
  `/api/files/<id>`). Personal data: `contact_persons` (name, phone, e-mail), `created_by`/`modified_by` and every
  attachment's uploader (name).
- **Caching**: no ETag or Last-Modified on the API (only on the SPA's static files); `cache-control: no-cache`. No
  rate-limit headers; answers in 0.1–0.2 s.
- **robots.txt**: none; `/robots.txt` returns the SPA's HTML (200), which `robots-parser` reads as no rules.
- **Terms**: `/api/regulations` (published 2026-05-13), Rozdział II:
  „3. Celem Bazy jest stworzenie warunków realizacji zasady konkurencyjności. 4. Cel Bazy realizowany jest przez
  umożliwienie użytkownikom publikacji ogłoszeń o zamówieniach oraz zapewnienie oferentom dostępu do oferowanych
  ogłoszeń […] poprzez powszechnie dostępny sposób ich odszukiwania i odczytu. 5. Internauta, który wykorzystuje
  treści umieszczane w Bazie w celu innym niż wskazany w punkcie 3., obowiązany jest przestrzegać polityki
  Ministerstwa […] „Warunki ponownego wykorzystania informacji sektora publicznego” […]: 5.1. należy poinformować o
  źródle pozyskania informacji poprzez podanie pełnej nazwy Ministerstwa, 5.2. należy podać datę pozyskania
  informacji, 5.3. należy poinformować o przetworzeniu informacji, jeżeli miało to miejsce.” Rozdział V pkt 11: contact
  persons' name, phone and e-mail are published; pkt 3: personal data are processed only for the competitiveness and
  transparency principles. No clause forbids automated access, copying or text and data mining.

## 3. Decision

**D-BK1 Access mode `auto`** (brief: "add BK as a source with mode `auto` only if the terms allow automated access").
The terms allow re-use on three conditions (5.1–5.3) and say nothing against automation; robots.txt does not exist.
Under ADR 0002 § 11's rule („auto only when its robots.txt allows … its terms do not forbid automated access”) BK is
`auto` (`bk.MODE`). All requests go through `platforms/http.ts` `Http` with `bk.DOMAINS` (R7: GET only, https, the
host's robots.txt read first, the service's User-Agent, one request at a time, ≥ 2 s apart, 429/5xx backoff).

**D-BK2 Storage: schema `bk`, re-fetchable, not rebuilt** (brief: "do NOT change schema.sql; a separate schema").
`src/sql/bk.sql`, forward-only and idempotent like `docs.sql`, applied after it by `db.applySchema`/`db.migrate`;
`bzp` is untouched, so its fingerprint does not move. Tables: `bk.notice` (one row per announcement: the parsed fields
of its latest version), `bk.part` (orders: title, estimate), `bk.criterion` (criteria text, price flag). Only
`src/bk.ts` writes or reads schema `bk` (lint rule, § 6). Role `serve` gets `SELECT`.
*Proposal:* no raw store and no backup. The responses carry personal data (§ 2), and every open notice is listed again
by the next run, so a lost schema refills itself in one run (closed notices are not needed: BK has no result notices
in the API we read). *Alternative:* a scrubbed raw store as for BZP (more code, no consumer).

**D-BK3 Cadence** *proposal:* `przetargi bk-fetch` five times a day (06:10, 10:10, 14:10, 18:10, 22:10 Warsaw) by its
own unit `przetargi-bk.timer` with `RandomizedDelaySec=20min`, `Persistent=true`; not in `daily.sh` (BZP's daily job
can run long, and a BK notice can be 7 days from publication to deadline). A run: the whole open listing in one request (`bk.PAGE_SIZE`
2000; more pages only past that), then the detail of every notice that is new or whose listed deadline or title changed, at most
`bk.MAX_DETAILS` (400) per run, newest published first, so the backfill of ≈ 1 000 open notices takes 3 runs (≈ 15 min
each at 2 s per request). *Alternatives:* every 2 h (more requests, little gain for a ≥ 7-day window), or details only
for notices some profile matches (fewer requests, but CPV, conditions and the description are only in the detail, so
matching would run on titles alone).

**D-BK4 Backfill = open notices only** (brief). The listing is the open set; nothing closed is fetched.

**D-BK5 Open-ness** (I1 for BK) *proposal:* a BK notice is open while it was in the latest complete listing
(`status = 'listed'`; a complete listing marks every row it did not hold `gone`), its deadline is after `now`, and it is
not a BZP duplicate (D-BK6). One statement, `bk.OPEN`. *Alternative:* also re-read the status of every listed notice
(1 000 detail requests a run).

**D-BK6 Dedup with BZP** (brief: "link by BZP number if BK carries one, else D12-style title + deadline + buyer
match → show once"). BK carries no BZP number. After every run `bk.dedup` compares each open BK notice with the open
BZP contract notices: same Warsaw deadline minute, then `platforms/match.ts` `pick` on the titles (≥ `match.MIN`,
unambiguous by `match.MARGIN`), and *proposal:* also the buyer names scored by `match.score` ≥ `match.MIN`. A match
writes the BZP number into `bk.notice.bzp_number`; that notice is no longer open as BK (the BZP card wins, it has
results history and documents). Within BK, the card selection's duplicate key (buyer + title) already shows a
republished notice once. *Alternative:* no buyer check (more matches, a risk of hiding a different buyer's tender
with a generic title and the same deadline minute).

**D-BK7 Personal data dropped at import** (brief; research § 2). The parser (zod) reads only the fields in § 4; it
never reads `contact_persons`, `created_by`, `modified_by`, uploaders or the project's institution contacts.
*Proposal:* e-mail addresses and phone numbers written after „tel”/„telefon” in the free text (description,
conditions) are replaced by „[usunięto]” before the row is stored. *Alternative:* keep the free text as published (as
BZP descriptions are kept).

**D-BK8 Mapping to the card** *proposal* for each field:

| Card | From BK |
|---|---|
| `card_id`, `bzp_number`, `tender_id` | `bk:<number>` (e.g. `bk:2026-128181-297392`): the BK key in every place a BZP number goes; card ids of BZP stay `bzp:<number>` |
| title, buyer name | `title`, `advertiser_address_details.name` |
| buyer id (chips) | `nip:<NIP>` when the id is a NIP, else none (BZP's ids are e-Zamówienia numbers: no cross-source collision) |
| province | the voivodeship of the advertiser's address as `PL02`–`PL32` (BZP's codes) |
| order type | `Usługa` → Services, `Dostawa` → Delivery, `Roboty budowlane` → Works (first order item) |
| main CPV, CPVs | the first item's first code, then every code, 8 digits (check digit dropped); none when BK gives none |
| deadline | `submission_deadline`, Warsaw → UTC |
| published | `publication_date`, Warsaw midnight |
| description | each part's title and its items' descriptions, full in `bk.notice`, cut on the card like BZP's |
| conditions | the participation conditions joined (`stated`; `none` when empty: never `pointer_only`, BK states them in the notice) |
| parts | `orders[]` with `estimated_value` when given (*proposal:* read as netto: the Wytyczne value orders netto) |
| criteria | `evaluation_criteria[]` text, the price flag, weight not parsed (`brak: waga nie podana`) |
| wadium, duration, updates | none (`brak`), BK has no structured field |
| platform link | `https://…/ogloszenia/<id>` (the offer is submitted in BK2021) |
| documents | *replaced by § 10 (owner 2026-12-18: downloaded and extracted)*; was: the attachment names and the page link; *proposal:* never downloaded (the brief: "no document download unless the terms allow it"; the terms do not forbid it, but the files carry the uploader's name and the document extraction is paid: revisit with the owner) |
| source | `zrodlo`: „Źródło: Baza Konkurencyjności, Ministerstwo Funduszy i Polityki Regionalnej; pobrano <RRRR-MM-DD>; dane przetworzone” (5.1 the Ministry's full name, 5.2 the date the notice's version was read, 5.3 processed) |

**D-BK9 How the app treats a BK tender.** `cards.openCns`/`isOpen` return BZP and BK open notices; selection,
screening (`profile.screen`), ranking, the eligibility tier, the agent's brief and answer, assessments, feedback and
its chips work unchanged on the BK key. *Owner 2026-12-18:* a BK card has no comparables (no BZP history); *proposals:*
the niche report and `niche_stats` stay BZP results only (BK publishes no results in this API); `search_tenders`
lists BK notices with BZP's (same filters; the province code works); `tender_details` shows the source line and the
BK attachments; `fetch_documents` queues the BK attachments (§ 10; was: answers that the files are in BK); `track_bid`/`bid_plan` refuse a
BK key for now (the plan quotes Pzp, which does not apply below the threshold); the daily document fetch takes BK
keys too (§ 10; was: skips them). The panel shows `zrodlo` under the card (one line in `panel/src/components/cards.tsx`). Eligibility: BK
conditions are text, the agent reads them like BZP's (`warunek_doswiadczenia`), no result history.

## 4. What is stored (`bk.notice`)

`id` (announcement), `number`, `version_id`, `status` (`listed|gone`), `published_at`, `modified_at`, `deadline_utc`,
`title`, `buyer_name`, `buyer_id`, `province`, `place`, `order_type`, `main_cpv`, `cpvs`, `description`,
`conditions_text`, `attachments` (names only), `fetched_at` (the attribution date), `listed_at`, `bzp_number` (the
duplicate). No person's name, phone or e-mail.

## 5. Invariants

| # | Invariant | Enforced at | Test |
|---|---|---|---|
| BK1 | No card for a closed BK notice: open ⇔ in the latest complete listing ∧ deadline > now ∧ not a BZP duplicate | `bk.OPEN` (`bk.open`), used by `cards.openCns`/`isOpen` | `bk`: „a notice is open only while listed, before its deadline and not a BZP duplicate” |
| BK2 | No personal data of a contact person or uploader is stored | `bk.DETAIL` (zod: only the read fields), `bk.scrub` | `bk`: „the stored row holds no contact person, uploader, e-mail or phone” |
| BK3 | A listing cut short closes nothing | `bk.fetch` marks `gone` only after the last page | `bk`: „a failed listing page marks nothing gone” |
| BK4 | Every BK card names its source, the Ministry, the date and the processing | `cards.build` (`zrodlo` from `bk.attribution`), `cards.summary`, `cards.prompt` | `bk`: „a BK card names its source as the BK terms require and reads like a BZP one” |
| BK5 | No request to BK outside `bk.DOMAINS`, not GET, or not through `Http` | `Http` (R7) | `bk`: „bk-fetch reads the listing, then only new or changed details, only from the BK host through Http” |

## 6. Architecture rules

- Lint: schema `bk` SQL (`bk.notice`, `bk.part`, `bk.criterion`) only in `src/bk.ts`; planted violation in
  `tests/lint.test.ts`.
- R2 unchanged: `bk.ts` builds URLs with `platforms/core.ts` `https(HOST, path)` from a host constant.
- R7 extended: `Http` for BK is constructed with `bk.DOMAINS`, never with the adapters' list.

## 7. Tests and fixtures

`fixtures/bk/`: recorded live responses (a listing page, details of a delivery and a six-part works notice; the older
services notice of 4 parts),
contact persons, uploaders, e-mails and phones replaced by placeholders before they were written (the older
`announcement_detail_297392.json`, tracked since the first commit with real contact data, scrubbed the same way;
its earlier version stays in the git history). `tests/bk.test.ts` replays them through a scripted
`Http` transport (no network in `npm test`).

## As built: the first live runs (dev machine, 2026-12-18)

Run 1 with pages of 50 listed 878 of 1 011 (the unstable sort, § 2): nothing was marked gone (BK3 held), and the page
size became 2000. Run 2: the listing in one request (1 011 of 1 011), 150 details each run, 300 stored after two runs
(5–6 min a run at 2 s per request): 141 services, 120 deliveries, 39 works; every one with a CPV and a province, 32
with an estimate; 0 BZP duplicates (BK excludes Pzp orders; the dev BZP index was 9 days old). With
`profile.example.toml` (40 cards) the set had 38 cards, 36 of them BK (the stale BZP index had 2 open in-profile
notices; no BZP notice was out-ranked); the rest of BK went to „rodzaj zamówienia” (156), „poza profilem” (101),
licence phrases (2), the contract limit (3), too little time (1), CPV 45* (1).

## 8. Open risks

- The API is undocumented and may change: the zod parse fails the run loudly (the alert unit), nothing is half-written.
- A notice changed without a new deadline or title is not re-read (its card keeps the older conditions until the next
  change). Revisit if the owner sees stale BK cards.
- Free text may still name a person (a name without a phone or e-mail): the same as BZP descriptions.
- The cards' MCP App view (`panel/karty`) shows no `zrodlo` line; the text reply and `tender_details` carry it.

## 9. Owner's answers (2026-12-18)

1. Cadence: five times a day, up to 400 details a run (D-BK3), approved.
2. Attachments: downloaded and extracted like BZP documents, as a separate step (its own ADR section or ADR).
3. BZP history on BK cards: off. A BK card has no comparables (`cards.contexts`), so no offers or price band from BZP
   results; the D-BK9 proposal below is replaced.
4. `track_bid`/`bid_plan` for BK: later.

## 10. Attachments (owner 2026-12-18: „pobieramy załączniki”, as a separate step)

Status: built 2026-12-18. The owner's words decide *that* BK attachments are downloaded and extracted like BZP
documents; everything else here is a **proposal (unapproved)** with its alternative.

**Source facts (verified live 2026-12-18, 6 requests, a generic User-Agent).** A detail's `attachments[]` carry
`name` (the display name, often without an extension), `file.name` (the file's name), `file.uri` (`/api/files/<id>`),
`file.created_by` (the uploader's name) and `origin` (the version that added it: a modified notice lists the files of
its earlier versions too). `GET /api/files/<id>` answers 200 with the bytes directly (no redirect, no login, no token;
`content-type` of the file, `content-disposition: attachment`); an unknown id answers 404 with a JSON body. Recorded:
`fixtures/bk/announcement_detail_301486_attachments.json` (uploader and contact person replaced by placeholders),
`fixtures/bk/files_responses.json` (status and headers only: the files name the buyer's contact person).

**D-BK10 The same pipeline and schema** *proposal.* A BK notice is one more tender of `docs.ts`: its key `bk:<number>`
is both `tender_id` and `bzp_number` in `doc.tender`, `doc.extraction` and `doc.request` (no schema change), its files
go to `data/docs/bk:<number>/<set_sha>/in/`, the `convert` container converts them and `docs-extract` extracts them
with the same model, schema and monthly budget. `docs.matches` no longer skips BK keys (the nightly fetch for card
tenders), `fetch_documents` queues a BK key like a BZP one, `docs.prune` deletes a BK tender's files when `cards.isOpen`
says it closed. *Alternative:* a `bk-docs` command and tables of its own (a second copy of fetch, request and prune).

**D-BK11 BK as a document source, not a platform adapter** *proposal.* `bk.ATTACHMENTS` implements the adapter
interface (`find`) with `MODE` `auto` (D-BK1) and `bk.DOMAINS`, but is not in `platforms.ADAPTERS`: `docs.fetch`
picks it by the `bk:` key, never by a URL, and sends its requests through a second `Http` built on `bk.DOMAINS` (R7:
the BZP run's `Http` cannot reach the BK host, the BK one reaches nothing else). `find` re-reads the notice's detail
(one request: the attachments of its current version, not the version `bk-fetch` stored) and lists every attachment
with `file.uri` matching `/api/files/<digits>` (anything else is dropped), named by `file.name` (the extension the
not-a-file check reads), in BK order, de-duplicated by URL; the uploader is never read (zod). No attachment:
`unsupported no_documents`, as for BZP. *Alternative:* store the file ids at `bk-fetch` (no request, but a set as old
as the stored version).

**D-BK12 Caps and personal data: parity with BZP documents** (brief). Files over `http.MAX_FILE` (200 MB), an HTML or
JSON answer instead of a file, and every limit of `convert.LIMITS` apply unchanged. What is kept of a BK attachment is
exactly what is kept of a BZP document (checked in `docs.ts`/`convert.ts`): the files and their page text under
`data/docs` until the tender closes (`docs.prune`; not backed up), the extracted fields in `doc.extraction` (the
extraction schema asks for conditions, deadlines, penalties, guarantee and quantities, not for contacts); nothing of
the text is scrubbed for BZP, so nothing is for BK. *Alternative:* `bk.scrub` (e-mails, phones) over the BK page text
before extraction (closer to D-BK7, but the quotes would differ from the files the person opens).

**D-BK13 Attribution of derived text** (the terms, 5.1–5.3). Wherever text read from a BK attachment is shown (the
`documents` block of the agent's brief, `dokumenty` in `tender_details`/the card summary), it is headed by
`bk.attribution` of the day the files were downloaded (`doc.tender.checked_at`): „Źródło: Baza Konkurencyjności,
Ministerstwo Funduszy i Polityki Regionalnej; pobrano <dzień>; dane przetworzone”, the notice's own `zrodlo` staying
as it is.

**Open for the owner.** (1) BK card tenders now share the monthly extraction budget with BZP (≈ 36 of 38 cards of
`profile.example.toml` on the dev index were BK): more spend, or the budget stops BZP extractions earlier. (2) The
parity of D-BK12 (no scrubbing of attachment text).
(3) The privacy policy (`src/web/privacy.html` § 3, a legal control, not changed here) describes documents as „publiczne
dokumenty postępowania (art. 133 ustawy Prawo zamówień publicznych) z platformy zamawiającego”: BK attachments are
neither; its wording needs the owner's own change before this is deployed.

**As built: the first live run (dev machine, 2026-12-18).** `docs-fetch --bzp` with 6 open BK notices: 6 `fetched`,
31 requests (robots.txt, 6 details, 24 files), 61 s at 2 s per request; 24 files (12 PDF, 11 DOCX, 1 ZIP), 51.9 MB.
`docker compose run --rm convert`: 6 sets, 0 failed; 35 files converted (15 PDF, 19 office, 1 archive), 543 pages,
525 with a text layer. `docs-extract` not run (paid).
