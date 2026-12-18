# ADR 0006: the profile edited in the panel, the region of operation, the market report as data

Status: built 2026-12-18 on `main` under the owner's decisions of 2026-12-18, relayed by the orchestrator (cited
"owner" below) after picking direction A for both tabs on the design canvas („Rynek A. Odpowiedzi na pytania”,
„Twoja firma A. Arkusz firmy”). Everything the owner's words do not decide is marked **proposal (unapproved)** with
its alternative; § 9 lists what needs an answer. Legal and consent controls are untouched (CLAUDE.md).

## 1. Context

The panel (react-router inbox, `/panel/tenders|profile|market|connect|share`) showed the profile read-only and the
market report as markdown. Owner, 2026-12-18:

1. "Profile editable directly in the panel (Twoja firma A: summary sheet, cards with the source of each value, „Popraw
   w rozmowie z Claude”, rules from ratings with undo). AND Claude must be able to fetch the profile over MCP to update
   its memory: panel edits are visible to the agent (get_profile returns the current profile; mark changes made in the
   panel since the agent's last read, like the panel feedback's `z_panelu`, and instruct the agent to acknowledge and
   use them). Versioning as the profile already does (versions, who changed: agent/panel)."
2. "Region of operation (where the company works: provinces/powiaty/radius from a base, or „cała Polska”) added to the
   profile: optional, used in matching/ranking (key for construction, services on site; little for IT), editable in the
   panel, and the onboarding interview asks about it at a sensible moment (… follow the progressive-profile pattern: ask
   when the first list shows tenders far away or for on-site trades). Existing profiles without it behave as today."
3. "Market report as data, not prose: store all available data (keep everything we compute and the raw inputs we have
   — the owner wants the widest knowledge about clients and markets), and produce a machine-readable report: a zod
   schema (versioned) for the report JSON with the numbers per question of Rynek A (niche volume per month, typical
   value, price vs estimate, bidders count, top buyers with their open tenders, competitors/winners, trend), each with
   source, time window, n, and estimate flags. Store it (app schema, per user and profile version), serve it to the
   panel (charts, accessible) and over MCP (niche_stats / a report tool returns the JSON + a short text); markdown
   becomes a rendering of the JSON, not the source."

## 2. Profile versions name their author (owner 1)

