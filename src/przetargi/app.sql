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
