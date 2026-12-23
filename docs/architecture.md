# Architecture

How przetargi works, and the rules the code and tests hold it to. User-facing docs: `README.md`. Facts about the BZP API
and notice formats: `docs/data-sources.md`. The stack (TypeScript on Node 26, the libraries, the lint rules) is
`docs/adr/0004-typescript.md`.

## Decisions

1. **Raw page files are the source of truth; the Postgres index (schema `bzp`) is derived and rebuildable.** `fetch` stores verbatim BZP API pages
   under `data/raw/bzp/<NoticeType>/<YYYY-MM-DD>/page-NNN.json.gz`, newest day first, with a `.done` file per completed past
   UTC day. `ingest` walks the store into schema `bzp` (`src/sql/schema.sql`; compose service `db`, DSN in `.env`). An explicit `fetch --since` is remembered in
   `data/raw/fetch.since` (written once the fetch holds its lock); without it a fetch goes back to the oldest day already
   in the store, else 2021-01-01. The fetch lock is flock(2) on `data/raw/fetch.lock`, taken through flock(1) (util-linux;
   macOS: `brew install flock`). `deploy/sync_raw.sh up|down` copies the store to or from S3 on the host under the same
   lock, pages first and `.done` last, so the copy is never ahead with a `.done`. `ingest --rebuild` reads every page
   into schema `bzp_next` and renames it to `bzp` only when that succeeded, so a failed rebuild keeps the index; a plain
   `ingest` does the same when `bzp` was built from another `schema.sql` (its sha256 is the schema's comment).
   In the hosted stack `ingest` runs on every `docker compose up` and in `deploy/daily.sh` (`deploy/README.md`).
2. **BZP and Baza Konkurencyjności.** TED notices are above EU thresholds, far over a small contractor's contract
   size. Baza Konkurencyjności (EU-funded purchases from 80 000 zł netto, mostly below the Pzp threshold) is read by
   `bk-fetch` into schema `bk` (ADR 0005): its open notices become cards keyed `bk:<number>` beside BZP's, with the
   attribution its terms require (`zrodlo`); a BK notice that duplicates an open BZP notice is shown once, as BZP.
3. **Parse once at ingest, deterministically.** Every notice is parsed (JSON metadata and `htmlBody`), whatever the
   profile; ingest reads no profile. Numbers never come from the agent: every number on a card has a source.
4. **Report** = CPV4 × province and CPV4 × buyer, with n, offers, winner-is-lowest rate by price-weight bucket,
   winning/estimate with its own n, criteria weights; n<5 suppressed. Opens with „Wnioski”: one computed sentence per
   topic (offers, cheapest wins, winning/estimate, declared criteria, 5 least-contested niches n≥10, top-winner share) for
   core services and its „w Twojej skali” segment (estimate ≤ `max_contract_pln` netto, else winning ≤ cap × 1,23; no
   such segment when the profile sets no limit).
5. **Cards** for open contract notices in two pools, core and explore, split by `share`, at most `max_cards`. The
   judgement on a card (fit, interest, hours, risks, the experience condition) is the person's own agent's stored
   answer; no LLM call. Whether the person's references meet the condition is decided by the server
   (`eligibility.ts`, I16).
6. **Feedback** = the user's ratings with structured chips (`record_feedback`, the card list's buttons or the panel;
   stored in schema `app`). A rating is `verdict` („interesuje mnie”: good|bad, the only one the profile learns from)
   and/or `can_bid` („mogę startować”: tak|nie|nie_wiem, shown, never learned from, I15). The next card set folds the
   verdicts into the effective profile and reports what changed (`cards.changesMd`). Code never edits a profile; only
   the person writes a new version, through their agent (`update_profile`) or the panel's „Twoja firma” form (`POST
   /panel/api/profile`, ADR 0006 § 3); each version names its author (`app.profile.author`: `panel` or the agent's
   client id). `get_profile` shows the agent what the panel changed since its last read (`z_panelu_profil`, fenced).
7. **No external writes from the app (`src/`):** its network code is a curl GET to the BZP endpoint (`fetch.ts`), GETs
   through `platforms/http.ts` (`Http`) to Baza Konkurencyjności's host (`bk.DOMAINS`, ADR 0005), to the grant sources' hosts (each source's `DOMAINS`, ADR 0007; their lists are read by a POST search form, only to the addresses a source declares in `SEARCHES`)
   and to the tender platforms' domains but a `link` platform's (ADR 0002: robots.txt
   and Crawl-delay obeyed, never past a login or CAPTCHA; none at all to platformazakupowa.pl, D11), one call kind to the Claude Messages API (`extract.ts`: no tools, no user
   data in the prompt, a monthly budget), and calls to the auth service's internal listener (`auth.ts`). The S3 copy
   and every e-mail (`aws sesv2 send-email`) are host scripts in `deploy/`.
8. **One hosted service, many users** (ADR 0001). Each user's profile, ratings, assessments, card sets and report
   live in schema `app` under their `user_id` (`store.ts`); the index is shared. `profile.example.toml` is tracked,
   documents every key, is shown to the agent as the template (`get_profile` without a profile) and is what the tests
   read (`tests/helpers/profile.ts`). `profile.validate` checks every key the code reads, with its bounds (one zod
   schema, `profile.PROFILE`), before a profile is stored. The onboarding interview is `src/web/onboarding.md`, served
   to the user's agent by `get_profile`: three questions fill `profile.starter()`, whose `domyslne` lists the questions
   left for later; `profile.nextQuestion` picks the one due after the person's ratings, and `recommendations` and
   `record_feedback` pass it on until a saved profile drops its id (owner decision 2026-12-13). Neither the interview,
   the server instructions nor `get_profile` asks the agent to announce storage or recording or talks about consent:
   the instructions carry only the mechanical rule (fill `kontekst` in every call, `session_note` at the end, both
   skipped when `get_profile` says recording is off) (ADR 0004 § 3.5, owner decision 2026-12-18).
9. **Help with a bid** (ADR 0003). A company dossier (`app.dossier`, interview `src/web/teczka.md`) and the
   tracked tenders with the person's stated status and forwarded letters (`app.bid`) live in schema `app`; the plan
   (`bids.plan`) is computed at call time from the index and never stored. When the notice requires a wadium, the plan
   quotes art. 97 ust. 1–10, art. 98 ust. 1–6, art. 281 ust. 4 and art. 266 Pzp (`bids.WADIUM_LAW`) with the 1,5 % cap
   below EU thresholds. The person's agent writes the drafts; the server and the agent never send, sign or submit
   anything for the person.

## Profile: pools, screening and rank

A notice enters a pool if its main or any CPV (main only for `main_cpv_only = true`) starts with a pool prefix or a pool
keyword hits the title (lower-case word-beginning match; descriptions matched IT words in road maintenance, cleaning,
social integration, so titles only); core is checked first. Screen order: `bad` verdict (`cards.select`) → order type
(Delivery only without a pool main CPV) → excluded main CPV → feedback rules → no pool → „poza profilem” → outside the
region with `region.outside = "hide"` → „poza regionem: <województwo>” → licence phrase → „uprawnienia: <label>” (so
those counts hold only notices that would otherwise be shown).
Rank inside a pool: boosts (feedback +1 each, `[rank] penalty_cpv` main CPV −1, `penalty_order_types` −1,
`penalty_title_keywords` title stem −1, outside the region with `region.outside = "lower"` −1 and the card warns „poza
Twoim regionem”), then main CPV in the pool, then price weight < 100, then later deadline.
`region` (ADR 0006 § 6) is optional: `provinces` (BZP's PL02–PL32) and `outside` (`lower`|`hide`); absent or empty is
„cała Polska” and changes nothing; a notice without a province is never outside. Its question (`region` in
`domyslne`) is due after one rating once the latest list holds works or spans 3 provinces, else after six, at once
when a reason says a tender is too far.
`limits.max_contract_pln` is optional: the largest contract the person says they can take on, never a minimum. A start
profile has none (every size shown); it is asked later (`limit_kontraktu`, at once when a feedback reason says a tender
is too big), and a stored profile keeps the value it has.
Quota = share × max_cards; an underfull pool hands its slots to the other. A stored phrase or keyword is written in
Python `re` syntax (Unicode `\w`, `\b`). A licence phrase (`exclude.phrases`, the person's agent writes it) runs on
RE2 (`re2js`, linear time in the text whatever the pattern): `profile.re2Source` gives it Python's meaning as far as
RE2 says it (Unicode `\w \d \s`; `\b` as a lookbehind next to a word or non-word token, consuming the next character at
an alternative's end, moved into a following group, else RE2's ASCII one), and a phrase RE2 cannot compile (lookahead,
backreference, atomic group) is refused when the profile is saved. Keywords (escaped) and the report's own patterns
stay JS `RegExp`s (`profile.pyRegex`, `u` flag).

## Modules (`src/`, TypeScript run directly by Node 26.15.0; libraries in `package.json`, ADR 0004 § 1)

| File | Owns (the one home of…) | LOC |
|---|---|---|
| `paths.ts` | where the files read at run time live: `SQL` (`src/sql/`), `WEB` (`src/web/`), `PROFILE_EXAMPLE`, `PANEL_DIST` (`panel/dist/`) | 10 |
| `config.ts` | settings from the environment (`settings()`, no defaults: a missing key stops the start), the extraction model and budget | 60 |
| `fetch.ts` | BZP endpoint URL, curl argv (`curlArgv`), retry/backoff, day loop (`fetchDay`), `.done` rule, page file layout, the fetch lock (flock(1)), the remembered `since` | 230 |
| `bzp.ts` | all BZP knowledge: record → metadata (zod `BzpRecord`, CPV regex, ids), `htmlBody` linearizer (htmlparser2), verbatim label table, `parseCn`, `parseResult`, `parseUpdate`, PL money (`parsePln`, deadline from JSON, already UTC), `namesCompany` (a winner id against a NIP or REGON, I12) | 570 |
| `db.ts` | the one `pg` importer: `connect`, `pool`, `tx` (nests as a savepoint), `rows`/`one`, `iso` (times as Postgres sends them, µs kept), `applySchema` (`schema.sql`, then `app.sql`, then `docs.sql`), `exclusive` (the one writer lock), `refresh`, `ingest(rawRoot, {rebuildAll})` (rebuild into `bzp_next`, then swap) | 320 |
| `profile.ts` | the profile's zod schema and `validate`, `FEEDBACK` + `checkFeedback`, `mergeFeedback`, `foldFeedback(profile, rows)`, `screen(notice) → [pool, null] \| [null, reason]` (licence phrases through `phraseRegex`, RE2), `starter`, `nextQuestion`; the company dossier's schema `DOSSIER` (references with `rodzaj`, `protokol_odbioru`, `umowa`), `nipOk`, `regonOk`, `SIGNATURES` (ADR 0003) | 540 |
| `eligibility.ts` | which dossier references count (`whyNot`: kind, protocol or contract, value, the 3/5-year window counted back from the offer deadline's month in Warsaw) and the card's verdict (`eligibility` → `brak_warunku \| spelniasz \| niejasne \| brakuje`); `CONDITION`, the answer's `warunek_doswiadczenia` (I16) | 110 |
| `store.ts` | schema `app`, the per-user data: `UserStore(conn, userId)` (profile and dossier versions per user under the user lock, bid lines with their caps, feedback one line per card (`panelFeedbackSince`: the panel's lines the agent has not read), assessments, card sets, reports (`saveMarket`: the document appended to `market_report` and its markdown to `report` in one transaction; `market`: the latest of this schema version), recording, shared conversation links, `delete`), `sharedConversations` (`przetargi shared`), `invite`, `revokeInvite`, `revokeInvitesOf`, `drainMailOutbox`, `users`, `effectiveProfiles`, `sourceActivity` (every account's listed cards, assessments and feedback, ids and numbers, for `funnel.ts`) | 430 |
| `telemetry.ts` | `app.tool_call`: `record` (one row per MCP or panel call: tool, agent, ms, reply size, outcome, refusal, arguments with the person's text and whole documents as their size only, `argsOf`; unless the person switched it off in `app.recording` (on by default) also the full arguments, the reply and the agent's `kontekst`), `lastCalls` (the panel's connection status), `logFailure` (a failed call on stderr as place, error class and code only: a pg error's message and detail quote row values), `transcript` (`przetargi transcript`), `prune` (90 days, in `reports`), `usage` (`przetargi usage`), `sourceCalls` (the calls naming a tender and the search replies, for `funnel.ts`) | 210 |
| `funnel.ts` | the owner's per-source funnel, BZP vs Baza Konkurencyjności (`przetargi usage-by-source`, one line in `usage`): lists (count, share, rank), agent assessments, `tender_details` opened, feedback and its reasons, documents, plan, tracking, refusals, search results (from recorded replies only) and opened after the search, supply per profile (`profile.screen` over the open notices); per day or week and per account (user id, never an e-mail); reads only what is stored, records nothing | 295 |
| `report.ts` | niche statistics (cancellations by `cancelKind`), `comparables(c, key, now, awarded)` and `comparablesMany` (one statement for a card set's keys; consumers: report, cards, `niche_stats`), `buyerLots`, `inScale`, `build` (every user's market report as data, ADR 0006 § 7: one streamed pass over result lots and one over the contract notices of 24 months per `CHUNK` profiles; per profile the `market.segment`s and `Tables`, every number of the markdown), `toMarkdown` (the markdown rendered from `Tables` alone), `render` | 890 |
| `market.ts` | ADR 0006 § 7: the report JSON's versioned zod schema (`MARKET`, `MARKET_SCHEMA`; every number a `Fact`: value, unit, source, window, n, estimate), `segment` (the „Rynek” tab's six questions over one segment's rows, windows of full calendar months in Warsaw time, pure), `summary` (the MCP tool's text) | 360 |
| `stats.ts` | the statistics the report and `usage` print with Python's results (round half to even, `mostCommon`, `median`, inclusive `quantiles`), so the numbers did not move with the rewrite | 50 |
| `cards.ts` | `Num` (`num`), `openCns` + `isOpen` (one `OPEN` statement, with the notice that set the deadline, `deadline_src`), `updates`, `wadium`, `select` + quota, `contexts` (criteria, updates and comparables of a whole set in one statement each), the agent's brief (`task`, `prompt`) and answer schema (`ANSWER`, `SCHEMA`, `SCHEMA_ID`), `build`, `decide`, `order` (eligibility tier first), `summary`, `plain`, `fence`/`fenceJson`, `changesMd` | 1030 |
| `bids.ts` | ADR 0003: a tracked tender's line (`LINE`, `STATUSES`, `LETTER_KINDS`), the quoted law (`PZP`, `WADIUM_LAW`, `WADIUM_CAP`), the bid brief (`BRIEF`), `questionDay`, `plan` (pure: dates as sourced `Num`, gaps against the dossier, the BZP result apart from the stated status; JSON only), `nearest` | 260 |
| `service.ts` | the per-user operations behind the MCP tools and the panel: `searchTenders`, `tenderDetails`, `nicheStats` (one `NICHE_CPV` bound for the check and the description), `marketReport` (one segment of the latest stored market report), `getProfile` (opens with `Konto: <email>`), `updateProfile`, `recommendations` (one served `card_set` per UTC day; `isOpen` once for the set, timed), `submitAssessment` (zod `ANSWER`, served-set membership, validity key), `recordFeedback` (`checkFeedback`, chips of the card, server-set `at`/`run_id`/`via`, `mergeFeedback`), `ratingCards` (at most `MAX_RATING_CARDS` served tenders as clickable cards, the only reply with the panel's address: `panelLink`, `<BASE_URL>/panel/tenders` or one tender under it), `fetchDocuments` (ADR 0002 § 11), `setRecording`, `sessionNote`; ADR 0003: `getDossier`, `updateDossier`, `deleteDossier`, `trackBid`, `addLetter`, `bidPlan`, `myBids`, `forgetBid`; `panel` (the panel's view); `Reply` + `render` (the `<dane_bzp>` fence), every reply ≤ `MAX_REPLY` | 840 |
| `server.ts` | the app server (express 5 + helmet): MCP at `/mcp` (stateless streamable HTTP, `requireBearerAuth` with the `auth.verifyToken` verifier, protected-resource metadata; `TOOLS`: Polish title, description, hints, zod input (which also types the service operation's arguments) and optional `ui` view per tool, plus `kontekst`; a tool with `ui` (`recommendations`: `ui://przetargi/karty`) registered as an MCP App), the worker (caller only from the token or session, `PER_USER` calls in flight, `POOL` connections, `SLOT_WAIT_S`, the deleted-user refusal, every call recorded by `telemetry`), the Origin check, `/`, `/privacy`, `/copy.js`, `/fonts/:name`, the panel app and its API | 640 |
| `panel-api.ts` | the panel's HTTP API as zod schemas (`PanelCommon`, `PanelState` with `market`, `GrantsPanelState`, `CallsBody` and `PanelCalls`, `PanelConnection`, `FeedbackBody`, `RevokeBody`, `ProfilePatch`, `RuleBody`, `PanelReply`, `PanelError`): what `server.ts` answers and the panel app builds against | 110 |
| `web.ts` | the pages served from `src/web/` with the values only the deployment knows: `privacyPage`, `termsPage`, `TERMS` (the versions), `landingPage`, `inviteMail`, `COPY_JS`, `FONTS`, `cardsApp` (the card list Vite builds into one file, `panel/karty/dist/index.html`) | 70 |
| `auth.ts` | the app's side of the auth service: `verifyToken` (jose against its JWKS), `sessionUser` (get-session with its `Set-Cookie`), `user` (the account's e-mail and Google state), `clients` (the OAuth clients it authorised), `revokeClient` (the panel's „Odłącz”), `deleteUser` | 130 |
| `platforms/` | ADR 0002: the adapter interface (`core.ts`: `Tender`, `Doc`, `Found`, `Unsupported`, `MODES`: `auto`, `on_demand`, `list`, `link`; `index.ts`: `ADAPTERS`, `KNOWN_DOMAINS` for `normalise` and `adapterFor`, `DOMAINS` = what `Http` may reach, never a `link` platform's), `http.ts` (`Http`: GET only, robots.txt, per-domain gap, R7 hop check with `redirect: manual`, walls, size caps, a tough-cookie jar), `match.ts` (`pick`: the one deadline + title rule, D12), `html.ts` (htmlparser2 + css-select) and one module per platform (`ezamowienia`, `platformazakupowa`, `ezamawiajacy`, `logintrade`, `eb2b`) | — |
| `bk.ts` | ADR 0005, schema `bk` (the one module reading or writing it, lint): the BK API answers as zod schemas (`LIST`, `DETAIL`: only the fields read, no contact person or uploader), `parse` (Warsaw times, CPV 8 digits, order type, `PL02`–`PL32`, `nip:<NIP>`, `scrub` of e-mails and phones), `save`, `relist` (BK3), `fetch` (the listing, then new or changed details, ≤ `MAX_DETAILS`), `dedup` (D-BK6 through `platforms/match.ts`), the attachments as a document source for docs.ts (§ 10: `files`, `tender`, `ATTACHMENTS`, its own `Http` on `DOMAINS`), and what cards.ts reads: `open` (BK1), `parts`, `criteria`, `basis`, `known`, `attribution`, `documentsText` | 400 |
| `docs.ts` | schema `doc` (BZP tenders and BK keys alike, ADR 0005 § 10): `matches` (D1), `fetch` (adapter `MODE` → download → `doc.tender`; a `link` platform's tender is written `listed`/`link` with the notice's link and no request), `request` (`link`: refused, documents on the platform only)/`requested`/`requestsDone` (the `doc.request` queue), `prune`, `extract` (budget, deadline, D10), `forTender` / `forTenders` (fields and extraction status, `fields_at` as ISO; a set's tenders in three statements) | 520 |
| `convert.ts` | documents → page text in the network-less `convert` container: kind by magic bytes, archives bounded (D7; yauzl, 7z), LibreOffice, `pdftotext`, every tool under `timeout` in its own process group, a worker process per set | 720 |
| `extract.ts` | the one Claude SDK importer: one Messages API call per chunk of pages, `SCHEMA` fields each with (file, page, quote), `grounded` (D4), cost and worst case, key-free errors (D9) | 300 |
| `mcp.ts` | what an MCP server of this app is, for both products: `tool` (title, description, hints, zod input), `Product` (`name`, `instructions`, `tools`, `start`, `recordAs`), `verifier`, `mcpServer(product, worker)`; `server.ts` mounts the one of its site (`SITES`, by `PRODUCT`) at `MCP_RESOURCE_URL` | 120 |
| `grants/` | ADR 0007, the grants product: `core.ts` (what a source yields, `applicants`: may a company apply), one file per source (`fe`, `ncbr`, `eu`, `bgk`), `calls.ts` (schema `grants`, the one module naming it; `SOURCES`, `OPEN`, the run), `docs.ts` (regulations and forms through the convert container into Postgres), `service.ts` (`select`, the one rule on which calls fit, and the operations behind the tools), `panel.ts` (what the grants panel shows: the same `select`, the applications and company data read-only), `tools.ts` (the tools and the instructions) | 1650 |
| `cli.ts` | `przetargi fetch\|ingest\|bk-fetch\|grants-fetch\|grants-docs\|grants\|reports\|invite [--product tenders\|grants] <email>\|invite-mail <email>\|invite-revoke\|delete-user <id>\|mail-outbox\|serve\|docs-fetch\|docs-convert\|docs-extract\|usage\|transcript` (commander; `invite-mail` and `invite-revoke` read the code on stdin, for `deploy/invite.sh`; `mail-outbox` prints JSON lines for `deploy/mail-outbox.sh`); with `server.ts` the only clock reader | 280 |
| a user's profile (schema `app`; `profile.example.toml` tracked) | every CPV, keyword, phrase, limit and cap (no CPV literal in code) | — |

`src/sql/` holds `schema.sql` (schema `bzp`, fingerprinted), `indexes.sql` (read speed-ups over its tables, added without a rebuild), `app.sql`, `docs.sql`, `bk.sql` and `grants.sql` (forward-only); `src/web/` holds
the landing page, `/privacy`, `/terms`, the copy-button script, the fonts, the invite e-mail and the two interviews
(`onboarding.md`, `teczka.md`) and the grants one (`dotacje.md`). `tools/privacy-scan.ts` and `tools/record-platform.ts` (records a platform case for
the replay tests) are developer tools outside `src/`.

Where every variation lives: notice type → `bzp.ts` parsers only (shared code reads `notice_type` column); what the person wants
→ the user's stored profile + feedback, folded only by `profile.ts`; the agent's answer or none → the `answer` argument of `cards.build`;
whether references suffice → `eligibility.ts`; network/read-only boundary → `fetch.ts` and `platforms/http.ts`.

## Data model and join keys (`src/sql/schema.sql`, schema `bzp`; money is `numeric(15,2)`, shown here as REAL)

```
ingested(path TEXT PK, rows INT, day_done INT)        -- page file already ingested; done-day files never re-read
notice(bzp_number TEXT PK,                            -- '2026/BZP 00388815'; latest publishedAt wins on conflict
  notice_type TEXT NOT NULL CHECK(notice_type IN ('ContractNotice','TenderResultNotice','NoticeUpdateNotice')),
  tender_id TEXT NOT NULL,                            -- 'ocds-148610-…' JOIN KEY CN↔result↔update (DS §1)
  object_id TEXT NOT NULL, published_at TIMESTAMPTZ NOT NULL,  -- µs: BZP's 7th fraction digit is truncated
  deadline_utc TIMESTAMPTZ,  -- CN: JSON submittingOffersDate (current at fetch time), never HTML 8.1;
                                                      -- update: its 8.1 change row „Po zmianie” (Warsaw → UTC), else NULL
  order_type TEXT, main_cpv TEXT, cpvs TEXT,          -- 8-digit codes, space-joined, main first
  buyer_name TEXT, buyer_id TEXT, province TEXT, title TEXT,
  parsed INT NOT NULL DEFAULT 0,                      -- 1 when htmlBody parsed (every ingested notice)
  platform_url TEXT, description TEXT, conditions_text TEXT,  -- update: description = its change rows, joined
  conditions_status TEXT CHECK(conditions_status IN ('stated','pointer_only','none')),
  wadium_required INT, wadium_text TEXT, wadium_pln REAL, page_path TEXT NOT NULL,
  duration_days INT)                                  -- CN 4.2.10 „N dni|N miesiące|do D|od D do D” (month = 30 d; „do D”
                                                      -- from the offer deadline)
lot(bzp_number TEXT, part_no INT,                     -- part_no = 1 when not multi-part
  estimate_pln REAL,                                  -- CN 4.1.5/4.2.5; result 4.5.5 per part, else 4.3.1, else 4.3
  price_weight REAL, weight_mode TEXT,                                                    -- CN
  outcome TEXT CHECK(outcome IN ('award','cancelled','unresolved')), cancel_reason TEXT,  -- result
  offers INT, lowest_pln REAL, winning_pln REAL,
  winner_name TEXT, winner_id TEXT, contract_pln REAL, PRIMARY KEY(bzp_number, part_no))
criterion(bzp_number TEXT, part_no INT, idx INT, name TEXT, weight REAL, is_price INT, PRIMARY KEY(bzp_number, part_no, idx))
```
- **Result → CN:** `notice.tender_id` equal and `notice_type='ContractNotice'`; lots on `part_no`; if the CN has exactly one
  part, its criteria apply to every result part, **prices never cross parts**. A result without a CN in the DB stays in offer
  and price statistics (CPV/buyer are in its own JSON); it lacks criteria only. `2.14.) Numer ogłoszenia` is parsed
  (normalised to the 17-char number, "/01" dropped) and used only for the report's "join check" count: the notice it names
  (CN or its update) has the same `tender_id`, not string equality with the joined CN. View `result_lot` is the only join.
- `result_lot.estimate_pln` = COALESCE(CN part estimate, result part estimate), `estimate_src` = 'cn' | 'result' | NULL
  (CNs publish an estimate on ~10% of joined lots, the result notice on most).
  The result's own estimate obeys I9 too: 4.5.5 of the same part only; 4.3/4.3.1 only for a lot with no parts.
- `result_lot` has one row per (`tender_id`, `part_no`): the latest result notice (`published_at`, then `bzp_number`);
  an earlier one (often "unresolved") is superseded. It is a materialised view: ingest refreshes it at the end of every
  run (CONCURRENTLY once populated); a reader between runs sees the last refreshed rows.
- One writer: `db.exclusive` (a Postgres advisory lock) covers schema apply, ingest, refresh and the rebuild swap; a
  second ingest waits. Connections run in UTC with `search_path` `bzp`; times reach the code as the strings Postgres
  sends (µs kept), money as JS numbers.
- Ingest: pages in `.done` day dirs are read once (`ingested`); pages in non-done dirs (today, or a day the backfill is still
  writing) are re-read every ingest; an undecodable page in a non-done dir is skipped and counted, in a done dir it throws.
- Schema `app` (`src/sql/app.sql`, applied by `applySchema` after `schema.sql` under the same lock, qualified names; source of
  truth, never rebuilt, so not in the fingerprint: changes are forward-only and idempotent, appended, never edited;
  `app` never references a `bzp` object, the rebuild swap drops `bzp_old` CASCADE): `invite` (sha256 of a one-time
  code, its email, `product`, `used_at`), `access` (which product, `tenders` or `grants`, an account may use; no row, no tool and no
  panel, ADR 0008; an account from before it got `tenders`, and `grants` if it had saved anything for grants), `profile` (versions 1..n per user, I17), `feedback` (lines as in § feedback), `assessment` (the agent's
  answer under `bzp_number`, `company_sha`, `basis_published_at`, with the `cards.SCHEMA_ID` it was checked against;
  an answer to another schema counts as none), `card_set` (the set served per UTC day), `report` (the latest market report's markdown), `market_report` (every market report as data with its inputs' keys, append-only, ADR 0006 § 7), `dossier` (versions
  1..n per user, ADR 0003), `bid` (a tracked tender's lines, keyed by `tender_id`, joined to `bzp` by value only), `tool_call` (one
  row per tool call, `telemetry.ts`; written outside `store.ts` but under the same user lock and tombstone), `recording` (the person's switch for
  recording calls in full; no row counts as on, owner decision 2026-12-18: using the app is consent, the panel's switch
  or `set_recording` turns it off; `setRecording` takes the user lock exclusively and off clears the content already in
  `tool_call`), `shared_conversation` (a Claude or ChatGPT share link and optional comment the person sends from the panel,
  `przetargi shared`; 90 days like `tool_call`, `telemetry.prune`), `terms_acceptance` (which versions of /terms and
  /privacy the account accepted for which product and when, `auth/src/products.json`; written only by role `auth` through
  `app.join`, no grant for `serve`; kept until the account is deleted), `mail_outbox` (password-reset mails the auth service appends and `przetargi
  mail-outbox` drains: address and the rendered mail, nothing else), `deleted_user`
  (the tombstone `delete-user` and a merge write, `merged_into` naming the account a merged one went into, ADR 0008 § 5; a write of a
  tombstoned user is refused under the user's advisory lock). `app.merge(a, b)` (`SECURITY DEFINER`, role `auth` and the owner) merges b
  into a in one transaction by the rules of `app.merge_rules()`; an `app` table with a `user_id` and no rule makes it fail.
  Every other table names the person by `user_id`, and only `store.ts` (and
  `telemetry.ts` for `tool_call`) reads or writes them (lint). The invite rule (a code stored as the sha256 hex of
  the trimmed code, an address trimmed and lower-cased; check and mark in one `UPDATE`) and the recording answer have
  one implementation, `app.sql`'s functions, which `store.ts` and the auth service both call: `app.invite_hash`,
  `app.invite_email`, `app.add_invite`, `app.invite_unused`, `app.join`, `app.forget_invites`, `app.forget_mail`,
  `app.record_consent`, `app.record_signup_consent` (the writers `SECURITY DEFINER` with a fixed `search_path`; no `EXECUTE` for `PUBLIC`). Role
  `auth`, when it exists, gets `EXECUTE` on `app.has_access` (the rule of S1, `serve` too), `app.invite_unused`, `app.join` (the sign-up hook and `/join`: in one transaction it marks the unused code of that
  product with the account's email, writes `access` and the accepted versions, or changes nothing), `app.forget_invites` and `app.forget_mail` (account deletion erases the email and the queued mail), `app.merge` and `app.merge_preview` (`/merge`, ADR 0008 § 5) and `app.record_signup_consent` (the former sign-up
  checkbox: a first answer only, never over a later one; no caller since 2026-12-18, kept forward-only), `INSERT` on
  `app.mail_outbox`, and no grant on `app.access`, `app.invite`, `app.recording` or `app.terms_acceptance`. Role `serve` gets nothing on
  `app.invite` or `app.mail_outbox`, only `SELECT` on `app.access` and `app.deleted_user`, and a 30 s `statement_timeout`; it gets `SELECT, INSERT, DELETE` on `app.dossier`, `app.bid` and
  `app.tool_call` (there also `UPDATE`), `SELECT, INSERT, DELETE` on `app.shared_conversation` and `SELECT, INSERT, UPDATE` on `app.recording` by name (and `EXECUTE` on
  `app.record_consent`), and `USAGE` on every
  sequence of `app`, after their `CREATE TABLE` (the blanket grant runs before them on their first apply). Profile and
  dossier versions are `max + 1` under the user's advisory lock; a migration at the end of `app.sql` renumbered the
  versions the global sequence had written and remapped `app.report.profile_version`. The store keeps the newest 20 profile
  versions, the newest 5 dossier versions, at most 200 tracked tenders and 100 lines per tender (soft caps, counted in
  the write's transaction), and one feedback line per card (a new line replaces the card's earlier one and keeps its
  other rating: `profile.mergeFeedback`).
- Money: `449519,49 PLN`, `999999 PLN`, `2 500,00 zł`, `5 000,00 (słownie: … złotych 00/100)`, NBSP stripped, comma
  decimal; non-PLN → NULL + counted (`notice.non_pln`); a wadium with `wadium_required=1` and no PLN amount stays NULL and
  is counted by the report as `wadium_required=1 AND wadium_pln IS NULL AND non_pln=0`.

## Invariants (impossible states)

Tests are `tests/<module>.test.ts`; a test is named by its title.

| # | Invariant | Enforced at (single point) | Test that fails |
|---|---|---|---|
| I1 | No card for a closed tender: open ⇔ the tender's deadline `> now` ∧ no TenderResultNotice with the same `tender_id`. The tender's deadline is the one of its latest-published CN or NoticeUpdateNotice that states one, so an update extends or shortens it (latest published wins, not the latest date). One SQL statement decides it (`cards.ts` `OPEN`), over `timestamptz` columns. Source of truth: `notice` as ingested this run; card shows `data_as_of` and the tender's deadline | `cards.openCns` (all open CNs for selection; `cards.isOpen` for given tenders, run once on the whole set in `service.recommendations`, which drops a card closed since the selection and re-ranks) | `cards`: „closed never carded” (CN 00388815, deadline 2026-08-27T13:00Z, now 2026-11-07; and an open CN whose tender has a result), „extended tender open, shortened tender closed”, „open CNs: boundaries and update deadlines”; `server`: „a card closed between selection and serving is not served (I1 at serve time)” |
| I2 | No number on a card without a source | `cards.num` throws on an empty `src`; a null value needs a `brak: …` source (also a type error); card metrics are only `Num` | `cards`: „num requires src (I2), null only with a brak source, estimate stated (I3)”, „every number in cards json has src” (walks the JSON) |
| I3 | Estimates are labelled, and agent values name the agent | `num`'s `estimate` has no default; agent and derived values pass `true`; `cards.build` labels agent values `szacunek agenta (<client>, <date>)`; `cards.fmt` renders `≈ … (szacunek)` | `cards`: „agent and derived values are estimates, agent values name the agent (I3)” |
| I4 | (deleted, ADR 0001: the service is a network server and `auth.ts` calls the auth service; BZP stays read-only through R3) | — | — |
| I5 | Fetch never re-downloads a stored page | `fetch.fetchDay` returns before any request when `.done` exists | `fetch`: „a done day makes no request (I5)” (curl stub throws) |
| I6 | A failed read never overwrites known state | page written `.tmp` → renamed only after the body parses as a JSON list; `.done` only after the last page and only for a past UTC day | `fetch`: „a failure mid-day leaves no .done (I6)”, „today is never done (I6)”, „the page write is atomic: no partial page on failure” |
| I7 | Excluded tenders are counted, never silently dropped | `profile.screen` returns a reason; `cards.select` counts every open CN by reason into `excluded_counts` — among in-profile candidates, before the card limit, also „duplikat ogłoszenia” (same `buyer_id` + casefolded, whitespace-collapsed title; newest `published_at` kept) and „za mało czasu (< `min_days_left` dni)” | `cards`: „open CNs equal candidates plus excluded (I7)”, „republished CN with the same buyer and title carded once”, „deadline under 3 days excluded before the card limit” |
| I8 | (deleted with `llm.py`, ADR 0001; the document invariants D1–D12 and R7 are in ADR 0002 § 3) | — | — |
| I9 | Prices join only within the same part | view `result_lot`; result estimate in `bzp.parseResult` | `db`: „multipart prices stay in their part (I9)” (result 00516446), „a single-part CN estimate does not go onto result part 3”; `bzp`: „result estimate per part, never the whole order value” |
| I10 | A bad verdict hides that tender for good — its `tender_id` and any CN with the same duplicate key (buyer + normalised title); latest verdict per `card_id` wins | `profile.foldFeedback` (latest), `cards.select` (hide) | `profile`: „feedback: the last verdict per card wins (I10)”; `cards`: „bad verdict hides the republished notice and the same tender (I10)” |
| I11 | Pointer-only conditions are never "no conditions" | `bzp.parseCn` sets `conditions_status`; the card carries `conditions.status = pointer_only` and `kwalifikacja` `niejasne` until the agent answers (never `brak_warunku` for pointer-only conditions) | `bzp`: „conditions pointer only (I11)” (CN 00388815 / 00515030); `cards`: „pointer-only card says conditions are in the SWZ, unverified (I11)” |
| I12 | A winner id is matched to the dossier only on whole digit runs (10 = NIP, 9 or 14 = REGON on its first 9 digits), never on a substring; no id of the dossier's kind in it gives `null` („cannot tell”), never `false` | `bzp.namesCompany` | `bzp`: „namesCompany on captured winner id … (I12)” |
| I13 | The status the person states (`stan_wg_ciebie`, from `app.bid`) and the result from BZP (`wynik_bzp`, from `result_lot` at call time) are two keys, never merged; nothing derived is stored | `bids.plan` | `server`: „the bid outcome from BZP stays apart from the stated status (I13)” |
| I14 | The person's dossier, notes and letters (and the buyer's words in them) are served only inside `<dane_bzp>`, read only by `get_dossier`, `bid_plan`, (amended by ADR 0004 § 3.7) the card task's numbered references and (ADR 0007 § 7) `grants_start`'s `twoja_firma`, and never reach the extraction API | `service.Reply.untrusted` → `service.render` → `cards.fenceJson`; the task's references block (`cards.task`) is fenced the same way; `extract` takes document pages only | `server`: „every tool response is sourced and fenced (H4, I2, I3, I14)”; `cards`: „task names every awaiting card and numbers the dossier's references inside dane_bzp (ADR 0004 § 3.7, 3.8)” |
| I15 | A feedback line without `verdict` never changes a rule, a boost, the hidden set or the next question | `profile.FEEDBACK` (exclude/boost need a verdict), `profile.foldFeedback` (learns only from lines with a verdict), `profile.mergeFeedback` (a `can_bid` line keeps the card's verdict and its chips) | `profile`: „I15: a line without a verdict never changes a rule, a boost, the hidden set or the next question”, „a new line for a card keeps the other rating of its previous line, a can_bid line also its verdict's chips” |
| I16 | Eligibility is decided only in `eligibility.ts`; an own product or pro bono reference never makes `spelniasz` | `eligibility.eligibility` (`whyNot`, `COUNTED_KINDS`); `cards.build` only calls it | `eligibility`: „an own product or pro bono reference never makes spelniasz (I16)”, „only orders and subcontracts with a protocol or contract, a value and within the window count” |
| I17 | A user's profile and dossier versions are 1..n without gaps from their first save | `store.UserStore` save under the user's advisory lock (`max + 1`); the renumbering migration in `app.sql` | `store`: „I17: profile and dossier versions count per user from 1, without gaps, and only the newest stay”, „I17: two saves of one user at once get two consecutive versions, not a duplicate key” |

A Baza Konkurencyjności notice (ADR 0005) is open while it was in the latest complete listing, before its deadline and
not a duplicate of an open BZP notice (BK1, `bk.OPEN`); `cards.openCns` and `cards.isOpen` answer for both sources
(`openBzp` is BZP's alone). Its invariants BK1–BK5 and their tests are in ADR 0005 § 5.

Domain rules have one implementation: open-ness only in `cards.ts` `OPEN` (`openCns`; `isOpen` is its per-tender form), `bk.ts` `OPEN` for BK and `grants/calls.ts` `OPEN` for grant calls, whether a company may apply for a grant only in `grants/core.ts` `applicants`, exclusion only in `profile.screen`, money only in
`bzp.parsePln`, comparables only in `report.comparables`/`comparablesMany`, cancellation kinds only in `report.cancelKind`, winner
matching only in `bzp.namesCompany`, the question day only in `bids.questionDay`, eligibility only in `eligibility.ts`; `profile.screen` holds the profile's exclusions, `cards.select`
the ones needing the DB or the open set (bad verdict, cap via `inCap`, duplicate, days left); SQL stores results, never re-implements them.

## Architecture rules

Static rules are ESLint rules in `eslint.config.js` (on `src/**/*.ts`, `tools/**/*.ts` and `auth/src/**/*.mjs`), each
with the fix in its message and a planted violation in `tests/lint.test.ts` (a vacuous rule fails there; „the tree is
lint-clean” lints the whole tree). Rules that need run time are tests. `npm run check` runs typecheck, lint, the
panel's build and lint, and every test; there is no CI, so run it before every commit.
- **R1** deleted (ADR 0001 commit 9: its premise I4 is gone, and `auth.ts` talks HTTP to the auth service).
- **R2** (lint) no string or template literal starting with `http://`/`https://` in `src/` but the BZP endpoint
  `https://ezamowienia.gov.pl/mo-board/api/v1/notice` (`fetch.URL`; `fetch` test „R2: fetch.URL is the BZP
  endpoint”). Hosts come from config or an adapter's `DOMAINS`.
- **R3** (test) `fetch.curlArgv({...})` holds no write flag (`-X -d -F -T -K` in any short-flag cluster, `--request --data
  --data-raw --data-binary --data-urlencode --data-ascii --json --form --upload-file --config`), has `-q` first (no
  `~/.curlrc`) and exactly one URL, which starts with `fetch.URL + "?"` (`fetch`: „R3: the curl argv is GET-only”,
  self-test „R3 check catches planted write flags”). Lint keeps `node:child_process` in `fetch.ts` and `convert.ts`.
- **R4** deleted with `llm.py` (ADR 0001).
- **R5** deleted (ADR 0001 commit 13); its "only X may import Y" returns as lint: `pg` only in `db.ts` (type imports
  free), `@anthropic-ai/sdk` only in `extract.ts`, `node:child_process` only in `fetch.ts`/`convert.ts`, no
  `node:http` (express), no `ajv` (zod), no `node-fetch`/`axios`, the global `fetch` only in `platforms/http.ts` and
  `auth.ts`.
- **R6** (lint) no literal in `src/` matches `^\d{2,8}(-\d)?$` (CPV codes live in each user's profile); a Postgres
  SQLSTATE is a `const SQLSTATE_<CONDITION>`.
- **R7** (test; ADR 0002, in `platforms/http.ts`) no request or redirect hop to a host outside `platforms/index.ts`
  `DOMAINS` (the adapters' domains but a `link` platform's: „a link platform's hosts are never reached”), or not https (every hop with `redirect: manual`); with D11, no request robots.txt disallows (except an
  `on_demand` platform's file at a user's request, ADR 0002 §11) or faster than its Crawl-delay (`http`: „a foreign
  host, a redirect to one, and plain http are refused (R7)”, „every hop goes out with redirect: manual (R7: …)”,
  „a robots.txt Disallow throws before any request and its Crawl-delay sets the gap (D11)”). BK (ADR 0005) has its own
  `Http` on `bk.DOMAINS`, for `bk-fetch` and for the attachments in `docs-fetch` (`bk-docs`: „docs-fetch downloads a
  BK notice's attachments only from the BK host, through its own Http”). Each grant source (ADR 0007) has its own `Http` on its
  `DOMAINS`. A POST goes only through `Http.search`, to an address in the `searches` the `Http` was made with (none by default), and its
  redirect is refused (`http`: the search test); tender platforms' adapters get a type without `search`.
- Lint also holds: no clock read (`new Date()`, `Date.now()`, `Temporal.Now`) outside `cli.ts` and `server.ts` (`now`
  is a parameter); no hand-written HTML escaping (lodash `escape`); schema `app` SQL only in `store.ts` and
  `telemetry.ts`; schema `bk` SQL only in `bk.ts` (ADR 0005); schema `grants` SQL only in `grants/calls.ts` (ADR 0007); no `any`; no `console.log` outside `cli.ts`/`server.ts`. A module's home lifts only its own import
  restriction. `tools/` keep the import rules, the global `fetch` rule (`platforms/http.ts` `network`) and the schema
  `app` rule; the auth service (`auth/src`) imports `pg` only in `auth.mjs` and `node:http` only in `server.mjs`,
  calls no `fetch`, and reaches schema `app` only through `app.sql`'s functions (`app.join`, `app.invite_unused`,
  `app.forget_invites`, `app.record_signup_consent`), except `mail.mjs`'s append to `app.mail_outbox`. In `src/`: no
  `now()` in SQL (times come from the `now` parameter, also where a column has a `now()` default), no
  `as unknown as`, no `<T = any>`. A new rule goes into `eslint.config.js`
  with its fix in the message and a planted violation in `tests/lint.test.ts`; a rule is never disabled inline.
- The panel app has its own rules (oxlint, `panel/.oxlintrc.json`, run by `npm run lint` in `panel/`): `fetch` only
  in `panel/src/lib/api.ts`, no `dangerouslySetInnerHTML` or raw HTML in markdown, no Node modules, the API contract
  (`src/panel-api.ts`) imported as types only, no `javascript:` URLs or bare `target=_blank`, no `any`; planted
  violations in `tests/panel-lint.test.ts`.

## Card set (schema 2; `app.card_set`, served by `recommendations` and the panel)

`Num` = `{"value": number|[number,number]|string|null, "unit": "PLN|h|%|count|days|pts|0-10|data", "src": "<non-empty>", "estimate": bool}`;
`value: null` is allowed only with `src` starting `brak:` (why it is missing); a string value is an ISO date-time
with unit `data` (`bid_plan`'s dates).
```
{"schema": 2, "run_id": "2026-11-07", "generated_at": "<ISO UTC, seconds>", "data_as_of": "<max published_at ingested>",
 "judgements": {"assessed": int, "awaiting": int},   // cards with and without the agent's answer
 "excluded_counts": {"<reason>": int},
 "cards": [{
   "card_id": "bzp:2026/BZP 00517340", "bzp_number": str, "tender_id": str, "rank": int, "pool": "core|explore",
   "title": str, "buyer": {"name": str, "id": str, "province": str}, "order_type": str, "main_cpv": str, "cpvs": [str],
   "match": ["cpv:72", "kw:integracj"], "deadline_utc": str, "platform_url": str|null,  // the tender's (I1), not the CN's own
   "description": str,                                                  // ≤ 800 chars
   "conditions": {"status": "stated|pointer_only|none", "text": str},   // text ≤ 500 chars, from the experience sentence
   "kwalifikacja": {"werdykt": "brak_warunku|spelniasz|niejasne|brakuje", "powod": str, "warunki": str},  // I16
   "wadium": {"required": bool|null, "text": str|null, "amount": Num|null},
   "criteria": [{"part": int, "name": str, "weight": Num, "is_price": bool}],
   "parts": [{"part": int, "estimate": Num, "above_cap": bool}],   // above_cap: netto estimate > max_contract_pln (never without a limit)
   "updates": [{"bzp_number": str, "published_at": str, "text": str}],  // the tender's update notices, oldest first;
                                                                    // text = change rows, ≤ 2000 chars; also in the brief
   "metrics": {"days_left": Num, "estimate": Num, "duration": Num, "fit": Num, "interest": Num, "offers_expected": Num,
               "price_band": Num, "hours": Num, "cost": Num, "margin_pct": Num, "nonprice_points": Num, "chance_pct": Num},
   "scope": [str], "nonprice_advice": [{"criterion": str, "how": str}], "risks": [str],
   "decision": {"value": "go|rozwaz|do_oceny|no_go", "reasons": [str]},
   "judgement": "agent|awaiting_agent",
   "previous_verdict": "good"|null,
   "can_bid": "tak|nie|nie_wiem"|null,   // the person's latest „mogę startować”
   "chips": {"cpv": [str], "buyer_id": [str], "keyword": [str]},  // main CPV4, buyer id, ≤2 title keywords
   "zrodlo": str                     // only a Baza Konkurencyjności card (card_id "bk:<number>"): „Źródło: Baza
                                     // Konkurencyjności, Ministerstwo Funduszy i Polityki Regionalnej; pobrano
                                     // <RRRR-MM-DD>; dane przetworzone” (ADR 0005, BK4); also on the served summary
 }]}
```
Sources: facts `src` = `"<bzp_number> §<label>"` (e.g. `2026/BZP 00515030 §Wartość zamówienia`); history = `"comparables CPV 7226, n=12,
2024-11..2026-11"`; agent = `"szacunek agenta (<client>, <date of the answer>)"`; derived names its inputs. Metric rules:
`offers_expected` = median offers of the priced comparables at the person's size (`report.inScale`, the report's „w Twojej
skali”: estimate ≤ max_contract_pln netto, without an estimate winning ≤ cap × `report.VAT` brutto), all sizes when fewer
than 5 (src says which) (estimate); `price_band` uses only those comparables: estimate × p25/p75 of winning/estimate (ratios
within `report.RATIO_OK`) when the CN has an estimate and n ≥ 5, else p25/p75 of those winning prices (estimate); fewer than
5 such comparables while ≥ 5 have a known price, or a band starting above the brutto cap (× the number of estimated parts
for an estimate band: each part is its own contract) → soft `rozwaz` reason; `hours` = the agent's [low, high];
`cost` = mid hours × `rate_pln_h`; `margin_pct` = (estimate − cost)/estimate, only from the notice's own netto estimate
(a band is brutto history, not this contract's price), else null; `estimate` = sum of the parts within the cap;
`duration` = `duration_days` (fact); `nonprice_points` = 100 − price weight (fact; only
`Procentowo`); `chance_pct` = null, src „brak: brak wiarygodnego modelu szansy — patrz oczekiwane oferty” (100/(offers+1) only relabelled
offers as a probability). A `[rank] penalty_title_keywords` hit (none when a `penalty_unless_title_keywords` stem is
in the title) adds the soft reason „odsprzedaż/serwis cudzego produktu? (<kw>)”.
**Eligibility** (`eligibility.eligibility`, ADR 0004 § 3.7): before an answer, conditions `none` → `brak_warunku`,
otherwise `niejasne`. After it: the agent's `warunek_doswiadczenia.jest` = nie → `brak_warunku` (pointer-only:
`niejasne`); niejasne → `niejasne`; tak → `spelniasz` when at least `liczba` (default 1) of the references the agent
names count and reach `min_wartosc_pln`, else `brakuje` naming what is missing; no dossier → `niejasne`. A reference
counts only as `zamowienie` or `podwykonawstwo`, with a protocol or a contract, a value, and ending within 3 years
(deliveries, services) or 5 (works).
**Decision** (deterministic, `cards.decide`; a missing reference or a weak fit is still worth a cheap try, so nothing soft blocks a card): no agent answer → `do_oceny`; else a soft item → `rozwaz` — fit < 6, hours high > `hours_per_month` × duration
months (duration unknown → 1 month), `kwalifikacja` `brakuje` (the reason names art. 118 Pzp, a consortium and
subcontracting as the ways around it), a deterministic warning (band, resale); else `go`. `no_go` is kept in the schema for a future hard blocker but is not produced
now: licence, every part's estimate > `max_contract_pln` netto (only when the profile sets one) and days_left <
`min_days_left` exclude the notice before any card. The agent's hours are for the executor described in `[company] executor`; a team larger than the executor's goes to
`risks`, not into the hours. Reasons list every hit. The price
band is information only, never a reason. **Order** (`cards.order`): the eligibility tier first (`brak_warunku`,
`spelniasz`, `niejasne`, `brakuje`), then `do_oceny` last, then fit + interest descending (go/rozwaz is only a label),
then rank. Rate never filters.

A served card (`cards.summary`, in `recommendations`) is cut to: `card_id`, rank, title, buyer, pool, deadline,
description, conditions, `kwalifikacja`, wadium, `previous_verdict`, `can_bid`, judgement, decision, the metrics
`days_left`, `estimate`, `fit`, `interest` (metrics that only say „brak oceny agenta” are omitted), and `dokumenty`
(the extracted document fields) when there are any; `tender_details` serves the whole card.

## Feedback line (`record_feedback`, the card list or the panel; `app.feedback`, one line per card)

```
{"card_id": "bzp:2026/BZP 00517340", "run_id": "2026-11-07", "verdict": "good|bad", "can_bid": "tak|nie|nie_wiem",
 "reason": "<free text, may be empty>", "at": "<ISO UTC, seconds>",
 "exclude": {"cpv": [str], "buyer_id": [str], "keyword": [str]},
 "boost": {"cpv": [str], "buyer_id": [str], "keyword": [str]}, "via": "panel"}
```
`card_id`, `run_id`, `reason`, `at` required, and `verdict` or `can_bid` (or both); `exclude`/`boost` optional, only
with a `verdict`, values taken from the card's `chips`: each non-empty and ≤ 200 characters, ≤ 20 on one line (an
empty value would match every notice). Stored lines from before `can_bid` stay valid. A chip must be of the card (a
2–8 digit prefix of its main CPV, its buyer id, a stem in its title), a user has ≤ 100 chip values over all ratings,
≤ 1000 rated cards, and a card no longer served can be rated again only with its earlier chips or fewer (the undo
path). A new line for a card replaces the earlier one and keeps its other rating (`profile.mergeFeedback`: a line
without a verdict also keeps that verdict's chips). `via: "panel"`: the line was rated in the panel (set by the server
from the caller, never from input); a later line of the agent drops it. `get_profile` and `recommendations` serve the
panel's lines stored after the agent's latest successful call of either (`store.panelFeedbackSince`, at most 20, newest
first) as `z_panelu` in the fence, with a note telling the agent to acknowledge and use them (owner 2026-12-18).
Next card set (`profile.foldFeedback`, lines with a verdict only): latest verdict per `card_id` wins; `bad` → tender never carded again (counted as
„odrzucone przez Ciebie”); `good` → shown again while open with `previous_verdict`; each `exclude` value → exclusion rule
`ocena <card_id>: <reason>`; each `boost` value → +1 rank score; the 20 newest reasons go into the agent's brief; free text never
changes rules by itself. The latest `can_bid` per card is shown on the card (`can_bid`) and changes nothing else (I15). A malformed line is refused before it is stored (`profile.checkFeedback`). A profile is never
edited by code. `cards.changesMd`: verdicts read, rules added (with the card and reason that caused each), cards gone since the previous run with
why (`closed` / `excluded: <reason>` / `ocena: bad` / `out-ranked`), new cards.

## Bid line (`track_bid` with a `status` or a `pismo`; `app.bid`, append-only, ADR 0003)

```
{"rodzaj": "status", "status": "rozwazana|w_przygotowaniu|zlozona|wygrana|przegrana|wycofana", "notatka": "<≤ 1000>"}
{"rodzaj": "pismo", "typ": "wezwanie_do_uzupelnienia|wezwanie_do_wyjasnien|wyjasnienia_tresci_swz|zmiana_swz|wynik|inne",
 "otrzymane": "RRRR-MM-DD", "termin": "<ISO with offset>", "tekst": "<≤ 5000>"}
```
Checked against `bids.LINE` before the insert. `track_bid` takes any notice number of a tender in the index, open or
closed; its `pismo` needs a tracked tender, `otrzymane` not in the future nor older than 2 years, and turns the
person's `RRRR-MM-DD[ GG:MM]` Polish time into `termin` (a day without an hour: 23:59), not before `otrzymane`.
`bid_plan` without a number lists the tracked tenders; with one it serves an open CN or a tender the caller tracks; past `MAX_REPLY` the oldest letters lose their `tekst` and
the reply says how many. `forget_bid` deletes a tender's lines, `delete_dossier` every dossier version.

## Dossier references (`app.dossier`, `profile.DOSSIER`)

Each `referencje` entry: `przedmiot`, `zamawiajacy`, `wartosc_pln` (brutto, optional), `od`, `do` (`RRRR-MM`, `do`
optional: still running), `zakres`, and the optional eligibility fields `rodzaj`
(`zamowienie|podwykonawstwo|wlasny_produkt|pro_bono`), `protokol_odbioru` and `umowa` (bool); at most 30. A
dossier stored before these fields stays valid; a reference without `rodzaj` does not count until the person says
which it is. The card task lists them numbered from 1 inside `<dane_bzp>`; the agent cites those numbers in
`warunek_doswiadczenia.referencje`.

## Agent judgement

The app calls an LLM only in `extract.ts`, to pull quoted fields with their source (file, page) out of tender
documents (ADR 0002); a card's judgement stays the person's own agent's. The person's own agent reads a card's brief (`cards.prompt` → [task, tender]: the task and the
profile's words outside the `<dane_bzp>` block, the tender and its comparables inside it) and answers in `cards.ANSWER`
(shown as its JSON Schema, `cards.SCHEMA`).
The task (`cards.task`) depends on the profile, the dossier and the awaiting cards only: `recommendations` serves it with the schema once per set while a
card awaits judgement, listing every awaiting `card_id` and asking for `submit_assessment` with up to `cards.MAX_ANSWERS` judgements a call (each stored or refused by itself), with the
dossier's references numbered inside `<dane_bzp>`; `tender_details` serves the tender alone (short: the card without what the text repeats, the description cut, quotes only for the conditions; `pelne=true`: all; `z_zadaniem=true` adds the task), and
`submit_assessment` answers with the decision and rank (`pelna_karta=true`: the whole card). Served cards omit the
metrics that only say „brak oceny agenta”; the stored set keeps them; the stored answer (`answer`,
`client` = the agent's id, `at`) enters `cards.build(n, pool, profile, answer, now, ctx)`, which computes cost, margin,
scope, eligibility and sources from it before `cards.decide`; no answer → `do_oceny`, `judgement=awaiting_agent`. `cards.make(c,
profile, answers, now, runId, dossier)` takes the answers keyed by `bzp_number` and runs a fixed number of statements
whatever the number of cards, and so does the whole `service.recommendations` (the open check once, the documents of
the set through `docs.forTenders`; `tests/cards.test.ts` pins both). On the dev index (now 2026-11-25, 40 cards) the
read path (`make`, `isOpen`, the documents) is 13 statements, 1.2 s in a new process and 0.95 s warm. The answer is checked against `cards.ANSWER` (zod)
where it is stored (`service.submitAssessment`); a stored answer that no longer parses (another `SCHEMA_ID`) counts as none.
Schema: `fit` int 0–10 (skills, not references), `fit_why` str (quotes the notice), `interest` int 0–10 + `interest_why` (from `[company] interests`, the person's own words), `scope` [str ≤3], `hours_low`, `hours_high` int 0–10 000,
`hours_assumptions` str, `nonprice_advice` [{criterion, how}], `risks` [str], `requires_license` {value bool, quote str},
`warunek_doswiadczenia` {`jest` tak|nie|niejasne, `cytat`, `min_wartosc_pln` number|null, `liczba` int|null,
`referencje` [dossier reference numbers]} (what the experience condition says and which references match its
subject; the server decides whether they suffice). No money field besides the condition's threshold. Tender text and the person's feedback notes pass
`cards.fence` (angles and their look-alikes become « », invisible characters go), so no tag opens or closes a block;
the tender part reaches the agent inside `tender_details`' `<dane_bzp>` block, as JSON with every angle, look-alike and
invisible character `\u`-escaped (`cards.fenceJson`); conditions are cut from the sentence naming „doświadczen…”. Brief inputs: title, buyer, order type, days left, description ≤3 000 chars, conditions ≤2 000 chars + status,
criteria table, estimate or „brak”, comparables summary (n, median offers, band), the document extract ≤ 12 000 chars, profile competences and references verbatim, 20 newest feedback reasons (in their own untrusted `<oceny>` block).
A `requires_license` answer with `value: true` excludes the card („uprawnienia (agent): <quote>”).

## Hosted deployment (ADR 0001; operator steps in `deploy/README.md`)

One `compose.yaml` on the VPS: `db`, the one-shots `dbinit` (roles `auth`, `serve`; schema `auth`), `migrate` (schemas `app`
and `doc` without reading a page, before `auth` and `ingest` start; both appliers take the writer lock) and `ingest`
(the index, and its rebuild on a changed `schema.sql`), in profile `auth` the Better Auth service `auth` and the app server `app`, and in profile
`job` the one-off `job` (the CLI, with `data/raw` and `data/docs` mounted) and `convert` (documents → text: no
network, no secrets, only `data/docs`). The app image (`Dockerfile`) is Node 26.15.0 with production dependencies,
`src/`, `profile.example.toml` and the built panel (`panel/dist`, its own build stage), `przetargi` on `PATH`; `convert`
adds LibreOffice, poppler and 7-Zip. At boot
`deploy/przetargi-compose.service` runs `docker compose --profile auth up -d`; `przetargi-daily.timer` runs
`deploy/daily.sh` (fetch → S3 sync → ingest → `przetargi reports` → `backup.sh check` → `docs-fetch` → `convert` →
`docs-extract`), `przetargi-bk.timer` runs `przetargi bk-fetch` five times a day (06:10–22:10 Warsaw, a random delay
up to 20 min, ADR 0005), `przetargi-docs-requests.timer` runs `deploy/docs-requests.sh` every 5 minutes (users' `fetch_documents`
requests), `przetargi-backup.timer` runs `deploy/backup.sh` and `przetargi-mail.timer` runs `deploy/mail-outbox.sh` every
minute. The host needs no Node or Python: `flock`, `jq`, `age` and the AWS CLI.

- **Proxy and TLS** are the host's existing nginx with certbot, not part of the stack (owner decision 2026-12-09, in
  place of the ADR's caddy). `deploy/nginx-site.conf.example` routes `/mcp` and `/.well-known/oauth-protected-resource*`
  to `app`; `/api/auth/`, `/.well-known/oauth-authorization-server*`, `/.well-known/openid-configuration*`, `/sign-in`,
  `/sign-up`, `/join`, `/merge`, `/consent`, `/forgot-password`, `/reset-password` to `auth` (bodies ≤ 16 KB); everything else (`/`, `/privacy`, `/terms`, `/panel`) to `app`. `/mcp`
  has `limit_req` per bearer token and per address, bodies ≤ 256 KB; the app itself refuses a user's third call in
  flight and a call that waits more than 60 s for one of its 4 pooled connections. It
  overwrites `X-Real-IP` and `X-Forwarded-For` with the client address (the sign-in rate-limit key) and sends HSTS. `auth` and `app`
  publish their ports on `PRZETARGI_BIND_ADDR` (127.0.0.1 unless the proxy is a container, then the docker bridge
  gateway); the proxy never joins the compose network, where `auth`'s internal listener is.
- **MCP endpoint** (`server.ts`): `POST /mcp`, stateless streamable HTTP with JSON responses, one `McpServer` per
  request behind `requireBearerAuth` (the token checked by `auth.verifyToken` against the auth service's JWKS: issuer,
  audience `MCP_RESOURCE_URL`; the user is its `sub`, the agent its `azp`); other methods get 405. The
  protected-resource metadata names the auth service. A request whose `Origin` is neither `BASE_URL`'s nor
  `https://<host>` of an `ALLOWED_CLIENT_HOSTS` entry gets 403. Every tool has a Polish title, description, hints
  (`readOnlyHint`/`destructiveHint`/`idempotentHint`/`openWorldHint`) and a zod input with an optional `kontekst`.
  One process serves one product: `PRODUCT` (`tenders` or `grants`, required) picks its entry of `SITES` (MCP server, landing, terms page, panel), and the
  grants site is a second pair of containers (below) with its own `BASE_URL`, so issuer and audience differ and a token of one site is refused on the other
  (`tests/grants-server.test.ts`, live in `tests/auth/sites.test.ts`). Its `/terms` is `src/web/grants/regulamin.html`
  (approved 2026-12-21), and its `/privacy` the one policy of both sites in the grants masthead (`web.inGrantsChrome`).
- **Two sites, one pool of accounts (ADR 0008)**: `auth-grants` and `app-grants` (profile `grants`) are the images of `auth` and `app` with `PRODUCT=grants` on
  `GRANTS_BASE_URL`, the same database and `BETTER_AUTH_SECRET`; `auth-grants` starts after `auth` is healthy, so Better Auth's migrations never race. Words and
  document versions per product: `auth/src/products.json`, read by both services. A product without an approved `terms` version does not
  start, on localhost neither (`config.mjs`, `web.versions`), and the grants app on a public host also needs `/privacy`'s section `id="dotacje"`. `/panel` without access redirects to `/join`.
  **MCP Apps** (ADR 0004 § 3.9, changed by the owner 2026-12-19): `rating_cards` (at most 5 tenders the person wants to rate; the one tool whose reply gives the panel's address) carries `_meta.ui.resourceUri = ui://przetargi/karty`; that
  resource is one self-contained page Vite builds from `panel/karty/` with `vite-plugin-singlefile` (the ext-apps App
  bridge bundled in; `web.cardsApp` serves `panel/karty/dist/index.html`, the Dockerfile's panel stage builds it), and
  the reply's `_meta["przetargi/karty"]` is the compact card list (`run_id`, per card id, rank, title, buyer, deadline,
  decision, `kwalifikacja`, `previous_verdict`, `can_bid`): `_meta` goes to the view and not to the model, while
  `structuredContent` (which a host may give the model, and which has no fence) is never set. A tool says which view
  it has in its `ui` field of `TOOLS`. Its buttons („Interesuje mnie”/„Nie interesuje”, „Mogę
  startować”/„Nie mogę”, a comment as the reason) call `record_feedback` through the host. The text content stays the
  full fallback for a host without MCP Apps.
- **Backups**: nightly `pg_dump -Fc` of schemas `app`, `auth` and `doc` (never `bzp`: it is rebuilt from the raw store), run
  in the `db` container, encrypted on the host with `age` to the public key `PRZETARGI_BACKUP_RECIPIENT`, uploaded to
  `PRZETARGI_S3_BACKUP/przetargi.dump.age`, one object in a versioned bucket: noncurrent versions expire after 30 days,
  the current one never. User data leaves the host only this way (replaces I4). `deploy/restore.sh <object> <identity>
  [version]` decrypts first, then replaces the three schemas in one `pg_restore -n app -n auth -n doc --clean --single-transaction`
  with the stack stopped, then replays the merges (`PRZETARGI_S3_BACKUP/merged/`, written by `deploy/tombstones.sh` before
  every backup and before the replace) and the tombstones. Restoring accounts needs the same `BETTER_AUTH_SECRET` (it
  encrypts the signing key in `auth.jwks`).
- **Accounts (`auth/`, ADR 0004 § 3.1–3.5)**: server-rendered pages without script, system font stack, the panel's
  colour tokens (light and dark), one centred card. `/sign-up`: the invite code field (filled from `?code=`, which
  `show` checks with `app.invite_unused` without using it: an unused code folds into „✓ Zaproszenie przyjęte.”
  (it names no one who invites, as the invite mail does not) with the field under
  „zmień kod”, a spent one is an error at the field; the parameter is taken out of the query the form carries on, a
  signed OAuth query has no `code`; a form refused for another reason shows the code folded again while it is
  unused), the terms box (a refusal at it is tied to it with `aria-invalid` and `aria-describedby`), then
  „Kontynuuj z Google” (only with Google's keys) and „lub e-mailem”: e-mail, password (≥ 8, the rule shown) and its
  repetition, „Załóż konto”; without a code it says the service is invite-only. An invisible e-mail submit button
  comes first in each form with Google, so Enter in a field never starts Google. `/sign-in`: Google, e-mail and
  password, „Nie pamiętasz hasła?”, „Masz zaproszenie? Załóż konto”. Errors are Polish and sit at their field
  (`server.mjs` `ERRORS` by Better Auth's code; a taken e-mail links to `/sign-in`; different passwords are refused
  before Better Auth); what was typed comes back, never a password. „Kontynuuj z Google” without the ticked box is
  refused before anything goes to Google, at the box („…potem kliknij ponownie Kontynuuj z Google”): the pages run no
  script, so this is one round trip. Google's errors come back to the page they started on (`errorCallbackURL`) with
  the signed query and, on the sign-up, the invite code as `code`: the hook's refusals (`TERMS_REQUIRED`,
  `INVITE_*`) reopen the sign-up filled, the error at its field. `/consent` names the app (its registered name, a
  CIMD client's `client_name`; else the client_id's host), the signed-in account's e-mail, what it may do, and the
  redirect host in small type; „Nie to konto? Wyloguj się i zaloguj innym” posts `switch` to `/consent`, which signs
  out and sends the browser to the same authorization request without Better Auth's signature parameters (`sig`,
  `exp`, `ba_iat`, `ba_pl`, `ba_param`), so it asks to sign in and comes back to the consent. `/join` (`server.mjs` `join`, ADR 0008 § 3; a session is required, else `/sign-in`) takes
  a signed-in account without access to this site: it names the account's e-mail and the other site, says that after confirming it is one account
  for both, then the code, the same required terms box and the button, which calls `app.join`; a code of the other site is named as such, a post from
  another origin (the sibling site shares SameSite) is refused, an account with access goes on to the panel. The ways in: `/panel` without access,
  a sign-up with a taken address or a linked Google account, and the consent, which an account without access never sees: it goes to `/join` with the signed
  query and comes back. The code waits for `/join` in the HttpOnly cookie `przetargi_join` (only that path, 10 min), never in an address. A person who signs up on their own (no OAuth
  query; e-mail or Google) lands on `/panel?start`, the panel's start guide. `/merge` (`merge.mjs`, ADR 0008 § 5, the panel footer's „Mam drugie
  konto: połącz”): signed in as A, the person signs in as B there (password or Google, never as the browser's session: B's token waits in the
  sealed `__Host-przetargi_merge` cookie, ten minutes), sees both accounts named and confirms; `app.merge` does the rest. The pages send `Referrer-Policy:
  strict-origin` and load nothing from another site, so the invite code in `/sign-up?code=` reaches no third party
  (not `no-referrer`: the form posts would carry `Origin: null`, which Better Auth refuses). Password reset: Better Auth's
  `sendResetPassword` appends the rendered mail (Polish, text and HTML, `auth/src/mail.mjs`; link
  `<BASE_URL>/reset-password?token=…`, 1 h, one use; a reset ends every session) to `app.mail_outbox` (role `auth`:
  INSERT only; `serve`: nothing); `/forgot-password` answers the same whether the address exists.
  `przetargi-mail.timer` runs `deploy/mail-outbox.sh` every minute: `przetargi mail-outbox` in the job container prints
  (JSON lines `{to, subject, text, html}`) and deletes due rows, drops rows older than 1 h, and the host sends each
  with `aws sesv2 send-email` as `invite.sh` does. Google sign-in only when `GOOGLE_CLIENT_ID` and
  `GOOGLE_CLIENT_SECRET` are both set (`auth/src/config.mjs`, the one check; the pages' button reads the same value),
  with `disableImplicitSignUp` and no implicit account linking (`trustedProviders: []`,
  `requireLocalEmailVerified: true`; local e-mails are never verified, so linking by e-mail would hand a password
  account to whoever owns the address): Google signs in an account already linked to it, and a signed-in person links
  Google from the panel (`POST /api/auth/link-social`, the session required). A new account through Google only from
  `/sign-up`: it checks the invite without using it and keeps it in an HttpOnly, SameSite=Lax
  cookie on `/api/auth/callback/` for 10 min; the user-create hook reads the body's code or that cookie
  (`invite.mjs`). The sign-up form has a required, unchecked box „Akceptuję Regulamin i Politykę prywatności”
  (`pages.mjs` `TERMS_CHECKBOX`; both links open `/terms` and `/privacy` in a new tab, `rel="noopener"`; owner
  decision 2026-12-18, ADR 0004 § 3.5). The server refuses a sign-up without it, not only the browser: `/sign-up`
  answers 400 for both buttons (Google's has `formnovalidate`) and sends nothing to Google; for Google it adds a
  `przetargi_terms=tak` cookie beside the invite's; the user-create hook (`requireInvite`) refuses `TERMS_REQUIRED`
  unless the body's `acceptTerms` is `true` or that cookie says `tak`, before it touches the code. Accepted, the hook
  picks the account's id (Better Auth's generator; the adapter keeps a given id) and calls `app.join`, which records the
  versions with the access before the account is written, so no account exists without its rows. The versions are the
  documents' dates in `auth/src/products.json`, the one place: the auth service imports it, the app's `web.ts` reads it
  (`versions`, copied into the app image) and prints them on both pages. The box is acceptance of the documents only:
  recording stays on by default (no `app.recording` row = on). A password reset ends
  the browser sessions and every connector the account authorised: `onPasswordReset` deletes its OAuth refresh tokens,
  stored access tokens and consents (review B2), so a connector authorised with the old password cannot refresh; an
  access token issued as a JWT lives out its 15 minutes. The internal
  listener (token as for DELETE) also answers `GET /internal/users/<id>` → `{id, email, name, google: {enabled,
  linked}}` and `GET /internal/users/<id>/clients` → `[{client_id, name, consented_at, last_token_at, here}]`, the OAuth
  clients this user consented to or holds tokens of, only theirs (`here`: a consent or token names this site's MCP server), and `DELETE /internal/users/<id>/clients/<client_id>`
  (the panel's „Odłącz”: that client's consent, refresh tokens and stored access tokens of this user, in one
  transaction; 204, or 404 when the user holds none; an access token issued as a JWT lives out its 15 minutes). Tests: `tests/auth/` on the compose stack
  (deploy/README.md, the test block).
- **Account deletion** goes only through `deploy/delete-user.sh <id>`: a tombstone `PRZETARGI_S3_BACKUP/deleted/<id>`
  first (and one for every account merged into it, ADR 0008 § 5), then `przetargi delete-user`; `restore.sh` deletes every
  tombstoned account again, so a restore never resurrects one (ADR 0001 risk 37).
- **Failures are visible**: the compose, daily, bk, docs-requests, backup and mail units have `OnFailure=przetargi-alert@%n.service` (journal
  at `crit`, `wall`; a mail or push command is the operator's drop-in), and `daily.sh` ends with `backup.sh check`
  (fails when the newest backup is older than 26 h). Container logs are capped at 3 × 10 MB per service.
- **`/terms`** (`/regulamin` answers 308 to it): `src/web/regulamin.html` (Polish; the terms of the invite-only beta: provider, what the service
  does and does not do, account and invite, acceptable use, no SLA, liability, recording (refers to /privacy),
  account deletion, changes with 14 days' notice, law). A draft the owner reviews with a lawyer (an HTML comment at
  its top, ADR 0004 § 3.5). `web.termsPage()` fills the provider and contact from the same `PRZETARGI_CONTROLLER` and
  `PRZETARGI_CONTACT` and the version from `TERMS`; served like `/privacy`. The landing, `/privacy`, the panel and
  every auth page link it in their footer.
- **`/privacy`**: `src/web/privacy.html` (Polish; ADR 0001 § 9: account data, profile, feedback,
  assessments; ADR 0003: the dossier and letters, their retention and that they never reach the extraction API;
  winners' names and ids from BZP under legitimate interest, art. 14(5)(b); retention; rights).
  `web.privacyPage()` fills the controller and contact from `PRZETARGI_CONTROLLER` and `PRZETARGI_CONTACT` (escaped)
  and throws without them, so no name enters the repo. The app server renders it once at start (a missing key stops
  `serve`) and sends it with a CSP that allows only its own inline style and the fonts.
- **Invites by e-mail**: `deploy/invite.sh <email>` on the host issues the code (`przetargi invite`), renders the
  e-mail in the job container (`przetargi invite-mail`, code on stdin: `web.inviteMail` fills
  `src/web/invite-mail.txt` and `.html` with the code, its sign-up link `<BASE_URL>/sign-up?code=<code>` (the main
  button „Załóż konto”; the code printed too, as the fallback; it names no one who invites),
  `BASE_URL` and `PRZETARGI_CONTACT`; only the HTML part escaped; not the connector's address,
  which the panel's start guide gives). The mail names no address: the code is one-time and works under any e-mail or
  Google account, and the mail says so, with the steps named as the guide names them (1 Załóż konto, 2 Połącz asystenta AI,
  3 Pierwsza rozmowa: two questions), what each assistant needs (Claude: a free account, one custom connector; ChatGPT: proven on Plus, Free untested, in the browser), and the account model
  (one account = one company, several assistants, e.g. Claude and ChatGPT) and sends it with `aws sesv2 send-email` on the host (the instance role; containers do
  not reach IMDS), From `PRZETARGI_MAIL_FROM`. The code is never printed; a failed send revokes it
  (`store.revokeInvite`, by its hash, unused rows only) rather than show it, so no valid code exists that nobody
  received. `--grants` does the same for the grants site: a grants code, `src/web/grants/invite-mail.*`, links to `GRANTS_BASE_URL`, the sender's display
  name „dotacje”; a mail for a site without approved terms is refused (`cli.inviteMail`) and the code revoked. The reset mail names the site it was asked for on.
- **Landing (`/`)**: `src/web/landing.html` (Polish, the brand fonts) says what the service is and
  how to connect Claude (claude.ai or the desktop app, custom connector; Claude Code is not named, never tried for real) or ChatGPT (chatgpt.com,
  Plugins → Add custom MCP server) to `MCP_RESOURCE_URL`. No text presumes one vendor: „asystent AI”, a product's name only where the steps or plans differ (owner, 2026-12-23) and the first prompts to send; its CSP is `/privacy`'s plus `script-src 'self'` for `/copy.js`
  (the copy buttons, revalidated, hidden without it). Fonts are served from `/fonts/<name>` (woff2 only, cached for a
  year, `src/web/fonts/README.md`). The grants site's is `src/web/grants/landing.html`: the same type and system in its own green, the sources it names come from
  `calls.active()`, no example call or figure.
- **Panel (`/panel`, ADR 0004 § 3.3, 3.4, 3.10)**: a React + shadcn/ui + Tailwind app in `panel/`, built by Vite into
  `panel/dist`, which the app serves under `/panel` (`index.html`, for `/panel` and every view's address
  `server.PANEL_VIEW`: `/panel/tenders`, `/panel/tenders/<card_id, URI-encoded>`, `/panel/profile`, `/panel/market`,
  `/panel/connect`, `/panel/share`, routed in the browser by react-router (`lib/deep-link.ts`; the older
  `#karty`/`#card=<id>` links redirect there; the host's nginx forwards every path under `/panel` unchanged), only to a signed-in user, else a 303 to `/sign-in`,
  which takes no return path: its query is the signed OAuth request) with a CSP of `script-src`, `style-src`,
  `connect-src` and `font-src` `'self'` (plus inline styles); without a build it serves a placeholder. It uses the system font stack. Its
  data comes from the JSON API `/panel/api/*` (`src/panel-api.ts`, `no-store`), whose user is only the Better Auth
  session (`auth.sessionUser`: the browser's cookie sent to get-session on the internal listener; a session Better Auth
  extends gets its new cookie). A visit opens on the start guide (`components/wizard.tsx`, the rule in
  `lib/wizard.ts`, tests in `tests/panel-wizard.test.ts`) right after sign-up (`?start`, then dropped from the address)
  and later while no assistant is connected or there is no profile, unless skipped („Pomiń przewodnik”, kept in the
  browser's localStorage): 1 „Połącz asystenta AI” (the account model: one account = one company, one profile, several
  assistants, sign in with this account's e-mail, or „Kontynuuj z Google” for an account linked to Google; the
  address to paste; where to click, per assistant (tabs Claude, ChatGPT); „Czy asystent jest połączony”, naming the app and when it was last used,
  never a tool's name, announced to screen readers only when it changes; after 2 minutes without a call the usual
  reasons: another account chosen when connecting, the connector not enabled in the chat), 2 „Pierwsza rozmowa” (the message to paste, the profile's arrival), 3 „Gotowe” → the tenders. The
  „Połącz asystenta AI” tab says the same account model, reopens the guide and lists the connected apps with „Odłącz” (the
  confirmation says the assistant in that app stops seeing the tenders; access ends within 15 minutes, „Połącz” there
  connects it again). Step 3 offers „Zobacz przetargi” and „Otwórz Claude” / „Otwórz ChatGPT” (a new chat). On a phone the
  step indicator shows the numbers and only the current step's label.
  `GET /panel/api/state` → the account's e-mail and Google state, the OAuth clients it
  authorised with each client's latest tool call, `connected` (any agent of this account made a call: the connect
  step's live status), `mcp_url`, the profile (read-only), the latest card set with the person's latest rating per
  card, the niche report (markdown) and whether recording is on (`recording`, boolean); `GET /panel/api/connection` → only the clients and
  `connected` (one `telemetry.lastCalls` query on a pooled connection, outside the worker: no user slot, no
  `app.tool_call` row; one poll per account at a time, else 429), which the connect step polls from 2 s, doubling up
  to 30 s, until the first call, then the panel reloads the state; `POST /panel/api/feedback` (JSON, ≤ 16 KB, `verdict`
  and/or `can_bid`, `run_id` and `at` set by the server) → `service.recordFeedback`; `POST
  /panel/api/recommendations` → `service.recommendations`; `POST /panel/api/recording` (`{enabled}`) →
  `service.panelRecording` (the switch „Zapisywanie przebiegu rozmów do ulepszania aplikacji”); `POST
  /panel/api/shared` (`{url, comment?}`: `url` only `https://claude.ai/share/<id>` or `https://chatgpt.com/share/<id>`, `panel-api.SHARE_LINK`, comment ≤
  2000) → `service.shareConversation` (the tab „Prześlij rozmowę”); `POST /panel/api/revoke` (`{client_id}`) →
  `auth.revokeClient` for the session's user (tool `revoke_client` in telemetry); `POST /panel/api/profile`
  (`panel-api.ProfilePatch`: `base_version` and the keys the panel edits) → `service.panelProfile` (validated as
  `update_profile`, saved by `panel`, the answered questions dropped from `domyslne`, 409 when the agent saved
  meanwhile); `POST /panel/api/rule` (`{card_id, kind, value, action: undo|restore}`) → `service.panelRule` (a new
  rating of that card without, or again with, that exclude value). The state's `profile` carries `author`, `at`,
  `sources` (per key path: `agent`, `panel` or `domyslne`, `service.profileSources`), `rules` (each exclusion with its
  card, reason, title and how many notices it hid) and the open `questions`. Without a session the API answers 401. Cross-site requests:
  a foreign `Origin` gets 403 (the one Origin middleware), and Better Auth's session cookie is `SameSite=Lax`. Panel
  calls take the tools' bounded path (the worker: a deleted user and an account without access are refused, the per-user and connection-wait bounds,
  the statement timeout, telemetry with client `panel`); a refusal is 403 (deleted user, no access), 429 (busy user), 503 (busy
  server, too long) or 400 with the service's message. Times show in Europe/Warsaw. Sign-out is Better Auth's `POST
  /api/auth/sign-out`.
- **The two panels (ADR 0008 § 4)**: one `panel/` with two pages, `index.html` (tenders, `App.tsx`) and `grants.html` (`GrantsApp.tsx`), over one shell (`components/shell.tsx`:
  header, loading, error, the connection poll); what they say differently is one record per site (`lib/site.ts`). In `server.ts` a site's `Panel` holds its addresses, page, `state` and
  POSTs: `recording`, `shared` and `revoke` are on both sites, `feedback`, `recommendations`, `profile` and `rule` only on tenders, `calls` only on grants (elsewhere 404). The grants
  addresses are `/panel/calls` (the first tab, useful without an assistant), `/panel/applications` (read-only), `/panel/connect` and `/panel/share`. `POST /panel/api/calls` (`{region?, query?,
  kind?}`, a POST so that searched words stay out of the proxy's log) → `grants/panel.ts` `list`: every call that fits, the best first, the left-out ones counted by reason (G2), the
  stale sources. Its rule is find_grants' own `select` (a test compares both lists). „Zapytaj asystenta” copies a question that names the call by its id,
  never by the source's title (untrusted text). `connected` and a client's last use count the calls to that site's tools only; an app's consent is one per account, so „Odłącz” and the
  recording switch act on both sites. `other_panel` (`OTHER_BASE_URL`, set by compose) links the panels for an account that may open both.

## Known limitations

- **TED absent**: revisit if the contract cap rises above EU thresholds.
- **Deadlines come from update notices' 8.1 rows**: an extension or shortening published as a NoticeUpdateNotice is
  seen (latest published wins). Not seen: 2021 updates (a free-text template, not parsed; every 2021 tender is closed),
  and a change BZP wrote only into the CN JSON after its day was `.done`. Where the stored CN JSON is later than every
  8.1 change (12 tenders in 2021–2026), the update wins and the tender may show closed while BZP shows it open.
- **Conditions often live only in the SWZ** on the buyer's platform. For tenders on users' cards the documents are
  fetched from ezamowienia.gov.pl, ezamawiajacy.pl and eb2b.com.pl and their fields extracted (ADR 0002);
  logintrade.net's are downloaded only at a user's request (robots.txt disallows them). platformazakupowa.pl's operator
  refused any automated retrieval (2026-12-18): nothing is requested there, the card gives the BZP link with
  „Dokumenty i składanie ofert: platformazakupowa.pl” and the person opens the documents on the platform.
  Other platforms, scanned PDFs (no OCR) and drawings stay unread; the card says „warunki tylko w SWZ” and the
  person's exclude chips are the backstop.
- **Estimates are rare in open notices**, so price bands mostly come from the spread of winning prices and are wide; the
  card shows n and the source of each number.
- **Duplicate key hides repeats**: a bad verdict hides that buyer's later tenders with the same generic title too.
- **Yesterday's `.done`** is written right after UTC midnight; notices BZP indexes late for that day would be missed.
- **No CI**: run `npm run check` before every commit.
