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

Prerequisites: `uv` (https://docs.astral.sh/uv/) and this `claude` CLI logged in; the tool calls `claude -p` for
card scoring (no tools, see `src/przetargi/llm.py`).

## Daily branches

- **Przebieg** („zrób przebieg”, „pokaż nowe przetargi”): `uv run przetargi run`; the last line printed is
  `out/<run_id>/`. Summarise `cards.md` (top cards, decision, why) and `changes.md`. A run without `--offline` fetches
  new days first (minutes). When the artifacts connector is available, build the phone page with
  `uv run python tools/review_page.py out/<run_id>` and publish `out/<run_id>/review.html` as a private artifact; without it,
  the user rates cards in chat and you write the lines yourself (format in `tools/pull_feedback.md`).
- **Oceny** („wczytaj oceny”): follow `tools/pull_feedback.md`.
- **Profile change** („nie pokazuj mi X”, „chcę więcej Y”): one-off card verdicts go to `data/feedback.jsonl`;
  lasting changes go to `profile.toml` through the `konfiguracja` skill's edit mode (backup first, then `check`).

## Where things are

`README.md` (for people: why, what, how), `setup.sh` (installs uv, Claude Code, deps), `profile.example.toml` (every key, commented; tests read it),
`docs/architecture.md` (the contract: invariants, rules, card and feedback formats), `private/` and `profile.toml` are the
owner's and never leave this machine (`tools/hooks/pre-commit` and `tools/export.sh` refuse them; a blocked commit
means removing the private word, never bypassing the hook).

Tests: `uv run pytest`. They read `profile.example.toml`, so they pass on a fresh clone.
