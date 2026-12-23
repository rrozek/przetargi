# przetargi

Finds the Polish public tenders worth bidding on for a small contractor. It reads every notice in BZP (Biuletyn Zamówień
Publicznych), learns from years of results who wins what at which price, and hands you a short list of open tenders that
fit **your** profile, each with sourced numbers and a reason to bid or not.

It runs as a hosted service in a closed, invite-only beta. You use it from your own AI assistant (Claude or ChatGPT)
through an MCP connector, and in a web panel.

> **Po polsku, w skrócie.** Serwis codziennie czyta ogłoszenia z BZP i robi z nich do 40 kart otwartych przetargów
> dopasowanych do Twojego profilu oraz raport nisz (kto wygrywa, ile jest ofert, czy wygrywa najtańszy). Profil
> ustawiasz w rozmowie ze swoim asystentem AI (Claude albo ChatGPT), a każdą kartę ocenia Twój asystent. Zamknięta beta: potrzebny kod zaproszenia.
> Niczego za Ciebie nie wysyła; ofertę zawsze składasz sam.

## Why

Every public contract in Poland below EU thresholds is announced in BZP: thousands of notices a month, many of them small
service jobs a one-person company or a small team could win. Most small contractors never bid, because the work before
the bid is the expensive part:

- finding the few relevant notices among thousands (CPV codes are coarse, titles are bureaucratic);
- judging whether a tender is realistic: licences required, experience conditions, deadline, scope;
- guessing a price, without knowing how many offers such tenders get or what the winners charged.

BZP also publishes the results: number of offers, winning price, the buyer's estimate, criteria weights. That history
answers most of these questions, but nobody reads it by hand. This tool does, and turns it into a daily short list.

## What you get

- **Decision cards**: up to 40 open tenders matching your profile. Each card: decision `go`, `rozwaz` (consider) or
  `do_oceny` (to judge), fit and interest 0–10, scope, hour estimate, expected number of offers, price band from similar
  past tenders, criteria and how to score on the non-price ones, risks, and every reason. Each card also says whether
  your references (from your company dossier) meet its experience condition: `spelniasz`, `brakuje: …`, `niejasne`
  or `brak_warunku`; cards without such a condition, then those you meet, come first. Every number names its source;
  estimates are labelled.
- **Your agent's judgement**: the service calls an LLM only to pull quoted fields out of tender documents (see
  Limits); judging a card is your agent's. Your own assistant reads each card's brief and returns fit,
  interest, hours, risks and what the experience condition asks in a fixed schema; the card labels those values with
  the agent's name and date. Money never comes from the agent.
- **Niche report** (in the panel): CPV × buyer and CPV × region, number of offers, how often the
  cheapest offer wins, winning price vs. estimate, criteria weights. Opens with conclusions computed from the data.
- **Learning from ratings**: you rate cards in the chat (buttons on the card list where the assistant shows it), in the panel or
  by telling the assistant: „interesuje mnie” / „nie interesuje”, with optional chips (exclude or boost this CPV, buyer or
  keyword), and separately „mogę startować” (whether you can bid). The next set hides what you rejected, ranks up what
  you boosted, and passes your reasons to the agent that judges the cards; „mogę startować” is only shown back.

The service only reads the public BZP API. It never logs in anywhere or sends anything on your behalf: you prepare and
submit every offer yourself. What it stores about you, for how long, and how to delete your account: the `/privacy`
page of the service.

## Grants

A second site runs from the same code for small and medium companies looking for grants („dotacje”, ADR 0007 and 0008: its own address, the same accounts; the operator
starts it with `--profile grants`, `deploy/README.md`). It knows the open and planned calls of the Fundusze Europejskie portal, NCBR, BGK and the small grants of EU projects,
and BGK's EU loans and guarantees (always named as such), refreshed daily. Tell your assistant: „chcę kupić maszynę za 400 tys., jest na to dotacja?”. It finds the calls your company may apply to, says what it left out
and why, reads the regulation and the form, and prepares the application question by question with you: what is missing, what to attach, what to do next.
It never submits anything, and never promises money: every condition is quoted with its link and day.

- Connect: the same steps as below with `https://<grants-site>/mcp`, or `claude mcp add --transport http dotacje https://<grants-site>/mcp`; an account of one site enters the other with an invite code for it.
- Tools: `grants_start`, `save_company`, `find_grants`, `grant_details`, `grant_document`, `save_application`, `my_application`, `delete_grants_data`.
- For the operator: `przetargi grants-fetch`, `grants-docs` (documents), `grants --company yes` (what is in the base and why).
- Not covered: labour offices (KFS), regional environmental funds, calls only on PARP's own pages, PFR, non-EU regional programmes.

## Getting started

1. **Get an invite.** Ask the person who runs the service. The invite code works once; you sign up under any email address.
2. **Connect your assistant.** The service's landing page shows its MCP address (`https://<service>/mcp`).
   - claude.ai or the Claude apps: Settings → Connectors → Add custom connector, with that address.
   - Claude Code: `claude mcp add --transport http przetargi https://<service>/mcp`, then `/mcp`, pick `przetargi` and
     Authenticate.
   - ChatGPT (in the browser; proven on Plus, Free untested): Plugins → Add → Add custom MCP server, that address, OAuth. In a chat call it with `@przetargi`.
