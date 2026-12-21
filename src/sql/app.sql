-- Schema app: per-user data, the source of truth (backed up, never rebuilt). Read and written only by store.ts; every
-- key but the invite's starts with user_id (= the auth token's `sub`). Applied by db.applySchema after schema.sql,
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
-- ADR 0006 § 7: every market report as data (market.MARKET, `schema` its version) with the keys of its inputs per
-- segment; append-only, one row per user and `przetargi reports` run, deleted with the account
CREATE TABLE IF NOT EXISTS app.market_report(user_id text, id bigserial, at timestamptz NOT NULL,
  profile_version bigint NOT NULL, schema int NOT NULL, doc jsonb NOT NULL, inputs jsonb NOT NULL, PRIMARY KEY(user_id, id));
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
    -- per database: a role-wide setting is one cluster-wide row that parallel test databases' applies raced on
    -- ("tuple concurrently updated"); serve only ever connects to this database
    EXECUTE format('ALTER ROLE serve IN DATABASE %I SET statement_timeout = %L', current_database(), '30s');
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
-- one row per tool call (telemetry.ts, audit Q7): metadata and arguments cut down, never a reply; deleted with the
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
-- review M5: one implementation of the invite rule and of the recording answer, called by role `auth` (the sign-up
-- hooks, account deletion) and by store.ts (`przetargi invite`, set_recording). A code is stored as the sha256 hex of
-- the code without surrounding whitespace, an address trimmed and lower-cased. The functions that write run as their
-- owner (SECURITY DEFINER, fixed search_path), so `auth` needs no grant on app.invite or app.recording, only EXECUTE on
-- the four it calls; PUBLIC gets none (a new function's default)
CREATE OR REPLACE FUNCTION app.invite_hash(code text) RETURNS text LANGUAGE sql IMMUTABLE STRICT
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT encode(sha256(convert_to(regexp_replace($1, '^\s+|\s+$', '', 'g'), 'UTF8')), 'hex') $$;
CREATE OR REPLACE FUNCTION app.invite_email(email text) RETURNS text LANGUAGE sql IMMUTABLE STRICT
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT lower(regexp_replace($1, '^\s+|\s+$', '', 'g')) $$;
-- a new invite (store.invite: the owner's `przetargi invite`)
CREATE OR REPLACE FUNCTION app.add_invite(code text, email text) RETURNS void LANGUAGE sql VOLATILE
  SET search_path = pg_catalog, pg_temp
  AS $$ INSERT INTO app.invite(code_hash, email) VALUES (app.invite_hash($1), app.invite_email($2)) $$;
-- whether `code` is an unused invite, without using it (auth's /sign-up before Google)
CREATE OR REPLACE FUNCTION app.invite_unused(code text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT EXISTS (SELECT 1 FROM app.invite WHERE code_hash = app.invite_hash($1) AND used_at IS NULL) $$;
-- the sign-up hook: check and mark in one UPDATE (two sign-ups racing on one code cannot both pass); the row then
-- holds the account's address, which account deletion erases (owner decision 2026-12-13)
CREATE OR REPLACE FUNCTION app.use_invite(code text, email text) RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$ WITH used AS (UPDATE app.invite SET used_at = now(), email = app.invite_email($2)
                       WHERE code_hash = app.invite_hash($1) AND used_at IS NULL RETURNING 1)
        SELECT count(*) = 1 FROM used $$;
-- account deletion (auth's internal DELETE /internal/users/<id>): the invite rows holding the account's address
CREATE OR REPLACE FUNCTION app.forget_invites(email text) RETURNS void LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$ DELETE FROM app.invite WHERE email = app.invite_email($1) $$;
-- the person's answer about full recording (store.setRecording: set_recording, the panel); the latest answer wins
CREATE OR REPLACE FUNCTION app.record_consent(user_id text, enabled boolean) RETURNS void LANGUAGE sql VOLATILE
  SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$ INSERT INTO app.recording(user_id, enabled, at) VALUES ($1, $2, now())
        ON CONFLICT (user_id) DO UPDATE SET enabled = EXCLUDED.enabled, at = EXCLUDED.at $$;
-- the sign-up checkbox's answer (auth's user-create hook): only a first answer, never over one the person gave later
-- (review m2: role auth could otherwise overwrite any user's answer)
CREATE OR REPLACE FUNCTION app.record_signup_consent(user_id text, enabled boolean) RETURNS void LANGUAGE sql VOLATILE
  SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$ INSERT INTO app.recording(user_id, enabled, at) VALUES ($1, $2, now()) ON CONFLICT (user_id) DO NOTHING $$;
REVOKE ALL ON FUNCTION app.invite_hash(text), app.invite_email(text), app.add_invite(text, text),
  app.invite_unused(text), app.use_invite(text, text), app.forget_invites(text), app.record_consent(text, boolean),
  app.record_signup_consent(text, boolean) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'auth') THEN
    -- the direct grants above (re-given on every apply) are taken back after them: the functions are auth's only way in
    REVOKE ALL ON app.invite, app.recording FROM auth;
    REVOKE ALL ON FUNCTION app.record_consent(text, boolean) FROM auth; -- granted before review m2
    GRANT EXECUTE ON FUNCTION app.invite_unused(text), app.use_invite(text, text), app.forget_invites(text),
      app.record_signup_consent(text, boolean) TO auth;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'serve') THEN
    GRANT EXECUTE ON FUNCTION app.record_consent(text, boolean) TO serve;
  END IF;
END $$;
-- owner decision 2026-12-18: using the app is consent to full recording, so no app.recording row now counts as on
-- (telemetry.record, UserStore.recording); a row with enabled = false is the person's switch off (the panel or
-- set_recording). No row is reset: auth's sign-up hook only ever wrote true and record_consent writes only what the
-- person chose, so every stored false is an active no and stays. record_signup_consent stays (forward-only) unused.
-- A claude.ai share link the person sends from the panel („Prześlij nam rozmowę”), with an optional comment; deleted
-- with the account (UserStore.delete) and after telemetry.RETENTION_DAYS (telemetry.prune)
CREATE TABLE IF NOT EXISTS app.shared_conversation(id bigserial PRIMARY KEY, user_id text NOT NULL, url text NOT NULL,
  comment text, at timestamptz NOT NULL);
CREATE INDEX IF NOT EXISTS shared_conversation_at ON app.shared_conversation(at);
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'serve') THEN
    GRANT SELECT, INSERT, DELETE ON app.shared_conversation TO serve;
    GRANT USAGE ON SEQUENCE app.shared_conversation_id_seq TO serve;
  END IF;
END $$;
-- ADR 0004 § 3.5, owner decision 2026-12-18 (reverses the sentence of the same day): a sign-up requires the person to
-- tick acceptance of the terms (/regulamin) and the privacy policy (/privacy); the auth service's user-create hook
-- refuses a sign-up without it and records here which versions were accepted (auth/src/products.json, the documents'
-- dates, which the pages show). One row per acceptance; deleted with the account (UserStore.delete: every app table
-- with a user_id). Role auth writes only through app.accept_terms; serve gets nothing (the blanket grant above reaches
-- this table on a later apply, so it is revoked by name)
CREATE TABLE IF NOT EXISTS app.terms_acceptance(user_id text NOT NULL, terms_version text NOT NULL,
  privacy_version text NOT NULL, at timestamptz NOT NULL, PRIMARY KEY (user_id, terms_version, privacy_version));
CREATE OR REPLACE FUNCTION app.accept_terms(user_id text, terms_version text, privacy_version text) RETURNS void
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$ INSERT INTO app.terms_acceptance(user_id, terms_version, privacy_version, at) VALUES ($1, $2, $3, now())
        ON CONFLICT DO NOTHING $$;
REVOKE ALL ON FUNCTION app.accept_terms(text, text, text) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'auth') THEN
    REVOKE ALL ON app.terms_acceptance FROM auth;
    GRANT EXECUTE ON FUNCTION app.accept_terms(text, text, text) TO auth;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'serve') THEN
    REVOKE ALL ON app.terms_acceptance FROM serve;
  END IF;
