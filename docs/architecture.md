# Architecture

How przetargi works, and the rules the code and tests hold it to. User-facing docs: `README.md`. Facts about the BZP API
and notice formats: `docs/data-sources.md`.

## Decisions

1. **Raw page files are the source of truth; the Postgres index (schema `bzp`) is derived and rebuildable.** `fetch` stores verbatim BZP API pages
   under `data/raw/bzp/<NoticeType>/<YYYY-MM-DD>/page-NNN.json.gz`, newest day first, with a `.done` file per completed past
   UTC day. `ingest` walks the store into schema `bzp` (`schema.sql`; compose service `db`, DSN in `.env`). An explicit `fetch --since` is remembered in
   `data/raw/fetch.since` (written once the fetch holds its lock); without it a fetch goes back to the oldest day already
   in the store, else 2021-01-01. `deploy/sync_raw.sh up|down` copies the store to or from S3 on the host under the same
   lock, pages first and `.done` last, so the copy is never ahead with a `.done`. `ingest --rebuild` reads every page
   into schema `bzp_next` and renames it to `bzp` only when that succeeded, so a failed rebuild keeps the index; a plain
   `ingest` does the same when `bzp` was built from another `schema.sql` (its sha256 is the schema's comment).
   In the hosted stack `ingest` runs on every `docker compose up` and in `deploy/daily.sh` (`deploy/README.md`).
2. **BZP only.** TED notices are above EU thresholds, far over a small contractor's contract size; Baza
   Konkurencyjności is not fetched yet.
3. **Parse once at ingest, deterministically.** Every notice is parsed (JSON metadata and `htmlBody`), whatever the
   profile; ingest reads no profile. Numbers never come from the agent: every number on a card has a source.
4. **Report** = CPV4 × province and CPV4 × buyer, with n, offers, winner-is-lowest rate by price-weight bucket,
   winning/estimate with its own n, criteria weights; n<5 suppressed. Opens with „Wnioski”: one computed sentence per
   topic (offers, cheapest wins, winning/estimate, declared criteria, 5 least-contested niches n≥10, top-winner share) for
   core services and its „w Twojej skali” segment (estimate ≤ `max_contract_pln` netto, else winning ≤ cap × 1,23).
5. **Cards** for open contract notices in two pools, core and explore, split by `share`, at most `max_cards`. The
   judgement on a card (fit, interest, hours, risks) is the person's own agent's stored answer; no LLM call.
6. **Feedback** = the user's ratings with structured chips (`record_feedback`, stored in schema `app`); the next card
   set folds them into the effective profile and reports what changed (`cards.changes_md`). Code never edits a profile;
   only the user's `update_profile` writes a new version.
7. **No external writes from the Python package (`src/`):** its network code is a curl GET to the BZP endpoint, GETs
   through `platforms.Http` to the five tender platforms' domains (ADR 0002: robots.txt and Crawl-delay obeyed, never
   past a login or CAPTCHA), and one call kind to the Claude Messages API (`extract.py`: no tools, no user data in the
   prompt, a monthly budget). The S3 copy is `deploy/sync_raw.sh` on the host.
