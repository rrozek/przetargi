# Data sources — captured facts (2026-11-07)

Every claim cites a fixture under `fixtures/`. Fixtures are verbatim API answers; single-record files are
the record cut byte-exact out of a full page answer and wrapped in `[...]` (checked: `json.dumps(rec,
ensure_ascii=False, separators=(',',':'))` is a substring of the raw page). Volumes come from
throwaway day samples (not kept: 15 MB pages) and are marked **sample**.

## 1. BZP (e-Zamówienia, `mo-board`)

### Endpoint
`GET https://ezamowienia.gov.pl/mo-board/api/v1/notice` — public, no auth, JSON `application/json; charset=utf-8`.
Answer is a **bare JSON array** (no envelope, no total count) — `bzp/list_contract_notice_2026-11-02_pagesize2_page1.json`.

| Param | Notes | Source |
|---|---|---|
| `NoticeType` | required, enum (below) | `bzp/error_400_missing_required.json`, `bzp/error_400_unknown_noticetype.json` |
| `PublicationDateFrom`, `PublicationDateTo` | required, `YYYY-MM-DD`, inclusive, **UTC day** (see quirks) | `bzp/error_400_missing_required.json` |
| `PageSize` | required, 1..**500** | `bzp/error_400_pagesize_over_500.json` |
| `SearchAfter` | cursor = **`objectId` of the last record** of previous page; garbage → `[]` | `bzp/list_contract_notice_2026-11-02_pagesize2_page2_searchafter.json`, `bzp/list_empty_bad_searchafter.json` |
| `CpvCode` | works but **substring match on the CPV string**, not prefix: `CpvCode=72` also returned `45112720-8`, `37451000-4` notices (39 hits vs 13 really containing 72*); `CpvCode=72000000-5` → 3 | sample 2026-11-02 |
| `OrderType` (`Delivery`/`Services`/`Works`), `OrganizationProvince` (`PL30`…), `OrderObject` (text) | filter server-side (236 / 49 / 172 of 586) | sample 2026-11-02 |
| `PageNumber`, `BzpNumber`, `TenderId`, `OrganizationNationalId`, `CpvCodes` | **silently ignored** (returns unfiltered page) | sample 2026-11-02 |
| `SortingDirection` | exists, rejects `desc` (values unknown) | sample |

Paging: records come sorted by `publicationDate` ascending; page with `< PageSize` rows = last page.
Page 2 continues exactly after page 1 (`2026/BZP 00514585, 00514600` → `00514615, 00514616`).
No lookup by BZP number or tenderId: to find a notice by number, binary-search the day with `PageSize=1`
(numbers are global and monotonic across all notice types; e.g. `00388815` lived on 2026-08-12).

**No Swagger/OpenAPI**: `/mo-board/swagger`, `/swagger/index.html`, `/swagger/v1/swagger.json`,
`/api/v1/swagger.json`, `/swagger.json`, `/api-docs`, `/v3/api-docs` → all 404. Public config
`/mo-board/api/v1/Config` exists (frontend settings only). Frontend bundle uses `PageNumber`/`PageSize`
but for a different (lazy-loaded) endpoint.

`NoticeType` values accepted (from frontend bundle enum + probing): `ContractNotice`, `TenderResultNotice`
(= „Ogłoszenie o wyniku postępowania”), `NoticeUpdateNotice`, `ContractPerformingNotice`,
`AgreementIntentionNotice`, `AgreementUpdateNotice`, `SmallContractNotice`, `CompetitionNotice`,
`CompetitionResultNotice`, `CircumstancesFulfillmentNotice`, `ConcessionNotice` (also in bundle, not probed:
`TenderPlanNotice`, `DefenceAndSecurityContractNotice`, `ConcessionAgreementNotice`,
`ConcessionIntentionAgreementNotice`, `ConcessionUpdateAgreementNotice`). Rejected: `ContractAwardNotice`,
`PriorInformationNotice`, `ConcessionResultNotice`, `ConcessionUpdateNotice`.
One-day counts 2026-11-02 (sample): ContractNotice 586, TenderResultNotice 709, ContractPerformingNotice ≥500,
NoticeUpdateNotice 294, AgreementUpdateNotice 28, SmallContractNotice 22, AgreementIntentionNotice 18.

