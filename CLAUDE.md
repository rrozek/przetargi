# przetargi — instructions for Claude

A hosted, invite-only service over Polish public tenders (BZP): one shared Postgres index, and per user a profile,
ratings, decision cards judged by the user's own agent over MCP, and a niche report in the web panel. The design and
its decisions are `docs/adr/0001-hosted-service.md`; the contract (invariants, architecture rules, card and feedback
formats) is `docs/architecture.md`. The owner speaks Polish: talk to them in Polish; code, comments and commit messages
stay in English, user-facing strings stay Polish.

## Dev stack

`./setup.sh` installs the prerequisites (uv, gitleaks for the owner), writes `.env` from `.env.example`, starts the
compose `db` and runs the tests. By hand: `cp .env.example .env`, `docker compose up -d db`, `uv sync`. Every command
that reaches the database or reads settings takes `--env-file .env` (`uv run --env-file .env przetargi ingest`).
The whole stack (auth service, app server on `/mcp`, `/panel`, `/privacy`): `docker compose --profile auth up -d`.
The onboarding interview the server gives to a user's agent is `src/przetargi/web/onboarding.md`; the template it
shows is `profile.example.toml`.

## Tests

`uv run --env-file .env pytest`, on the compose Postgres (each session creates and drops its own `przetargi_test*`
databases). Tests read `profile.example.toml` through `tests/conftest.py::example`. Three markers are deselected by
default:

- `-m s3`: the raw-store sync against a real S3 test prefix (`PRZETARGI_TEST_S3` and AWS credentials). Run it before a
  push that touches `deploy/sync_raw.sh`.
- `-m auth`: against the running compose auth service. Run it before a push that touches `auth/`, `auth.py`, the
  roles in `deploy/init.sql` or the proxy config; the separate compose project it needs is in `deploy/README.md`
  (Proxy, the test block).
- `-m convert`: the document converters inside the `convert` image. Run it before a push that touches `convert.py`, the
  Dockerfile or the `convert` service. The container has no network, so pytest comes from wheels fetched on the host:
  `uv run --with pip python -m pip download -q -d /tmp/pt-wheels pytest==9.2.0`, `docker compose build convert`, then
  `docker compose run --rm --entrypoint "" -v $PWD/tests:/app/tests:ro -v /tmp/pt-wheels:/wheels:ro convert sh -c
  'pip install -q --no-cache-dir --no-index --find-links /wheels --target /tmp/pt pytest && PYTHONPATH=/tmp/pt python
  -m pytest -p no:cacheprovider -m convert tests/test_convert.py'`.

## Deploy

Compose on one host behind the host's nginx, systemd units for the stack, the daily job and the nightly encrypted
backup: `deploy/README.md` is the runbook (first deploy, units, account deletion, backup and restore).

## Privacy hooks

The repo is public. `setup.sh` sets `core.hooksPath tools/hooks`: `pre-commit` and `pre-push` run
`tools/privacy_scan.py` (words from `private/denylist.txt`, private paths such as `.env`, `private/`, `data/`) and
gitleaks. Tracked files, tests, fixtures and commit messages carry generic placeholders for every host, domain,
bucket, account, secret, person and client name. A blocked commit means removing the word and committing again.
