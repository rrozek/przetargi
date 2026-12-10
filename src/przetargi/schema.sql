-- The tender index (schema bzp): derived from the raw pages, rebuildable (docs/architecture.md). Idempotent: applied by
-- `przetargi ingest` under db.exclusive. A changed view definition needs `ingest --rebuild` (IF NOT EXISTS never
-- replaces it). Money is numeric(15,2): exact grosze (ADR 0001 § 2.1).
CREATE SCHEMA IF NOT EXISTS bzp;
SET LOCAL search_path TO bzp;

CREATE TABLE IF NOT EXISTS ingested(path text PRIMARY KEY, rows int, day_done int);
CREATE TABLE IF NOT EXISTS notice(bzp_number text PRIMARY KEY,
  notice_type text NOT NULL CHECK(notice_type IN ('ContractNotice','TenderResultNotice','NoticeUpdateNotice')),
  tender_id text NOT NULL, object_id text NOT NULL,
  published_at timestamptz NOT NULL, deadline_utc timestamptz,
  order_type text, main_cpv text, cpvs text, buyer_name text, buyer_id text, province text, title text,
  parsed int NOT NULL DEFAULT 0, platform_url text, description text, conditions_text text,
  conditions_status text CHECK(conditions_status IN ('stated','pointer_only','none')),
  wadium_required int, wadium_text text, wadium_pln numeric(15,2),
  duration_days int,              -- CN 4.2.10 contract duration (bzp.duration_days)
  cn_number text,                 -- result 2.14: the CN it names; only for the report's join check
  non_pln int NOT NULL DEFAULT 0, -- money fields in another currency (stored as NULL)
  page_path text NOT NULL);
CREATE INDEX IF NOT EXISTS notice_tender ON notice(tender_id, notice_type, published_at);
CREATE INDEX IF NOT EXISTS notice_deadline ON notice(notice_type, deadline_utc);  -- cards.open_cns
CREATE TABLE IF NOT EXISTS lot(bzp_number text, part_no int, estimate_pln numeric(15,2), price_weight double precision,
  weight_mode text, outcome text CHECK(outcome IN ('award','cancelled','unresolved')), cancel_reason text,
  offers int, lowest_pln numeric(15,2), winning_pln numeric(15,2), winner_name text, winner_id text,
  contract_pln numeric(15,2), PRIMARY KEY(bzp_number, part_no));
CREATE TABLE IF NOT EXISTS cpv(code text PRIMARY KEY, name text);  -- names as BZP's cpvCode spells them
CREATE TABLE IF NOT EXISTS criterion(bzp_number text, part_no int, idx int, name text, weight double precision,
  is_price int, PRIMARY KEY(bzp_number, part_no, idx));

-- the only result↔CN join (I9, rules in docs/architecture.md); created empty, so the first db.refresh is plain
CREATE MATERIALIZED VIEW IF NOT EXISTS result_lot AS
SELECT r.bzp_number, r.tender_id, r.published_at, r.main_cpv, r.cpvs, r.buyer_name, r.buyer_id, r.province, r.title,
  r.order_type, r.cn_number, l.part_no, l.outcome, l.cancel_reason, l.offers, l.lowest_pln,
  l.winning_pln, l.winner_name, l.winner_id, l.contract_pln,
  r.cn AS cn_bzp_number, c.part_no AS cn_part_no, c.price_weight, c.weight_mode,
  COALESCE(ce.estimate_pln, l.estimate_pln) AS estimate_pln,
  CASE WHEN ce.estimate_pln IS NOT NULL THEN 'cn' WHEN l.estimate_pln IS NOT NULL THEN 'result' END AS estimate_src
FROM (SELECT n.*,
        (SELECT bzp_number FROM notice x WHERE x.tender_id = n.tender_id AND x.notice_type = 'ContractNotice'
         ORDER BY x.published_at DESC LIMIT 1) AS cn,
        (SELECT count(*) FROM lot WHERE lot.bzp_number = n.bzp_number) AS r_parts,
        (SELECT count(*) FROM lot WHERE lot.bzp_number =
           (SELECT bzp_number FROM notice x WHERE x.tender_id = n.tender_id AND x.notice_type = 'ContractNotice'
            ORDER BY x.published_at DESC LIMIT 1)) AS cn_parts
      FROM notice n WHERE n.notice_type = 'TenderResultNotice') r
JOIN lot l ON l.bzp_number = r.bzp_number
LEFT JOIN lot c ON c.bzp_number = r.cn AND (c.part_no = l.part_no OR r.cn_parts = 1)
LEFT JOIN lot ce ON ce.bzp_number = r.cn AND ce.part_no = l.part_no AND (r.cn_parts > 1 OR r.r_parts = 1)
WHERE NOT EXISTS (SELECT 1 FROM notice n2 JOIN lot l2 ON l2.bzp_number = n2.bzp_number
  WHERE n2.tender_id = r.tender_id AND n2.notice_type = 'TenderResultNotice' AND l2.part_no = l.part_no
    AND (n2.published_at, n2.bzp_number) > (r.published_at, r.bzp_number))
WITH NO DATA;
CREATE UNIQUE INDEX IF NOT EXISTS result_lot_part ON result_lot(tender_id, part_no);  -- REFRESH … CONCURRENTLY needs it
-- report.comparables: one literal statement per prefix length, so a prepared (generic) plan still matches these
CREATE INDEX IF NOT EXISTS result_lot_award_cpv4 ON result_lot(left(main_cpv, 4), published_at) WHERE outcome = 'award';
CREATE INDEX IF NOT EXISTS result_lot_award_cpv2 ON result_lot(left(main_cpv, 2), published_at) WHERE outcome = 'award';