`app.profile` gets a column `author text` (forward-only `ALTER TABLE … ADD COLUMN IF NOT EXISTS`): `panel` for a save
from the panel, else the agent's OAuth client id (`Call.client`, the `azp` telemetry already records). Rows written
before have `NULL`, read as "agent" (only `update_profile` could write them). `UserStore.saveProfile(doc, author)`;
the 20-version window (`PROFILE_VERSIONS`) is unchanged. Architecture decision 6 ("code never edits a profile; only
the user's `update_profile` writes") becomes: only the person writes a profile, through their agent (`update_profile`)
or the panel; code still never edits one.

## 3. Editing in the panel (owner 1)

`POST /panel/api/profile` (`panel-api.ProfilePatch`, JSON ≤ 16 KB) → `service.panelProfile`: the server reads the
latest version, applies the patch, runs `profile.validate` (one schema for both writers, so the panel cannot store
what `update_profile` would refuse) and saves a new version with author `panel`; the answer names the version.

- *Proposal:* what the panel edits: `limits` (all five), `region`, the four `company` texts, each pool's `cpv`,
  `keywords` and `share`, and `exclude.order_types`. Licence phrases (regular expressions), `rank.*`,
  `main_cpv_only` and `exclude.main_cpv` stay in the conversation („Popraw w rozmowie z Claude” copies a ready
  sentence, as the design). *Alternative:* every key, as a raw JSON editor (error-prone for regexes).
- *Proposal:* `base_version` is required; when the latest version is another one (the agent saved meanwhile) the save
  is refused (409, „Profil zmienił się w międzyczasie: odśwież panel”). *Alternative:* last writer wins.
- *Proposal:* a panel save of a key a `domyslne` question lists (`profile.QUESTIONS[].klucze`) drops that question's
  id from `domyslne`: the person answered it. *Alternative:* keep it; the agent would ask again.
- A `company` change invalidates the agent's assessments (`companySha`, ADR 0004 § 4); the form says so before saving.

## 4. The agent sees the panel's changes (owner 1)

`get_profile` returns the current profile (as today) and, when the panel saved versions after this account's agent last
read `get_profile` successfully (`app.tool_call`, any client but `panel`, the rule of `panelFeedbackSince`),
`z_panelu_profil` inside the fence: per such version its number, time and every changed key with the value before and
after (the person's text, hence fenced), and a note telling the agent to acknowledge them in plain words („W panelu
zmieniłeś…”), to update what it remembers of the profile, and not to save them again. `recommendations` adds one line
asking the agent to call `get_profile` when such versions exist (it does not carry the profile). The server
instructions and the interview say the same.

## 5. The source of each value (owner 1, „cards with the source of each value”)

`GET /panel/api/state`'s `profile` gains `author` (of the latest version), `sources` and `rules`:

- `sources`: per edited key path (`limits.max_contract_pln`, `region`, `company.executor`, …) one of `domyslne` (the
  key belongs to a question still open in `domyslne`), `panel` or `agent`: the author of the newest stored version
  that changed it (the oldest stored version counts as its author's). *Proposal:* computed from the stored versions
  (at most 20), not stored per key. *Alternative:* a per-key provenance map in the profile document.
- `rules`: the exclusions from ratings (`profile.foldFeedback`), each with its card id, the person's reason, the
  card's title when it is on one of the last two lists, and how many notices of the latest set it hid.
- „Cofnij regułę” → `POST /panel/api/rule` (`{card_id, kind, value}`) → `service.panelUndoRule`: a new feedback line
  for that card without that value, through `recordFeedback` (works also for a card no longer served: its previous
  line is the basis, ADR 0004 § 3.6). The design limited undo to the last lists; this does not need that limit.
  *Proposal:* no „Przywróć” after a reload: restoring needs the card on a list (a chip must come from the card); right
  after the undo the panel offers „Przywróć”, which re-sends the previous line and fails with the service's message
  when the card is gone.

## 6. Region of operation (owner 2)

Profile key `region` (optional): `{"provinces": ["PL22", "PL04"], "outside": "lower" | "hide"}`. Absent, or
`provinces` empty, is „cała Polska”: screening and rank are exactly as before (owner: "existing profiles without it
behave as today").

- *Proposal:* provinces only. The index holds the buyer's province (`notice.province`, BK's province) and nothing
  finer, so powiaty and a radius from a base cannot be matched without geocoding the buyer's address (not stored).
  *Alternative (later):* store the buyer's city from the notice, geocode it once per buyer, then add `powiaty` and
  `base` + `radius_km`.
- *Proposal:* `outside = "lower"` (default) is a −1 rank score like the `[rank]` penalties: a notice from elsewhere
  stays, after the others, and its card warns „poza Twoim regionem (<województwo>)”. `"hide"` drops it, counted under
  „poza regionem” in „Co odpadło” (screen order: after „poza profilem”, before the licence phrases). A notice without a
  province is never affected. *Alternative:* a hard filter only.
- *Proposal:* the interview asks at the progressive-profile moment: question `region` in `profile.QUESTIONS`, due
  after the first rating once the latest served list holds works (`order_type` Works: on-site by nature) or spans
  `REGION_SPREAD` (3) provinces (tenders far away), else after six ratings, and at once when a feedback reason says a
  tender is too far (`when`: daleko, dojazd, odległ, inne województwo). Trades are told apart by the list, not by a
  list of CPV codes in code (R6: CPV codes live only in profiles). The starter profile lists it in `domyslne`; a stored
  profile is never edited by code, so existing profiles are not asked (owner: behave as today). *Alternative:* add
  `region` to every stored profile's `domyslne` once.

## 7. The market report as data (owner 3)

`src/market.ts` holds the versioned zod schema `MARKET` (`schema: 1`) and the questions of Rynek A; `report.ts`
computes them in the same streamed pass per `CHUNK` profiles that builds the tables, plus one streamed pass over the
contract notices of the last 24 months (screened with the profile, as the result lots are). Every number is a `Fact`:
`{value, unit, src, window: {from, to}, n, estimate}`; below `MIN_N` (5) the value is `null` and `src` says „za mało
danych”. `estimate: true` marks numbers computed under an assumption (the winning price divided by VAT 23 %).

Per segment — `all`, `scale` (≤ `max_contract_pln`, only with a limit), `region` (the region's provinces, only with
one) — the questions:

| question (Rynek A) | numbers | source, window |
|---|---|---|
| 1. Czy jest dość pracy? | contract notices per month (12), per week, median and quartiles of the netto estimate (sum of parts) | BZP contract notices in the profile, last 12 full months |
| 2. Czy rynek rośnie? | notices per quarter, this year vs the year before, change in % | the same, 24 full months |
| 3. Jaką cenę dać? | winning ÷ 1,23 ÷ estimate: median, quartiles, six buckets (<60 % … >100 %); median price weight | result lots (award, ratio within 0,3–3), 12 months; `estimate: true` |
| 4. Ilu masz konkurentów? | offers 1, 2, 3, 4, 5, 6+ as shares, median, share with one offer, cancelled share and its no-offer part | result lots, 12 months |
| 5. Kto kupuje? | top 5 buyers by notices: count, median estimate, median offers, their open notices (bzp numbers, card ids, titles) | notices and result lots, 12 months; open = deadline after the report's time |
| 6. Kto wygrywa? | top 5 winners: wins, share; the top 5's share | result lots (award), 12 months |

plus `open` (open notices in the profile now), a headline, a computed one-sentence `answer` and „Co z tego” (`so_what`) per question
(*proposal:* rules like the markdown's „Wnioski”, never written by hand), and `tabele`: every number the markdown
report printed (coverage, the per pool × order type segments, their criteria and CPV × province / CPV × buyer niches,
the CPV discovery) as JSON (`tables`, typed `report.Tables`). `report.toMarkdown(doc.tables)` renders the markdown from
them alone; `report.render` keeps its signature (the markdown per user), now through the JSON (`report.build`).

Storage (owner: "store all available data … per user and profile version"): `app.market_report(user_id, id, at,
profile_version, schema, doc jsonb, inputs jsonb)`, append-only, one row per user per nightly run. `inputs` = the raw
inputs' keys: every contract notice and result lot (bzp number, part) the report counted, per segment. *Proposal:* no
retention limit (owner: widest knowledge); deleted with the account (`UserStore.delete`: every `app` table with
`user_id`). *Alternative:* keep 400 days. `app.report` (the markdown) stays, rendered from the same doc, so the
panel's older build and `przetargi transcript` keep working.

- *Proposal:* the windows are full calendar months before the report's month (the design: on 18 Dec, „gru 2025 – lis
  2026”). The markdown tables keep their window (everything in the index).
- *Proposal:* only BZP. Baza Konkurencyjności has no results (ADR 0005), so it adds no prices, offers or winners; its
  open notices are not in „otwarte”. *Alternative:* count BK's open notices in question 5 and `otwarte`.

Served:

- MCP: new read-only tool `market_report(segment?)` → the latest doc's questions for one segment (default `all`, the
  others listed) with a short text naming the profile version and time, the segment inside `<dane_bzp>` (buyer and
winner names, titles are BZP text); *proposal:* `tables` and `inputs` are not
  sent (a reply stays under `MAX_REPLY`); `niche_stats` is unchanged. *Alternative:* extend `niche_stats` with the
  profile's report.
- Panel: `PanelState.market` = the latest doc without `inputs` and `tables` (the markdown rendering of `tables` is
  `PanelState.report`, as before); the Rynek tab renders it (§ 8).

## 8. The panel tabs (direction A)

„Twoja firma” (`/panel/profile`): version line (number, who and when), „W skrócie” (sentences built from the profile,
in the person's words where the profile has them), the cards Co robisz, Nowe obszary, Wielkość zleceń, Gdzie
pracujesz, Twój zespół i czas, Uprawnienia, których nie masz, Twoje referencje, Czego nie chcesz, Czego nauczyliśmy się
z Twoich ocen, „Claude zapyta jeszcze o …”. Each card shows its source badge (`od Ciebie` = agent or panel,
`zmienione w panelu`, `domyślne`, `z Twoich ocen`), an „Edytuj” form for the keys of § 3 and „Popraw w rozmowie z
Claude” (copies a ready sentence).

„Rynek” (`/panel/market`): the six question cards of Rynek A, the segment switch (all / Twój limit / Twój region,
only those the doc has), bar charts as buttons with an `aria-label` per bar and an `aria-live` readout (keyboard and
screen reader reach every number), a table of buyers with links to their open tenders on the list, „Skąd te liczby”,
and the full tables (the markdown rendered from the doc) in a collapsed section.

## 9. Open for the owner

1. § 3: the keys the panel edits; refusing a save when the agent saved meanwhile; dropping an answered question.
2. § 5: sources computed from the stored versions; undo without the last-lists limit; no „Przywróć” after a reload.
3. § 6: provinces only (powiaty and a radius need geocoding); `lower` as the default; what makes the question due
   (works or 3 provinces on the list: after one rating, else six); existing profiles not asked.
4. § 7: no retention limit on `app.market_report`; BZP only; windows of full calendar months; „Co z tego” computed by
   rules; a new tool `market_report` rather than a wider `niche_stats`.