### Record fields (same shape for all types)
From `bzp/contract_notice_it72_criteria_2026-BZP-00388815.json`, `bzp/tender_result_notice_it72_2026-BZP-00514730.json`:

| Field | Meaning / quirk |
|---|---|
| `objectId` | GUID; paging cursor; unique per record |
| `noticeNumber` | `2026/BZP 00388815/01` (with version) |
| `bzpNumber` | `2026/BZP 00388815` — the notice's own number (result notice has its **own** number) |
| `tenderId` | `ocds-148610-<uuid>` — **procedure id, shared by CN, result, update notices → join key** |
| `noticeType`, `orderType` (`Delivery/Services/Works`; `null` on NoticeUpdateNotice) | |
| `tenderType` | code: `1.1.1` = tryb podstawowy art. 275 pkt 1, `1.1.2` = art. 275 pkt 2, `1.4.x` = wolna ręka art. 305, `1.3.2` = negocjacje bez ogłoszenia, `11.1.1` = umowa ramowa (sample, mapped via HTML 2.16/3.1 text) |
| `clientType` | code of „Rodzaj zamawiającego” (`1.1.2`, `1.1.13` uczelnia, `1.1.12` SPZOZ…) |
| `isTenderAmountBelowEU` | **always `true`** in samples — BZP = below-EU-threshold only; above-threshold goes to TED |
| `publicationDate` | ISO UTC with 7-digit fraction `2026-08-12T08:57:57.0970483Z` |
| `orderObject` | title |
| `cpvCode` | **string**, comma-joined `"<code> (<name>)"` list, main code first, names contain ` ` NBSP; `""` on NoticeUpdateNotice (`bzp/notice_update_notice_deadline_2026-BZP-00514628.json`) |
| `submittingOffersDate` | ISO UTC, **current deadline after later changes** (CN only; `null` on results) |
| `procedureResult` | results only: `zawarcieUmowy` / `uniewaznienie`, per part joined by `;` (`uniewaznienie;zawarcieUmowy`) |
| `contractors` | results only: array **one entry per part**, all-null entry for cancelled part; `contractorNationalId` raw (`"6910008510"`, `"REGON 141107266"`) — `bzp/tender_result_notice_multipart_mixed_2026-BZP-00516446.json` |
| `organizationName/City/Province(PLxx)/Country/NationalId/Id` | buyer; `organizationNationalId` is NIP **or** REGON (`5250007425` vs `140001459`) |
| `htmlBody` | full notice as HTML document — the only place for criteria, values, offers count, prices |

### htmlBody structure (template stable 2022→2026: same labels found in 2022-03-09 and 2026-11-02 samples)
Every field is `<h3 class="mb-0">N.N.) Label: <span class="normal">VALUE</span></h3>`; sections are
`<h2 class="bg-light p-3 mt-4">SEKCJA …</h2>`. Long values are bare text / `<p>` / `<br/>` after a
`</h3>` with no span. Content ends at `</main>`; a `<footer hidden>` follows (text-extraction glues it on:
`do 2028-12-312026-11-02 Biuletyn…`). Numbering is irregular (`1.4)`, `7.3.1)`, `4.2.9)` without the last dot) —
**match on the label text, anchored after `>`** (`5.4.)` otherwise matches inside `1.5.4.)`).

**ContractNotice** (`bzp/contract_notice_it72_criteria_2026-BZP-00388815.json` unless noted). Sections, verbatim:
`SEKCJA I - ZAMAWIAJĄCY`, `SEKCJA II – INFORMACJE PODSTAWOWE`, `SEKCJA III – UDOSTĘPNIANIE DOKUMENTÓW ZAMÓWIENIA I KOMUNIKACJA`,
`SEKCJA IV – PRZEDMIOT ZAMÓWIENIA`, `SEKCJA V - KWALIFIKACJA WYKONAWCÓW`, `SEKCJA VI - WARUNKI ZAMÓWIENIA`,
`SEKCJA VII - PROJEKTOWANE POSTANOWIENIA UMOWY`, `SEKCJA VIII – PROCEDURA`, `SEKCJA IX – POZOSTAŁE INFORMACJE` (dashes mix `-` and `–`).

