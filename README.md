# przetargi & dotacje

Two sites for small Polish companies, used from your own AI assistant (Claude or ChatGPT) and a web panel:

- **[tenders.dziub.io](https://tenders.dziub.io)**: public tenders worth bidding on. Every day it reads the notices in BZP (Biuletyn
  Zamówień Publicznych) and Baza Konkurencyjności and picks the open ones that fit your company, with what similar tenders cost, how many
  offers they got and who won.
- **[grants.dziub.io](https://grants.dziub.io)**: grants for companies. Open and planned calls from the EU funds portal, NCBR, BGK and
  small EU project grants, and help with the application, question by question.

> **Po polsku.** Przetargi i dotacje dopasowane do Twojej firmy. Opisujesz firmę w rozmowie ze swoim asystentem AI, a on wybiera,
> co ma sens, i mówi dlaczego. Niczego za Ciebie nie wysyła: ofertę i wniosek składasz samodzielnie.
> Zamknięta beta, potrzebny kod zaproszenia.

## Start

1. Get an invite code from the person who runs the service, and create an account on the site.
2. Connect your assistant: the panel gives the address and the steps. Claude works on a free account; ChatGPT is proven on Plus.
3. Tell it „Skonfiguruj mój profil przetargów” or „Znajdź dotację dla mojej firmy”.

One account works on both sites, with an invite code for each. What is stored about you and for how long:
[privacy policy](https://tenders.dziub.io/privacy).

## Limits

- Above-threshold EU tenders (TED) are not covered.
- Participation conditions often sit only in the tender documents. We read them where the buyer's platform allows it; elsewhere the
  tender says so.
- Price ranges come from past winning prices and can be wide. Each shows its source.

## For developers

TypeScript on Node 26, Postgres, React. `./setup.sh` installs everything and runs the tests.

| Where | What |
|---|---|
| `CLAUDE.md` | dev stack, tests, lint rules, privacy hooks |
| `docs/architecture.md` | how it works, MCP tools, rules the code is held to |
| `docs/adr/` | decisions and their reasons |
| `docs/data-sources.md` | facts about the BZP API |
| `deploy/README.md` | running your own instance (in Polish) |

License: MIT.
