# przetargi — instructions for Claude

A hosted, invite-only service over Polish public tenders (BZP): one shared Postgres index, and per user a profile,
ratings, decision cards judged by the user's own agent over MCP, and a niche report in the web panel. The design and
its decisions are `docs/adr/0001-hosted-service.md` (the TypeScript stack: `docs/adr/0004-typescript.md`); the
contract (invariants, architecture rules, card and feedback formats) is `docs/architecture.md`. The owner speaks
Polish: talk to them in Polish; code, comments and commit messages stay in English, user-facing strings stay Polish.

## Dev stack

`./setup.sh` installs the prerequisites (Node 26.15.0 from `.nvmrc` through nvm, flock, gitleaks for the owner), runs
`npm ci` in the root, `auth/` and `panel/`, writes `.env` from `.env.example`, starts the compose `db` and runs
`npm run check`. By hand: `nvm use`, `npm ci`, `cp .env.example .env`, `docker compose up -d db`. Every command that
reaches the database or reads settings takes the env file (`node --env-file=.env src/cli.ts ingest`).
The whole stack (auth service, app server on `/mcp`, `/panel`, `/privacy`): `docker compose --profile auth up -d`.
The grants site (ADR 0008) is the same two images with `PRODUCT=grants`: set `GRANTS_BASE_URL=http://localhost:3003` and add `--profile grants`.
The panel's scripts are refused unless the page's origin is `BASE_URL`: open it through a proxy built from
`deploy/nginx-site.conf.example` on `BASE_URL`'s port (auth published on another port), not on the app's port.
The onboarding interview the server gives to a user's agent is `src/web/onboarding.md`; the template it
shows is `profile.example.toml`.

Code: `src/*.ts` (TypeScript run directly by Node: erasable syntax only, imports with the `.ts` extension, `import type`
for types), the SQL in `src/sql/`, the pages and interviews in `src/web/` (`src/paths.ts` says where), the panel app in
`panel/` (Vite, React, shadcn/ui), the auth service in `auth/`. Use a library before writing an equivalent (ADR 0004:
lodash, zod, express + helmet, commander, Temporal, htmlparser2, jose, p-limit).

## Tests

`npm run check` = `npm run typecheck` (tsc), `npm run lint` (ESLint), `npm run panel` (the panel's build with its
type check, and its oxlint) and `npm test` (`node:test` over `tests/*.test.ts`), on the compose Postgres: each test file creates and drops its own `przetargi_test*` database
(`tests/helpers/db.ts`; never `PRZETARGI_DSN`). One file: `node --env-file-if-exists=.env --test tests/<name>.test.ts`.
Outside `npm test`:

- `npm run test:auth`: `tests/auth/` against a running auth service at `PRZETARGI_TEST_AUTH_URL`. Never in `npm
  test` and never against the dev stack (they apply the schema to the auth service's database): start the separate
  compose project in `deploy/README.md` (Proxy, the test block)
  before a push that touches `auth/`, `auth.ts`, the roles in `deploy/init.sql`, the grants in `src/sql/app.sql` or the
  proxy config, and expect `ℹ skipped 0`.
- `npm run test:convert`: the document converters, inside the convert image only. Run it before a push that touches
  `convert.ts`, the Dockerfile or the `convert` service: `docker build --target convert-test -t przetargi-convert-test .
  && docker run --rm --network none --read-only --tmpfs /tmp:size=400m przetargi-convert-test`.
- `npm run test:s3`: the raw-store sync against a real S3 test prefix (`PRZETARGI_TEST_S3` and AWS credentials). Run
  it before a push that touches `deploy/sync_raw.sh`.

Architecture rules are lint rules in `eslint.config.js` (R2 URL literals, R6 CPV literals, one module per package or
built-in such as `pg` in `db.ts`, no clock read outside `cli.ts`/`server.ts`, schema `app` SQL only in `store.ts` and
`telemetry.ts`, no hand-written HTML escaping, no `any`); R3 and R7 are tests (`docs/architecture.md`, Architecture
rules). Never disable a rule inline. To add one: a `no-restricted-*` entry in `eslint.config.js` whose message says
the fix, and a planted violation in `tests/lint.test.ts`'s `PLANTED` that the rule must report.

## Legal and consent controls

Sign-up acceptance of the terms and the privacy policy (a required, unchecked checkbox with links to both), the
privacy policy, the terms, consent and opt-out switches, and what is recorded about a person are legal controls. Never
remove, weaken or replace one (for example by a "by using the app you agree" sentence) unless the owner approved that
exact change on its own; a proposal that touches one says so in its first words ("removes the sign-up checkbox"), never
inside a list of wording changes. Their tests (the checkbox in the sign-up page, the refusal without it) stay.
During the closed beta (invited friends only) the owner lets the wording of the privacy policy and the terms change
without asking, so they keep up with what the code does: change both in the same commit as the code, bump the
version, and name the change in the report. The checkbox, its refusal, the switches and their tests still follow the
rule above. Solid texts are written before the service opens to the public.

## Deploy

Compose on one host behind the host's nginx, systemd units for the stack, the daily job and the nightly encrypted
backup: `deploy/README.md` is the runbook (first deploy, units, account deletion, backup and restore).

## Privacy hooks

The repo is public. `setup.sh` sets `core.hooksPath tools/hooks`: `pre-commit` and `pre-push` run
`tools/privacy-scan.ts` (Node 26) (words from `private/denylist.txt`, private paths such as `.env`, `private/`, `data/`) and
gitleaks. Tracked files, tests, fixtures and commit messages carry generic placeholders for every host, domain,
bucket, account, secret, person and client name. One exception: the two public sites' addresses in `README.md` (owner,
2026-12-23), let through by `+README.md <address>` lines in the denylist. A blocked commit means removing the word and committing again.
