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

## 4a. One company, both sites (owner, 2026-12-22: "te dane powinny być współdzielone pomiędzy aplikacjami … w razie jakichś braków dopytujemy")

What the person said about the company on one site is read by the other, never written by it: the agent translates it
into the other site's shape and saves it there only after the person's „tak”, asking only for what is missing.

- `grants_start` serves `twoja_firma`: the dossier's `firma` and `finanse` and the tenders profile's `company` texts and
  provinces (by name), cut to about 7 000 characters (ADR 0007 § 7).
- `get_profile` serves `z_dotacji`: the grants company's legal form, PKD, founding year, staff, turnover, plans,
  provinces and the newest facts, cut to about 6 500 characters. With no profile the interview's first question
  becomes a confirmation of it, and the person's answer goes into `company`; with one it is context only. The plans
  and their provinces are the company's investments, not its market: never carried into `core` or `region`.
- `find_grants` with no province takes the plans' provinces, else the tenders profile's `region`.
- `get_dossier` serves `z_dotacji` too: without a dossier the interview confirms what is there instead of asking, with
  one the agent proposes what is missing (e.g. the turnover) and saves it after the person's „tak”.
- Both panels show the other site's company data read-only (`shared`, `src/company-facts.ts`), with a link to the
  other panel for an account of both.
- Within `MAX_REPLY`: `grants_start` lists the applications nearest deadline first and drops those with the furthest
  deadline (their ids in `pozostale_wnioski`, inside the fence); `get_profile` and `get_dossier` serve the person's own
  data whole and drop `z_dotacji` with its instruction only when that brings the reply within the limit.
- Each site's agent hears of the other (`service.otherSite`, at `grants_start` and `get_profile`): for an account of
  both, the other connector's address and that the company data is shared; otherwise only that the site exists and an
  invite code opens it, to say only when the person asks about it.
- The privacy policy (2026-12-22) names both reads. Open risk: a stored profile alone can pass `MAX_REPLY` (up to 64 kB);
  that was so before.

## 5. Merge (before the first invite: owner, 2026-12-21, "Robimy scalanie a potem wyślę kody do kolegi")

Signed in as A, the person starts the merge and signs in as B in the same browser; the page names both accounts and what moves, and needs both live
sessions to confirm. One SQL transaction locks both users, refuses when both hold data of the same product, moves every `app` row, keeps recording
off if either had it off, and tombstones and deletes B. Only A's sign-in works afterwards; the page says so first.

Built 2026-12-21 (task 4) as follows.

**Flow** (`auth/src/merge.mjs`, `/merge` on both sites, from the panel's quiet footer link „Mam drugie konto: połącz”). A is the account the
browser is signed in as on this site; it stays. On `/merge` the person signs in as B with B's password, or „Kontynuuj z Google”. B's sign-in
never becomes the browser's session: the service runs Better Auth's sign-in itself without the browser's cookies, removes Better Auth's session
cookies from the answer, shortens B's new session to ten minutes from its creation, and puts its token in the merge cookie, sealed (HMAC-SHA256
under `BETTER_AUTH_SECRET`) together with A's session id and the time. For Google, `/api/auth/callback/google` is taken over only when Better
Auth sends it on to `/merge`, and only when the browser's session is A's and the sealed cookie names that session with no B yet; any other
callback for `/merge` ends the session it created and signs in nobody (`/merge?error=expired`, the page says to start again). The confirmation
page names both e-mails, what moves (per product, from `app.merge_preview`), how each signs in, that B's sign-in stops working, that B's Claude
connection is lost, and that it cannot be undone. „Scal konta” posts both account ids; „Anuluj” ends B's merge session and goes back to the
panel. The cookie is `__Host-przetargi_merge` on https (`przetargi_merge` on the plain-http test stack), `Path=/`, `HttpOnly`, `SameSite=Lax`, ten
minutes.

**Enforcement points, each with a test and a mutant** (S4): the request's `Origin` is this site's own origin (403 otherwise, nothing read); A's
session is live; the sealed cookie verifies, is younger than ten minutes, and names A's current session id (another browser of A, or a cookie
from before A signed in again, is refused); B's session is live and was created at most ten minutes ago; the posted ids are A's and B's (else
the page is shown again for the accounts signed in now, 409); B is not A. Only then `app.merge(A, B)`.

