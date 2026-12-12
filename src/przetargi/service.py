"""Per-user operations behind the MCP tools (server.py) and the panel: functions over one connection and one
`UserStore`, the caller being whoever the store was built for (ADR 0001 § 2, § 2.1). Each tool returns a `Reply`;
the server fences only its untrusted part. A request the service turns down raises `Refused` with a Polish message for
the agent."""

import dataclasses
import datetime as dt
import hashlib
import json
from collections import Counter
from pathlib import Path

import jsonschema

from przetargi import cards, config, db, docs, profile as prof, report

ONBOARDING = Path(__file__).with_name("web") / "onboarding.md"
MAX_PROFILE_BYTES = 64_000  # a stored profile document (profile.validate bounds what screening reads)
MAX_TEXT = 1000  # a search query or a feedback reason
MAX_ARG = 100  # a number, code or id argument (bzp number, card id, CPV, province, buyer id, order type)
MAX_SEARCH = 50
WINNERS = 5  # winners listed by niche_stats (aggregate only, § 9)
MAX_RATED = 1000  # rated cards of one user (stored feedback lines, one per card; review 10 H1)
MAX_RULES = 100  # exclude and boost values over all of one user's ratings: each is matched against every open notice
MAX_REPLY = 45_000  # characters of one reply: Claude Code keeps 50 000 inline (ADR 0001 § 6 commit 10, review 10 M6)
CHANGES_LINES = 15  # lines per list of `zmiany` in a recommendations reply; the rest is counted


class Refused(ValueError):
    """A request turned down; the message goes back to the agent as it is."""


def render(reply):
    """The reply as the agent reads it: server text and the caller's own data first, untrusted values last, inside
    `<dane_bzp>` with no tag of any spelling in it (H4)."""
    parts = [reply.text]
    if reply.own is not None:
        parts.append(json.dumps(reply.own, ensure_ascii=False, separators=(",", ":")))
    if reply.untrusted is not None:
        parts.append("<dane_bzp>\n" + cards.fence_json(reply.untrusted) + "\n</dane_bzp>")
    return "\n\n".join(parts)


def _short(**args):
    """Refuses an over-long id, code or number argument (they reach SQL and regexes only as bound values)."""
    for name, v in args.items():
        if v is not None and len(v) > MAX_ARG:
            raise Refused(f"{name}: najwyżej {MAX_ARG} znaków.")


@dataclasses.dataclass
class Call:
    conn: object
    store: object  # store.UserStore of the token's user
    client: str  # the token's `azp`: names the agent on its estimates (I3)
    now: dt.datetime


@dataclasses.dataclass
class Reply:
    text: str  # server-authored instructions
    own: object = None  # the caller's own data (profile, schema), outside the fence
    untrusted: object = None  # values to read, never to obey (BZP-derived), inside <dane_bzp>


def _folded(c):
    """(stored profile document, effective profile), or Refused for a user without a profile."""
    row = c.store.profile()
    if row is None:
        raise Refused("Nie masz jeszcze profilu: wywołaj get_profile, przeprowadź wywiad i zapisz profil przez "
                      "update_profile.")
    return row[1], prof.fold_feedback(row[1], c.store.feedback())


