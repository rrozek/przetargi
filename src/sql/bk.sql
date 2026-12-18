-- Schema bk (ADR 0005): Baza Konkurencyjności's open notices, the parsed fields of each notice's latest version.
-- Forward-only and idempotent like docs.sql (applied after it, not in the fingerprint); never references a bzp
-- object. Not backed up: the next `bk-fetch` lists every open notice again (D-BK2). Only src/bk.ts reads or writes it.
-- No person's name, phone or e-mail is stored (D-BK7).
CREATE SCHEMA IF NOT EXISTS bk;
CREATE TABLE IF NOT EXISTS bk.notice(
  id bigint PRIMARY KEY,           -- the announcement (its page /ogloszenia/<id>)
  number text NOT NULL UNIQUE,     -- '2026-128181-297392'; the app's key is 'bk:' || number
  version_id bigint NOT NULL,      -- the version read
  status text NOT NULL CHECK (status IN ('listed', 'gone')),  -- in the latest complete listing of open notices
  published_at timestamptz NOT NULL,  -- publication day, Warsaw midnight
  modified_at timestamptz NOT NULL,   -- the version's change time: an assessment holds while it is unchanged
  deadline_utc timestamptz NOT NULL,
  title text NOT NULL,
  buyer_name text, buyer_id text,  -- buyer_id 'nip:<NIP>' when the advertiser's id is a NIP
  province text, place text,       -- province as BZP's PL02..PL32
  order_type text, main_cpv text, cpvs text,
  description text, conditions_text text,
  attachments jsonb NOT NULL DEFAULT '[]',  -- [{"name"}]: names only, never downloaded
  fetched_at timestamptz NOT NULL, -- when this version was read: the date the attribution names
  listed_at timestamptz NOT NULL,
  bzp_number text);                -- the open BZP notice it duplicates (bk.dedup), else NULL
CREATE INDEX IF NOT EXISTS notice_open ON bk.notice(status, deadline_utc);
CREATE TABLE IF NOT EXISTS bk.part(
  id bigint NOT NULL REFERENCES bk.notice ON DELETE CASCADE,
  part_no int NOT NULL,
  title text,
  estimate_pln numeric(15, 2),
  PRIMARY KEY (id, part_no));
CREATE TABLE IF NOT EXISTS bk.criterion(
  id bigint NOT NULL REFERENCES bk.notice ON DELETE CASCADE,
  part_no int NOT NULL,
  idx int NOT NULL,
  name text,
  is_price boolean NOT NULL,
  PRIMARY KEY (id, part_no, idx));
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'serve') THEN
    GRANT USAGE ON SCHEMA bk TO serve;
    GRANT SELECT ON bk.notice, bk.part, bk.criterion TO serve;
  END IF;
END $$;
