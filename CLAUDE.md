# przetargi — instructions for Claude

A hosted, invite-only service over Polish public tenders (BZP): one shared Postgres index, and per user a profile,
ratings, decision cards judged by the user's own agent over MCP, and a niche report in the web panel. The design and
its decisions are `docs/adr/0001-hosted-service.md`; the contract (invariants, architecture rules, card and feedback
formats) is `docs/architecture.md`. The owner speaks Polish: talk to them in Polish; code, comments and commit messages
stay in English, user-facing strings stay Polish.

## Dev stack

`./setup.sh` installs the prerequisites (Node 26.15.0 from `.nvmrc` through nvm, flock, gitleaks for the owner), runs
`npm ci` in the root, `auth/` and `panel/`, writes `.env` from `.env.example`, starts the compose `db` and runs
`npm run check`. By hand: `nvm use`, `npm ci`, `cp .env.example .env`, `docker compose up -d db`. Every command that
reaches the database or reads settings takes the env file (`node --env-file=.env src/cli.ts ingest`).
The whole stack (auth service, app server on `/mcp`, `/panel`, `/privacy`): `docker compose --profile auth up -d`.
The onboarding interview the server gives to a user's agent is `src/przetargi/web/onboarding.md`; the template it
shows is `profile.example.toml`.

## Tests

`npm run check` (typecheck, lint, `npm test`) on the compose Postgres (each test file creates and drops its own
`przetargi_test*` database). Outside `npm test`:

- `npm run test:s3`: the raw-store sync against a real S3 test prefix (`PRZETARGI_TEST_S3` and AWS credentials). Run
  it before a push that touches `deploy/sync_raw.sh`.
- `tests/auth/` run in `npm test` but skip without a running auth service at `PRZETARGI_TEST_AUTH_URL`: start it
  before a push that touches `auth/`, `auth.ts`, the roles in `deploy/init.sql` or the proxy config; the separate
  compose project it needs is in `deploy/README.md` (Proxy, the test block).
- `npm run test:convert`: the document converters inside the convert image. Run it before a push that touches
  `convert.ts`, the Dockerfile or the `convert` service: `docker build --target convert-test -t przetargi-convert-test .
  && docker run --rm --network none --read-only --tmpfs /tmp:size=400m przetargi-convert-test`.

## Deploy

Compose on one host behind the host's nginx, systemd units for the stack, the daily job and the nightly encrypted
backup: `deploy/README.md` is the runbook (first deploy, units, account deletion, backup and restore).

## Privacy hooks

The repo is public. `setup.sh` sets `core.hooksPath tools/hooks`: `pre-commit` and `pre-push` run
`tools/privacy-scan.ts` (Node 26) (words from `private/denylist.txt`, private paths such as `.env`, `private/`, `data/`) and
gitleaks. Tracked files, tests, fixtures and commit messages carry generic placeholders for every host, domain,
bucket, account, secret, person and client name. A blocked commit means removing the word and committing again.