| Need | Verbatim label | Value example / coverage (sample 586 CN, 2026-11-02) |
|---|---|---|
| SWZ / platform link | `3.1.) Adres strony internetowej prowadzonego postępowania` (value is bare text after `</h3>`) | `https://ezamowienia.gov.pl/mp-client/search/list/ocds-148610-…`; hosts: ezamowienia.gov.pl 279, platformazakupowa.pl 141, e-propublico.pl 10, 126 others; some without scheme (`www.dzp.agh.edu.pl`) |
| Estimated value | `4.1.5.) Wartość zamówienia:` / `4.1.5.) Łączna wartość poszczególnych części zamówienia:` / per part `4.2.5.) Wartość części:` | **only 51+10 of 586 (~10%)**; padded: `<span class="normal">                184700,05                    PLN            </span>` (`bzp/contract_notice_value_wadium_2026-BZP-00515030.json`) |
| Main / extra CPV | `4.2.6.) Główny kod CPV:` `72000000-5 - Usługi…`; `4.2.7.) Dodatkowy kod CPV:` | 586 / 338 |
| Parts | `4.1.8.) Możliwe jest składanie ofert częściowych: Tak`, `4.1.9.) Liczba części: 3`, then `<h3>Część 1</h3>` blocks repeating 4.2.x **and 4.3.x criteria per part** | 160 of 586 multi-part (`bzp/contract_notice_multipart_2026-BZP-00514600.json`) |
| Criteria header | `4.3.) Kryteria oceny ofert` (single) / `4.3.) Kryteria oceny ofert:` (per part); free text `4.3.1.) Sposób oceny ofert:` | |
| Weight mode | `4.3.2.) Sposób określania wagi kryteriów oceny ofert:` | `Procentowo` / `Punktowo` / `Wg kolejności` (kept per part) |
| Criteria kind | `4.3.3.) Stosowane kryteria oceny ofert:` | `Wyłącznie kryterium ceny`, `Kryterium ceny oraz kryteria jakościowe`, `Kryterium kosztu oraz kryteria jakościowe` |
| Each criterion | `<h3>Kryterium 1</h3>` then `4.3.4.) Rodzaj kryterium:` (bare text, absent for price), `4.3.5.) Nazwa kryterium:`, `4.3.6.) Waga:` | `Cena`/`45`, `doświadczenie zawodowe osób…`/`55`; CPV73 example `Cena`/`40`, `kwalifikacje zawodowe`/`60` (`bzp/contract_notice_cpv73_2026-BZP-00517340.json`). Weight formats `60` and `60,00`; `4.3.6.)` missing in 10/586 |
| Conditions of participation | `5.3.) Warunki udziału w postępowaniu: Tak`, `5.4.) Nazwa i opis warunków udziału w postępowaniu.` (bare text/`<br/>`) | often just a pointer: „Informacje o warunkach … znajdują się w dokumentach postępowania :SWZ Rozdział IX” → real conditions live in SWZ |
| Wadium | `6.4.) Zamawiający wymaga wadium:` `Tak`/`Nie`; `6.4.1) Informacje dotyczące wadium:` free text | Tak 127 / Nie 459; amount only inside free text: `wadium w wysokości: <br/>- 2 500,00 zł` |
| Deadline | `8.1.) Termin składania ofert:` `2026-08-24 15:00` (**local Warsaw time, as originally published**); `8.3.) Termin otwarcia ofert:`, `8.4.) Termin związania ofertą:` `do 2026-09-22` | 586/586 |
| Negotiations | `8.5.) Zamawiający przewiduje wybór najkorzystniejszej oferty z możliwością negocjacji:` | 80 |

