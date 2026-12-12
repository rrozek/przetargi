# ADR 0003: help with bidding, chunk 1 (buyer history, company dossier, bid plan, tracked bids)

Status: accepted by the orchestrator under the owner's brief of 2026-12-12 ("jako orchestrator procesu zajmij się
decyzjami co warto teraz wdrażać a co nie"); the owner may revert the whole chunk.

## Context

Companies that look at public tenders mostly do not bid, and those that bid lose many offers on formal errors (wadium
late or in the wrong form, wrong signature, a missed change of the SWZ). A tender alert alone does not raise bidding;
information on how a buyer behaves does. Owner decisions of 2026-12-12: the owner is the first user; no mailbox and no
platform accounts on our address ("userowi będziemy przygotowywać drafty a on będzie nam przesyłał korespondencję przez
mcp"); a company dossier is approved and stated in /privacy; nothing is billed during the trial. Submitting and signing
stay with the user (2026-12-09).

## Decision

- **Buyer history (AC1):** `niche_stats(cpv, buyer_id)` counts every outcome, splits cancellations into no offers /
  price over budget / all offers rejected / other (`report.cancel_kind`), and shows the buyer's own row next to the
  niche baseline. `report.cells` keeps the `MIN_N` rule. No new tool.
- **Company dossier (AC2):** table `app.dossier`, versioned like the profile (5 kept), validated by `profile.DOSSIER`
  with NIP/REGON checksums; people are a role with qualifications, without names. Kept out of the profile: a profile
  write replaces the whole document and its company text feeds every card brief and `_company_sha`.
  Tools `get_dossier`, `update_dossier`, `delete_dossier`.
- **Bid plan (AC3):** `bid_plan(bzp_number)` from `bids.plan`, pure: offer deadline from the deciding notice (update
  notices included), the question day under art. 284 ust. 2 Pzp counted cautiously (end of day D−5, Polish time,
  marked as an estimate) and ust. 5 when an update moved the deadline later, wadium (art. 97 ust. 5, 7, 10), accepted
  signatures (art. 63 ust. 2 Pzp, art. 78¹ § 1 KC), extracted document fields, gaps against the dossier. Every date is
  a sourced `cards.Num`. Law quoted from Dz.U. 2026 poz. 793 (Pzp) and poz. 795 (KC).
- **Tracked bids and letters (AC4):** table `app.bid` of append-only jsonb lines (`bids.LINE`: a status or a forwarded
  letter) keyed by `tender_id`, so a bid outlives the tender's closing. Tools `track_bid`, `add_letter`, `my_bids`,
  `forget_bid`; a letter's deadline, given in Polish time (`RRRR-MM-DD[ GG:MM]`, a bare day meaning its end), is
  stored as an ISO time with offset. The status the user states and the BZP result (`bzp.names_company`: the winner id against the dossier's
  NIP or REGON, whole digit runs, `null` when not comparable) are two keys, never merged and never stored.
- **Drafts** are written by the user's agent from the plan, dossier and letters; the server gives a short brief.
- **Fence:** `Reply.bzp` becomes `Reply.untrusted`; the dossier, letters and notes are served only inside `<dane_bzp>`.
- **/privacy (AC5)** states the dossier and letters, their retention (until the user deletes them or the account) and
  that they never reach the extraction API.

## Invariants (proposal until the owner signs) and enforcement

1. Own data only — `store.UserStore`; a closed tender's plan only through the caller's own `app.bid` rows.
2. Deleted with the account — `UserStore.delete` covers every `app` table with `user_id`; a named grant block makes the
   new tables usable on their first apply.
3. Person's and buyer's text is data — `Reply.untrusted` → `cards.fence_json`; letters are read only by `bid_plan` and
   `my_bids`.
4. Statistics carry source and n, none below `MIN_N` — `report.cells`.
5. The server never submits, signs or contacts a buyer — no network code added; the brief says it.
6. The two "won"s stay apart — separate keys, computed at read time.
7. Every deadline has a source — `cards.Num` refuses an empty source.
8. The dossier and letters never reach the extraction API — extraction takes document pages only.
9. A refused write keeps the previous state — bytes, schema, checksums, then the write.

## Commit plan

Rename `Reply.bzp` → cancellation kinds and all outcomes in `niche_stats` → deadline source in `cards.OPEN` →
winner id matching → dossier and bid storage → `bids.plan` → MCP tools → /privacy → docs.

## Tests

T1 cancellation kinds on captured reasons; T2 winner id matching on captured ids; T3 question day across midnight and
DST; T4 plan gaps from the dossier; T5 buyer against niche and `MIN_N`; T6 deadline from the latest update, a tracked
bid after closing; T7 BZP outcome apart from the stated status, forget; T8 dropped (`docs` reads no `app` table:
no code path to pin); T9–T12 extend the isolation, account deletion, role grant and fence/bounds tests.

## Rejected

A separate `buyer_outlook` tool (duplicates `niche_stats`); dossier inside the profile (silent loss on a profile
write, invalidates assessments); a second fence tag; storing the procedure type now (full index rebuild for ~0.2% of
notices); deadline − 96 h (later, unsafe reading); NIP equality only (misses ~24% of winner ids); hard caps under a
per-user lock (soft caps suffice, like `MAX_RATED`); server-side drafting (extraction budget); a mailbox (owner,
2026-12-12).

## Open risks

- The question day is an interpretation (D−5); the owner or a lawyer confirms it.
- "Tryb podstawowy" is assumed (no procedure column; ~0.2% of notices use another mode).
- A consortium win is named by its lead only; a partner sees "not you"; PESEL-shaped ids give `null`.
- Cancellation kinds are a regex over free text; the tail is "inne".
- Quoted law goes stale on a new consolidated text or an amendment of art. 63, 97, 266, 284.
- Third parties in the dossier: no name field, but free text may hold names; controller/processor role undecided.
- A restore brings back a dossier or bids deleted after the backup (tombstones are per account only); /privacy and
  the runbook say so. Telling the users after a restore is an owner decision (proposal, unapproved).
- A forwarded letter may talk the agent into `forget_bid` or `delete_dossier`; the damage is the caller's own rows.
- Caps are soft (like `MAX_RATED`).
- Ingest is daily; changes published only on a platform are not seen (stage 5).
- References live in the profile and in the dossier and can diverge.
- Outside this chunk: `niche_stats` serves raw winner ids, some PESEL-shaped, while /privacy says NIP or REGON.
