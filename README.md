# przetargi

Finds the Polish public tenders worth bidding on for a small contractor. It reads every notice in BZP (Biuletyn Zamówień
Publicznych), learns from years of results who wins what at which price, and hands you a short list of open tenders that
fit **your** profile, each with sourced numbers and a reason to bid or not.

> **Po polsku, w skrócie.** Narzędzie codziennie czyta ogłoszenia z BZP i robi z nich raport nisz (kto wygrywa, ile jest
> ofert, czy wygrywa najtańszy) oraz do 40 kart otwartych przetargów dopasowanych do Twojego profilu. Profil ustawiasz
> w rozmowie z Claude: `./setup.sh`, potem `claude` w katalogu repo i „zacznijmy”. Niczego nie wysyła; ofertę zawsze
> składasz sam.

## Why

Every public contract in Poland below EU thresholds is announced in BZP: thousands of notices a month, many of them small
service jobs a one-person company or a small team could win. Most small contractors never bid, because the work before
the bid is the expensive part:

- finding the few relevant notices among thousands (CPV codes are coarse, titles are bureaucratic);
- judging whether a tender is realistic: licences required, experience conditions, deadline, scope;
- guessing a price, without knowing how many offers such tenders get or what the winners charged.

BZP also publishes the results: number of offers, winning price, the buyer's estimate, criteria weights. That history
answers most of these questions, but nobody reads it by hand. This tool does, and turns it into a daily short list.

## What it makes

`przetargi report` writes the report to `out/<run_id>/`. Cards are computed from your profile and judged by your own
agent, which hands its assessment back (`docs/adr/0001-hosted-service.md`); the MCP server that serves them is being
built, and until it lands no command writes cards.

| file | what is in it |
|---|---|
| `cards.md`, `cards.json` | up to 40 open tenders matching your profile. Each card: decision `go`, `rozwaz` (consider) or `do_oceny` (to judge), fit and interest 0–10, scope, hour estimate, expected number of offers, price band from similar past tenders, criteria and how to score on the non-price ones, risks, and every reason. Every number names its source; estimates are labelled. |
| `report.md`, `niches.csv` | niche report: CPV × buyer and CPV × region, number of offers, how often the cheapest offer wins, winning price vs. estimate, criteria weights. Opens with conclusions computed from the data. |
| `changes.md` | what changed since the last run: new cards, cards gone (and why), rules learnt from your ratings |

You rate cards („trafne” / „nietrafne”, with optional chips: exclude or boost this CPV, buyer or keyword). The next run
hides what you rejected, ranks up what you boosted, and passes your reasons to the agent that judges the cards.

The tool never sends anything and never logs in anywhere: it only reads the public BZP API.
You prepare and submit every offer yourself.

## How it works

```
BZP API ──fetch──▶ data/raw/bzp (verbatim pages, newest day first, resumable)
                        │ ingest (parses every notice: CPV, estimates, criteria, results, deadline changes)
                        ▼
                  Postgres schema bzp (compose `db`, rebuildable)
                   │                    │
                report              cards: open tenders → screen (exclusions, licences, value cap, deadline)
          (history stats)                → rank by pools, penalties, your ratings → top N
                                         → your agent's stored judgement per card (fit, interest, hours, risks)
                                         → deterministic decision + numbers from the history, each with its source
```

- **Profile** (`profile.toml`, yours, not in git): two pools, `core` (what you do best) and `explore` (new areas), each
  with CPV prefixes and title keywords; exclusions; ranking penalties; limits (contract value, hours per month, rate);
  and your own words about who you are, what you can do, what interests you, and your references. The agent reads those
  words; the numbers never come from the agent.
- **Judgement**: the tool calls no LLM. Your own agent reads a card's brief and returns fit, interest, hours and risks
  in a fixed schema; the card labels those values with the agent's name and date.
- **Design and rules**: `docs/architecture.md` (invariants, architecture tests, card and feedback formats);
  BZP API facts: `docs/data-sources.md`.

## Setup

Needs macOS or Linux, `git`, `curl`, `python3`, Docker (the index is a Postgres in `compose.yaml`), and a Claude
subscription for Claude Code.

```
git clone <this repo> && cd przetargi
./setup.sh          # installs uv and Claude Code if missing, Python deps, starts the database, runs the tests
claude              # log in once, then type: zacznijmy
```