**TenderResultNotice** (`bzp/tender_result_notice_it72_2026-BZP-00514730.json`). Sections: `SEKCJA I - ZAMAWIAJĄCY`,
`SEKCJA II – INFORMACJE PODSTAWOWE`, `SEKCJA III – TRYB UDZIELENIA ZAMÓWIENIA LUB ZAWARCIA UMOWY RAMOWEJ`,
`SEKCJA IV – PRZEDMIOT ZAMÓWIENIA`, `SEKCJA V ZAKOŃCZENIE POSTĘPOWANIA`, `SEKCJA VI OFERTY`,
`SEKCJA VII WYKONAWCA, KTÓREMU UDZIELONO ZAMÓWIENIA`, `SEKCJA VIII UMOWA`; multi-part: `<h3>Część N</h3>` + `SEKCJA V… (dla części N)` etc. (`bzp/tender_result_notice_multipart_mixed_2026-BZP-00516446.json`).

| Need | Verbatim label | Example / coverage (sample 709 results) |
|---|---|---|
| Link to CN | `2.14.) Numer ogłoszenia:` | `2026/BZP 00388815` = CN `bzpNumber` (649/709; absent for wolna ręka). `tenderId` also equal (verified on this pair) |
| Platform link | `1.6.) Adres strony internetowej prowadzonego postępowania:` | 665 |
| Estimated value | `4.3.) Wartość zamówienia:` / `4.3.) Łączna wartość poszczególnych części zamówienia:` / `4.3.1) Wartość zamówienia stanowiącego przedmiot tego postępowania (bez VAT):` / per part `4.5.5.) Wartość części:` | 207 / 36 / 150 / 163 — partial coverage |
| Main CPV | `4.5.3.) Główny kod CPV:` | 709 |
| Outcome | `5.1.) Postępowanie zakończyło się zawarciem umowy albo unieważnieniem postępowania:` | `Postępowanie/cześć postępowania zakończyła się zawarciem umowy` / `… unieważnieniem` / `Nie rozstrzygnięto`; cancel reason `5.2.1.) Przyczyna unieważnienia postępowania:` (`nie złożono żadnej oferty`) — `bzp/tender_result_notice_cancelled_2026-BZP-00516880.json` |
| Offers received | `6.1.) Liczba otrzymanych ofert lub wniosków:` | 625; SEKCJA VI absent for parts with no offers; also `6.1.3.) Liczba otrzymanych od MŚP:`, `6.1.6.) Liczba ofert odrzuconych…` |
| Lowest / highest | `6.2.) Cena lub koszt oferty z najniższą ceną lub kosztem:` `280000,00 PLN`; `6.3.) Cena lub koszt oferty z najwyższą ceną lub kosztem:` `449519,49 PLN` | 591 |
| Winning price | `6.4.) Cena lub koszt oferty wykonawcy, któremu udzielono zamówienia:` `449519,49 PLN` | 567 (here winner = highest price: 45% price / 55% experience) |
| Winner | `7.3.1) Nazwa (firma) wykonawcy, któremu udzielono zamówienia:` (variant with `(dotyczy pełnomocnika, o którym mowa w art. 58 …)` for consortia, 23); `7.3.2) Krajowy Numer Identyfikacyjny:`; `7.2.) Wielkość przedsiębiorstwa wykonawcy:` | NIP formats: `NIP 524-28-32-698`, `9999999999`, `NIP: …`, `REGON 999999999`, `999 999 99 99`; size `Mikro/Mały/Średni przedsiębiorca` |
| Contract | `8.1.) Data zawarcia umowy:` `2026-10-22`; `8.2.) Wartość umowy/umowy ramowej:` `449519,49 PLN`; `8.3.) Okres realizacji…` | 588 |

Money: Polish format `449519,49 PLN` (comma decimal, sometimes no decimals `999999 PLN`, sometimes spaces `2 500,00 zł` in free text).

**NoticeUpdateNotice** (`bzp/notice_update_notice_deadline_2026-BZP-00514628.json`): `SEKCJA III ZMIANA OGŁOSZENIA`,
`3.2.) Numer zmienianego ogłoszenia w BZP: 2026/BZP 00500719`, change text `8.1. Termin składania ofert Przed zmianą: 2026-11-02 10:00 Po zmianie: 2026-11-04 10:00`.
`orderType` null, `cpvCode` `""`, `submittingOffersDate` null.

