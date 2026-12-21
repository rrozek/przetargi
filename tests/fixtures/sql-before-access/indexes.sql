-- Indexes over schema.sql's tables that only make reads faster: applied with it and by `migrate`, not in the fingerprint, so a
-- new one is built on the stored index in seconds instead of reading every page again (~40 min). Forward-only, idempotent.

-- the newest publication (cards.make, report.dataAsOf): without it the planner reads the whole table, 15 s on the small host
CREATE INDEX IF NOT EXISTS notice_published ON notice(published_at);
-- report.comparablesMany reads a whole CPV division of awarded lots, scattered over the table: every column it reads is in the
-- index, so it never opens the table (main_cpv itself too: an index on an expression of it is not enough for the planner)
CREATE INDEX IF NOT EXISTS result_lot_award_read ON result_lot(left(main_cpv, 2), published_at)
  INCLUDE (main_cpv, order_type, buyer_id, offers, winning_pln, lowest_pln, estimate_pln, price_weight, winner_id, winner_name,
    bzp_number, part_no) WHERE outcome = 'award';
