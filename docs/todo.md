# TODO

Ideas and known gaps to come back to. Not scheduled.

## Claude Code as a named client (UX review, 2026-12-18)

The invite mail and the panel name only claude.ai and the Claude desktop app: Claude Code was never connected for
real (ADR 0001 risk 41), `architecture.md` calls it not an allowed client and the landing's test guards against it.
Once it connects live (OAuth through `/mcp`, each tool called once), add it back in the mail, `AccountModel` and
`ConnectSteps` (with `claude mcp add --transport http przetargi <MCP_RESOURCE_URL>`), the landing and its test.

## platformazakupowa.pl: their public CSV, and a paid API (operator's answer, 2026-12-18)

The operator allows no automated retrieval but their published public CSV (ADR 0002 D11, mode `link`).
- The CSV as an allowed source: read the terms on `platformazakupowa.pl/strona/api` first (by hand, not by a script),
  then decide; source attribution is required wherever its data shows. It may carry below-threshold tenders that are
  not in BZP (a new pool of tenders, not documents).
- A paid API: when the operator sends its terms, the owner decides; only an agreement moves the platform out of
  `link` (the adapter's `find` is kept for that).

## References and partnerships between users (owner idea, 2026-12-18)

The app could help collect references and let firms that use it work together: after a tender done with another
firm, link as partners, give each other references for work one really ordered from the other, and bid together.

What the law allows (exploration 2026-12-18; check against the current consolidated Pzp before building):
- A reference (dowód należytego wykonania) comes from whoever the work was done for: the buyer, or a main contractor
  for its subcontractor. The app never issues one itself.
- A reference for work not done is a crime (art. 297 kk) and an exclusion ground (art. 108, 109 Pzp).
- Joint bids: a consortium (art. 58, 117 Pzp; each member counts only its own part) or relying on another firm's
  capacity (art. 118 Pzp; that firm must perform the part, in practice as a subcontractor).
- The app must never show one user that another prepares a bid for the same tender (bid rigging, art. 305 kk).

Possible steps, small first:
1. After a bid is marked won, remind the person to ask the buyer for a reference or an acceptance protocol, with a
   draft request.
2. A "consortium member" reference kind with "my scope and the value of my part" (see the bug below).
3. A draft reference from a main contractor for its subcontractor, to sign.
4. Later, needs the owner's decision, a lawyer's opinion and a privacy change: a shared "done together" record both
   sides confirm, finding a partner for a tender, a subcontracting exchange (consent to be visible to other users).

## Bug: consortium references count the whole contract value

`src/eligibility.ts` can count the whole value of a consortium contract; only the part the firm performed counts
(§ 9 ust. 3 of the rozporządzenie on podmiotowe środki dowodowe; CJEU C-387/14). Needs a "value of my part" field.
