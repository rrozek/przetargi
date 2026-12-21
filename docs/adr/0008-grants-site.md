# ADR 0008: a separate site for grants, over one pool of accounts

Status: accepted 2026-12-21, being built. The owner's words are quoted; everything else is a proposal until approved.

## 1. Context

Owner, 2026-12-21: "wystawic odrebny landing oraz panel dla tego naszego drugiego mcp", "niech to dziala odrebnie, z takim samym mechanizmem
zaproszen i rejestracja/logowaniem przez google", "zasadniczo blizniaczy projekt, oraz niech tam bedzie mozliwosc polaczenia obu kont w razie
potrzeby". On connecting: "jedno konto na oba serwisy. po prostu scalamy je". Address: a sibling subdomain, `<grants-host>`. The first guest, a
partner for marketing and sales, gets an invite to each site.

## 2. Decision

- The two existing images run a second time (`auth-grants`, `app-grants`) with `PRODUCT=grants` and their own `BASE_URL`, on the same database and
  Better Auth secret. Host, cookies, issuer and token audience are separate; accounts are one pool.
- `app.access(user_id, product)` says which site an account may use. An invite code belongs to one product.
- A person who already has an account enters the second code after signing in and gets access added: nothing to merge. Two accounts under two
  addresses are merged into one (§ 5).

Where a difference between the products lives: `auth/src/products.json` (brand, sign-in and consent words, document versions; read by both
services), one `SITES` record in `src/server.ts` (MCP product, panel entry, state), `src/web/grants/` (landing, terms, invite mail), the panel's
second Vite entry, and `.env`/`compose.yaml` (hosts, ports). `GRANTS_MCP_RESOURCE_URL` and the consent page's product branch are deleted.

## 3. Access and sign-up

- `app.join(code, product, user, email, versions)`, one transaction: marks the unused code of that product, writes access and the acceptance of
  that site's terms and privacy versions. The user-create hook and `/join` call it. A code of the other product is refused and stays unused.
- `/join` (signed in, no access): says that the person already has an account on the other site (its e-mail) and that after confirming it is one
  account for both, then the code, the required unchecked terms box with both links, and the button. Never silent (owner, 2026-12-21: "powinienem
  zostać poinformowany o tym że moje konta zostaną scalone"). Signing up with the same Google account lands here.
- Migration: an account with no access row gets tenders, and grants as well if it holds `app.grant_*` rows. No acceptance is invented.
- `/mcp/grants` on the tenders host stops; its data stays with the account, whose owner adds the new address as a connector.

## 4. The panel, first version (read-only)

„Nabory” opens first and needs neither Claude nor company data: title, grant or loan, deadline, region, who may apply, the source's link, and
„Zapytaj Claude” (copies a prompt). Then „Moje wnioski” (status, deadline, open items, saved company facts), „Połącz Claude”, and „Prześlij
rozmowę”, which holds the recording switch (a legal control). The panel and `find_grants` use one selection.

Added 2026-12-21 (owner, after the review of the first panel):
- **Order.** With no region chosen, calls for the whole country come before a region's, after the keys that rank before the place
  (companies may apply, grant before loan, where the words are, calls only for companies); with a region chosen its own calls come first, as
  before. One `select`, so the agent's order changes too.
- **Amounts.** Each card and each `find_grants` row says „Ile można otrzymać” in the source's own words, cut on whole words: the section
  „Poziom …” / „Ile można otrzymać …” that `dofinansowanie_najwyzej` reads, and the pool of the whole call when the source states one (named as
  the whole call's, not one company's). Where the source has neither, „źródło nie podaje”. Nothing is computed, converted or guessed: a
  number not in the source is never shown (ADR 0007: what a call says is the source's).
- **Kind.** A BGK product whose page announces a call is stored as `grant` (ADR 0007 § 3); when its title is „Kredyt …” the panel names it
  „Kredyt z dofinansowaniem” (the subsidy repays part of a credit), never „Dotacja”. The agent's row is unchanged.

## 5. Merge (before the first invite: owner, 2026-12-21, "Robimy scalanie a potem wyślę kody do kolegi")

Signed in as A, the person starts the merge and signs in as B in the same browser; the page names both accounts and what moves, and needs both live
sessions to confirm. One SQL transaction locks both users, refuses when both hold data of the same product, moves every `app` row, keeps recording
off if either had it off, and tombstones and deletes B. Only A's sign-in works afterwards; the page says so first.

## 6. Invariants

| | Invariant | Enforced by, and the test |
|---|---|---|
| S1 | No access row, no tool, panel or data | the worker, `/panel` and `/connection`; an account × endpoint matrix |
| S2 | One unused code of that product per access | one `UPDATE` in `app.join`; two concurrent uses, wrong product |
| S3 | No new access without the recorded acceptance | the same transaction; `/join` and sign-up without the box |
| S4 | A merge proves control of both accounts | two live sessions in one request; a stale one is refused |
| S5 | A merge is all or nothing and loses nothing | one transaction; tables listed from the catalogue, a conflict changes nothing |
| S6 | A token of one site is refused on the other | issuer and audience; `test:auth` both ways |
| S7 | Tenders accounts, connectors and data work as before | migration test on a database built from `main`; a live connector after deploy |
| S8 | Deleting an account erases both products | the `user_id` sweep; `delete-user.sh` covers merged ids |

## 7. Order

1. Access, codes per product, `join`. 2. `PRODUCT`, the second pair of containers, proxy block. 3. Landing, sign-up words, mail, panel. 4. Merge. 5. Deploy
and a walk as a new user (light, dark, 390 px). The owner sends the invites.

Deploy: backup, tenders first and checked, then the grants containers, then the proxy block. Rollback: remove the block and stop the pair. The old
images are not brought back once a grants-only account exists, because they do not check access.

## 8. Rejected

One auth instance with `allowedHosts` (`mcp()` takes one resource and the internal host would need a fallback); two instances in one process
(saves about 150 MB, costs a rewrite of the live auth service); a second database (a second Postgres, and one person gets two accounts by
default); a merge by typed code (someone can be talked into sending it); an invented sample application.

## 9. Open

- Public name: „dotacje”; „granty” may be used for the same thing (owner, 2026-12-21).
- Legal: approved by the owner on 2026-12-21 as three separate items and entered word for word: the grants terms
  (`src/web/grants/regulamin.html`, version 2026-12-21), the privacy policy's additions naming both sites, access per site and the merge (version
  2026-12-21 for both sites), and „konta dotacje” on the grants consent. Still open: a lawyer's review before the beta ends (ADR 0004 § 3.5).
- Memory, measured 2026-12-21 in the evening: 525 MB available, 910 MB of swap used; the running pair takes 150 MB. The nightly peak is
  unmeasured. Fallback: the larger instance the owner approved in advance on 2026-12-10.
- Proven live 2026-12-21 (`tests/auth/sites.test.ts`): a Claude client stored by tenders is linked to the grants resource at its first authorization there, and
  tenders refresh and reconnect as before. The consent is stored per client, not per site: after connecting one site, the next new connection on the
  other shows the consent page once more (measured; a refresh never asks).
- „Odłącz” ends an app's access to both sites, as today. Sign-in attempts are counted per container.
