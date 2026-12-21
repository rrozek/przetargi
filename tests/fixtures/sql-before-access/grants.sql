-- Schema grants (ADR 0007): calls for applications from the public grant sources and the text of their documents.
-- Forward-only and idempotent like bk.sql (applied after it, not in the fingerprint); never references another schema. Not
-- backed up: the next `grants-fetch` and `grants-docs` read it again. Only src/grants/calls.ts reads or writes it. No
-- contact person is stored (G8).
CREATE SCHEMA IF NOT EXISTS grants;
CREATE TABLE IF NOT EXISTS grants.call(
  key text PRIMARY KEY,               -- '<source>:<the source's id>'
  source text NOT NULL,
  url text NOT NULL,
  title text NOT NULL,
  programme text,
  planned boolean NOT NULL,           -- announced, not open yet
  opens_on date,
  deadline timestamptz,               -- a day without an hour ends at the next Warsaw midnight
  deadline_exact boolean NOT NULL,    -- false: the source gives the day only
  regions text[],                     -- PL02–PL32; {PL} the whole country; NULL: the source does not say
  company text NOT NULL CHECK (company IN ('yes', 'check', 'no')),
  company_why text NOT NULL,
  sections jsonb NOT NULL,            -- [{heading, text, links: [{text, url}]}]
  list_sha text NOT NULL,             -- of the source's list row: changed = read the call again
  content_sha text NOT NULL,          -- of what an applicant reads; changed_at = when it last changed
  changed_at timestamptz NOT NULL,
  fetched_at timestamptz NOT NULL,    -- the day the attribution names
  listed boolean NOT NULL);           -- in the source's latest complete listing (G6)
-- what the company gets (2026-12-19, with BGK's loans and guarantees)
ALTER TABLE grants.call ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'grant' CHECK (kind IN ('grant', 'loan', 'guarantee'));
CREATE TABLE IF NOT EXISTS grants.document(
  call_key text NOT NULL REFERENCES grants.call ON DELETE CASCADE,
  no int NOT NULL,                    -- the number the agent names it by
  role text NOT NULL CHECK (role IN ('regulation', 'form', 'criteria')),
  name text NOT NULL,
  url text NOT NULL,
  -- link: on another institution's site, never downloaded; listed: to download; fetched: waits for conversion
  status text NOT NULL CHECK (status IN ('link', 'listed', 'fetched', 'read', 'no_text', 'failed')),
  set_sha text,                       -- the downloaded set (docs.download) while its files are on disk
  pages jsonb,                        -- [{file, page, text}]
  words text,                         -- core.words of pages: what a search matches
  fetched_at timestamptz,
  PRIMARY KEY (call_key, no));
CREATE TABLE IF NOT EXISTS grants.source_run(
  source text PRIMARY KEY,
  tried_at timestamptz NOT NULL,
  listed_at timestamptz,              -- the latest complete listing
  outcome text NOT NULL);
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'serve') THEN
    GRANT USAGE ON SCHEMA grants TO serve;
    GRANT SELECT ON grants.call, grants.document, grants.source_run TO serve;
  END IF;
END $$;
