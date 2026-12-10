-- Schema doc (ADR 0002): the documents of matched tenders, shared by every user. Forward-only and idempotent like
-- app.sql (applied after it, not in the fingerprint); never references a bzp object (tender_id joins by value).
-- Backed up with app and auth: a paid extraction survives a restore (D10). docs.py is the only writer.
CREATE SCHEMA IF NOT EXISTS doc;
-- one row per tender: the latest fetch attempt; set_sha/docs/page_url are written only by a success (D3)
CREATE TABLE IF NOT EXISTS doc.tender(
  tender_id text PRIMARY KEY,
  bzp_number text NOT NULL,
  platform text,
  status text NOT NULL CHECK (status IN ('fetched', 'listed', 'unsupported', 'other_platform', 'failed', 'error',
                                         'deferred')),
  reason text,
  page_url text,
  docs jsonb,              -- [{"name", "url", "fetched": bool, "error": str|null}] as the platform lists them
  set_sha text,            -- sha256 over the downloaded files (name, sha256); NULL when none was downloaded
  attempts int NOT NULL DEFAULT 1,
  checked_at timestamptz NOT NULL);
-- one paid extraction per (tender, document set, model), failures included: the spend ledger (D10, budget)
CREATE TABLE IF NOT EXISTS doc.extraction(
  tender_id text NOT NULL,
  set_sha text NOT NULL,
  model text NOT NULL,
  status text NOT NULL CHECK (status IN ('ok', 'invalid', 'refusal', 'truncated', 'no_text')),
  schema_id text NOT NULL,
  fields jsonb,
  dropped int NOT NULL DEFAULT 0,
  pages int, truncated_pages int,
  calls int NOT NULL DEFAULT 0, input_tokens int NOT NULL DEFAULT 0, output_tokens int NOT NULL DEFAULT 0,
  usd numeric(10, 6) NOT NULL,
  at timestamptz NOT NULL,
  PRIMARY KEY (tender_id, set_sha, model));
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'serve') THEN
    GRANT USAGE ON SCHEMA doc TO serve;
    GRANT SELECT ON doc.tender, doc.extraction TO serve;
  END IF;
END $$;
-- api_error (2026-12-11): an API failure after a billed call; the row keeps its spend and is retried (docs.extract)
ALTER TABLE doc.extraction DROP CONSTRAINT IF EXISTS extraction_status_check;
ALTER TABLE doc.extraction ADD CONSTRAINT extraction_status_check
  CHECK (status IN ('ok', 'invalid', 'refusal', 'truncated', 'no_text', 'api_error'));