### Quirks
- **Timezones**: `publicationDate`/`submittingOffersDate` are UTC (`Z`); HTML dates are Europe/Warsaw local. In 537/586
  CNs `8.1` local = JSON + 1 h (CET). In 48/586 JSON is ~1–6 days *later* than HTML 8.1 (1 equal) → JSON tracks deadline
  extensions (NoticeUpdateNotice), HTML is as published. Example: CN 00388815 HTML `2026-08-24 15:00`, JSON `2026-08-27T13:00:00Z`.
  → use JSON `submittingOffersDate` for "still open".
- **Date filter = UTC day**: a notice at `2026-11-01T23:28:57Z` (HTML „z dnia 2026-11-02”) is returned for day 2026-11-01.
  Time part in `PublicationDateFrom/To` is not reliably honoured — query whole days.
- Sorting/IDs: `objectId` cursor only; no total count → completion = short page.
- Strings carry NBSP (` `) and runs of spaces/newlines; HTML entities are mostly raw UTF-8.
- Python `urllib` failed TLS here (`self-signed certificate in certificate chain` — local proxy/CA), `curl` works; the client must use the system trust store / configurable CA.
- No `Content-Encoding` even with `Accept-Encoding: gzip` (500-page CN = 16.2 MB; gzip locally → 3.0 MB).

### Volumes & backfill (sample)
| Day | CN | Results |
|---|---|---|
| 2026-11-02 Mon | 586 | 709 |
| 2026-10-14 Wed | 529 | 551 |
| 2026-11-01 Sun | 5 | 22 |
| 2022-03-09 Wed | 520 | 375 |

≈ 11–12 k CN and 8–15 k results per month (21 working days). New-Pzp data starts mid-Jan 2021
(2021-01-04: 0 records; 2021-01-15: 9 CN, first `2021/BZP 00000816`).
IT share is small: CN with **main** CPV 72*: 6, 3, 4 per day; any CPV 72*: 13, 10, 7; 48*: 10/23 main/any; 73*: 0–1 →
roughly 100–250 IT CNs per month. CPV prefix filtering must be client-side (server `CpvCode` is substring).
Size ≈ 33 KB per CN, 18 KB per result. Backfill 2021-01→2026-11 (~70 months, CN+results ≈ 1.4–1.9 M notices):
≈ 2 100 days × 2 types × ~1.6 pages ≈ 6–7 k requests; at observed ~0.5–1.0 s per 500-page + 2 s pause ≈ **5–6 h**,
≈ 40 GB raw JSON (≈ 7 GB gzipped) → keep raw only for matching CPVs or store gzipped.
Rate limiting: ~70 requests this session at ≤1 req/1.5 s, **no 429, no rate-limit headers** (`X-CorrelationId` only).

## 2. TED v3 (`api.ted.europa.eu`)
`POST https://api.ted.europa.eu/v3/notices/search`, JSON body, no auth. Body used:
```json
{"query":"organisation-country-buyer=POL AND classification-cpv=72000000 AND notice-type=cn-standard AND publication-date>=20261101",
 "fields":["publication-number","notice-type","notice-identifier","procedure-identifier","publication-date",
  "deadline-receipt-tender-date-lot","deadline-receipt-tender-time-lot","classification-cpv","buyer-name","buyer-identifier",
  "estimated-value-lot","estimated-value-cur-lot","estimated-value-proc","estimated-value-cur-proc","winner-name",
  "winner-identifier","winner-size","tender-value","tender-value-cur","tender-value-lowest","tender-value-highest",
  "result-value-lot","result-value-notice","received-submissions-type-code","received-submissions-type-val",
  "award-criterion-type-lot","award-criterion-name-lot","award-criterion-number-weight-lot","award-criterion-number-lot",
  "contract-conclusion-date","submission-url-lot","identifier-lot","result-lot-identifier"],
 "limit":2,"page":1,"paginationMode":"PAGE_NUMBER"}
```
→ `ted/search_pl_cpv72_cn-standard_2026-11.json`; same with `can-standard` → `ted/search_pl_cpv72_can-standard_2026-11.json`.