END $$;
-- ADR 0006 § 2: who wrote a profile version: `panel` (the panel's form) or the agent's OAuth client id
-- (`update_profile`); NULL for the versions written before (only update_profile could write them)
ALTER TABLE app.profile ADD COLUMN IF NOT EXISTS author text;
-- ADR 0007 § 7: what a person saved for grant applications: the company's size and plans (versioned like app.dossier),
-- one row per application and one per form question or requirement. Deleted with the account (UserStore.delete: every
-- app table with a user_id). call_key joins grants.call by value: `snapshot` keeps the title, link and deadline when the
-- call is gone
CREATE TABLE IF NOT EXISTS app.grant_company(user_id text NOT NULL, version bigint NOT NULL, doc jsonb NOT NULL,
  at timestamptz NOT NULL, PRIMARY KEY (user_id, version));
CREATE TABLE IF NOT EXISTS app.grant_application(user_id text NOT NULL, call_key text NOT NULL, snapshot jsonb NOT NULL,
  status text NOT NULL, form jsonb, at timestamptz NOT NULL, PRIMARY KEY (user_id, call_key));
CREATE TABLE IF NOT EXISTS app.grant_item(user_id text NOT NULL, call_key text NOT NULL, key text NOT NULL,
  doc jsonb NOT NULL, at timestamptz NOT NULL, PRIMARY KEY (user_id, call_key, key));
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'serve') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON app.grant_company, app.grant_application, app.grant_item TO serve;
  END IF;
