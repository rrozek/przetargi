-- Schema app: per-user data, the source of truth (backed up, never rebuilt). Read and written only by store.py; every
-- key but the invite's starts with user_id (= the auth token's `sub`). Applied by db.apply_schema after schema.sql,
-- under the same lock, with qualified names (search_path is bzp or bzp_next). Not part of the index fingerprint, so a
-- change here never rebuilds `bzp`, and nothing here is ever dropped and recreated. Changes are forward-only and
-- idempotent: append a statement (`ALTER TABLE app.x ADD COLUMN IF NOT EXISTS …`), never edit an applied one.
-- `app` never references a `bzp` object (the rebuild swap drops `bzp_old` CASCADE); join by value.
CREATE SCHEMA IF NOT EXISTS app;
CREATE TABLE IF NOT EXISTS app.invite(code_hash text PRIMARY KEY,  -- sha256 hex of the one-time code, never the code
  email text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), used_at timestamptz);
CREATE TABLE IF NOT EXISTS app.profile(user_id text, version bigserial, doc jsonb NOT NULL, at timestamptz NOT NULL,
  PRIMARY KEY(user_id, version));
CREATE TABLE IF NOT EXISTS app.feedback(user_id text, id bigserial, line jsonb NOT NULL, at timestamptz NOT NULL,
  PRIMARY KEY(user_id, id));
CREATE TABLE IF NOT EXISTS app.assessment(user_id text, bzp_number text, company_sha text,
  basis_published_at timestamptz, answer jsonb NOT NULL, client text NOT NULL, at timestamptz NOT NULL,
  PRIMARY KEY(user_id, bzp_number, company_sha, basis_published_at));
CREATE TABLE IF NOT EXISTS app.card_set(user_id text, run_id text,  -- run_id = the UTC day the set was served
  doc jsonb NOT NULL, reasons jsonb NOT NULL, at timestamptz NOT NULL, PRIMARY KEY(user_id, run_id));
CREATE TABLE IF NOT EXISTS app.report(user_id text PRIMARY KEY, profile_version bigint NOT NULL, md text NOT NULL,
  at timestamptz NOT NULL);
-- Better Auth's sign-up hook checks and marks an invite as role `auth` (deploy/init.sql creates it); until then, no grant
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'auth') THEN
    GRANT USAGE ON SCHEMA app TO auth;
    GRANT SELECT, UPDATE (used_at) ON app.invite TO auth;
  END IF;
END $$;
-- Role `serve` (deploy/init.sql), the app server's: read-write on `app`, read-only on the index, nothing on `auth`.
-- Re-given on every apply, so a table added above is covered. The index grant goes to the schema being applied
-- (search_path: bzp, or bzp_next in a rebuild), so the rebuilt index carries it through the swap (ADR 0001, risk 21)
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'serve') THEN
    GRANT USAGE ON SCHEMA app TO serve;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA app TO serve;
    GRANT USAGE ON ALL SEQUENCES IN SCHEMA app TO serve;
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO serve', current_schema());
    EXECUTE format('GRANT SELECT ON ALL TABLES IN SCHEMA %I TO serve', current_schema());
  END IF;
END $$;
-- the cards.SCHEMA_ID the answer was checked against (an answer to another schema counts as none)
ALTER TABLE app.assessment ADD COLUMN IF NOT EXISTS answer_schema text NOT NULL DEFAULT '';
-- account deletion (auth's internal DELETE /internal/users/<id>) also deletes the user's invite row, its email
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'auth') THEN
    GRANT DELETE ON app.invite TO auth;
  END IF;
END $$;
-- review 10 M4: the users `delete-user` erased (owner role only; the key is not `user_id`, so `UserStore.delete` keeps
-- it). A write of `serve` checks it under the user's advisory lock, so a token issued before the delete stores nothing
CREATE TABLE IF NOT EXISTS app.deleted_user(sub text PRIMARY KEY, at timestamptz NOT NULL);
-- review 10 H1, M4, M5: after the blanket grant above (re-given on every apply), `serve` keeps nothing on app.invite
-- (emails, code hashes: only the owner's `przetargi invite` and role `auth` use it) and only reads app.deleted_user;
-- every statement of `serve` stops after 30 s (a session sees it from its next login: the pool reconnects)
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'serve') THEN
    REVOKE ALL ON app.invite FROM serve;
    REVOKE ALL ON app.deleted_user FROM serve;
    GRANT SELECT ON app.deleted_user TO serve;
    ALTER ROLE serve SET statement_timeout = '30s';
  END IF;
END $$;
-- the company dossier (ADR 0003): versioned like app.profile, newest DOSSIER_VERSIONS kept; never sent to extraction
CREATE TABLE IF NOT EXISTS app.dossier(user_id text, version bigserial, doc jsonb NOT NULL, at timestamptz NOT NULL,
  PRIMARY KEY(user_id, version));
-- a tracked tender's lines (bids.LINE: a status or a forwarded letter), append-only; tender_id joins bzp by value
CREATE TABLE IF NOT EXISTS app.bid(user_id text, id bigserial, tender_id text NOT NULL, line jsonb NOT NULL,
  at timestamptz NOT NULL, PRIMARY KEY(user_id, id));