- Envelope: `{"notices":[…],"totalNoticeCount":80,"iterationNextToken":null,"timedOut":false}` (both fixtures).
- `limit` max **250** (`ted/error_limit_over_250.json`). `paginationMode:"ITERATION"` returns `iterationNextToken` (observed, Oct 2026 PL query). An unsupported field returns 400 listing **all 1 830 valid field names** (`ted/error_400_unsupported_field_lists_all_fields.json`) — use it as the field catalogue.
- `classification-cpv=72000000` matches descendants (hits had `72413000`, `72253200`, `72263000`).
- Absent fields are **omitted** (no nulls); scalars are strings (`"estimated-value-proc":"1626000"`); per-lot fields are arrays; `classification-cpv` repeats codes; multilingual fields are `{"pol":[...]}`.
- Dates carry offsets: `"publication-date":"2026-11-02+01:00"`, `"deadline-receipt-tender-date-lot":["2026-12-01+01:00"]` + `"deadline-receipt-tender-time-lot":["09:00:00+01:00"]`.
- Criteria: `award-criterion-type-lot` `["price","quality"]`, `award-criterion-number-lot` `["60","40"]` or `["0.6","0.4"]`, scale in `award-criterion-number-weight-lot` `per-exa`/`dec-exa`/`poi-exa`.
- Offers: `received-submissions-type-code` `["tenders","t-esubm","t-sme","t-no-eea","t-oth-eea"]` positionally paired with `received-submissions-type-val` `["10","10","9","0","0"]` (order of codes varies between notices!).
- Winner/prices (CAN 757330-2026): `winner-name` `{"pol":["SEALS Sp. z o.o."]}`, `winner-identifier` `["NIP: 781-196-23-28"]`, `tender-value` `149220.77`, `tender-value-lowest` `135300`, `tender-value-highest` `191265`, `estimated-value-proc` `170870`, `result-value-notice`. Some CANs lack winner/value (756646-2026: only zeros in submissions).
- `buyer-identifier` messy: `["NIP: 6840001097","REGON: 004022843"]`, `["REGON: 000288366 -00028", …]`.
- Volume (totalNoticeCount, PL buyer, Oct 2026): cn-standard 7 111 (CPV 72*: 414, 73*: 40); can-standard 4 308 (72*: 193, 73*: 25).
- No rate-limit headers seen (CloudFront); 15 calls, no 429.

## 3. Baza Konkurencyjności (built 2026-12-18: ADR 0005, `src/bk.ts`, `przetargi bk-fetch`)
**Yes**, readable without login by reproducing the SPA request:
`GET https://bazakonkurencyjnosci.funduszeeuropejskie.gov.pl/api/announcements/search?page=1&limit=2&sort=publicationDate&status[0]=PUBLISHED`
with header `Content-type: application/json; charset=utf-8` → `{"status":"OK","data":{"advertisements":[…],"meta":{"total":1028}}}`
(`bk/announcements_search_page1_limit2.json`). Arrays must be indexed (`status[0]=`); `status=PUBLISHED` → HTTP 500; POST → 405.
Other filters from the bundle: `query`, `publicationDateRange[from|to]`, `submissionDeadlineRange[from|to]`, `cpvItem[i]` (CPV code),
`fulfillmentPlaces[i]`, `programme[i]`, `category`, `subcategory`, `advertiserIdentificationNumber`; sort `publicationDate|submissionDeadline|default`; UI page size 20.
Detail: `GET /api/announcements/{id}` (`bk/announcement_detail_297392.json`): search `id` 297392 = announcement id (`number` `2026-128181-297392`);
top-level `advertisement.id` 394475 is the **version** id. Detail has structured `orders[].estimated_value` (null here),
`evaluation_criteria[].description` (free text „„Cena” (C) – waga 100%…”), `order_items[].cpv_items`, `participation_conditions[]`, `attachments` (OPZ, formularz).
The fixtures' contact persons, uploaders, e-mails and phones are placeholders (scrubbed 2026-12-18; the API publishes
them, the app never stores them, ADR 0005 D-BK7). Verified live 2026-12-18 (ADR 0005 § 2): `limit=2000` returns all ~1 010 open notices in one 0.7 MB answer (pages are unsafe: ties of one publication day come back in no stable order, pages of 50 saw 878 of 1 011),
`status[0]=PUBLISHED` is exactly the open set (~1 010), no header is needed, no ETag/Last-Modified on the API.
Regulamin (`/api/regulations`, published 2026-05-13): no anti-scraping clause found; reuse beyond the Base's purpose
requires citing the Ministry as source, date of acquisition and noting processing (Rozdz. II pkt 5.1–5.3). `robots.txt` → SPA HTML (none).