**Data**, defined per table (`app.merge_rules()`, the only list): a product's data is any row of its tables. Tenders: `assessment`, `bid`,
`card_set`, `dossier`, `feedback`, `market_report`, `profile`, `report`. Grants: `grant_application`, `grant_company`, `grant_item`. Not data of a
product, moved to A: `shared_conversation`, `tool_call`. Not data, united: `access`, `terms_acceptance` (A keeps each of its own rows and gets
each of B's it does not have, with the time B accepted), `recording`. Access alone, accepted documents, the call log and shared conversations never block a merge.

**The transaction** (`app.merge`, `SECURITY DEFINER`, executable by role `auth` and the owner): advisory user locks of both ids, the smaller
first (the lock every write and `delete` takes), then both `auth."user"` rows `FOR UPDATE` in id order; neither tombstoned and both present, else
`gone`. Every table of schema `app` with a `user_id` column is read from the catalogue: one without a rule raises an error, so the merge fails
closed and changes nothing until it gets one. Both holding data of one product: `conflict:<product>`, nothing written, the page says „Nie scalamy
kont, które mają dane w tym samym serwisie” and names the product. Otherwise every data and moved row gets `user_id = A`; access and acceptances
are united; recording off on either account sets A's off and clears the recorded content (`full_args`, `reply`, `context`) of every call of A
(B's are A's now); B's united rows, every invite row holding B's address (used or not, as account deletion erases them: the privacy policy deletes B with its address), B's queued mail and reset links are deleted; `auth."user"` B is deleted (sessions, Google and password
sign-ins, OAuth consents and tokens cascade); the tombstone `app.deleted_user(B, merged_into = A)` is written. B's auth account is deleted in the
same transaction, so there is no state in between to retry. A token of B still within its lifetime is refused: B has no access row (S1), and a
write of B finds the tombstone.

**Backups.** The auth service cannot reach S3, so `deploy/tombstones.sh` copies every merge to `PRZETARGI_S3_BACKUP/merged/<epoch ms>/<B>/<A>`
before every backup and, with the stack stopped, before a restore replaces the database. `restore.sh` replays them oldest first, then the
deletions. The rule (`przetargi merge-replay B A`, decided 2026-12-22 from the privacy policy's promise that B never comes back from a backup):
B in the restored database and the merge done again: merged. B there and the merge cannot be done again (both hold data of one product, A gone
or tombstoned): B is deleted all the same (`merge-replay: NOT REPLAYED`, ids only: the privacy policy does not cover using B's address after
the merge), and `restore.sh` ends with `restore: N merge(s) could not be replayed; B deleted: <B> (into <A>[, now <C>]) …`, `now` naming where
A was merged on later (the `merged/` keys), also when it fails later or that replay itself fails after its line (its exit code is kept, the
line and the name collected, then it stops). A B, or a `now` target, with a tombstone in `deleted/` is left out of it. Whether and how anyone
is told is the owner's decision, case by case (open risk: the privacy text does not describe it; runbook, Odtworzenie). B with no auth
account but app rows and no tombstone (a replay that failed between deleting B's account and its rows) is deleted and named the same way on
the rerun. B not in the restored database
(made after the backup, merged or deleted before it), or B = A: nothing, and nothing printed. `delete-user.sh` also tombstones every account merged into the one deleted, also
through an earlier merge (`przetargi merged-into`), so S8 holds for a backup from before a merge.

**Threat model.**
- *A sibling subdomain setting cookies* (cookie tossing): on https the merge cookie is `__Host-`, which a sibling cannot set; a cookie it set
  anyway under the plain name is not read; the value is sealed and bound to A's session id. A sibling could still plant its own session cookie
  for this host only if it controlled a cookie name the browser sends here; the page names both e-mails before anything happens, so a browser
  signed in as the wrong A is visible. Recorded as an open risk: a sibling subdomain the owner does not control should not exist on the domain.
- *A stolen or stale session*: B must sign in during the flow (a fresh session, at most ten minutes, made by this flow); a stolen B session
  cookie is not enough, as the merge reads B only from the sealed cookie. A stolen A session alone moves nothing out of B; with B's password
  as well, the thief controls both accounts anyway.
- *CSRF*: the exact `Origin` on every POST, `SameSite=Lax` cookies, and the posted ids must equal the accounts signed in.
- *A person talked into merging*: no code or link merges anything; the person must sign in to both accounts in one browser and confirm a page
  that names both e-mails, who stays and that it cannot be undone (the typed-code variant is rejected, § 8).
- *Two merges racing*: the advisory locks in id order, then the user rows in id order; the second finds B tombstoned or gone (`gone`), no
  deadlock (tested).
- *A merge racing a deletion*: both take the same exclusive user lock; whichever comes second finds the tombstone; nothing of B is left either way
  (tested).
- *A merge racing an agent's write*: writes take the user lock shared and check the tombstone; a write of B waiting on the merge stores nothing,
  one of A lands after it (tested).
- Residual: a merge after the last backup is lost when the database itself is lost (not restored from it): both accounts come back as they were in
  the backup, each with its own data and sign-in; nobody else gets in.

## 6. Invariants

| | Invariant | Enforced by, and the test |
|---|---|---|
| S1 | No access row, no tool, panel or data | the worker, `/panel` and `/connection`; an account × endpoint matrix |
| S2 | One unused code of that product per access | one `UPDATE` in `app.join`; two concurrent uses, wrong product |
| S3 | No new access without the recorded acceptance | the same transaction; `/join` and sign-up without the box |
| S4 | A merge proves control of both accounts | two live sessions in one request; a stale one is refused (`tests/auth/merge.test.ts`, `tests/auth-merge.test.ts`) |
| S5 | A merge is all or nothing and loses nothing | one transaction; tables listed from the catalogue, a conflict changes nothing (`tests/merge.test.ts`) |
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