3. **Create your account.** On the first connection the assistant opens the sign-in page: choose „Załóż je z kodem
   zaproszenia”, enter the code, your email and a password (or the code alone and „Załóż konto przez Google”, where
   the service offers Google), then allow the assistant access to your account. Forgot the password: „Nie pamiętasz hasła?”
   on the sign-in page sends a reset link.
4. **Describe your company.** Tell your assistant: „skonfiguruj mój profil przetargów”. It asks three questions (what you do and
   do best, what you never want, the largest contract), checks the keywords against real tender titles, saves your
   profile and shows the first cards at once. The rest (licences, references, capacity, new areas) it asks one question
   at a time, as you rate cards.
5. **Review and rate cards.** Ask your assistant for tender recommendations, or open the panel (`/panel`): the latest card set,
   your profile and your niche report, with one-click ratings. The panel also shows which account you are signed in
   with, which assistants it is connected to and whether they have called the service yet.

The MCP tools: `search_tenders`, `tender_details`, `niche_stats`, `get_profile`, `update_profile`, `recommendations`, `rating_cards`,
`submit_assessment`, `record_feedback`, `fetch_documents`, `set_recording`, `session_note`, and for a bid
`get_dossier`, `update_dossier`, `delete_dossier`, `track_bid`, `bid_plan`, `forget_bid`. The
server records every tool call (tool, agent, time, outcome, arguments without your own text) for 90 days to improve
the tools. Unless you switch it off in the panel (on by default: using the app is consent), it also keeps the full
arguments and replies and your agent's notes about the session (`kontekst`, `session_note`); in the panel you can also
send us a whole conversation as a Claude or ChatGPT share link: see `/privacy`.

**Moving from the old local version.** The single-person mode (`profile.toml`, a local feedback file, the CLI cards and
report) is gone. Paste your old `profile.toml` to your assistant once and ask it to save it with `update_profile`.

## How it works

```
BZP API ──fetch──▶ raw store (verbatim pages, newest day first, resumable; copied to S3)
                        │ ingest (parses every notice: CPV, estimates, criteria, results, deadline changes)
                        ▼
                  Postgres schema bzp (shared index, rebuildable)
                   │                    │
           niche reports        recommendations: open tenders → screen (exclusions, licences, value cap, deadline)
          (history stats,              → rank by pools, penalties, your ratings → top N
           one per user)               → your agent's stored judgement per card (fit, interest, hours, risks)
                                       → deterministic decision + numbers from the history, each with its source
```

Your profile has two pools, `core` (what you do best) and `explore` (new areas), each with CPV prefixes and title
keywords; exclusions; ranking penalties; limits (contract value, hours per month, rate); and your own words about who
you are, what you can do, what interests you, and your references. `profile.example.toml` documents every key. Design
and rules: `docs/architecture.md`; the hosted design: `docs/adr/0001-hosted-service.md`; BZP API facts:
`docs/data-sources.md`.

## Running your own instance

One `compose.yaml` runs the whole stack: Postgres, the auth service (Better Auth, `auth/`), the app server (MCP
endpoint, landing page, panel, `/privacy`) and the daily fetch and ingest, behind an existing nginx with TLS on the
host. Setup, units, backups, restore and account deletion: `deploy/README.md`. Invites are sent from the host with
`deploy/invite.sh <email>` (the code by e-mail through Amazon SES; `--dry-run` previews the message), or made by hand
with `docker compose run --rm job przetargi invite <email>`, which prints the code once.

Developing on this repo: `./setup.sh` installs the prerequisites and runs the tests; `CLAUDE.md` has the dev stack,
test commands, lint rules and privacy hooks.

## Limits

- BZP and Baza Konkurencyjności (open notices of EU-funded purchases, ADR 0005; their attachments are downloaded and extracted like BZP documents, § 10): TED
  (above EU thresholds) is not fetched.
- Participation conditions often live only in the tender documents (SWZ) on the buyer's platform. For tenders on
  someone's cards the service fetches them from five platforms (two only list them: their robots.txt forbids
  downloads) and pulls quoted fields out of them with Claude; otherwise the card says „warunki tylko w SWZ”, not
  „no conditions”.
- Open notices rarely state the buyer's estimate, so price bands mostly come from the spread of past winning prices and
  are wide; every card shows n and the source of each number.
- Deadline changes published as update notices are used (the latest published wins). Not seen: 2021 updates (a
  free-text template), and 12 tenders where the contract notice's data is later than every update show closed.

## Layout

`src/` (TypeScript, run directly by Node 26): `fetch` (BZP API), `bzp` (parsing), `db` (Postgres), `profile`,
`eligibility`, `report`, `cards`, `bids`, `store` (per-user data), `service` (the MCP tools), `server` (MCP and web),
`platforms/`, `docs`, `convert` and `extract` (tender documents), `grants/` (the grants product), `mcp` (both MCP servers), `auth`, `config`, `cli`. `src/sql/`: the schemas.
`src/web/`: the landing page, `/privacy`, `/terms` (the terms, a draft), the card list shown in the chat, the invite e-mail and the interviews.
`panel/`: the web panel (React, shadcn/ui). `auth/`: the account service. `deploy/`: the compose deploy. `tools/`:
privacy scan, git hooks and the platform recorder. `referencje/`: how to get references that public buyers accept.

## License

MIT, see `LICENSE`.
