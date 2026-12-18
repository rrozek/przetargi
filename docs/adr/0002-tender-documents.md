# ADR 0002: Tender documents (SWZ) for matched tenders

Status: **accepted for build** on 2026-12-10 under the owner's brief for stage 4 (autonomous run); the owner questions
in § 8 are answered with the recommended option and stay open for the owner. Size L. Base: `main` at `8feea78`.
Evidence (intake, platform recon with captured answers, three designs, judgement) is kept outside the repo. Labels:
**[recon]** = observed on the live platform on 2026-12-10; **`proposal (unapproved)`** = not an owner decision.

## 1. Context

A card today sees only the BZP notice. The conditions, required experience, wadium details, site visit, term,
penalties, warranty and quantities usually live in the tender's documents (SWZ, draft contract, przedmiar) on the
buyer's procurement platform, which the service does not read ("Conditions often live only in the SWZ", known
limitation). Owner decisions that bind this ADR (2026-12-10):

- Priority is match quality: one adapter interface, five adapters for the most common platforms
  (ezamowienia.gov.pl 37.7 % of contract notices, platformazakupowa.pl 31.1 %, ezamawiajacy.pl 14.7 %, logintrade.net
  5.2 %, eb2b.com.pl 2.5 %; 365 days).
- Documents only for tenders that match someone's profile, or on request.
- "Ekstrakcja pól z dokumentów po stronie serwera przez Claude API; budżet do 50 USD/mies." This **supersedes ADR 0001's
  answer to owner question R2** ("the package calls no LLM") for extraction only. Judging a card stays the user's agent.
- SWZ is public (art. 133 Pzp); polite scraping with an identifying User-Agent; never bypass a login or CAPTCHA;
  unpack and convert in isolation with limits; document text is untrusted input to the LLM and to the user's agent.
- Instance stays t4g.small unless conversion is unstable (medium pre-approved).

## 2. Decision

```
daily.sh: fetch → sync up → ingest → reports → backup check → docs-fetch → docs-convert (container) → docs-extract
```

1. **Selection.** `docs.matches(conn, now)` is the union of tenders on `cards.select` of every stored profile
   (`store.effective_profiles`, lifted from `cli._reports`). The only other source is the owner's
   `przetargi docs-fetch --bzp N…` (explicit request, and the per-adapter measurement).
2. **Adapters.** `src/przetargi/platforms/<name>.py`, one per platform, each exactly `DOMAINS` and
   `find(t: Tender, http: Http) -> Found`, raising `Unsupported(reason)`. `platforms.adapter_for(url)` picks by host
   suffix; `platforms.normalise(platform_url)` repairs the malformed values BZP carries. No adapter holds an
   `http(s)://` literal: URLs are built from the notice's own origin, so architecture rule R2 stays as it is. Where a
   platform carries no BZP number, the adapter only produces rows (key, title, deadline) from a list or a direct
   link's page, and one shared `platforms.match.pick` decides which row is the tender (§9 risk 2).
