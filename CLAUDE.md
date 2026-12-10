# przetargi — instructions for Claude

A local tool that reads Polish public tenders (BZP) and makes two things for one person: a niche report and up to 40
decision cards for open tenders matching that person's `profile.toml`. Talk to the user in Polish; most users are not
programmers, so name commands they can paste and explain results in plain words. Code and comments stay in English.

## First contact: which branch

Run `uv run przetargi check` first.

- **No `profile.toml`, or `check` fails** → run the `konfiguracja` skill (the onboarding interview). It also covers
  getting the data.
- **`check` passes, no `data/raw/bzp`** → the data step of the `konfiguracja` skill (§ Dane).
- **Both present** → the user wants a run, a look at cards, or to change the profile; the branches below.

Prerequisites: Docker with `docker compose up -d db` running (the index; settings in `.env`, from `.env.example`),
`uv` (https://docs.astral.sh/uv/) and this `claude` CLI logged in (for the interview). The tool calls no LLM: cards are
judged by the user's own agent through the hosted MCP server of ADR 0001 (`przetargi serve`).

## Daily branches

- **Przebieg** („zrób przebieg”, „pokaż nowe przetargi”): `uv run --env-file .env przetargi fetch`, then `ingest`, then
  `report`; the last line printed is the report's path in `out/<run_id>/`. Summarise `report.md`. No command writes cards
  any more (`run` and `cards` were removed with `claude -p`): cards come from the MCP server's `recommendations`
  (`przetargi serve`, the hosted service of ADR 0001), judged by the person's own agent and shown in its panel (`/panel`).
- **Oceny** („wczytaj oceny”): there is no import any more. In the hosted service the person rates cards in the panel
  (`/panel`) or through their agent (`record_feedback`); locally, write the lines into `data/feedback.jsonl` yourself
  (format in `docs/architecture.md`).
- **Profile change** („nie pokazuj mi X”, „chcę więcej Y”): one-off card verdicts go to `data/feedback.jsonl`;
  lasting changes go to `profile.toml` through the `konfiguracja` skill's edit mode (backup first, then `check`).

## Where things are

`README.md` (for people: why, what, how), `setup.sh` (installs uv, Claude Code, deps), `profile.example.toml` (every key, commented; tests read it),
`docs/architecture.md` (the contract: invariants, rules, card and feedback formats), `private/` and `profile.toml` are the
owner's and never leave this machine (`tools/hooks/pre-commit`, `tools/hooks/pre-push` and `tools/export.sh` refuse
them, and both hooks run gitleaks; a blocked commit or push means removing the private word, never bypassing the hook).

Tests: `uv run pytest`, on the compose Postgres (`cp .env.example .env`, `docker compose up -d db`). They read
`profile.example.toml`, never the person's profile. The S3 sync test is deselected by default; run it before a push
that touches `deploy/sync_raw.sh`: `uv run --env-file .env pytest -m s3` (needs `PRZETARGI_TEST_S3` and AWS credentials).
