# ADR 0007: grants for small and medium companies, a second product over the same database

Status: being built on `feat/grants` (2026-12-19). The owner's words are the brief; everything they do not decide is marked
**proposal (unapproved)** and § 11 lists what needs an answer. Legal and consent controls are untouched (CLAUDE.md).

## 1. Context

Owner, 2026-12-19:

1. "mysle o rownoleglym produkcie ktory uzywalby tej samej bazy danych"
2. "zbuduj mechanizm pobierania danych z baz dotyczacych dotacji i zbuduj oddzielne komendy/narzedzie/serwer mcp dla MSP ktore
   chcialyby wyszukac dotacje dla siebie i przygotowac do niej aplikacje. nie spiesz sie, nie zalezy mi na wynikach asap,
   raczej chodzi mi o to, zeby inkrement byl dobrze napisany i zeby odpowiadal na potrzeby uzytkownika jakim jest MSP"

Measured the same day: the EU funds portal (www.funduszeunijne.gov.pl) lists 190 open and 26 planned calls, all on one page
template; most are for municipalities, hospitals, schools or one named body. The portal itself tags calls for small and
medium companies (41 of the open ones) and by voivodeship. The calls written for companies (PARP, BGK) host no form or regulation on
the portal, only a link to the institution. NCBR publishes one JSON list and, on every call's page, the regulation, the
form and its instructions as files. The EU portal's search API lists 162 cascade calls as open; 91 have a future deadline.

## 2. Decision

Three source adapters fill a new schema `grants`. A second MCP server at `<BASE_URL>/mcp/grants` (since ADR 0008 a site of its own; then the same process, accounts and
limits; its own instructions, tools and token audience) lets a company find calls and prepare an application. The server
states what the source says, with its link and day; the person's own agent judges the fit and drafts the answers
(architecture Decisions 3 and 5). Nothing is ever submitted (ADR 0003).

## 3. Sources and the run

One file per source in `src/grants/` (`fe`, `ncbr`, `eu`), the only place that knows it: `{id, name, licence, DOMAINS, SEARCHES,
list}`; `list` yields items whose `load()` reads the whole call. `calls.fetch` runs them one by one, each on its own `Http` and in its own try/catch.