8. **One hosted service, many users** (ADR 0001). Each user's profile, ratings, assessments, card sets and report
   live in schema `app` under their `user_id` (`store.py`); the index is shared. `profile.example.toml` is tracked,
   documents every key, is shown to the agent as the template (`update_profile`'s brief) and is what the tests read
   (`tests/conftest.py`). `profile.validate` checks every key the code reads, with its bounds, before a profile is
   stored. The onboarding interview is `src/przetargi/web/onboarding.md`, served to the user's agent by the MCP server: three
   questions fill `profile.starter()`, whose `domyslne` lists the questions left for later; `profile.next_question`
   picks the one due after the person's ratings, and `recommendations` and `record_feedback` pass it on until a saved
   profile drops its id (owner decision 2026-12-13).
9. **Help with a bid** (ADR 0003). A company dossier (`app.dossier`, interview `src/przetargi/web/teczka.md`) and the
   tracked tenders with the person's stated status and forwarded letters (`app.bid`) live in schema `app`; the plan
   (`bids.plan`) is computed at call time from the index and never stored. The person's agent writes the drafts; the
   server and the agent never send, sign or submit anything for the person.

## Profile: pools, screening and rank

A notice enters a pool if its main or any CPV (main only for `main_cpv_only = true`) starts with a pool prefix or a pool
keyword hits the title (lower-case word-beginning match; descriptions matched IT words in road maintenance, cleaning,
social integration, so titles only); core is checked first. Screen order: `bad` verdict (`cards.select`) → order type
(Delivery only without a pool main CPV) → excluded main CPV → feedback rules → no pool → „poza profilem” → licence
phrase → „uprawnienia: <label>” (so that count holds only notices that would otherwise be shown).
Rank inside a pool: boosts (feedback +1 each, `[rank] penalty_cpv` main CPV −1, `penalty_order_types` −1,
`penalty_title_keywords` title stem −1), then main CPV in the pool, then price weight < 100, then later deadline.
Quota = share × max_cards; an underfull pool hands its slots to the other.

## Modules (`src/przetargi/`, stdlib + `psycopg`, `psycopg_pool`, `jsonschema`, `httpx`, `pyjwt`, `mcp`, `anthropic`; dev dep `pytest`)

| File | Owns (the one home of…) | LOC |
|---|---|---|
| `fetch.py` | BZP endpoint URL, curl argv, retry/backoff, day loop, `.done` rule, page file layout | 90 |
| `bzp.py` | all BZP knowledge: record → metadata (CPV regex, ids), `htmlBody` linearizer, verbatim label table, CN, result and update parsers, PL money (deadline from JSON, already UTC), `names_company` (a winner id against a NIP or REGON, I12) | 360 |
| `profile.py` | `validate` (types and bounds), `check_feedback`, `fold_feedback(profile, rows)`, `screen(notice) → (pool, excluded_reason)`; the company dossier's schema `DOSSIER`, `nip_ok`, `regon_ok`, `SIGNATURES` (ADR 0003) | 255 |
| `store.py` | schema `app`, the per-user data: `UserStore(conn, user_id)` (profiles, dossier versions, bid lines with their caps, feedback, assessments, card sets, reports, `delete`), `invite`, `revoke_invite`, `users` | 220 |
| `bids.py` | ADR 0003: a tracked tender's line (`LINE`, `STATUSES`, `LETTER_KINDS`), the quoted law (`PZP`), the bid brief (`BRIEF`), `question_day`, `plan` (pure: dates as sourced `Num`, gaps against the dossier, the BZP result apart from the stated status), `nearest` | 160 |
| `service.py` | the per-user operations behind the MCP tools: `search_tenders`, `tender_details`, `niche_stats` (all outcomes, the buyer's row next to the niche), `get_profile`, `update_profile` (validate), `recommendations` (one served `card_set` per UTC day), `submit_assessment` (`jsonschema`, served-set membership, validity key), `record_feedback` (`check_feedback`, server-set `at`/`run_id`), `fetch_documents` (queues one tender, ADR 0002 §11); ADR 0003: `get_dossier`, `update_dossier` (bytes, `DOSSIER`, checksums), `delete_dossier`, `track_bid`, `add_letter` (`LINE`, dates; the letter's Polish deadline stored as an ISO time with offset), `bid_plan`, `my_bids`, `forget_bid` | 530 |
| `server.py` | the MCP server: streamable HTTP at `/mcp`, `tool()` (caller only from the verified token, a bounded worker thread on a pooled connection, BZP values and the person's dossier and letters inside `<dane_bzp>`, each call recorded by `telemetry`), `register` (`TOOL_META`: Polish title, description and hints per tool; `PARAM_SCHEMA`: enums and bounds as JSON Schema only; unstructured output), Origin check, protected-resource metadata, `/privacy` (rendered once at start) | 370 |
| `telemetry.py` | `app.tool_call`: `record` (one row per MCP or panel call: tool, agent, ms, reply size, outcome, refusal, arguments with the person's text and whole documents as their size only; with the person's consent in `app.recording` also the full arguments, the reply and the agent's `kontekst`), `transcript` (the recorded calls as JSON lines, `przetargi transcript`), `prune` (90 days, in `reports`), `usage` (the owner's weekly view, `przetargi usage`) | 140 |
| `auth.py`, `config.py` | the access-token verifier against Better Auth's JWKS, session and account deletion; settings from the environment, the extraction model and budget | 130 |
| `db.py` | `connect`, `pool`, `apply_schema` (`schema.sql`, then `app.sql`), `exclusive` (the one writer lock), `refresh`, `ingest(raw_root, rebuild_all)` (rebuild into `bzp_next`, then swap) | 200 |
| `report.py` | niche statistics (cancellations by `cancel_kind`), `comparables(cpv, buyer, awarded)` (consumers: report, cards, `niche_stats`), `buyer_lots`, `render` (every user's niche report, one streamed pass per `CHUNK` profiles; Postgres attaches each result lot's CN criteria and join check, a pool row keeps only the columns the report reads) | 520 |
| `cards.py` | `Num`, `open_cns` + `is_open` (with the notice that set the deadline, `deadline_src`), `updates`, `wadium`, selection + quota, the agent's brief (`prompt`) and answer schema (`SCHEMA`, `SCHEMA_ID`), card build, decision rule, `order`, `summary`, `plain`, `changes_md` | 630 |
| `platforms/` | ADR 0002: the adapter interface (`Tender`, `Doc`, `Found`, `Unsupported`, `normalise`, `adapter_for`), `http.py` (`Http`: GET only, robots.txt, per-domain gap, R7 hop check, walls, size limits), `match.py` (`pick`: the one deadline + title rule, D12) and one module per platform (`ezamowienia`, `platformazakupowa`, `ezamawiajacy`, `logintrade`, `eb2b`) | — |
| `docs.py` | schema `doc`: `matches` (D1), `fetch` (adapter `MODE` → download → `doc.tender`), `request`/`requested` (the `doc.request` queue), `prune`, `extract` (budget, deadline, D10), `for_tender` (fields and extraction status) | 350 |
| `convert.py` | documents → page text in the network-less `convert` container: archives bounded (D7), LibreOffice, `pdftotext`, every tool under `timeout` | 520 |
| `extract.py` | one Messages API call per chunk of pages, `SCHEMA` fields each with (file, page, quote), `grounded` (D4), cost | 220 |
| `cli.py` | `przetargi fetch|ingest|reports|invite <email>|invite-mail <email>|invite-revoke|delete-user <id>|serve|docs-fetch|docs-convert|docs-extract|usage [--days N]` (`invite-mail` and `invite-revoke` read the code on stdin, for `deploy/invite.sh`) | 130 |
| a user's profile (schema `app`; `profile.example.toml` tracked) | every CPV, keyword, phrase, limit and cap (no CPV literal in code) | — |

Where every variation lives: notice type → `bzp.py` parsers only (shared code reads `notice_type` column); what the person wants
→ the user's stored profile + feedback, folded only by `profile.py`; the agent's answer or none → the `answer` argument of `cards.build`;
network/read-only boundary → `fetch.py`.

## Data model and join keys (`src/przetargi/schema.sql`, schema `bzp`; money is `numeric(15,2)`, shown here as REAL)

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
  second ingest waits.
- Ingest: pages in `.done` day dirs are read once (`ingested`); pages in non-done dirs (today, or a day the backfill is still
  writing) are re-read every ingest; an undecodable page in a non-done dir is skipped and counted, in a done dir it raises.
- Schema `app` (`app.sql`, applied by `apply_schema` after `schema.sql` under the same lock, qualified names; source of
  truth, never rebuilt, so not in the fingerprint: changes are forward-only and idempotent, appended, never edited;
  `app` never references a `bzp` object, the rebuild swap drops `bzp_old` CASCADE): `invite` (sha256 of a one-time
  code, its email, `used_at`), `profile` (versions), `feedback` (lines as in § feedback), `assessment` (the agent's
  answer under `bzp_number`, `company_sha`, `basis_published_at`, with the `cards.SCHEMA_ID` it was checked against;
  an answer to another schema counts as none), `card_set` (the set served per UTC day), `report`, `dossier` (versions,
  ADR 0003), `bid` (a tracked tender's lines, keyed by `tender_id`, joined to `bzp` by value only), `tool_call` (one
  row per tool call, `telemetry.py`; written outside `store.py` but under the same user lock and tombstone), `recording` (the person's yes or no to
  recording calls in full, no row: not asked; `set_recording` takes the user lock exclusively and a no clears the
  content already in `tool_call`), `deleted_user`
  (the tombstone `delete-user` writes; a write of a tombstoned user is refused under the user's advisory lock).
  Every key but the invite's and the tombstone's starts with `user_id`, and only `store.py` reads or writes them. Role
  `auth`, when it exists, gets `SELECT`, `UPDATE (used_at, email)` (the hook writes the account's email) and `DELETE` (account deletion erases the email) on
  `app.invite` only. Role `serve` gets nothing on `app.invite`, only `SELECT` on `app.deleted_user`, and a 30 s
  `statement_timeout`; it gets `SELECT, INSERT, DELETE` on `app.dossier`, `app.bid` and `app.tool_call` (there also `UPDATE`) and `SELECT, INSERT, UPDATE` on `app.recording` by name, and `USAGE` on every sequence
  of `app`, after their `CREATE TABLE` (the blanket grant runs before them on their first apply). The store keeps the newest 20 profile
  versions, the newest 5 dossier versions, at most 200 tracked tenders and 100 lines per tender (soft caps, counted in
  the write's transaction), and one feedback line per card (a new line
  replaces the card's earlier one: `fold_feedback` reads only the latest).
- Money: `449519,49 PLN`, `999999 PLN`, `2 500,00 zł`, `5 000,00 (słownie: … złotych 00/100)`, NBSP stripped, comma
  decimal; non-PLN → NULL + counted (`notice.non_pln`); a wadium with `wadium_required=1` and no PLN amount stays NULL and
  is counted by the report as `wadium_required=1 AND wadium_pln IS NULL AND non_pln=0`.

## Invariants (impossible states)

| # | Invariant | Enforced at (single point) | Test that fails |
|---|---|---|---|
| I1 | No card for a closed tender: open ⇔ the tender's deadline `> now` ∧ no TenderResultNotice with the same `tender_id`. The tender's deadline is the one of its latest-published CN or NoticeUpdateNotice that states one, so an update extends or shortens it (latest published wins, not the latest date). One SQL statement decides it (`cards.OPEN`), over `timestamptz` columns. Source of truth: `notice` as ingested this run; card shows `data_as_of` and the tender's deadline | `cards.open_cns` (all open CNs for selection; one tender for `cards.is_open`, re-asserted in `service.recommendations` on what is served, raises) | `test_cards::closed_never_carded` (CN 00388815, deadline 2026-08-27T13:00Z, now 2026-11-07; and an open CN whose tender has a result), `test_cards::extended_tender_open_shortened_tender_closed`, `test_cards::open_cns_boundaries_and_update_deadlines` (the `deadline_utc > now` prefilter keeps every open CN, also one open only through an update) |
| I2 | No number on a card without a source | `Num.__post_init__` raises on empty `src`; card metrics are only `Num` | `test_cards::num_requires_src` + `::every_number_in_cards_json_has_src` (walks the JSON) |
| I3 | Estimates are labelled, and agent values name the agent | `Num.estimate` has no default; agent and derived values pass `True`; `cards.build` labels agent values `szacunek agenta (<client>, <date>)`; `cards.fmt` renders `≈ … (szacunek)` | `test_cards::agent_and_derived_are_estimates` |
| I4 | (deleted, ADR 0001: the service is a network server and `auth.py` calls the auth service; BZP stays read-only through R3) | — | — |
| I5 | Fetch never re-downloads a stored page | `fetch.fetch_day` returns before any request when `.done` exists | `test_fetch::done_day_makes_no_request` (curl stub raises) |
| I6 | A failed read never overwrites known state | page written `.tmp` → `os.replace` only after the body parses as a JSON list; `.done` only after the last page and only for a past UTC day | `test_fetch::failure_mid_day_leaves_no_done`, `::today_never_done` |
| I7 | Excluded tenders are counted, never silently dropped | `profile.screen` returns a reason; `cards.select` counts every open CN by reason into `excluded_counts` — among in-profile candidates, before the card limit, also „duplikat ogłoszenia” (same `buyer_id` + casefolded, whitespace-collapsed title; newest `published_at` kept) and „za mało czasu (< `min_days_left` dni)” | `test_cards::open_cns_equal_candidates_plus_excluded`, `test_cards::republished_cn_same_buyer_and_title_carded_once`, `test_cards::deadline_under_3_days_excluded_before_card_limit` |
| I8 | (deleted with `llm.py`, ADR 0001; the document invariants D1–D12 and R7 are in ADR 0002 § 3) | — | — |
| I9 | Prices join only within the same part | view `result_lot`; result estimate in `bzp.parse_result` | `test_db::multipart_prices_stay_in_part` (result 00516446), `::single_part_cn_estimate_not_onto_result_part_3`, `test_bzp::result_estimate_per_part_never_whole_order_value` |
| I10 | A bad verdict hides that tender for good — its `tender_id` and any CN with the same duplicate key (buyer + normalised title); latest line per `card_id` wins | `profile.fold_feedback` (latest), `cards.select` (hide) | `test_profile::feedback_last_verdict_per_card_wins`, `test_cards::bad_verdict_hides_republished_notice_and_same_tender` |
| I11 | Pointer-only conditions are never "no conditions" | `bzp.parse_cn` sets `conditions_status`; the card carries `conditions.status = pointer_only` (the panel: „tylko odesłanie do SWZ, niezweryfikowane”) | `test_bzp::test_conditions_pointer_only` (CN 00388815 / 00515030) |
| I12 | A winner id is matched to the dossier only on whole digit runs (10 = NIP, 9 or 14 = REGON on its first 9 digits), never on a substring; no id of the dossier's kind in it gives `null` („cannot tell”), never `false` | `bzp.names_company` | `test_bzp::test_names_company_on_captured_winner_ids` |
| I13 | The status the person states (`stan_wg_ciebie`, from `app.bid`) and the result from BZP (`wynik_bzp`, from `result_lot` at call time) are two keys, never merged; nothing derived is stored | `bids.plan` | `test_server::test_bid_outcome_from_bzp_stays_apart_from_status` |
| I14 | The person's dossier, notes and letters (and the buyer's words in them) are served only inside `<dane_bzp>`, read only by `get_dossier`, `bid_plan` and `my_bids`, and never reach a card brief or the extraction API | `service.Reply.untrusted` → `service.render` → `cards.fence_json`; `extract` takes document pages only | `test_server::test_every_tool_response_is_sourced_and_fenced` |

Domain rules have one implementation: open-ness only in `cards.OPEN` (`open_cns`; `is_open` is its per-tender form), exclusion only in `profile.screen`, money only in
`bzp.parse_pln`, comparables only in `report.comparables`, cancellation kinds only in `report.cancel_kind`, winner
matching only in `bzp.names_company`, the question day only in `bids.question_day`; `profile.screen` holds the profile's exclusions, `cards.select`
the ones needing the DB or the open set (bad verdict, cap via `cards._in_cap`, duplicate, days left); SQL stores results, never re-implements them.

## Architecture rules (`tests/test_architecture.py`)

All run in `uv run pytest`; there is no CI, so run the tests before every commit.
- **R1** deleted (ADR 0001 commit 9: its premise I4 is gone, and `auth.py` talks HTTP to the auth service).
- **R2** every string literal starting with `http://`/`https://` in `src/` equals `fetch.URL`
  (`https://ezamowienia.gov.pl/mo-board/api/v1/notice`).
- **R3** `fetch.curl_argv({...})` contains none of `-X --request -d --data --data-raw --data-binary -F --form -T --upload-file`
  and its URL starts with `fetch.URL + "?"`.
- **R4** deleted with `llm.py` (ADR 0001).
- **R5** deleted (ADR 0001 commit 13: an "only X may import Y" test).
- **R6** no string literal in `src/` matches `^\d{2,8}(-\d)?$` (CPV codes live in each user's profile).
- **R7** (ADR 0002, in `platforms.Http`, `test_http`) no request or redirect hop to a host outside the adapters'
  `DOMAINS`, or not https; with D11, no request robots.txt disallows (except an `on_demand` platform's file at a user's
  request, ADR 0002 §11) or faster than its Crawl-delay.
Each rule carries a self-test: the checker is run on a planted violating snippet and must report it (a vacuous checker fails).

## Card set (schema 2; `app.card_set`, served by `recommendations` and the panel)

`Num` = `{"value": number|[number,number]|null, "unit": "PLN|h|%|count|days|pts|0-10", "src": "<non-empty>", "estimate": bool}`;
`value: null` is allowed only with `src` starting `brak:` (why it is missing).
```
{"schema": 2, "run_id": "20261107T1800Z", "generated_at": "<ISO UTC>", "data_as_of": "<max published_at ingested>",
 "judgements": {"assessed": int, "awaiting": int},   // cards with and without the agent's answer
 "excluded_counts": {"<reason>": int},
 "cards": [{
   "card_id": "bzp:2026/BZP 00517340", "bzp_number": str, "tender_id": str, "rank": int, "pool": "core|explore",
   "title": str, "buyer": {"name": str, "id": str, "province": str}, "order_type": str, "main_cpv": str, "cpvs": [str],
   "match": ["cpv:72", "kw:integracj"], "deadline_utc": str, "platform_url": str|null,  // the tender's (I1), not the CN's own
   "conditions": {"status": "stated|pointer_only|none", "text": str},   // text ≤ 500 chars
   "wadium": {"required": bool|null, "text": str|null, "amount": Num|null},
   "criteria": [{"part": int, "name": str, "weight": Num, "is_price": bool}],
   "parts": [{"part": int, "estimate": Num, "above_cap": bool}],   // above_cap: netto estimate > max_contract_pln
   "updates": [{"bzp_number": str, "published_at": str, "text": str}],  // the tender's update notices, oldest first;
                                                                    // text = change rows, ≤ 2000 chars; also in the brief
   "metrics": {"days_left": Num, "estimate": Num, "duration": Num, "fit": Num, "offers_expected": Num, "price_band": Num,
               "hours": Num, "cost": Num, "margin_pct": Num, "nonprice_points": Num, "chance_pct": Num},
   "scope": [str], "nonprice_advice": [{"criterion": str, "how": str}], "risks": [str],
   "decision": {"value": "go|rozwaz|do_oceny|no_go", "reasons": [str]},
   "judgement": "agent|awaiting_agent",
   "previous_verdict": "good"|null,
   "chips": {"cpv": [str], "buyer_id": [str], "keyword": [str]}  // main CPV4, buyer id, ≤2 title keywords
 }]}
```
Sources: facts `src` = `"<bzp_number> §<label>"` (e.g. `2026/BZP 00515030 §4.1.5`); history = `"comparables CPV 7226, n=12,
2024-11..2026-11"`; agent = `"szacunek agenta (<client>, <date of the answer>)"`; derived names its inputs. Metric rules:
`offers_expected` = median offers of the priced comparables at the person's size (`report.in_scale`, the report's „w Twojej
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
**Decision** (deterministic, `cards.decide`; a missing reference or a weak fit is still worth a cheap try, so nothing soft blocks a card): no agent answer → `do_oceny`; else a soft item → `rozwaz` — fit < 6, hours high > `hours_per_month` × duration
months (duration unknown → 1 month), `references_fit = nie` (with or without a quote; the reason names art. 118 Pzp and a
consortium as the ways around it); else `go`. `no_go` is kept in the schema for a future hard blocker but is not produced
now: licence, every part's estimate > `max_contract_pln` netto and days_left < `min_days_left` exclude the notice before
any card. The agent's hours are for the executor described in `[company] executor`; a team larger than the executor's goes to
`risks`, not into the hours. Reasons list every hit. The price
band is information only, never a reason. Cards are ordered by fit + interest (descending; go/rozwaz is only a label), `do_oceny` last, then rank.
Rate never filters.

## Feedback line (`record_feedback` or the panel; `app.feedback`, append-only)

```
{"card_id": "bzp:2026/BZP 00517340", "run_id": "20261107T1800Z", "verdict": "good|bad", "reason": "<free text, may be empty>",
 "at": "<ISO with offset>", "exclude": {"cpv": [str], "buyer_id": [str], "keyword": [str]},
 "boost": {"cpv": [str], "buyer_id": [str], "keyword": [str]}}
```
`card_id`, `run_id`, `verdict`, `reason`, `at` required; `exclude`/`boost` optional, values taken from the card's `chips`:
each non-empty and ≤ 200 characters, ≤ 20 on one line (an empty value would match every notice). Over MCP a chip must
be of the card (a 2–8 digit prefix of its main CPV, its buyer id, a stem in its title), a user has ≤ 100 chip values
over all ratings, and a card no longer served can be rated again only with its earlier chips or fewer (the undo path).
Next card set (`profile.fold_feedback`): latest line per `card_id` wins; `bad` → tender never carded again (counted as
„odrzucone przez Ciebie”); `good` → shown again while open with `previous_verdict`; each `exclude` value → exclusion rule
`ocena <card_id>: <reason>`; each `boost` value → +1 rank score; the 20 newest reasons go into the agent's brief; free text never
changes rules by itself. A malformed line is refused before it is stored (`profile.check_feedback`). A profile is never
edited by code. `cards.changes_md`: verdicts read, rules added (with the card and reason that caused each), cards gone since the previous run with
why (`closed` / `excluded: <reason>` / `ocena: bad` / `out-ranked`), new cards.

## Bid line (`track_bid` / `add_letter`; `app.bid`, append-only, ADR 0003)

```
{"rodzaj": "status", "status": "rozwazana|w_przygotowaniu|zlozona|wygrana|przegrana|wycofana", "notatka": "<≤ 1000>"}
{"rodzaj": "pismo", "typ": "wezwanie_do_uzupelnienia|wezwanie_do_wyjasnien|wyjasnienia_tresci_swz|zmiana_swz|wynik|inne",
 "otrzymane": "RRRR-MM-DD", "termin": "<ISO with offset>", "tekst": "<≤ 5000>"}
```
Checked against `bids.LINE` before the insert. `track_bid` takes any notice number of a tender in the index, open or
closed; `add_letter` needs a tracked tender, `otrzymane` not in the future nor older than 2 years, and turns the
person's `RRRR-MM-DD[ GG:MM]` Polish time into `termin` (a day without an hour: 23:59), not before `otrzymane`.
`bid_plan` serves an open CN or a tender the caller tracks; past `MAX_REPLY` the oldest letters lose their `tekst` and
the reply says how many. `forget_bid` deletes a tender's lines, `delete_dossier` every dossier version.

## Agent judgement

The package calls an LLM only in `extract.py`, to pull quoted fields with their source (file, page) out of tender
documents (ADR 0002); a card's judgement stays the person's own agent's. The person's own agent reads a card's brief (`cards.prompt` → (task, tender): the task and the
profile's words outside the `<dane_bzp>` block, the tender and its comparables inside it) and answers in `cards.SCHEMA`.
The task (`cards.task`) depends on the profile only: `recommendations` serves it with the schema once per set while a
card awaits judgement, `tender_details` serves the tender alone (`z_zadaniem=true` adds the task), and
`submit_assessment` answers with the decision and rank (`pelna_karta=true`: the whole card). Served cards omit the
metrics that only say „brak oceny agenta” (`ocena_agenta` says it once); the stored set keeps them; the stored answer (`answer`,
`client` = the agent's id, `at`) enters `cards.build(conn, n, pool, profile, answer, now)`, which computes cost, margin,
scope and sources from it before `cards.decide`; no answer → `do_oceny`, `judgement=awaiting_agent`. `cards.make(conn,
profile, answers, now, run_id)` takes the answers keyed by `bzp_number`. The answer is checked against `cards.SCHEMA`
(`jsonschema`) where it is stored (`service.submit_assessment`).
Schema: `fit` int 0–10 (skills, not references), `fit_why` str (quotes the notice), `interest` int 0–10 + `interest_why` (from `[company] interests`, the person's own words), `scope` [str ≤3], `hours_low`, `hours_high` int,
`hours_assumptions` str, `nonprice_advice` [{criterion, how}], `risks` [str], `requires_license` {value bool, quote str},
`references_fit` {value tak|nie|niejasne|brak_warunku, quote, why} (`brak_warunku` = no experience condition). No money field. Tender text and the person's feedback notes pass
`cards.fence` (angles and their look-alikes become « », invisible characters go), so no tag opens or closes a block;
the tender part reaches the agent inside `tender_details`' `<dane_bzp>` block, as JSON with every angle, look-alike and
invisible character `\u`-escaped (`cards.fence_json`); conditions are cut from the sentence naming „doświadczen…”. Brief inputs: title, buyer, order type, days left, description ≤3 000 chars, conditions ≤2 000 chars + status,
criteria table, estimate or „brak”, comparables summary (n, median offers, band), profile competences and references verbatim, 20 newest feedback reasons (in their own untrusted `<oceny>` block).
A `requires_license` answer with `value: true` excludes the card („uprawnienia (agent): <quote>”).

## Hosted deployment (ADR 0001; operator steps in `deploy/README.md`)

One `compose.yaml` on the VPS: `db`, the one-shots `dbinit` (roles `auth`, `serve`; schema `auth`) and `ingest` (the
only schema applier), in profile `auth` the Better Auth service `auth` and the app server `app`, and in profile
`job` the one-off `job` (the CLI, with `data/raw` and `data/docs` mounted) and `convert` (documents → text: no
network, no secrets, only `data/docs`). At boot
`deploy/przetargi-compose.service` runs `docker compose --profile auth up -d`; `przetargi-daily.timer` runs
`deploy/daily.sh` (fetch → S3 sync → ingest → `przetargi reports` → `backup.sh check` → `docs-fetch` → `convert` →
`docs-extract`) and `przetargi-backup.timer` runs `deploy/backup.sh`.

- **Proxy and TLS** are the host's existing nginx with certbot, not part of the stack (owner decision 2026-12-09, in
  place of the ADR's caddy). `deploy/nginx-site.conf.example` routes `/mcp` and `/.well-known/oauth-protected-resource*`
  to `app`; `/api/auth/`, `/.well-known/oauth-authorization-server*`, `/.well-known/openid-configuration*`, `/sign-in`,
  `/sign-up`, `/consent`, `/forgot-password`, `/reset-password` to `auth` (bodies ≤ 16 KB); everything else (`/`, `/privacy`, `/panel`) to `app`. `/mcp`
  has `limit_req` per bearer token and per address, bodies ≤ 256 KB; the app itself refuses a user's third call in
  flight and a call that waits more than 60 s for one of its 4 workers. It
  overwrites `X-Real-IP` and `X-Forwarded-For` with the client address (the sign-in rate-limit key) and sends HSTS. `auth` and `app`
  publish their ports on `PRZETARGI_BIND_ADDR` (127.0.0.1 unless the proxy is a container, then the docker bridge
  gateway); the proxy never joins the compose network, where `auth`'s internal listener is.
- **Backups**: nightly `pg_dump -Fc` of schemas `app`, `auth` and `doc` (never `bzp`: it is rebuilt from the raw store), run
  in the `db` container, encrypted on the host with `age` to the public key `PRZETARGI_BACKUP_RECIPIENT`, uploaded to
  `PRZETARGI_S3_BACKUP/przetargi.dump.age`, one object in a versioned bucket: noncurrent versions expire after 30 days,
  the current one never. User data leaves the host only this way (replaces I4). `deploy/restore.sh <object> <identity>
  [version]` decrypts first, then replaces the three schemas in one `pg_restore -n app -n auth -n doc --clean --single-transaction`
  with the stack stopped, then replays the tombstones. Restoring accounts needs the same `BETTER_AUTH_SECRET` (it
  encrypts the signing key in `auth.jwks`).
- **Accounts (`auth/`, ADR 0004 § 3.1–3.5)**: server-rendered pages, system font stack. Password reset: Better Auth's
  `sendResetPassword` appends the rendered mail (Polish, text and HTML, `auth/src/mail.mjs`; link
  `<BASE_URL>/reset-password?token=…`, 1 h, one use; a reset ends every session) to `app.mail_outbox` (role `auth`:
  INSERT only; `serve`: nothing); `/forgot-password` answers the same whether the address exists.
  `przetargi-mail.timer` runs `deploy/mail-outbox.sh` every minute: `przetargi mail-outbox` in the job container prints
  (JSON lines `{to, subject, text, html}`) and deletes due rows, drops rows older than 1 h, and the host sends each
  with `aws sesv2 send-email` as `invite.sh` does. Google sign-in only when `GOOGLE_CLIENT_ID` and
  `GOOGLE_CLIENT_SECRET` are both set (`auth/src/config.mjs`, the one check; the pages' button reads the same value):
  `disableImplicitSignUp`, linking by e-mail trusts Google (local e-mails are never verified, so
  `requireLocalEmailVerified: false`). A new account through Google only from `/sign-up`: it checks the invite without
  using it and keeps it (and the recording answer) in HttpOnly, SameSite=Lax cookies on `/api/auth/callback/` for
  10 min; the user-create hooks read the body's code or that cookie (`invite.mjs`). The sign-up checkbox „Zgadzam się
  na zapis pełnego przebiegu rozmów”, unchecked by default, writes the yes into `app.recording` (create.after hook;
  unchecked writes nothing). The internal listener (token as for DELETE) also answers `GET /internal/users/<id>` →
  `{id, email, name}` and `GET /internal/users/<id>/clients` → `[{client_id, name, consented_at, last_token_at}]`, the
  OAuth clients this user consented to or holds tokens of, only theirs. Tests: `tests/auth/` on the compose stack
  (deploy/README.md, the test block).
- **Account deletion** goes only through `deploy/delete-user.sh <id>`: a tombstone `PRZETARGI_S3_BACKUP/deleted/<id>`
  first, then `przetargi delete-user`; `restore.sh` deletes every tombstoned account again, so a restore never
  resurrects one (ADR 0001 risk 37).
- **Failures are visible**: the compose, daily and backup units have `OnFailure=przetargi-alert@%n.service` (journal
  at `crit`, `wall`; a mail or push command is the operator's drop-in), and `daily.sh` ends with `backup.sh check`
  (fails when the newest backup is older than 26 h). Container logs are capped at 3 × 10 MB per service.
- **`/privacy`**: `src/przetargi/web/privacy.html` (Polish; ADR 0001 § 9: account data, profile, feedback,
  assessments; ADR 0003: the dossier and letters, their retention and that they never reach the extraction API;
  winners' names and ids from BZP under legitimate interest, art. 14(5)(b); retention; rights).
  `web.privacy_page()` fills the controller and contact from `PRZETARGI_CONTROLLER` and `PRZETARGI_CONTACT` (escaped)
  and stops without them, so no name enters the repo. The app server renders it once at start (a missing key stops
  `serve`) and sends it with a CSP that allows only its own inline style.
- **Invites by e-mail**: `deploy/invite.sh <email>` on the host issues the code (`przetargi invite`), renders the
  e-mail in the job container (`przetargi invite-mail`, code on stdin: `web.invite_mail` fills
  `web/invite-mail.txt` and `.html` with the code, the email, `BASE_URL`, `MCP_RESOURCE_URL` and `PRZETARGI_CONTACT`;
  only the HTML part escaped) and sends it with `aws sesv2 send-email` on the host (the instance role; containers do
  not reach IMDS), From `PRZETARGI_MAIL_FROM`. The code is never printed; a failed send revokes it
  (`store.revoke_invite`, by its hash, unused rows only) rather than show it, so no valid code exists that nobody
  received.
- **Landing (`/`) and panel (`/panel`)**: the landing page (`web/landing.html`, Polish) says what the service is and
  how to connect Claude to `MCP_RESOURCE_URL` (claude.ai or the desktop app, custom connector; Claude Code is not an
  allowed client) and the first prompts to send; its CSP is `/privacy`'s plus `script-src 'self'` for `/copy.js`
  (the copy buttons, revalidated, hidden without it). The panel shows the same connector steps and prompts (tab
  „Podłącz Claude”, `MCP_RESOURCE_URL` filled in by `web.panel_page`), opened first while the person has no profile.
  The panel takes its user only from the Better Auth session (`server.panel_user` →
  `auth.session_user`, the browser's cookie sent to get-session on the internal listener); without one it redirects to
  `/sign-in` (which takes no return path: its query is the signed OAuth request; a sign-in without one goes to
  `/panel`). It shows `service.panel`: the latest stored card set with the person's latest rating per card, the
  profile read-only, and the niche report. Ratings are `POST /panel/api/feedback` (JSON, ≤ 16 KB, `run_id` and `at`
  set by the server) → `service.record_feedback`; the button „Wygeneruj rekomendacje” is `POST
  /panel/api/recommendations` → `service.recommendations`. Cross-site requests: a foreign `Origin` gets 403 (the one
  `_Origin` middleware), and Better Auth's session cookie is `SameSite=Lax`. The page's scripts are `/panel/panel.js` and `/copy.js`
  under `script-src 'self'` (revalidated: `no-cache`); its data sits in a JSON block with `<` escaped, the report is
  escaped before its markup, and the script escapes every value it puts into HTML. A session Better Auth extends on a
  panel request gets its new cookie (get-session's `Set-Cookie`, passed on). Panel calls take the tools' bounded path
  (`server.worker`: a deleted user is refused, the per-user and worker-wait bounds, the statement timeout); a refusal
  is 403 (deleted user), 429 (busy user), 503 (busy server, too long) or 400 with the service's message. Times show in Europe/Warsaw. Sign-out is
  Better Auth's `POST /api/auth/sign-out`; the page leaves only when it succeeded.

## Known limitations

- **TED absent**: revisit if the contract cap rises above EU thresholds.
- **Deadlines come from update notices' 8.1 rows**: an extension or shortening published as a NoticeUpdateNotice is
  seen (latest published wins). Not seen: 2021 updates (a free-text template, not parsed; every 2021 tender is closed),
  and a change BZP wrote only into the CN JSON after its day was `.done`. Where the stored CN JSON is later than every
  8.1 change (12 tenders in 2021–2026), the update wins and the tender may show closed while BZP shows it open.
- **Conditions often live only in the SWZ** on the buyer's platform. For tenders on users' cards the documents are
  fetched from ezamowienia.gov.pl, ezamawiajacy.pl and eb2b.com.pl and their fields extracted (ADR 0002);
  platformazakupowa.pl and logintrade.net disallow their download paths in robots.txt, so only the file list is kept.
  Other platforms, scanned PDFs (no OCR) and drawings stay unread; the card says „warunki tylko w SWZ” and the
  person's exclude chips are the backstop.
- **Estimates are rare in open notices**, so price bands mostly come from the spread of winning prices and are wide; the
  card shows n and the source of each number.
- **Duplicate key hides repeats**: a bad verdict hides that buyer's later tenders with the same generic title too.
- **Yesterday's `.done`** is written right after UTC midnight; notices BZP indexes late for that day would be missed.
- **No CI**: run `uv run pytest` before every commit.
