# ADR 0004: przetargi in TypeScript, with the first live test's fixes

Status: accepted by the orchestrator under the owner's brief of 2026-12-17 (`private/ts-rewrite/BRIEF.md`: "the
requirements above count as owner-approved, so you approve the ADR yourself and start building"). Every choice the
brief does not cover is marked **proposal (unapproved)** with its reason and the alternative; the owner reviews them in
the morning report. Built on `feat/ts-rewrite` (838b37e..): every module ported, the Python removed, the docs describe
the TypeScript code; what the building changed is in § As built.

## Context

Owner, 2026-12-17, after the first live test (memory `ts-rewrite-and-first-test-feedback`): "rewrite the whole backend
in TS before any further development; do not fix the account flow in the Python version". The same test found that
accounts are unpredictable, connecting the MCP is chaotic, the panel's brand fonts are hard to read, the agent's
welcome announced data storage and recording, one rating mixed "interests me" with "I can bid", cards were too thin to
judge, the agent judged 6 of 15 cards picked by title, the first `recommendations` took 23 s, `bid_plan` failed on
every tender with extracted documents, and the profile showed "wersja 5" on a first profile.

Scope (brief § Goal): everything under `src/przetargi` and its tests, ported; `auth/` extended, not rewritten; the
requirements 1–15 of the brief built in. Out of scope (brief, backlog below): subcontracting offers to bidders after
bid opening; sending a new invite.

## Decision

Owner, 2026-12-17 (during the night, verbatim): "zebysmy na sile nie wymyslali jakis swoich rozwiazan, oraz zebysmy
pilnowali ogolnych zasad architektonicznych na poziomie statycznej analizy kodu przez zasady eslint (albo oxlint for
performance reasons) … nie boimy sie zewnetrznych bibliotek … jezeli czegos nie ma zaincludowanego w projekcie
(better auth, shadcn, lodash, itp) to po prostu dodajemy to do projektu i tego uzywamy zamiast pisac swoje
implementacje i wrappery." This overrides the designs' "minimum dependencies" stance.

### 1. Stack