END $$;
-- ADR 0008 § 2, § 3: which product an account may use; no row, no tool and no panel (S1). An invite code and an
-- acceptance of the documents belong to one product; those written before are the tenders'
CREATE TABLE IF NOT EXISTS app.access(user_id text NOT NULL, product text NOT NULL CHECK (product IN ('tenders', 'grants')),
  at timestamptz NOT NULL, PRIMARY KEY (user_id, product));
ALTER TABLE app.invite ADD COLUMN IF NOT EXISTS product text NOT NULL DEFAULT 'tenders' CHECK (product IN ('tenders', 'grants'));
ALTER TABLE app.terms_acceptance ADD COLUMN IF NOT EXISTS product text NOT NULL DEFAULT 'tenders';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.key_column_usage WHERE table_schema = 'app' AND table_name = 'terms_acceptance'
      AND constraint_name = 'terms_acceptance_pkey' AND column_name = 'product') THEN
    ALTER TABLE app.terms_acceptance DROP CONSTRAINT terms_acceptance_pkey,
      ADD CONSTRAINT terms_acceptance_pkey PRIMARY KEY (user_id, product, terms_version, privacy_version);
  END IF;
END $$;
-- an invite is issued for one product; the function without one (created above on every apply) has no caller
DROP FUNCTION app.add_invite(text, text);
CREATE OR REPLACE FUNCTION app.add_invite(code text, email text, product text) RETURNS void LANGUAGE sql VOLATILE
  SET search_path = pg_catalog, pg_temp
  AS $$ INSERT INTO app.invite(code_hash, email, product) VALUES (app.invite_hash($1), app.invite_email($2), $3) $$;