-- the blanket grant above runs before these tables exist on their first apply; named, so app.invite stays revoked
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'serve') THEN
    GRANT SELECT, INSERT, DELETE ON app.dossier, app.bid TO serve;
    GRANT USAGE ON ALL SEQUENCES IN SCHEMA app TO serve;
  END IF;
END $$;
-- owner decision 2026-12-13: a code opens one account under any email; the hook writes the account's email into the
-- row it marks used, so account deletion (by that email) erases it
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'auth') THEN
    GRANT UPDATE (email) ON app.invite TO auth;
  END IF;
END $$;
-- one row per tool call (telemetry.py, audit Q7): metadata and arguments cut down, never a reply; deleted with the
-- account (`user_id`) and after telemetry.RETENTION_DAYS (`przetargi reports`, daily). The blanket grant above runs
-- before this table exists on its first apply: named
CREATE TABLE IF NOT EXISTS app.tool_call(user_id text, id bigserial, at timestamptz NOT NULL, tool text NOT NULL,
  client text NOT NULL, ms int NOT NULL, outcome text NOT NULL, reply_chars int, refusal text, args jsonb NOT NULL,
  PRIMARY KEY(user_id, id));
CREATE INDEX IF NOT EXISTS tool_call_at ON app.tool_call(at);
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'serve') THEN
    GRANT SELECT, INSERT, DELETE ON app.tool_call TO serve;
    GRANT USAGE ON ALL SEQUENCES IN SCHEMA app TO serve;
  END IF;
END $$;
-- owner decision 2026-12-17: with the person's consent (one row per account that answered; no row: not asked yet) a
-- call also keeps its full arguments (JSON text), reply and the agent's `kontekst`; withdrawing it clears them
CREATE TABLE IF NOT EXISTS app.recording(user_id text PRIMARY KEY, enabled boolean NOT NULL, at timestamptz NOT NULL);
ALTER TABLE app.tool_call ADD COLUMN IF NOT EXISTS full_args text, ADD COLUMN IF NOT EXISTS reply text,
  ADD COLUMN IF NOT EXISTS context text;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'serve') THEN
    GRANT SELECT, INSERT, UPDATE ON app.recording TO serve;
    GRANT UPDATE ON app.tool_call TO serve;
  END IF;
END $$;
-- ADR 0004 § 3.1: password-reset mails (auth's sendResetPassword renders one row; `przetargi mail-outbox` prints and
-- deletes due rows, deploy/mail-outbox.sh sends them on the host). A row holds the address and the rendered mail, no
-- other user data. Role `auth` only appends; `serve` gets nothing (the blanket grant above reaches this table from its
-- second apply, so it is revoked after it on every apply)
CREATE TABLE IF NOT EXISTS app.mail_outbox(id bigserial PRIMARY KEY, address text NOT NULL, subject text NOT NULL,
  text text NOT NULL, html text NOT NULL, at timestamptz NOT NULL DEFAULT now());
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'auth') THEN
    GRANT INSERT ON app.mail_outbox TO auth;
    GRANT USAGE ON SEQUENCE app.mail_outbox_id_seq TO auth;
    -- ADR 0004 § 3.5: the sign-up checkbox's yes to full recording (the user-create hook); no row = not asked
    GRANT INSERT ON app.recording TO auth;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'serve') THEN
    REVOKE ALL ON app.mail_outbox FROM serve;
  END IF;
END $$;
-- ADR 0004 § 3.11 (I17): profile and dossier versions count per user, 1..n, the next one max + 1 under the user's
-- advisory lock (store.ts saveVersion). Runs once, while a version column still has its global-sequence default: each
-- user's rows are renumbered by row_number over their old versions (through negatives, so the primary key never sees
-- two equal numbers), the report's profile_version follows its profile (0 when that version was already dropped), then
-- the default and its sequence go.
DO $$ BEGIN
  IF (SELECT column_default FROM information_schema.columns WHERE table_schema = 'app' AND table_name = 'profile'
      AND column_name = 'version') IS NOT NULL THEN
    UPDATE app.report r SET profile_version = coalesce((SELECT m.n FROM (SELECT user_id, version,
        row_number() OVER (PARTITION BY user_id ORDER BY version) AS n FROM app.profile) m
      WHERE m.user_id = r.user_id AND m.version = r.profile_version), 0);
    UPDATE app.profile p SET version = -m.n FROM (SELECT user_id, version,
        row_number() OVER (PARTITION BY user_id ORDER BY version) AS n FROM app.profile) m
      WHERE m.user_id = p.user_id AND m.version = p.version;
    UPDATE app.profile SET version = -version;
    ALTER TABLE app.profile ALTER COLUMN version DROP DEFAULT;
    DROP SEQUENCE IF EXISTS app.profile_version_seq;
  END IF;
  IF (SELECT column_default FROM information_schema.columns WHERE table_schema = 'app' AND table_name = 'dossier'
      AND column_name = 'version') IS NOT NULL THEN
    UPDATE app.dossier d SET version = -m.n FROM (SELECT user_id, version,
        row_number() OVER (PARTITION BY user_id ORDER BY version) AS n FROM app.dossier) m
      WHERE m.user_id = d.user_id AND m.version = d.version;
    UPDATE app.dossier SET version = -version;
    ALTER TABLE app.dossier ALTER COLUMN version DROP DEFAULT;
    DROP SEQUENCE IF EXISTS app.dossier_version_seq;
  END IF;
END $$;