| Concern | Choice | Why (source) |
|---|---|---|
| Runtime | Node 26.15.0, `.ts` run directly (type stripping), no build step for the server | brief (Node as `auth/`); designers A and C |
| Types | `typescript` 6.0.3, `tsc --noEmit`, `erasableSyntaxOnly` | 7.x has no JS API, which typescript-eslint needs |
| Lint | ESLint 10 + typescript-eslint, `eslint.config.js` (§ Lint) | owner 2026-12-17; oxlint has no `no-restricted-syntax`, so it cannot hold R2/R6 |
| Tests | `node:test`, one database per test file (`tests/helpers/db.ts`), rollback per test | the conftest.py pattern |
| HTTP | express 5 + helmet (CSP) | owner (libraries over own code); MCP SDK's auth helpers are express middleware |
| MCP | `@modelcontextprotocol/sdk` 1.32.3 (`McpServer.registerTool` with zod, `requireBearerAuth`, protected-resource metadata router), stateless streamable HTTP; `@modelcontextprotocol/ext-apps` for the card UI | owner; A |
| Validation | zod 4 for every schema (profile, dossier, feedback, bid line, the agent's answer); `z.toJSONSchema` gives the agent its schema | one schema library; replaces `jsonschema` |
| DB | `pg`, raw SQL, the existing `.sql` files; forward-only statements appended to `app.sql` | brief; A and C |
| Times | `Temporal` (built into Node 26) for Europe/Warsaw; DB times stay strings (µs) | C's trap: a JS Date drops µs |
| Other | jose (JWKS), smol-toml, htmlparser2 + entities, lodash, p-limit (worker bounds), commander (CLI), `@anthropic-ai/sdk` | owner |
| Panel | React + shadcn/ui + Tailwind, built by Vite into static files the app serves (`panel/`) | owner names shadcn; req 9, 10 |

**proposal (unapproved):** the panel as a Vite/React/shadcn app instead of the hand-written `panel.html`/`panel.js`.
Alternative: keep the static page with a system font stack. Reason: the owner's library rule and requirement 10.

### 2. Layout

One package at the repo root (`package.json`, `src/*.ts`, `src/platforms/*.ts`, `tests/*.test.ts`); `auth/` stays its
own package and image (**proposal (unapproved)**: its Better Auth lockfile stays apart from the app's). SQL and the
web templates keep their place until the Python is removed, then move with one change of `src/paths.ts` (done:
`src/sql/`, `src/web/`).

### 3. Requirements → design

1. **Password reset** — Better Auth `emailAndPassword.sendResetPassword` writes the mail into `app.mail_outbox`
   (role `auth`: INSERT only). The host drains it with the invite mailer's path: `deploy/mail-outbox.sh` (timer every
   minute) runs `przetargi mail-outbox` in the job container (prints and deletes due rows) and `aws sesv2 send-email`
   on the host, because containers do not reach IMDS (architecture.md § Invites). Token 1 h; the answer is the same
   whether the address exists. Pages `/forgot-password`, `/reset-password`. **proposal (unapproved):** outbox + host
   timer (up to 1 min delay, the link in the DB until sent). Alternative: SES SMTP credentials in `auth` (instant, a
   new long-lived secret).
2. **Google sign-in** — `socialProviders.google` only when `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are set;
   `disableImplicitSignUp` (Google signs in an existing account; account linking trusts Google: changed in building,
   no implicit linking, § As built). Sign-up through
   Google: `/sign-up` checks the invite code, puts it in an HttpOnly cookie (10 min), `requireInvite` reads the body's
   code or that cookie.
3. **Which account** — the panel's header shows the signed-in email; "Połączony Claude" lists the OAuth clients this
   account authorised (auth internal endpoint `/internal/users/<id>/clients`) with the last tool call per client
   (`app.tool_call`); `get_profile` opens with `Konto: <email>` (auth internal `/internal/users/<id>`).
4. **Connect flow** — one panel step list: copy the MCP URL, open Claude's connector settings, sign in and consent,
   then a live status that turns green on this account's first tool call.
5. **Welcome** — `onboarding.md` and the server instructions drop every storage and recording announcement;
   consent to full recording is a checkbox at sign-up, unchecked (brief default); with consent on the agent is
   never told to announce it.
6. **Two ratings** — the feedback line keeps `verdict` (good|bad = "interesuje mnie"; the only key `foldFeedback`
   learns from, so I10, rules, boosts and `next_question` stay) and gains optional `can_bid: tak|nie|nie_wiem`
   ("mogę startować"). A line needs one of them; a new line for a card keeps the other key of the card's previous
   line. Stored lines need no rewrite.
7. **Eligibility** — dossier references gain optional `rodzaj` (zamowienie|podwykonawstwo|wlasny_produkt|pro_bono),
   `protokol_odbioru`, `umowa` (bool). `eligibility.ts` is the one implementation: a reference counts only as
   zamowienie/podwykonawstwo, with a protocol or a contract, a value, and within 3 years (deliveries, services) or 5
   (works) before the offer deadline (its month in Warsaw, `Temporal.PlainYearMonth`; the rozporządzenie counts the
   period back from „upływ terminu składania ofert”, not from the day the card is made). The agent's answer
   gains `warunek_doswiadczenia {jest: tak|nie|niejasne, cytat, min_wartosc_pln|null,
   liczba|null, referencje: [idx]}` (what the condition says and which references match its subject); the server
   decides `spelniasz | brakuje: <what> | niejasne | brak_warunku`. Before an answer: `conditions_status = none` →
   brak_warunku, `pointer_only` → niejasne (I11). Order: brak_warunku, spelniasz, niejasne/awaiting, brakuje; inside a
   tier today's order. The recommendations task carries the dossier's references (numbered, inside `<dane_bzp>`).
   **proposal (unapproved):** the 3/5-year windows (rozporządzenie w sprawie podmiotowych środków dowodowych § 9) and
   amending I14 so the task may carry the references; alternative: the agent calls `get_dossier` itself.
8. **Richer cards** — the served card carries the description (≤ 800 chars), the conditions, wadium, the extracted
   document fields and the eligibility line; the task lists every awaiting `card_id` and asks for one
   `submit_assessment` each.
9. **Clickable cards** — `recommendations` carries `_meta.ui.resourceUri = ui://przetargi/karty` (ext-apps
   `registerAppTool`/`registerAppResource`); its buttons ("interesuje mnie" / "nie", "mogę startować", comment) call
   `record_feedback` through the host. The text content stays the full fallback. *Changed 2026-12-19 (owner: 15 cards and
   a panel link with every reply stood in front of the agent's own answer):* the view belongs to `rating_cards`, which the
   agent calls for at most 5 tenders the person wants to rate, and only that reply gives the panel's address.
10. **Fonts** — panel and auth pages use the system UI stack (shadcn defaults); Fraunces/Plex stay on the landing.
11. **Profile version per user** — a migration renumbers `app.profile` (and `app.dossier`, **proposal**) per user
    and remaps `app.report.profile_version`; new versions are `max + 1` under the user's advisory lock.
12. **Wadium law** — art. 97 and 98 Pzp quoted verbatim in `bids.PZP` and served by `bid_plan` when wadium applies.
13. **bid_plan crash** — the reply payload type is JSON-only (no `Date`); `docs.forTender` gives `fields_at` as ISO.
14. **Slow first recommendations** — comparables for all cards of a set in one query per distinct CPV key, criteria
    and updates in one `= ANY` query each, `isOpen` for the whole set at once, the set's documents in one
    `docs.forTenders` batch (three `= ANY` statements); tests pin the statement count of `cards.make` and of the whole
    `service.recommendations` independent of the number of cards; timed on the dev index (§ As built).
15. **niche_stats** — one constant feeds the input check and the description.

### 4. Stored formats

`cards.SCHEMA` changes (6–8), so `SCHEMA_ID` changes once: every stored assessment counts as none and cards return
to `do_oceny` once (architecture.md: "an answer to another schema counts as none"). The company hash is recomputed
with a stable JSON (sorted keys) and changes once for the same reason. Feedback lines, dossiers and bids stay
readable as stored.

### 5. Lint (owner, 2026-12-17)

`eslint.config.js`, each rule with the fix in its message, each with a planted violation in `tests/lint.test.ts`:
R2 (URL literals), R6 (CPV literals), `pg` only in `db.ts`, the Claude SDK only in `extract.ts`, `child_process` only
in `fetch.ts`/`convert.ts` (R3), no `node:http` (express), no global `fetch` outside `platforms/http.ts` and `auth.ts`
(R7), no clock read outside `cli.ts`/`server.ts` (`now` is a parameter), no hand-written HTML escaping, schema `app`
SQL only in `store.ts`/`telemetry.ts`, no `any`. R3 and R7 stay runtime tests (argv, hops).

## Invariants

I1–I14 of architecture.md hold, with I14 amended by 7. New:
- I15 a feedback line without `verdict` never changes a rule, a boost or the shown set — `profile.foldFeedback`.
- I16 eligibility is decided only in `eligibility.ts`; an own product or pro bono reference never makes
  `spelniasz` — `tests/eligibility.test.ts`.
- I17 a user's profile versions are 1..n without gaps from their first save — `store.saveProfile` under the user
  lock; `tests/store.test.ts`.

## Commit plan (waves of at most two agents)

1. skeleton, lint, ADR → 2. auth accounts (1–4 auth side) ∥ bzp/fetch/ingest → 3. profile/store/telemetry/report ∥
platforms → 4. cards/bids/eligibility (6–8, 11–14) ∥ docs/convert/extract → 5. service/server/MCP Apps (5, 9, 15)
∥ panel (3, 4, 10) → 6. CLI, Dockerfile, compose, deploy scripts → 7. Python removed, docs.

## As built (2026-12-18)

What the implementers changed or settled while building (commits `838b37e..`); `docs/architecture.md` describes the
result.

- **Google sign-in (§ 3.2):** no implicit account linking (`account.accountLinking`: `trustedProviders: []`,
  `requireLocalEmailVerified: true`, commit 9e068fb). Local e-mails are never verified, so linking by e-mail would
  hand a password account to whoever owns the address. Google signs in an account already linked to it; a signed-in
  person links Google from the panel (`POST /api/auth/link-social`); the internal user answer carries
  `google: {enabled, linked}` for the panel.
- **Recording (§ 3.5):** no `app.recording` row (the person never answered) counts as off; the agent is never told to
  ask for consent. The sign-up checkbox writes the yes; `set_recording` stays for the person's later change.
  **Changed 2026-12-18 (owner decision):** using the app is consent; full recording is on by default (no row = on), the
  sign-up checkbox is gone (one sentence under the sign-up buttons links /privacy), and the panel's tab „Prześlij
  rozmowę” holds the switch (off erases the recorded content) and a form for a claude.ai share link with a comment
  (`app.shared_conversation`, read with `przetargi shared`). Neither the welcome, the interview nor `get_profile` talks
  about consent; the agent gets only the mechanics (fill `kontekst`, `session_note` at the end, unless off). Existing
  rows were kept: the old sign-up hook wrote only `true`, so every stored `false` is a person's own no.
  **Reversed the same day for sign-up (owner decision 2026-12-18):** „the user must explicitly tick acceptance of the
  privacy policy and the terms; those are the requirements and the industry standard; there must be links to both.”
  The sentence „Korzystając z aplikacji, zgadzasz się…” under the sign-up buttons (2092b8f) is gone; in its place a
  required, unchecked box „Akceptuję Regulamin i Politykę prywatności” (links to `/regulamin` and `/privacy`, new tab).
  The server refuses a sign-up without it (`/sign-up` for both buttons, the user-create hook for the API and Google's
  callback through a `przetargi_terms` cookie beside the invite's) and records the accepted versions in
  `app.terms_acceptance` (role `auth` through `app.accept_terms`; deleted with the account). The versions are the
  documents' dates in `auth/src/products.json` (one entry per site since ADR 0008), which both services read. The box is not consent to recording: recording
  stays on by default with the panel switch, and its basis in `/privacy` stays legitimate interest with the switch as
  the objection (the privacy page's own „korzystając z aplikacji, zgadzasz się” sentence was reworded to match).
  Accounts created between 2092b8f and this change have no acceptance row. **The terms (`/regulamin`,
  `src/web/regulamin.html`) are a draft written without a lawyer: the owner must review them with one before the
  service opens beyond the invite-only beta.**
- **Stored formats (§ 4):** the card answer's `SCHEMA_ID` changed once, as planned (`warunek_doswiadczenia` replaces
  `references_fit`): stored assessments count as none and their cards return to `do_oceny` once. The extraction
  `SCHEMA_ID` (`extract.ts`) is kept as the Python constant, with the JSON Schema pinned beside it in
  `tests/extract.test.ts`, so no stored extraction is paid again. The company hash changes once (sorted-key JSON,
  `fast-json-stable-stringify`). A document set's `set_sha` is now the sha256 of `JSON.stringify` of the sorted
  (name, sha256) pairs, which differs from Python's `json.dumps` spelling: the same files fetched again get a new
  `set_sha` (a new set directory, and an extraction paid once more). Tenders already fetched are not fetched again
  unless forced (`docs-fetch --force`) or requested after a failure, so this touches only new fetches.
- **Fetch lock:** Node has no flock(2); `fetch.ts` takes the lock through flock(1) on an inherited descriptor, the
  same lock `deploy/sync_raw.sh` takes. flock(1) is util-linux on Linux (in the app image) and `brew install flock` on
  macOS (`setup.sh`).
- **Host without Python:** `sync_raw.sh` uses flock(1), `backup.sh check` computes the age with `date` and `awk`,
  `mail-outbox.sh` builds the SES content with `jq`; the host needs `flock`, `jq`, `age` and the AWS CLI.
- **Python-compatible numbers:** `stats.ts` reproduces Python's round half to even, `Counter.most_common` ties,
  `statistics.median` and inclusive quantiles, so the report and `usage` print the same numbers; stored phrases keep
  Python `re` syntax and are compiled to `u`-flag JS regexes (`profile.pyRegex`).
- **Layout:** SQL in `src/sql/` (`schema.sql` byte-identical, so its fingerprint and the index stay), pages,
  templates and interviews in `src/web/`. The hand-written `panel.html`/`panel.js` were deleted with the Python; the
  panel is the Vite app (`panel/`). `tools/mcp_footprint.py` (the MCP footprint measurement of `docs/mcp-audit.md`)
  was not ported: a port that runs a card day needs more than a hundred lines, and nothing else uses it.
- **Tests:** `npm run check` (typecheck, ESLint with 0 warnings, the panel's build and oxlint, `npm test`). The auth
  service's tests are not in `npm test` (they apply the schema to the auth service's database, so pointed at the dev
  stack they would change it): `npm run test:auth` on the separate test project; the converters' in the
  `convert-test` image (`npm run test:convert`), the S3 sync's with `npm run test:s3`.

- **Stored phrases on RE2 (review B1):** the earlier rejection of `re2` („the profile check already refuses
  catastrophic patterns”) was wrong: the check refuses only a quantified group, and `\w*\w*\w*\w*!` (no group) on a
  3000-character description is polynomial on a backtracking engine and held the shared event loop, so every user's
  calls, for minutes. Licence phrases now run on `re2js` 2.11.0 (pure JS: no native build in the image, no node-gyp
  for Node 26; its lookbehinds are linear too, and `\b` needs them), the rest of the regexes stay JS. The phrase keeps
  Python syntax; what changes against Python, listed in `profile.ts`: lookahead, backreferences and atomic groups are
  refused as „zły regex” when the profile is saved (a stored profile that used them would fail its next save, none in
  the example or the interview), and `\b`/`\B` keep Python's Unicode meaning next to a token that always consumes a word
  or a non-word character, at an alternative's end and before a group, elsewhere (before `.`, a class, an optional
  token) RE2's ASCII one. The quantified-group rule stays as the profile's rule. Cost on the dev index: +0.1 s on a
  40-card set (a loose, boundary-free pattern rules a notice out on RE2's DFA before the exact one runs on its NFA).
- **First recommendations, timed (§ 3.14, review M3):** on the dev index, now 2026-11-25, 40 cards, the read path of
  `recommendations` (`cards.make`, `isOpen`, the documents batch) in a new process: 13 statements, 1.2 s (0.8 s of it
  SQL); warm 0.95 s; Python: 125 statements, 3.0 s first, 1.1 s warm. The whole `service.recommendations` call
  (profile, feedback, answers, the stored set) is 24 statements for 2 cards or 8 (`tests/cards.test.ts`).
- **MCP Apps data (review M1):** the card list's data travels in the result's `_meta["przetargi/karty"]`, which the
  host hands the view, never in `structuredContent`, which a host may give the model and which has no `<dane_bzp>`
  fence. The view is built by Vite with `vite-plugin-singlefile` from `panel/karty/` (as the ext-apps examples build
  theirs), not inlined by finding `App` in the prebuilt bundle with a regex.
- **Panel connect step (review M2):** it polls `GET /panel/api/connection` (one telemetry query, outside the worker, no
  `app.tool_call` row) from 2 s doubling to 30 s, instead of the whole state every 4 s through the worker.

## Rejected

- Line-by-line port with hand-written helpers (HTML escaping, routing, schema checks): owner's library rule.
- Hono instead of express: the MCP SDK's auth middleware is express.
- ajv beside zod: two schema libraries.
- Python-compatible JSON hashes (`pyDumps`): the schema changes anyway (§ 4).
- A `bid` verdict value: it would break I10 and `next_question` (designer C).

## Backlog (out of scope, brief)

Subcontracting offers to bidders after bid opening; sending a new invite; invites through the mail outbox.

## Open risks

- Google sign-up with the invite cookie depends on Better Auth 1.7.30 passing the callback's headers to the hook.
- claude.ai's support for MCP Apps is unverified until a live test; the text fallback carries everything.
- The wadium law text must come from ISAP verbatim.
- The 23 s of the live test are not reproduced on the dev index (1.2 s for the read path in a new process; 5.2 s on
  the very first run after the database started, its cache cold): the rest is unmeasured (the host's VPS disk, the
  reply's size, the client).
- `file-type` for `convert.ts`'s magic bytes and `p-retry` for `fetch.ts`'s backoff were not adopted (review): the
  sniffing also pins 7-Zip's handler per RAR version and tells an office ZIP from an archive, and the backoff keeps a
  numeric Retry-After as its floor with the jitter the tests drive through `io`; both would need wrappers around the
  libraries.