CREATE OR REPLACE FUNCTION app.invite_unused(code text, product text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT EXISTS (SELECT 1 FROM app.invite WHERE code_hash = app.invite_hash($1) AND product = $2 AND used_at IS NULL) $$;
-- the one way to get access (S2, S3): the unused code of that product is marked with the account's address, access and
-- the accepted versions are written, all or nothing; returns whether it did. A used code, a code of the other product,
-- an account that already has the product and a deleted one change nothing. One UPDATE checks and marks the code, so two
-- uses racing on it cannot both pass; one account racing with two codes fails on access's key and uses only one. The
-- lock is store.ts's USER_LOCK (shared): a join either commits before `delete-user`, which erases it, or sees the tombstone
CREATE OR REPLACE FUNCTION app.join(code text, product text, user_id text, email text, terms_version text,
    privacy_version text) RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT pg_advisory_xact_lock_shared(1970496882, hashtext($3));
        WITH used AS (UPDATE app.invite SET used_at = now(), email = app.invite_email($4)
                       WHERE code_hash = app.invite_hash($1) AND product = $2 AND used_at IS NULL
                         AND NOT EXISTS (SELECT 1 FROM app.access a WHERE a.user_id = $3 AND a.product = $2)
                         AND NOT EXISTS (SELECT 1 FROM app.deleted_user WHERE sub = $3) RETURNING 1),
             given AS (INSERT INTO app.access(user_id, product, at) SELECT $3, $2, now() FROM used),
             accepted AS (INSERT INTO app.terms_acceptance(user_id, product, terms_version, privacy_version, at)
                            SELECT $3, $2, $5, $6, now() FROM used ON CONFLICT DO NOTHING)
        SELECT count(*) = 1 FROM used $$;
-- whether an account may use a product (S1): the auth service's consent and /join, and store.hasAccess
CREATE OR REPLACE FUNCTION app.has_access(user_id text, product text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT EXISTS (SELECT 1 FROM app.access a WHERE a.user_id = $1 AND a.product = $2) $$;
-- app.invite_unused(text), app.use_invite and app.accept_terms stay only for an auth image from before app.join, which
-- runs between `migrate` and its replacement during a deploy: they serve tenders codes only, and accept_terms, which that
-- image calls after use_invite, gives the new account its access. Not covered: a sign-up that called the old accept_terms
-- just before the migration and wrote its account just after the backfill below has no access row until the next apply
-- (deploy/README.md has the check). Drop the three once no such image runs
CREATE OR REPLACE FUNCTION app.invite_unused(code text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT app.invite_unused($1, 'tenders') $$;
CREATE OR REPLACE FUNCTION app.use_invite(code text, email text) RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$ WITH used AS (UPDATE app.invite SET used_at = now(), email = app.invite_email($2)
                       WHERE code_hash = app.invite_hash($1) AND product = 'tenders' AND used_at IS NULL RETURNING 1)
        SELECT count(*) = 1 FROM used $$;
CREATE OR REPLACE FUNCTION app.accept_terms(user_id text, terms_version text, privacy_version text) RETURNS void
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$ INSERT INTO app.access(user_id, product, at) VALUES ($1, 'tenders', now()) ON CONFLICT DO NOTHING;
        INSERT INTO app.terms_acceptance(user_id, terms_version, privacy_version, at) VALUES ($1, $2, $3, now())
        ON CONFLICT DO NOTHING $$;
REVOKE ALL ON FUNCTION app.add_invite(text, text, text), app.invite_unused(text, text),
  app.join(text, text, text, text, text, text), app.has_access(text, text) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'auth') THEN
    GRANT EXECUTE ON FUNCTION app.invite_unused(text, text), app.join(text, text, text, text, text, text),
      app.has_access(text, text) TO auth;
  END IF;
  -- the blanket grant above reaches app.access from its second apply: revoked by name, then read-only
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'serve') THEN
    REVOKE ALL ON app.access FROM serve;
    GRANT SELECT ON app.access TO serve;
    GRANT EXECUTE ON FUNCTION app.has_access(text, text) TO serve;
  END IF;
END $$;
-- S7: an account from before app.access (no row at all) gets tenders, and grants too when it saved anything for grants.
-- An account that joined has a row (app.join commits before the account is written), so a later apply never adds to it;
-- an erased one gets none.
-- Before the auth service's first start schema auth has no tables. No acceptance is invented
DO $$ BEGIN
  IF to_regclass('auth."user"') IS NOT NULL THEN
    INSERT INTO app.access(user_id, product, at)
      SELECT u.id, p.product, now() FROM auth."user" u CROSS JOIN (VALUES ('tenders'), ('grants')) AS p(product)
       WHERE NOT EXISTS (SELECT 1 FROM app.access a WHERE a.user_id = u.id)
         AND NOT EXISTS (SELECT 1 FROM app.deleted_user d WHERE d.sub = u.id)
         AND (p.product = 'tenders'
           OR EXISTS (SELECT 1 FROM app.grant_company g WHERE g.user_id = u.id)
           OR EXISTS (SELECT 1 FROM app.grant_application g WHERE g.user_id = u.id)
           OR EXISTS (SELECT 1 FROM app.grant_item g WHERE g.user_id = u.id))
      ON CONFLICT DO NOTHING;
  END IF;
END $$;
-- ADR 0008 § 5: account b merged into account a. The tombstone of a merged account names the account it went into, so
-- a restore of an older backup merges it again (deploy/restore.sh) instead of deleting data that now lives in a
ALTER TABLE app.deleted_user ADD COLUMN IF NOT EXISTS merged_into text;
-- whether `user_id` holds a row in any of `tables` (app.merge's test for data of one product)
CREATE OR REPLACE FUNCTION app.merge_holds(tables text[], user_id text) RETURNS boolean LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE t text; held boolean;
BEGIN
  FOREACH t IN ARRAY tables LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM app.%I WHERE user_id = $1)', t) INTO held USING user_id;
    IF held THEN RETURN true; END IF;
  END LOOP;
  RETURN false;
END $$;
-- The merge (S4 is the auth service's: both sessions; S5 is this): one transaction that locks both accounts, refuses
-- with a word and changes nothing when both hold data of the same product, else moves every app row of b to a, unites
-- access and acceptances, keeps recording off if either had it off (and then clears the recorded content of both),
-- erases b's invite rows, queued mail and reset tokens, deletes b's auth account (its sessions, password, Google link,
-- OAuth tokens and consents cascade) and tombstones b. Returns 'merged', 'same', 'gone' (either account deleted or
-- missing) or 'conflict:<product>'. Data of a product, per table (written in ADR 0008 § 5): tenders = the tables of
-- `tenders` below, grants = those of `grants`; access, acceptances, the recording switch, the call log and shared
-- conversations are no product's data. Every app table with a user_id must be named here: one that is not makes the
-- merge fail (closed), so a new table is never left behind with a deleted account's id.
-- The locks: store.ts's USER_LOCK, exclusive, in id order (two merges of one account wait for each other and the second
-- finds the tombstone); a write of either account waits and then sees the tombstone of b (store.ts, telemetry.ts); the
-- auth rows FOR UPDATE, so a deletion through the auth service is either done (missing: 'gone') or waits.
CREATE OR REPLACE FUNCTION app.merge_rules() RETURNS TABLE(rule text, tables text[]) LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog, pg_temp
  AS $$ VALUES ('tenders', ARRAY['assessment', 'bid', 'card_set', 'dossier', 'feedback', 'market_report', 'profile', 'report']),
               ('grants', ARRAY['grant_application', 'grant_company', 'grant_item']),
               ('moved', ARRAY['shared_conversation', 'tool_call']),
               ('united', ARRAY['access', 'recording', 'terms_acceptance']) $$;
CREATE OR REPLACE FUNCTION app.merge(a text, b text) RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  tenders text[] := (SELECT tables FROM app.merge_rules() WHERE rule = 'tenders');
  grants text[] := (SELECT tables FROM app.merge_rules() WHERE rule = 'grants');
  moved text[] := (SELECT tables FROM app.merge_rules() WHERE rule = 'moved');
  united text[] := (SELECT tables FROM app.merge_rules() WHERE rule = 'united');
  t text;
  unknown text;
  b_email text;
  n int;
BEGIN
  IF a IS NULL OR b IS NULL OR a = b THEN RETURN 'same'; END IF;
  PERFORM pg_advisory_xact_lock(1970496882, hashtext(least(a, b)));
  PERFORM pg_advisory_xact_lock(1970496882, hashtext(greatest(a, b)));
  SELECT count(*) INTO n FROM (SELECT 1 FROM auth."user" WHERE id IN (a, b) ORDER BY id FOR UPDATE) u;
  IF n <> 2 OR EXISTS (SELECT 1 FROM app.deleted_user WHERE sub IN (a, b)) THEN RETURN 'gone'; END IF;
  SELECT string_agg(c.relname, ', ' ORDER BY c.relname) INTO unknown
    FROM pg_attribute att JOIN pg_class c ON c.oid = att.attrelid JOIN pg_namespace s ON s.oid = c.relnamespace
   WHERE s.nspname = 'app' AND att.attname = 'user_id' AND NOT att.attisdropped AND c.relkind IN ('r', 'p')
     AND NOT c.relname = ANY (tenders || grants || moved || united);
  IF unknown IS NOT NULL THEN RAISE EXCEPTION 'app.merge: no merge rule for app.% (ADR 0008 § 5)', unknown; END IF;
  IF app.merge_holds(tenders, a) AND app.merge_holds(tenders, b) THEN RETURN 'conflict:tenders'; END IF;
  IF app.merge_holds(grants, a) AND app.merge_holds(grants, b) THEN RETURN 'conflict:grants'; END IF;
  FOREACH t IN ARRAY tenders || grants || moved LOOP
    EXECUTE format('UPDATE app.%I SET user_id = $1 WHERE user_id = $2', t) USING a, b;
  END LOOP;
  INSERT INTO app.access(user_id, product, at) SELECT a, product, at FROM app.access WHERE user_id = b ON CONFLICT DO NOTHING;
  INSERT INTO app.terms_acceptance(user_id, product, terms_version, privacy_version, at)
    SELECT a, product, terms_version, privacy_version, at FROM app.terms_acceptance WHERE user_id = b ON CONFLICT DO NOTHING;
  IF EXISTS (SELECT 1 FROM app.recording WHERE user_id IN (a, b) AND NOT enabled) THEN
    INSERT INTO app.recording(user_id, enabled, at) VALUES (a, false, now())
      ON CONFLICT (user_id) DO UPDATE SET enabled = false, at = CASE WHEN app.recording.enabled THEN EXCLUDED.at ELSE app.recording.at END;
    -- b's calls are a's now: this clears the content recorded on both, as the switch does (store.setRecording)
    UPDATE app.tool_call SET full_args = NULL, reply = NULL, context = NULL WHERE user_id = a;
  END IF;
  DELETE FROM app.access WHERE user_id = b;
  DELETE FROM app.terms_acceptance WHERE user_id = b;
  DELETE FROM app.recording WHERE user_id = b;
  SELECT email INTO b_email FROM auth."user" WHERE id = b;
  PERFORM app.forget_invites(b_email);
  DELETE FROM app.mail_outbox WHERE app.invite_email(app.mail_outbox.address) = app.invite_email(b_email);
  DELETE FROM auth.verification WHERE value = b; -- a reset link's token names the account
  DELETE FROM auth."user" WHERE id = b;
  INSERT INTO app.deleted_user(sub, at, merged_into) VALUES (b, now(), a);
  RETURN 'merged';
END $$;
-- what the merge page names before the person confirms: per product whether each account holds its data, and whether
-- either switched recording off (ADR 0008 § 5); the same rules as app.merge
CREATE OR REPLACE FUNCTION app.merge_preview(a text, b text) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT jsonb_build_object(
          'tenders', jsonb_build_array(app.merge_holds(t.tables, $1), app.merge_holds(t.tables, $2)),
          'grants', jsonb_build_array(app.merge_holds(g.tables, $1), app.merge_holds(g.tables, $2)),
          'recording_off', EXISTS (SELECT 1 FROM app.recording WHERE user_id IN ($1, $2) AND NOT enabled))
          FROM app.merge_rules() t, app.merge_rules() g WHERE t.rule = 'tenders' AND g.rule = 'grants' $$;
REVOKE ALL ON FUNCTION app.merge_rules(), app.merge_holds(text[], text), app.merge(text, text), app.merge_preview(text, text) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'auth') THEN
    GRANT EXECUTE ON FUNCTION app.merge(text, text), app.merge_preview(text, text) TO auth;
  END IF;
END $$;