`zacznijmy` („let's start”, or `/konfiguracja`) starts the onboarding interview. Claude asks, one question at a time,
who you are and how you work, what you can do (rated 0–10), what is interesting and what is boring, what you never want,
your references and limits. It turns the answers into CPV codes and keywords, shows you the proposal, writes
`profile.toml`, and checks the keywords against real tender titles (`tools/preview_pools.py`) until the samples look
right.

**Data.** The first fetch downloads BZP history: about two years is what the price statistics need, which takes a few
hours and a few GB (`uv run przetargi fetch --since <date>`; the interview starts it in the background). If someone
already has the data, copying their `data/raw/bzp` is faster.

## Daily work

In a `claude` session in the repo, say:

- **„zrób przebieg”**: fetches new days and rebuilds the index and the report. Cards come from the MCP server
  (`przetargi serve`): your Claude asks for them (`recommendations`) and the panel (`/panel`) shows them.
- **Ratings**: in the hosted service you rate cards in the panel (`/panel`) or by telling your Claude; locally, one line
  per rating in `data/feedback.jsonl` (format in `docs/architecture.md`).
- **„zmień profil”**: changes the profile through the interview's edit mode (it backs up the old one to `private/`).

Without Claude, the CLI does the same:

```
uv run przetargi check              # is profile.toml valid? prints the pools and limits
uv run --env-file .env przetargi fetch              # new days into data/raw/bzp
uv run --env-file .env przetargi ingest             # parse them into the index
uv run --env-file .env przetargi report             # niche report; prints its out/<run_id>/ path
uv run pytest                                       # tests (need `docker compose up -d db`)
uv run --env-file .env pytest -m s3                 # the S3 sync test (deploy/sync_raw.sh), deselected by default
```

Options: `fetch [--since 2024-12-01]` (the date is remembered for later runs), `ingest [--rebuild]`. `deploy/` has the
compose deploy with a daily timer; see `deploy/README.md`.

## Tuning

`profile.example.toml` documents every key. The code never edits `profile.toml`; you do, or Claude does with you.

- `[limits]`: max net value per contract, hourly rate, hours per month, days left to the deadline, number of cards.
- `[pools.core]`, `[pools.explore]`: CPV prefixes and title keywords (lower-case word beginnings: „stolar” matches
  „stolarka”, „stolarskich”). `share` is each pool's share of the cards.
- `[rank]`: penalties: the card stays but ranks lower (e.g. trainings, deliveries, „licencj”, „zakup”).
- `[exclude]`, `[exclude.phrases]`: never shown, counted by reason in the „Co odpadło” section of `cards.md`.
- `[company]`: `executor` (who works and how; the agent estimates hours for exactly this), `competences`, `interests`,
  `references`, in your own words.

A change to pools or keywords needs no new `ingest` (every notice is parsed); check keywords with
`uv run python tools/preview_pools.py --days 90` (seconds).

## Sharing your setup

`profile.toml`, `private/`, `data/` and `out/` are gitignored. Put words that must never be committed (your clients'
names, your name) in `private/denylist.txt`, one per line: the hooks that `setup.sh` enables then block any commit
(`tools/hooks/pre-commit`) or push (`tools/hooks/pre-push`, every pushed commit and message) containing them or a
secret found by gitleaks, and `tools/export.sh DEST` refuses to make a one-commit copy of the repo that contains them.

## Limits

- BZP only: TED (above EU thresholds) and Baza Konkurencyjności (grant-funded purchases) are not fetched.
- Participation conditions often live only in the tender documents (SWZ) on the buyer's platform, which is not fetched;
  the card then says „warunki tylko w SWZ”, not „no conditions”.
- Open notices rarely state the buyer's estimate, so price bands mostly come from the spread of past winning prices and
  are wide; every card shows n and the source of each number.
- Deadline changes published as update notices are used (the latest published wins). Not seen: 2021 updates (a
  free-text template), and 12 tenders where the contract notice's data is later than every update show closed.

## Layout

`src/przetargi/`: `fetch` (BZP API), `bzp` (parsing), `db` (Postgres; `schema.sql`), `profile`, `report`, `cards`, `cli`.
`src/przetargi/web/`: the landing page, the panel and `/privacy` of the hosted service. `tools/`: keyword preview,
export, privacy scan. `referencje/`: how to get references that public
buyers accept. `CLAUDE.md` and `.claude/skills/konfiguracja/`: instructions for Claude and the interview.

## License

MIT, see `LICENSE`.
