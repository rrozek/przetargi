---
name: konfiguracja
description: Onboarding interview that writes the person's profile.toml (what tenders they want, what never) and gets the BZP data. Use when profile.toml is missing or invalid, when the user says „skonfiguruj”, „zacznijmy”, „pierwsze uruchomienie”, or wants to change what the tool looks for.
---

# Konfiguracja: wywiad → profile.toml → dane → pierwszy przebieg

Talk Polish, one question per message, plain words (the person may not know what CPV is). The person's answers go into
`[company]` **verbatim**: the scoring LLM reads them as the person's own words; your translation into CPV codes and
keywords goes into the other sections. `profile.example.toml` is the template: every key, commented.

## 0. Tryb

Run `uv run przetargi check`.

- No `profile.toml` → new profile, step 1.
- `profile.toml` exists but `check` fails → show the error in plain words and fix exactly those keys with the person
  (edit mode below), then `check` again.
- `profile.toml` exists → show the `check` summary and ask: change one thing (go straight to that part of step 1 or 2)
  or start over. Either way, before any write: `mkdir -p private && cp profile.toml private/profile.$(date +%Y%m%dT%H%M%S).toml`.
  The backup is the person's only copy of earlier answers; `private/` is gitignored.

## 1. Wywiad

Ask these in order; follow up until the answer is concrete. Done when every row has an answer or an explicit
„nie wiem” (then the example's value, said aloud).

| ask | goes to |
|---|---|
| Kim jesteś zawodowo i jak pracujesz: sama/sam czy z zespołem, jaka forma działalności, jakich narzędzi używasz (np. AI)? Ile trwa u Ciebie typowe zlecenie? | `[company] executor` (the LLM estimates hours from this) |
| Co umiesz robić dobrze? Oceń każdą rzecz 0–10. | `[company] competences` |
| Jakie zlecenia byłyby ciekawe, a jakie nudne, nawet jeśli dobrze płatne? | `[company] interests` |
| Czego na pewno nie chcesz (branże, rodzaje prac, np. roboty budowlane, dostawy sprzętu, szkolenia)? Co tylko „raczej nie”? | hard no → `[exclude]`; soft no → `[rank]` penalties |
| Czy masz uprawnienia zawodowe lub koncesje? | keep or drop `[exclude.phrases]` entries |
| Jakie zlecenia już zrealizowałaś/eś: dla kogo, co dokładnie (wykonanie, wdrożenie, utrzymanie)? Bez kwot. | `[company] references` (one string each, no contract values) |
| Do jakiej wartości netto jednego kontraktu chcesz startować? | `[limits] max_contract_pln` |
| Ile godzin w miesiącu możesz na to poświęcić? Jaka jest Twoja stawka godzinowa? | `hours_per_month`, `rate_pln_h` |
| Ile kart chcesz dostawać z „pewnej” branży, a ile z nowych, do spróbowania? | `[pools.*] share` (sum 1.0) |

## 2. Tłumaczenie na pule

- `core` = what the person does best, `explore` = new areas. Each pool: CPV prefixes (2–4 digits; shorter = wider)
  and title keywords. Keywords are lower-case **word beginnings**, one per word, cut before Polish endings
  („stolar” hits „stolarka”, „stolarskich”; „druk 3d” hits „druku 3D”). They match the title only.
- Keep `main_cpv_only = true` unless the person's work usually hides in side CPVs.
- Hard no's: `[exclude] order_types` (`Works`, `Delivery`, `Services`), `main_cpv` prefixes, `[exclude.phrases]`
  (regex). Soft no's: `[rank] penalty_cpv`, `penalty_order_types`, `penalty_title_keywords` (card stays, ranked lower).
- Show the proposal as a table (pool, CPV with its Polish name, keywords, exclusions) and get a yes before writing.

Write `profile.toml` from `profile.example.toml`: same keys and comments, the person's values. Run
`uv run przetargi check`; done when it prints „profil OK”.

## 3. Dane

Check `ls data/raw/bzp/ContractNotice | wc -l` (number of days in the store).

- **No store**: two ways, the person picks.
  - Copy `data/raw/bzp` from someone who has it (5–10 GB) into the same path. Fastest.
  - Fetch: `mkdir -p data && nohup uv run przetargi fetch --since <today minus 2 years> > data/fetch.log 2>&1 &`.
    `nohup` keeps it running after this session ends; it takes hours (1.5 s per request, newest day first); progress:
    `tail -3 data/fetch.log`. Two years is what the report's price history uses; `--since` is remembered, so later
    runs do not reach further back (a copied store: later runs keep to its oldest day).
- Recent days arrive first, so step 4 works after a few minutes of fetching.

## 4. Strojenie na prawdziwych tytułach

`uv run python tools/preview_pools.py --days 90` prints per pool: how many notices it catches, hits per CPV and
keyword, sample titles. Show the person the samples and ask which they would want and which not; adjust keywords
and CPVs; write, `check`, preview again. Done when the person says the samples look right and every keyword with 0
hits is either fixed or kept on purpose.

## 5. Pierwszy przebieg

When the fetch has finished (or the store was copied): `docker compose up -d db`, then
`uv run --env-file .env przetargi run --offline`. The first `ingest` reads
every page (about 40 minutes for the full 2021– store, once); the cards call `claude -p` up to `max_llm_calls` times on the person's subscription. Summarise
`out/<run_id>/cards.md`: the top cards, decision, and why. Ask which cards are on target; record verdicts as in
`tools/pull_feedback.md`, or publish the phone review page (CLAUDE.md, „Przebieg”).

Close with the daily commands: „zrób przebieg” (or `uv run --env-file .env przetargi run`), „wczytaj oceny”, „zmień profil”.