- **fe**: GET the list page (anti-forgery token, cookie, and the ids of the portal's filters), then the list by POST. The pager's
  last page ends a listing (a page past it answers page 1 again). The same list asked with the filter „Mikro, małe i średnie
  przedsiębiorstwa” and with each voivodeship gives the tags. Only a fixed set of the detail page's headings is read.
- **ncbr**: one GET for the list; each call's page for its files.
- **eu**: type 8 (cascade funding: an EU project's own small grants) only; the deadline decides, the API's status is stale.

- **bgk** (added 2026-12-19, owner: "Tak. Buduj to"): one GET for the catalogue of EU products, where the filters say who each is for, where, and whether it is
  still offered; a page per product. Read: what a micro, small or medium company can take now (62: 59 loans, of which 3 are grants with a call, and 3 guarantees). `grants.call.kind`
  is `grant` only when the page announces a call; its dates come from the page's timetable, and a call without a last day is off shape. The lenders' lists (names, phones) are not read.
  The hosted service is refused by BGK's bot protection (a Cloudflare challenge, 2026-12-19): the source is switched off there with
  `GRANTS_SOURCES_OFF=bgk` (owner, 2026-12-19) and the replies say it is not read. The challenge is not bypassed; switch it on once BGK lets the address in.

A detail is read again when it is new, its list row changed, or it is older than 20 hours (a week for calls not for companies; under a day, so a
daily run never skips one). A
call missing from a **complete** listing is marked as no longer listed; an incomplete one closes nothing. One source
failing, an incomplete listing or a page off its template makes the command exit 1 after the others ran.

**POST (proposal, unapproved).** R7 says GET only; the portal and the EU API list only by POST. `Http.search` sends a form to an exact
address named in the constructor (`searches`, empty by default) and refuses any other before a request. Robots, gap, retries, size cap and
cookies are GET's; a redirect is an error. Adapters of tender platforms get the `Getter` type, which has no `search`.
*Alternative:* NCBR only, which is not "baz".

## 4. May a company apply

`core.applicants(tagged, who, whole)` → `yes | check | no`, always with the words that decided it:

1. "niekonkurencyjn…" and no separate "konkurencyjn…" anywhere in the call's text (17 calls say it only beside their criteria; one has both kinds), or
   only large companies → `no`;
2. the source's SME tag and a company word in „Kto może składać wnioski?” → `yes`; one of them, no text, or a text that only refers to another document → `check`; neither → `no`.
3. NCBR: `sme`/`micro` in its applicant types → `yes`; an empty list → `check`; else `no`. The EU source: `check`, but `no` for student scholarships and internships.

`yes` means "companies are among the applicants", and the replies say so; the agent reads the regulation before saying more. A
call is left out only as `no`, when its region is known and is another one, or by what the person asked for (§ 8); every reply counts what was left out, by reason, and
can list it (G2). There is no score. Size, purpose, exclusions and de minimis are read by the agent from quoted text.

## 5. Money and dates

No amount is computed or stored apart from the source's words: money is the source's section with link and day. The pool is
labelled „pula na cały nabór”. Open = listed and the deadline is in the future (one SQL fragment); a source that gives only a day
counts until the end of that day in Warsaw and the reply says the hour is in the regulation.

## 6. Documents

`grants-docs` downloads the regulation, form, instructions and criteria of open and planned calls a company may apply to, only from the source's own
host, into `data/docs/grant-<hash>/<set>/in`; the existing no-network converter turns them into pages (unchanged); the next `grants-docs` loads the
pages into Postgres (the app container mounts no disk; e-mails and phones removed) and deletes the files. `grant_document` with `szukaj` returns
the paragraphs with the words and their page, so the agent need not read 100 pages. A document the source only links to is `link`. They never enter `doc.tender`: `docs-extract` pays for every row there.
When the form is elsewhere (PARP: the usual case) the reply gives the link and asks the person to add the file to the
conversation; the agent saves its questions all the same.

## 7. The person's data (schema `app`, `store.ts` only)

- `grant_company(user_id, version, doc, at)`: size facts, where and what is planned; 5 versions. `save_company` merges the keys it is given. The dossier („Twoja firma”) and the tenders profile's company and provinces (ADR 0008, one account) are read so nothing is typed twice, never changed: `grants_start` serves them as `twoja_firma`, cut to about 7 000 characters (the applications in the same reply are not capped: an open risk), and the agent carries them over into the grants data once the person confirms.
- `grant_application(user_id, call_key, snapshot, status, form, at)`: the snapshot (title, link, deadline, content hash) survives a lost `grants` schema and shows which headings changed
  until the agent says they were read (`przeczytane_zmiany`).
- `grant_item(user_id, call_key, key, doc, at)`: one row per form question or requirement, so two conversations never overwrite each other's work.

`UserStore.delete` covers them without a change (every `app` table with `user_id`).

## 8. The server

Tools: `grants_start`, `save_company`, `find_grants`, `grant_details`, `grant_document`, `save_application`, `my_application`, `delete_grants_data`.
`find_grants` works before anything is saved. Every reply leads to one next step; `my_application` starts with it.

- Search: open and planned calls together. A word matches without its ending (`core.lookups`: „maszyna” finds „maszyn”), one of up to three letters only
  whole, in the announcement or in a held document (`grants.document.words`); words found only in a document are said (`slowa_tylko_w`), because a
  regulation mentions much in passing. Order: companies named as applicants before uncertain ones, where the words are, calls naming only companies, own region, whole country, deadline. A call the portal repeats after NCBR (same number) or BGK (it links to the product's page) is left out with that reason. Loans and guarantees come
  after the grants, are named as such in every reply (`rodzaj`), and can be asked for alone or left out. With no
  hit the reply counts each word alone and says which words the announcements use.
- Amounts: „do 95%” is shown as a ceiling (`dofinansowanie_najwyzej`), and `grant_details` quotes the regulation's paragraphs with a minimum or maximum, with the page.
- Next step: requirements come before questions. Seven areas are asked for (`dotyczy`, required on a requirement: who may apply, amounts, own contribution, aid, start date, attachments, signature); while one that can
  exclude the company is open or not met, no writing is proposed. „Złożony” is refused for a call that has not opened and warns about unfinished items.

Calls are recorded as `grants/<tool>`: the panel's "connected" state and its "seen by the agent" marks match tender tools only.
`verifyToken` takes the audience; a token for one server is refused on the other. The auth service lists the second resource in
`resources` and `clientRegistrationDefaultResources` (an already registered client is linked when its metadata is refetched, so after a restart with the new setting; checked on a client stored
before it). Consent is asked for each server.

## 9. Legal gate

**Changed by ADR 0008 (2026-12-21):** the grants server is its own site, `PRODUCT=grants` at its own `BASE_URL`; the second endpoint, the setting below and the
second audience of § 8 are gone. The gate stays and also needs approved grants terms (`auth/src/products.json`).

The server exists only when `GRANTS_MCP_RESOURCE_URL` is set. `serve` refuses to start when it is set, `BASE_URL` is not localhost and the
privacy page has no section `id="dotacje"`. So nothing new about a person is collected on a public host before the owner approved the
text (approved 2026-12-19, with the consent screen's sentence for this server). `grants-fetch` reads public data only and is not gated.

## 10. Invariants and tests

| | Invariant | Enforced by |
|---|---|---|
| G1 | open = in the latest complete listing and before its deadline | `calls.OPEN`; Warsaw midnight and DST test |
| G2 | unknown is never shown as a match or silently dropped | `company` has three values; left-out counts add up to the total |
| G3 | money and dates carry source link and day | one `facts` builder in `grants/service.ts` |
| G4 | source text is data | `service.render`'s fence |
| G5 | a person's data is theirs and goes with the account | `UserStore`; lint on `app.grant_*` |
| G6 | an incomplete or empty listing closes nothing | `calls.fetch`; a list without its stated total is off shape |
| G7 | nothing is submitted; a draft names the form it follows | no network in `grants/service.ts`; a question is refused before the form is named |
| G8 | no contact section, e-mail or phone number in a form `scrub` knows is stored (a name inside a regulation can be, and so can an unusually written number) | heading list, `scrub` on sections and pages |

Schema `grants` is read and written only in `src/grants/calls.ts` (lint, planted violation). Other tests: each source on a recorded answer; `search`
to an unlisted address; token audiences both ways; the tenders panel unchanged by a grants call; the start gate; one client connected to both servers (`test:auth`; a client stored before
the second resource was checked by hand on 2026-12-19).

## 11. Rejected, open, and for the owner

Rejected: tools added to the tenders server (the brief says separate); a local stdio server (owner 2026-12-09: no separate local product); a
computed grant amount („do 95%” is a ceiling that depends on size and region); parsed amounts (paragraphs are quoted instead) and parsers of submission systems; region from programme
names and lists of public bodies (the portal's tags say it); extending the dossier (the tenders agent rewrites it whole); append-only answer
lines with a cap; server-side LLM reading (no approved spend); cards and assessments (a daily yes/no, not weeks of work).
Raw designs, scores and dissent: the evidence folder outside the repo.

Not covered, and the replies say so: KFS and labour offices, regional environmental funds (WFOŚiGW), PARP's own pages (bot protection; its EU calls are on
the portal), PFR (every site of the group answers a CAPTCHA, robots.txt too, 2026-12-19), BGK's loans outside the EU funds, regional non-EU programmes.
Known limits: a file replaced under the same address is not read again (the reply gives its link and day); some EU entries state a wrong hour or day at the source;
a new call whose page cannot be read is seen only in the job's exit code. Search is by words, not meaning: „robotyzacja” finds nothing
when no text says it. An excluding condition is seen only once the agent has read the regulation; saved size and legal form do not filter the list.

For the owner: (1) the POST exception to R7; (2) the terms name only tenders (the privacy section and the consent screen were approved on 2026-12-19); (3) re-use terms of gov.pl text (CC BY-SA 4.0): a lawyer's view, and bgk.pl states none; (4) „Odłącz” in the panel
ends both servers for that app.