3. **Platform HTTP** (`platforms/http.py`, the platform network boundary): GET only, no credentials, one anonymous
   cookie jar per run, redirects followed by hand with every hop https and inside the adapters' domains (R7),
   robots.txt checked per host before the first request to it (D11), one request in flight, ≥ 2 s between requests
   per registrable domain (raised to the host's `Crawl-delay`), retries for 429/5xx/timeouts only, a run deadline.
   A platform 4xx is the adapter's to settle. Generic login/CAPTCHA walls are recognised on the final response.
4. **Storage.** Binaries are transient (`data/docs/<tender>/<set_sha>/in/`, deleted after conversion); page text is a
   cache until the deadline (`pages.jsonl.gz`); fetch status and extractions live in a new forward-only schema `doc`
   (`docs.sql`), backed up with `app` and `auth`. No S3 copy of documents (they are public and the platform keeps
   them).
5. **Conversion** in a separate compose service `convert`: the app image plus LibreOffice, poppler and 7-Zip, no
   network, read-only root, tmpfs, memory and pid limits, all capabilities dropped, no secrets, only `data/docs`
   mounted. Kind by magic bytes; archive bounds checked on the listing first (`convert.bounded`); office files go to
   PDF through LibreOffice (macros not run), then `pdftotext`; one page notion for every source. **OCR is deferred**:
   pages without a text layer are counted.
6. **Extraction** (`extract.py`): Claude Messages API through the `anthropic` SDK, no tools, a JSON-schema output
   format, whole pages packed into at most 4 calls. Fields (Polish keys): `warunki_udzialu`, `doswiadczenie`,
   `wadium`, `wizja_lokalna`, `termin_realizacji`, `kary_umowne`, `gwarancja`, `przedmiar`; each item
   `{tekst, cytat, plik, strona}`, no numeric fields. An item is kept only if its quote occurs on the cited page of a
   file that was sent (`extract.grounded`). Pay once per `(tender_id, set_sha, model)`; a monthly budget guard before
   each call.
7. **Serving.** `docs.for_tender` feeds one section of `cards.prompt` („Z dokumentów postępowania…”), fenced like the
   rest of the tender. The card format, `cards.decide` and `cards.basis` do not change.

### Adapter interface (`src/przetargi/platforms/__init__.py`)

```python
REASONS = ("bad_url", "login", "captcha", "robots", "not_found", "no_documents")

@dataclass(frozen=True)
class Tender:
    tender_id: str; bzp_number: str; url: str; title: str
    published_at: datetime; deadline: datetime | None   # UTC, the tender's current one (I1, `cards.open_cns`)

@dataclass(frozen=True)
class Doc:
    name: str   # as the listing shows it (never from Content-Disposition)
    url: str    # absolute https URL on one of the adapter's DOMAINS

@dataclass(frozen=True)
class Found:
    page_url: str            # the tender's public page on the platform
    docs: tuple[Doc, ...]    # non-empty, platform order, de-duplicated by url

class Unsupported(Exception):
    def __init__(self, reason: str, detail: str = ""): ...
```

How "listing only" is expressed: not in the interface. The pipeline downloads each `Doc` through `Http.download`; a
URL robots.txt disallows raises `Disallowed`, the doc is kept as listed-not-fetched, and a tender with none fetched is
`listed` with reason `robots`. [recon] platformazakupowa.pl disallows `/file/get_new/*` (Crawl-delay 900) and
logintrade.net disallows `/DocumentService`, which are their download paths; ezamowienia.gov.pl, eb2b and ezamawiajacy
publish no rule against them.

## 3. Invariants

| # | Impossible state | Single point | Test |
|---|---|---|---|
| D1 | A document fetched for a tender that is neither a current card of some profile nor named by the owner | `docs.matches` | `test_docs::only_selected_cards_are_fetched` |
| D2 | A request past a login or CAPTCHA | `Http` walls + adapter walls → `Unsupported`; final rows not retried | replay `login` cases; `test_docs::login_recorded_and_not_retried` |
| D3 | A failed fetch or extraction overwriting known documents or fields | only a success writes `set_sha`/`docs`; extractions keyed by `set_sha` | `test_docs::failed_refetch_and_failed_extract_keep_fields` |
| D4 | A stored field without its source, or with a quote absent from the cited page | `extract.grounded` | `test_extract::ungrounded_item_dropped` |
| D5 | Document text reaching the agent unfenced | `cards.prompt` fence + `fence_json` in `tender_details` | `test_cards::document_field_cannot_close_dane_bzp`, `test_server::tender_details_serves_document_fields_fenced` |
| D6 | An extraction call with tools, or an unvalidated answer stored | `extract.call` + `jsonschema` | `test_extract::request_has_no_tools_and_has_schema`, `::invalid_structure_is_not_stored` |
| D7 | An archive unpacked past the bounds | `convert.bounded` + tmpfs + timeouts | `test_convert::bounded_*` |
| D8 | Two requests in flight, or under 2 s apart, to one platform | `Http` gap per registrable domain | `test_http::subdomains_share_gap_and_retry_after` |
| D9 | The API key in a tracked file, log, fixture or row | key only in the `job` service env; errors print class/status/request id | `test_extract::api_key_not_in_output_or_rows` |
| D10 | One `(tender, document set, model)` paid twice, except a set cut short by an API error after a billed call (`api_error`: retried, its spend added up) | PK `doc.extraction(tender_id, set_sha, model)` | `test_docs::second_extract_run_pays_nothing`, `::api_error_row_keeps_its_spend_and_is_retried` |
| D11 | A request to a URL its host's robots.txt disallows for us, or faster than its Crawl-delay; a download from a `list` platform, or from an `on_demand` one without a user's request; any request to a `link` platform (§11) | `Http` robots check and its `DOMAINS` (no `link` platform); the adapter's `MODE` in `docs.fetch` and `docs.request` | `test_http::robots_disallow_raises_before_request_and_crawl_delay_sets_gap`, `test_http::a_requested_download_passes_a_disallow_but_keeps_the_gap`, `test_docs::the_mode_decides_what_is_downloaded`, `test_docs::every_adapter_declares_the_owners_access_mode`, `docs`: „a platformazakupowa tender is recorded with its BZP link and no request at all”, `http`: „a link platform's hosts are never reached” |
| D12 | A platform row taken as the tender when its deadline differs from the tender's current one (Warsaw minute) or its title is below `match.MIN` or not clearly ahead of another row with that deadline | `platforms.match.pick` (every list-based adapter and direct-link check) | `test_platforms::test_pick` |
| R7 | A request or redirect hop to a host outside the adapters' domains, or not https | `Http` hop check | `test_http::foreign_host_and_redirect_refused` |

Budget: no call when this month's spend plus the call's worst case exceeds `PRZETARGI_EXTRACT_BUDGET_USD` (default
50) — `test_docs::budget_reached_makes_no_call`.

## 4. Contract changes (`docs/architecture.md`)

- Decision 7: network code is the BZP GET (`fetch.py`), GETs through `platforms.Http` to the adapters' domains, and
  one call kind to the Claude Messages API (`extract.py`, no tools, no user data in the prompt).
- Agent judgement: "the package calls no LLM" becomes "the package calls an LLM only in `extract.py`, to pull quoted
  fields with their source out of tender documents"; card judgement stays the user's agent's.
- R2 unchanged (its checker scans `platforms/` too); new R7 and D11.
- Known limitation on the SWZ rewritten (documents read for three platforms, listing only for two).

## 5. Tests and fixtures

- `tests/test_platforms.py`: `normalise` over every `platform_url` shape seen; `adapter_for` by suffix; one
  parametrised replay runner over `tests/fixtures/platforms/<domain>/<case>/` (`tender.json`, `responses.json` with
  every hop incl. robots.txt, bodies, `expected.json` = a `Found` or `{"unsupported": reason}`), replayed through
  `httpx.MockTransport`: an unrecorded request fails and every recorded response must be used. Adding a case adds no
  test code. Cases per adapter: a direct link, a buyer-root resolution where the platform has one, a not-found, and
  the platform's hard shape. Fixtures are real captured answers with personal data scrubbed. The matching rule is
  tested once, in `test_platforms::test_pick`: one table of the hard cases the reviews built from real rows (siblings
  sharing a deadline, parts, regions, a re-run, a cancelled original beside a wider re-run, truncated and abbreviated
  titles, equal titles, a direct link with the right deadline and the wrong title), plus
  `test_platforms::test_no_deadline_is_not_found_without_a_request` for every list-based adapter.
- `tests/test_http.py`, `tests/test_convert.py` (pure bounds always; `-m convert` in the built image),
  `tests/test_extract.py` (the SDK on a mock transport serving a captured real answer), `tests/test_docs.py`
  (Postgres), `tests/test_cli.py` (the docs steps' wiring), `tests/test_config.py`, the `tender_details` path in
  `test_server.py`; R2 in `test_architecture.py` scans `platforms/` too. No test touches the network or the API.

## 6. Commit plan

0 ADR → 1 platform mechanism (types, `normalise`, `adapter_for`, five stubs, `Http`, replay runner, R7) → in parallel:
2 converter, 3 extractor (after one real API call is captured), 5a–e one adapter each (only its module and its
fixture directory) → 4 pipeline (`docs.sql`, `docs.py`, CLI `docs-fetch|docs-convert|docs-extract`, backup `-n doc`)
→ 6 wiring (`cards.prompt`, `tender_details`) → 7 deploy (`daily.sh`, compose, `.env.example`, runbook, `/privacy`)
→ 8 `architecture.md`.

## 7. Rejected alternatives

- One module with a branch per platform: five implementers edit one chain; a platform branch in shared code.
- Plugin registry, job queue, worker service, vector index: one consumer each, a second state store, RAM on a 2 GB host.
- Documents in S3, extraction results as files with a derived schema: a second store for public bytes and for one
  paid result a backed-up table already keeps.
- A per-adapter "listing only" flag: robots.txt in `Http` is the one point and follows the platform's own rule.
- POST to public search forms: no platform in the recon needs one.
- Reusing BZP's retry classification (403 retried): a platform 403 is a refusal.
- Refusing every off-domain redirect: breaks platformazakupowa's anonymous SSO bounce (`prompt=none`, no credentials)
  [recon]; `opennexus.com` is in that adapter's domains instead.
- Numeric quantities with `Num`: nothing computes with them; text with quote and source keeps I2.
- Changing `cards.basis` when documents arrive: a stored-format change; documents arrive in the nightly run.
- Daily re-listing until the deadline, OCR, Message Batches, MCP on-demand fetch: not in this stage; measured first.

## 8. Owner questions (answered with the recommendation; open for the owner)

1. Honour robots.txt per host, with Crawl-delay `proposal (unapproved)`: yes. platformazakupowa and logintrade become
   listing-only (documents read for about 55 % of contract notices instead of 91 %); the agent gets the document list
   and the link. Owner action: ask both operators for permission or an API.
2. platformazakupowa's Crawl-delay 900 allows a handful of tenders a day; the rest are deferred to later runs.
3. Following the anonymous SSO bounce is not a login (no form, no credentials): followed.
4. `cards.basis` unchanged; re-listing until the deadline later; no POST; stop extraction at the budget and alert;
   Haiku served unless the Sonnet comparison shows missed fields; schema `doc` backed up; on-demand fetch over MCP
   later; one sentence about documents on `/privacy`.

## 9. Open risks

1. ezamawiajacy.pl is the least known platform; its adapter starts with its own recon.
2. Title + deadline matching on buyer lists can pick a wrong tender (fresh reviews built such cases on every list-based
   adapter: a wider title of another tender with the same deadline, a re-run, another part). The rule, implemented
   once in `platforms.match.pick` for eb2b, ezamawiajacy, logintrade and platformazakupowa: the deadline is the
   tender's current one (I1: `cards.open_cns`, read by `docs._tender`) and a row's must equal it to the Warsaw
   minute; among those rows the best title must reach `match.MIN` and be either the only title equal to the tender's
   or ahead of the runner-up by `match.MARGIN`; else `not_found`. A direct link's page is one row through the same
   `pick`; when it fails, the adapter falls back to the list. A tender without a deadline is `not_found` without a
   request. There is no title-only acceptance and no later-deadline exception: logintrade's title-only rule and
   platformazakupowa's later-deadline proposal (an extension not published in BZP, accepted on a strong title and
   the page's earliest buyer document dated within a day of the notice) were rejected by default (2026-12-11; the
   owner may revisit), because a cancelled and re-announced tender has the same title and a later deadline. Cost,
   measured on the 2026-12-11 answers: a tender whose platform deadline differs from BZP's (extended on the platform
   only, or a BZP update not yet ingested) is `not_found` until the two agree, 2 of 40 sampled tenders on
   platformazakupowa and 2 of 40 on logintrade. `MIN` (0.85) lies between the lowest true match measured (0.86, a
   reworded title) and the closest other tender sharing a deadline (0.83); both are rows of `test_pick`. Left: the
   tender's own row absent from every list while a single wider title with the same deadline is present is taken
   (logintrade, pinned in `test_pick`); only the case number would settle it (a new `Tender` field).