## 3a. platformazakupowa.pl (Open Nexus) — no automated requests (2026-12-18)
The operator answered in writing (2026-12-18): no consent to automated retrieval of data or attachments (scripts,
robots, crawlers) beyond their published public CSV (`platformazakupowa.pl/strona/api`, with source attribution); an
interface that works technically is not permission. The app sends no request to platformazakupowa.pl or
opennexus.com (ADR 0002 D11, mode `link`): a tender there keeps only the BZP notice's 3.1 link, shown as „Dokumenty i
składanie ofert: platformazakupowa.pl”. Not read yet: the public CSV and its terms (`docs/todo.md`); a paid API is
offered on request.

## 3b. Grants (2026-12-19: ADR 0007, `src/grants/`, `przetargi grants-fetch`; recorded answers in `fixtures/grants/`)
- **Fundusze Europejskie portal** (`www.funduszeunijne.gov.pl/strony/skorzystaj/nabory/`): GET the page for the cookie, the anti-forgery token and the
  filters' ids, then `POST /umbraco/surface/FiltersSurface/GetNabory` (a urlencoded form) per page and filter. 190 open and 26 planned calls; a page past the last
  answers page 1 again, so the pager ends the list. The whole list with the SME and 17 region tags: 111 requests, ≈ 6 min at 2 s. Detail pages share one
  template (`#mainText .textBlock`, fixed headings). PARP and BGK calls link out: their regulation and form are on the institution's page.
- **NCBR**: `GET /api/data/competition-search` is the whole list as JSON (17 open); each call's page lists its files (regulation, form, instructions).
- **EU Funding & Tenders portal**: `POST /search-api/prod/rest/search` on `api.tech.ec.europa.eu` (multipart `query`), type 8 = cascade calls. `status` is stale: 162 „open”, 91 with a
  future deadline. Times are Brussels time written with a false `+0000` (a few entries are wrong at the source). The answer holds the whole text, in English.
- **BGK** (`www.bgk.pl/programy-i-fundusze/fundusze/fundusze-europejskie/`, robots.txt allows all; but Cloudflare answers a challenge, HTTP 403, robots.txt included, to a server in a data centre:
  read from a home connection on 2026-12-19, refused from the hosted service the same day, so the source stays empty there until BGK lets its address in): the whole catalogue of EU products is in one page, `[data-product-item]` with `data-products-recipients|
  provinces|purpose|categories` as ids of the filters' options; class `unavailable-hidden` = not offered now (1 of 102). A product's page: `h2` parts („O produkcie”, „Ogłoszenie o konkursie”, „Dokumenty”), files in
  `a.file-list__item__link`, finished calls under an `h3` „… - zakończony”. 63 requests, ≈ 2 min. FENG calls have their regulation and form here, not on the portal.
- Not read: PARP's own site (bot protection), PFR's sites (a CAPTCHA before every page and robots.txt: HTTP 403), labour offices (KFS), WFOŚiGW, regional non-EU programmes.

## 4. Open unknowns
- BZP: `SortingDirection`/`SortingColumnName` valid values; whether more filters exist (no Swagger); stability of `SearchAfter` when records are inserted mid-backfill (they arrive in time order, so past days should be stable).
- BZP: no way to fetch by `bzpNumber`/`tenderId` directly — result→CN join needs either local index of all CNs or day binary search.
- BZP estimated value is in ~10% of CNs and ~30–50% of results; budget („kwota, jaką zamawiający zamierza przeznaczyć”) is published on the platform at opening, not in BZP.
- Conditions of participation are mostly „see SWZ”; SWZ lives on 100+ different platforms (link in 3.1).
- TED: max depth of `PAGE_NUMBER` paging; why PL cn-standard count is so high (7 111/month) — verify it is not counting per-lot or re-publications.
- Above-EU Polish tenders: TED only? (BZP samples are 100 % `isTenderAmountBelowEU=true`).