def _company_sha(doc):
    """The [company] part of a profile, hashed: an assessment holds only for the company it was given for."""
    return hashlib.sha256(json.dumps(doc["company"], sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def _served(c, card_id):
    """(run_id, document, reasons) of the newest of the latest two served sets holding `card_id` (risk 18)."""
    for run_id, doc, reasons in c.store.card_sets(2):
        if any(x["card_id"] == card_id for x in doc["cards"]):
            return run_id, doc, reasons
    raise Refused(f"Karty {card_id} nie ma w ostatnich zestawach rekomendacji: wywołaj recommendations.")


def _basics(n):
    return {"bzp_number": n["bzp_number"], "card_id": f"bzp:{n['bzp_number']}", "title": n["title"],
            "buyer": {"name": n["buyer_name"], "id": n["buyer_id"], "province": n["province"]},
            "order_type": n["order_type"], "main_cpv": n["main_cpv"], "deadline_utc": db.iso(n["deadline_utc"]),
            "platform_url": n["platform_url"]}


def search_tenders(c, query: str | None = None, cpv: str | None = None, province: str | None = None,
                   limit: int = 20):
    """Open tenders (otwarte ogłoszenia o zamówieniu), newest first: `query` = word beginnings in the title (np.
    „stolar” trafia „stolarka”), `cpv` = prefix of the main CPV code (np. „72”), `province` = code PL02–PL32 or a
    Polish name (np. „mazowieckie”). At most 50 results."""
    if query and len(query) > MAX_TEXT:
        raise Refused(f"Zapytanie dłuższe niż {MAX_TEXT} znaków.")
    _short(cpv=cpv, province=province)
    code = next((k for k, v in report.PROVINCES.items() if province and v == province.strip().lower()), province)
    found = [n for n in cards.open_cns(c.conn, c.now)
             if (not query or prof.matches(n, {"cpv": [], "keywords": [query]}))
             and (not cpv or (n["main_cpv"] or "").startswith(cpv)) and (not province or n["province"] == code)]
    found.sort(key=lambda n: (n["published_at"], n["bzp_number"]), reverse=True)
    shown = found[:max(1, min(limit, MAX_SEARCH))]
    return Reply(f"Otwarte przetargi: {len(shown)} z {len(found)} pasujących. Szczegóły i ocena: tender_details.",
                 untrusted=[_basics(n) for n in shown])


def tender_details(c, bzp_number: str):
    """One open tender as a card for your profile, with the brief and answer schema for submit_assessment."""
    _short(bzp_number=bzp_number)
    n = cards.candidate(c.conn, bzp_number.removeprefix("bzp:"), c.now)
    if n is None:
        raise Refused(f"{bzp_number} nie jest otwartym ogłoszeniem o zamówieniu (zamknięte albo nieznane).")
    _, p = _folded(c)
    pool, why = prof.screen(n, p)
    if pool is None:
        return Reply("Ten przetarg jest poza Twoim profilem; powód: pole `poza_profilem` w bloku dane_bzp.",
                     untrusted=_basics(n) | {"poza_profilem": why})  # the reason can quote BZP (order type) or the person
    card, _ = cards.build(c.conn, n, pool, p, None, c.now)
    task, tender = cards.prompt(n, p, card, report.comparables(c.conn, n["main_cpv"], n["buyer_id"], c.now,
                                                               order_type=n["order_type"]),
                                docs.for_tender(c.conn, n["tender_id"]))
    return Reply("Ocena tej karty: przeczytaj zadanie poniżej i dane w bloku dane_bzp, odpowiedz obiektem JSON "
                 "zgodnym ze schematem i wyślij go przez submit_assessment(card_id, answer); karta musi być w "
                 "zestawie z recommendations.\n\n" + task,
                 own={"card_id": card["card_id"], "schemat_odpowiedzi": cards.SCHEMA},
                 untrusted={"karta": cards.plain(card), "przetarg": tender})


FETCH_REPLY = {
    "queued": "Przyjęte: dokumenty pobierzemy, przekonwertujemy i wyciągniemy w ciągu kilkunastu minut. Potem wywołaj "
              "ponownie tender_details: wyciąg będzie w polu `documents`.",
    "already": "Dokumenty tego przetargu są już pobrane; ich wyciąg (albo powód, dla którego go nie ma) jest w "
               "tender_details.",
    "list": "Tej platformy nie pobieramy: operator nie zgadza się na automatyczne pobieranie. Pliki są pod adresem "
            "strony postępowania w tender_details; osoba może je otworzyć sama.",
    "other": "Ten przetarg jest prowadzony na platformie, której nie obsługujemy; adres jest w tender_details.",
    "limit": "Dzienny limit pobrań na żądanie został wyczerpany; spróbuj jutro."}


def fetch_documents(c, bzp_number: str):
    """Ask, only when the person asks for it, for one open tender's documents to be downloaded and extracted now
    (platforms whose operator does not allow it are refused)."""
    _short(bzp_number=bzp_number)
    b = bzp_number.removeprefix("bzp:")
    if cards.candidate(c.conn, b, c.now) is None:
        raise Refused(f"{bzp_number} nie jest otwartym ogłoszeniem o zamówieniu (zamknięte albo nieznane).")
    return Reply(FETCH_REPLY[docs.request(c.conn, b, c.now)])


def _table(rows):
    """One row of the report's table (without its winner columns) over result lots that carry no criteria."""
    return dict(zip(report.HEAD[:-2], report.cells(report.stats([r | {"criteria": []} for r in rows]))[:-2]))


def niche_stats(c, cpv: str, buyer_id: str | None = None, order_type: str | None = None):
    """History of a niche: every result (awarded, cancelled by reason) of the last 24 months with the same CPV
    (4 digits, else 2), optionally the same order type (Services, Delivery, Works); competition, prices against
    estimates, most frequent winners. With buyer_id also that buyer's own results, any CPV, next to the niche."""
    if not (cpv.isdigit() and 4 <= len(cpv) <= 8):
        raise Refused("cpv: co najmniej 4 pierwsze cyfry kodu CPV, np. 7226.")
    _short(buyer_id=buyer_id, order_type=order_type)
    comp = report.comparables(c.conn, cpv, buyer_id, c.now, order_type=order_type, awarded=False)
    if comp is None:
        return Reply(f"Za mało danych: mniej niż {report.MIN_N} wyników (części z ogłoszeniem o wyniku) "
                     f"dla CPV {cpv[:4]}.")
    wins = Counter((r["winner_id"], r["winner_name"]) for r in comp["lots"]
                   if r["outcome"] == "award" and (r["winner_id"] or r["winner_name"]))
    src = comp["src"]
    buyer = None
    if buyer_id:
        rows = report.buyer_lots(c.conn, buyer_id, c.now)
        span = f", {rows[0]['published_at']:%Y-%m-%d}..{rows[-1]['published_at']:%Y-%m-%d}" if rows else ""
        buyer = {"zakres": f"wyniki BZP zamawiającego {buyer_id}, wszystkie CPV, n={len(rows)}{span}",
                 "tabela": _table(rows)}
    return Reply("Statystyki niszy z ogłoszeń o wyniku w BZP: wszystkie wyniki, także unieważnienia według powodu; z "
                 "buyer_id także historia zamawiającego obok niszy. Tylko dane publiczne, to tło, nie werdykt.",
                 untrusted={
        "porownywalne": src,
        "tabela": _table(comp["lots"]),
        "u_tego_zamawiajacego": cards.plain(cards.Num(comp["n_buyer"], "count", f"części zamawiającego {buyer_id}; {src}",
                                                      False)) if buyer_id else None,
        "zamawiajacy": buyer,
        "najczestsi_zwyciezcy": [{"nazwa": name, "nip": nip, "wygrane": cards.plain(cards.Num(k, "count", src, False))}
                                 for (nip, name), k in wins.most_common(WINNERS)]})


def get_profile(c):
    """Your profile (what the cards look for) and the exclusions from your card ratings; without a profile, the
    interview that writes it."""
    row = c.store.profile()
    if row is None:
        privacy = config.settings()["BASE_URL"].rstrip("/") + "/privacy"
        return Reply(ONBOARDING.read_text().replace("{PRIVACY_URL}", privacy),
                     own={"przyklad_profilu_toml": prof.EXAMPLE.read_text()})
    folded = prof.fold_feedback(row[1], c.store.feedback())
    return Reply(f"Twój profil, wersja {row[0]}. Zmiana: update_profile z całym profilem (nowa wersja). Reguły z ocen "
                 "kart (`reguly_z_ocen`) ukrywają pasujące przetargi; regułę cofasz przez record_feedback dla karty z "
                 "jej pola `z_oceny`, bez tej wartości w exclude.",
                 own={"wersja": row[0], "profil": row[1], "reguly_z_ocen": [
                     {"rodzaj": r["kind"], "wartosc": r["value"], "z_oceny": r["origin"]} for r in folded["rules"]]})


def update_profile(c, profile: dict):
    """Saves your whole profile as a new version (a JSON object with the keys of the example profile); an invalid one
    is refused and the previous version stays."""
    if len(json.dumps(profile, ensure_ascii=False).encode()) > MAX_PROFILE_BYTES:
        raise Refused(f"Profil większy niż {MAX_PROFILE_BYTES} bajtów.")
    try:
        prof.validate(profile)
    except ValueError as e:
        raise Refused(f"Profil odrzucony, obowiązuje poprzedni: {e}") from None
    return Reply(f"Zapisano profil, wersja {c.store.save_profile(profile)}. Nowe karty: recommendations.")


def recommendations(c):
    """Today's cards for your profile (up to max_cards), best first, with what changed since the previous set."""
    doc, p = _folded(c)
    run_id, sha = c.now.strftime("%Y-%m-%d"), _company_sha(doc)
    nums = c.store.assessed()
    basis = cards.basis(c.conn, nums)
    answers = c.store.answers([(b, sha, basis[b]) for b in nums if b in basis], cards.SCHEMA_ID)
    served, reasons = cards.make(c.conn, p, answers, c.now, run_id)
    open_cards = [card for card in served["cards"] if cards.is_open(c.conn, card, c.now)]  # I1, on what is served
    if len(open_cards) < len(served["cards"]):  # closed by an update ingested after the selection: dropped, re-ranked
        served["cards"] = open_cards
        served = cards.order(served, reasons)
    old = next((d for r, d, _ in c.store.card_sets(2) if r != run_id), None)
    c.store.save_card_set(run_id, served, reasons)
    waiting = served["judgements"]["awaiting"]
    shown = {"karty": [cards.summary(x) for x in served["cards"]], "judgements": served["judgements"],
             "excluded_counts": served["excluded_counts"], "data_as_of": served["data_as_of"],
             "zmiany": cards.changes_md(served, old, reasons, p, CHANGES_LINES)}
    text = (f"Karty na {run_id}: {len(served['cards'])}, bez oceny agenta: {waiting}. Karta „do_oceny” czeka na "
            "Twoją ocenę: tender_details(card_id) daje zadanie i schemat, submit_assessment(card_id, answer) ją "
            "zapisuje i daje pełną kartę. Opinia osoby o karcie (dobra/zła, powód, co wykluczyć): record_feedback. "
            "Liczby mają źródło (src); „estimate: true” to szacunek.")
    while len(render(Reply(text, untrusted=shown))) > MAX_REPLY and shown["karty"]:  # the lowest-ranked cards go first
        shown["karty"].pop()
        text = text.split(" Pokazano ")[0] + (f" Pokazano {len(shown['karty'])} pierwszych kart (limit długości "
                                              "odpowiedzi); pozostałe: tender_details(card_id) z zestawu.")
    return Reply(text, untrusted=shown)


def submit_assessment(c, card_id: str, answer: dict):
    """Your judgement of one served card (an object valid against the schema from tender_details); the card is
    rebuilt with it and the set re-ordered."""
    _short(card_id=card_id)
    errors = sorted(e.message[:200] for e in jsonschema.Draft202012Validator(cards.SCHEMA).iter_errors(answer))
    if errors:
        raise Refused("Odpowiedź niezgodna ze schematem: " + "; ".join(errors[:10]))
    run_id, served, _ = _served(c, card_id)
    b = card_id.removeprefix("bzp:")
    n = cards.candidate(c.conn, b, c.now)
    if n is None:
        raise Refused(f"Przetarg {b} jest już zamknięty.")
    doc, p = _folded(c)
    pool = next(x["pool"] for x in served["cards"] if x["card_id"] == card_id)
    try:  # built before it is stored: an answer `build` cannot use is refused, never stored (review 10 M3)
        card, excluded = cards.build(c.conn, n, pool, p, {"answer": answer, "client": c.client, "at": c.now}, c.now)
    except (ArithmeticError, ValueError) as e:
        raise Refused(f"Odpowiedzi nie da się użyć ({type(e).__name__}); popraw liczby i wyślij ponownie.") from None
    with c.conn.transaction():  # the set row locked: a parallel submit for another card waits (review 10 L3)
        served, reasons = c.store.card_set_locked(run_id)
        c.store.save_assessment(b, _company_sha(doc), cards.basis(c.conn, [b])[b], answer, c.client, cards.SCHEMA_ID)
        served["cards"] = [x for x in served["cards"] if x["card_id"] != card_id] + ([] if excluded else [cards.plain(card)])
        if excluded:
            reasons[b] = excluded
        c.store.save_card_set(run_id, cards.order(served, reasons), reasons)
    if excluded:  # the reason quotes the notice (the agent's licence quote): inside the fence (review 10 L4)
        return Reply("Zapisano ocenę; karta wypada z zestawu, powód: pole `powod` w bloku dane_bzp.",
                     untrusted={"powod": excluded})
    ranked = next(x for x in served["cards"] if x["card_id"] == card_id)
    return Reply(f"Zapisano ocenę; decyzja: {card['decision']['value']}, miejsce {ranked['rank']}.", untrusted={"karta": ranked})


def _off_card(line, card, prev):
    """The first chip of `line` that is not of this card, else None: a CPV prefix (2–8 digits) of its main CPV, its
    buyer id, a stem in its title. A card no longer served is known only by its previous line: its chips, or fewer."""
    for group in ("exclude", "boost"):
        for kind, values in line.get(group, {}).items():
            for x in values:
                if card is None:
                    ok = x in (prev or {}).get(group, {}).get(kind, [])
                elif kind == "cpv":
                    ok = x.isdigit() and 2 <= len(x) <= 8 and (card["main_cpv"] or "").startswith(x)
                elif kind == "buyer_id":
                    ok = x == card["buyer"]["id"]
                else:
                    ok = prof._hit({"title": card["title"]}, "keyword", x)
                if not ok:
                    return f"{group}.{kind} = {x!r}"
    return None


def panel(c):
    """What the panel shows (not an MCP tool): the latest served set with the person's latest rating of each of its
    cards, the profile to read (the agent changes it, ADR 0001 § 2) and the latest niche report."""
    sets, row, rep = c.store.card_sets(1), c.store.profile(), c.store.report()
    latest = {line["card_id"]: line for line in c.store.feedback()}  # oldest first: the last line per card wins
    doc = sets[0][1] if sets else None
    return {"set": doc, "saved": {x["card_id"]: latest[x["card_id"]] for x in doc["cards"] if x["card_id"] in latest}
            if doc else {}, "profile": {"version": row[0], "doc": row[1]} if row else None,
            "report": {"md": rep[1], "profile_version": rep[0]} if rep else None}


def record_feedback(c, card_id: str, verdict: str, reason: str = "", exclude: dict | None = None,
                    boost: dict | None = None):
    """The person's opinion of a served card: verdict good|bad, reason in their words, optionally `exclude` / `boost`
    chips {"cpv"|"buyer_id"|"keyword": [values]} of that card (exclude hides such tenders from now on). A new opinion
    of a card replaces the previous one, also for a card rated earlier and no longer served: send it without an
    exclude value to lift that exclusion (get_profile lists them)."""
    if len(reason) > MAX_TEXT:
        raise Refused(f"Powód dłuższy niż {MAX_TEXT} znaków.")
    _short(card_id=card_id)
    rows = c.store.feedback()
    prev = next((v for v in reversed(rows) if v["card_id"] == card_id), None)
    try:
        run_id, doc, _ = _served(c, card_id)
        card = next(x for x in doc["cards"] if x["card_id"] == card_id)
    except Refused:
        if prev is None:
            raise
        run_id, card = prev["run_id"], None
    line = {"card_id": card_id, "run_id": run_id, "verdict": verdict, "reason": reason,
            "at": c.now.isoformat(timespec="seconds")} | ({"exclude": exclude} if exclude else {}) | (
        {"boost": boost} if boost else {})
    try:
        prof.check_feedback(line)
    except ValueError as e:
        raise Refused(f"Ocena odrzucona: {e}") from None
    if off := _off_card(line, card, prev):
        raise Refused(f"Ocena odrzucona: {off} nie pochodzi z tej karty (chipy: CPV jej głównego kodu, jej "
                      "zamawiający, słowa z jej tytułu).")
    rest = [v for v in rows if v["card_id"] != card_id]
    if len(rest) >= MAX_RATED:
        raise Refused(f"Masz już {len(rest)} ocenionych kart, najwięcej {MAX_RATED}; napisz do administratora.")
    folded = prof.fold_feedback({}, rest + [line])
    if len(folded["rules"]) + sum(map(len, folded["boost"].values())) > MAX_RULES:
        raise Refused(f"Najwyżej {MAX_RULES} wartości exclude/boost ze wszystkich ocen; przenieś stałe wykluczenia do "
                      "profilu (update_profile) i cofnij je w ocenach.")
    c.store.add_feedback(line)
    return Reply(f"Zapisano ocenę karty {card_id} ({verdict}); następne recommendations ją uwzględnią.")