3. One convert container writes all of `data/docs`; an exploit could forge another tender's text (still fenced and
   quote-checked).
4. LibreOffice beside Postgres on 2 GB: peak RSS measured decides small vs medium.
5. Quote verification drops true items when the text layer differs from the model's quote; the drop rate is reported.
6. A transient redirect to a login page makes that tender final `login` until its deadline.
7. Real platform pages as fixtures in a public repo: scrubbed by hand and by the privacy hook.

## 10. Decisions after review round 1 (2026-12-11)

- **One home for the extraction model and budget.** `config.extract_model()` (`PRZETARGI_EXTRACT_MODEL`, else
  `config.EXTRACT_MODEL`, the Haiku id) and `config.extract_budget_usd()` (`PRZETARGI_EXTRACT_BUDGET_USD`, else 50; a
  value that is not a number ≥ 0 stops the command with the variable's name). `docs-extract` and the brief
  (`docs.for_tender`) read only these, and compose passes the model to `app` as well as `job`, so switching to Sonnet
  (§ 8.4) is one `.env` value and the brief serves the fields that were paid for.
- **Fetch outcomes** (`docs.FINAL`, `docs.RETRIED`; `test_docs::test_outcome_table`). Final, never requested again
  without `--force`: `fetched`, `listed` (robots.txt forbids every file), `unsupported` (a wall, a disallowed listing
  page, not found) and `other_platform`. Retried on later runs up to `docs.MAX_ATTEMPTS` (3) runs: `failed` (transient,
  or no file came) and `error` (a page the adapter cannot parse: a layout change, a maintenance page served as 200, a
  list longer than the adapter reads). An `error` is fixed by the platform or by a code change, so a final `error`
  would have waited for a manual `--force`; the cost is bounded by the 3 attempts. `deferred` (nothing sent before the
  run's deadline) never counts as an attempt.
- **The daily run fits its unit** (`TimeoutStartSec=6h`). Each docs step has a deadline: `docs-fetch` 2 h
  (`docs.RUN_S`), `docs-convert` 1.5 h (`convert.RUN_S`), `docs-extract` 1 h (`docs.EXTRACT_S`, checked before each
  tender: the rest is `deferred` to the next run, nothing sent). With the BZP steps (≤ ~1 h on a rebuild) the sum is
  ~5.5 h, so systemd never kills `docs-extract` between a billed call and its row.
- **A long `Retry-After` defers.** A hint over `http.RETRY_AFTER_CAP_S` (120 s) is not shortened into quick retries:
  the domain is quiet until it passes: its requests in this run raise `Deferred` at once, no sleep, and those
  tenders are `deferred` (not an attempt).
- **robots.txt behind a redirect** is followed (RFC 9309 2.3.1.2), up to `MAX_HOPS`, every hop https on the adapters'
  domains (R7); the rules found apply to the host asked. An unresolved redirect is `Transient` (no crawl).
- **The brief says why there are no fields.** `docs.for_tender` returns the served model's extraction status for the
  current set, and `cards.documents_text` names it (`no_text`: scans without a text layer; `invalid`, `refusal`,
  `truncated`: no extract will come; `api_error`: retried next run) instead of "not ready yet". A set the converter
  gave up on has no row and still reads "not ready yet": the app does not mount `data/docs` (open risk).

## 11. Access per platform (D11 revised, the owner's decision of 2026-12-11)

The first D11 obeyed every robots.txt as a business rule. Research (owner's evidence folder `d11/`: law, both
platforms' robots.txt and terms quoted with their dates, alternative sources measured) showed two different cases:
logintrade.net's block is robots.txt alone (its buyer-subdomain terms say nothing on automation, files are public
without login), while platformazakupowa.pl's terms forbid automated download, text and data mining and AI agents
outright, and its operator runs a competing aggregator. No allowed alternative source exists (the SWZ was on the
buyer's BIP in 0 of 25 samples; TED and e-Zamówienia carry only the platform link). RFC 9309 §1: robots.txt rules "are
not a form of access authorization".

**D11.** Access to documents is a per-platform policy. Each adapter declares `MODE`:
- `auto`: the daily job downloads documents of matched tenders (ezamowienia, ezamawiajacy, eb2b);
- `on_demand`: only at a user's explicit request for one open tender (`fetch_documents`, queued in `doc.request`
  without a user id, at most `docs.MAX_REQUESTS_DAY` a day over all users, run every 5 minutes by
  `deploy/docs-requests.sh`); a robots.txt Disallow does not stop that download, its Crawl-delay still spaces it
  (logintrade);
- `list`: file names and the tender link only, never a download, also when asked (no platform since 2026-12-18);
- `link`: no request at all to the platform's domains: no robots.txt, no listing, no download, also when asked. The
  tender is recorded `listed` with reason `link`, the BZP notice's proceeding link as its page and no documents; the
  card says „Dokumenty i składanie ofert: <platform>” and the agent is told the person opens the documents there and
  may paste or describe what matters; `fetch_documents` answers that they are on the platform only. The adapter's
  domains are outside what `Http` may reach (`platforms/index.ts` `DOMAINS`; `KNOWN_DOMAINS` only recognises the link)
  and its `find` is never called (platformazakupowa).

A platform becomes `auto` only when its robots.txt allows the document paths, its terms do not forbid automated
access, or the operator agrees in writing; otherwise at most `on_demand`, and `list` where its terms forbid automated
access. Every mode keeps GET only, the identified User-Agent, the per-domain gap, one download per tender and set
(D10), and never a login, a user's account, a CAPTCHA, a token workaround or IP rotation. Users do not upload files
(owner, 2026-12-11). Revisit: an operator's answer to the owner's requests (sent 2026-12-11) moves its platform to
`auto` or keeps it.

**Operator's answer, 2026-12-18 (platformazakupowa.pl, Open Nexus).** In writing: no consent to automated retrieval of
data or attachments (scripts, robots, crawlers) beyond their published public CSV (`/strona/api`, with source
attribution); that an interface works technically is not permission. `list` still sent requests (transaction pages,
the buyer JSON search, robots.txt), so the owner decided zero automated requests to platformazakupowa.pl and
opennexus.com: the platform moves to `link`. The adapter code stays, unreachable, for a future paid API. `docs.sql`
drops what was read from it before (every row but a fetched set; the next run records `link` rows without a request).
Revisit only with a paid API agreement with the operator. Their public CSV is a separate, allowed source
(`docs/todo.md`).
