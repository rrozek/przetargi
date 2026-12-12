"""Help with one bid (ADR 0003): the lines of a tracked tender, the quoted law, and the plan `bid_plan` serves. Pure: the
caller reads the index and `store.UserStore`; nothing here is stored."""

import datetime as dt
import re

from przetargi import bzp, cards, profile

STATUSES = ("rozwazana", "w_przygotowaniu", "zlozona", "wygrana", "przegrana", "wycofana")
LETTER_KINDS = ("wezwanie_do_uzupelnienia", "wezwanie_do_wyjasnien", "wyjasnienia_tresci_swz", "zmiana_swz", "wynik",
                "inne")
MAX_NOTE, MAX_LETTER = 1000, 5000
DATE = r"^[0-9]{4}-[0-9]{2}-[0-9]{2}\Z"
LINE = {"oneOf": [  # one line of app.bid: a status the person states, or a letter they forward
    {"type": "object", "additionalProperties": False, "required": ["rodzaj", "status"], "properties": {
        "rodzaj": {"const": "status"}, "status": {"enum": list(STATUSES)},
        "notatka": {"type": "string", "maxLength": MAX_NOTE}}},
    {"type": "object", "additionalProperties": False, "required": ["rodzaj", "typ", "otrzymane", "tekst"], "properties": {
        "rodzaj": {"const": "pismo"}, "typ": {"enum": list(LETTER_KINDS)},
        "otrzymane": {"type": "string", "pattern": DATE},
        "termin": {"type": "string", "pattern": r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2})?[+-][0-9]{2}:[0-9]{2}\Z"},
        "tekst": {"type": "string", "maxLength": MAX_LETTER}}}]}

PZP_SRC = "Dz.U. 2026 poz. 793, tekst jednolity, stan na 2026-05-25"
_PZP = {  # quoted verbatim; revisit on a new tekst jednolity or an amendment of these articles (ADR 0003, open risks)
    "art_284_2": ("art. 284 ust. 2 Pzp", "Zamawiający jest obowiązany udzielić wyjaśnień niezwłocznie, jednak nie później "
                  "niż na 2 dni przed upływem terminu składania odpowiednio ofert albo ofert podlegających negocjacjom, pod "
                  "warunkiem że wniosek o wyjaśnienie treści odpowiednio SWZ albo opisu potrzeb i wymagań wpłynął do "
                  "zamawiającego nie później niż na 4 dni przed upływem terminu składania odpowiednio ofert albo ofert "
                  "podlegających negocjacjom."),
    "art_284_4": ("art. 284 ust. 4 Pzp", "W przypadku gdy wniosek o wyjaśnienie treści SWZ albo opisu potrzeb i wymagań "
                  "nie wpłynął w terminie, o którym mowa w ust. 2, zamawiający nie ma obowiązku udzielania odpowiednio "
                  "wyjaśnień SWZ albo opisu potrzeb i wymagań oraz obowiązku przedłużenia terminu składania odpowiednio "
                  "ofert albo ofert podlegających negocjacjom."),
    "art_284_5": ("art. 284 ust. 5 Pzp", "Przedłużenie terminu składania ofert, o których mowa w ust. 4, nie wpływa na "
                  "bieg terminu składania wniosku o wyjaśnienie treści odpowiednio SWZ albo opisu potrzeb i wymagań."),
    "art_97_5": ("art. 97 ust. 5 Pzp", "Wadium wnosi się przed upływem terminu składania ofert i utrzymuje nieprzerwanie "
                 "do dnia upływu terminu związania ofertą, z wyjątkiem przypadków, o których mowa w art. 98 ust. 1 pkt 2 "
                 "i 3 oraz ust. 2."),
    "art_97_7": ("art. 97 ust. 7 Pzp", "Wadium może być wnoszone według wyboru wykonawcy w jednej lub kilku następujących "
                 "formach: 1) pieniądzu; 2) gwarancjach bankowych; 3) gwarancjach ubezpieczeniowych; 4) poręczeniach "
                 "udzielanych przez podmioty, o których mowa w art. 6b ust. 5 pkt 2 ustawy z dnia 9 listopada 2000 r. o "
                 "utworzeniu Polskiej Agencji Rozwoju Przedsiębiorczości (Dz. U. z 2025 r. poz. 98)."),
    "art_97_10": ("art. 97 ust. 10 Pzp", "Jeżeli wadium jest wnoszone w formie gwarancji lub poręczenia, o których mowa "
                  "w ust. 7 pkt 2–4, wykonawca przekazuje zamawiającemu oryginał gwarancji lub poręczenia, w postaci "
                  "elektronicznej."),
    "art_63_2": ("art. 63 ust. 2 Pzp", "W postępowaniu o udzielenie zamówienia lub konkursie o wartości mniejszej niż "
                 "progi unijne ofertę, wniosek o dopuszczenie do udziału w postępowaniu o udzielenie zamówienia lub w "
                 "konkursie, oświadczenie, o którym mowa w art. 125 ust. 1, składa się, pod rygorem nieważności, w formie "
                 "elektronicznej lub w postaci elektronicznej opatrzonej podpisem zaufanym lub podpisem osobistym."),
    "art_266": ("art. 266 Pzp", "Do przygotowania i prowadzenia przez zamawiających publicznych postępowania o "
                "udzielenie zamówienia klasycznego o wartości mniejszej niż progi unijne stosuje się przepisy działu II, z "
                "wyjątkiem przepisów art. 83, art. 86, art. 87 ust. 3, art. 88–90, art. 97 ust. 2, art. 124 ust. 1, art. "
                "125 ust. 2 i 6, art. 126, art. 127 ust. 1, art. 129, art. 130, art. 132–188, art. 220, art. 227 ust. 1, "
                "art. 257, art. 264 i art. 265, chyba że przepisy niniejszego działu stanowią inaczej."),
}
PZP = {k: {"przepis": p, "tekst": t, "zrodlo": PZP_SRC + (", w brzmieniu od 2026-07-12" if k == "art_266" else "")}
       for k, (p, t) in _PZP.items()} | {
    "kc_78_1_1": {"przepis": "art. 78¹ § 1 KC", "tekst": "Do zachowania elektronicznej formy czynności prawnej "
                  "wystarcza złożenie oświadczenia woli w postaci elektronicznej i opatrzenie go kwalifikowanym podpisem "
                  "elektronicznym.", "zrodlo": "Dz.U. 2026 poz. 795, tekst jednolity, stan na 2026-05-19"}}

BRIEF = ("Plan oferty. Zrób z niego listę zadań z datami (terminy: każda data ma źródło; szacunek oznacz jako szacunek) "
         "i projekty pism, gdy osoba o nie poprosi. Warunki udziału i doświadczenie z dokumentów (warunki_udzialu, "
         "doswiadczenie) porównaj z teczką: „spełniasz (…)” albo „brakuje: …”. Dane firmy w projektach bierz tylko z "
         "teczki. Stan według osoby i wynik z BZP to dwie różne rzeczy: nie łącz ich. Ani serwer, ani Ty nie wysyłasz, "
         "nie podpisujesz i nie składasz niczego za osobę: pokazujesz projekt, osoba podpisuje i wysyła.")
QUESTION_SRC = ("art. 284 ust. 2 Pzp (Dz.U. 2026 poz. 793); tylko tryb podstawowy; liczone ostrożnie: koniec dnia D−5 "
                "czasu polskiego")


def _local(t):
    return t.astimezone(bzp.WARSAW).isoformat()


def question_day(deadline_utc):
    """The last day to send a question about the SWZ (art. 284 ust. 2), counted cautiously: the end of day D−5 in
    Polish time, D being the offer deadline's Polish date. An interpretation, served as an estimate."""
    day = deadline_utc.astimezone(bzp.WARSAW).date() - dt.timedelta(days=5)
    return dt.datetime.combine(day, dt.time(23, 59), bzp.WARSAW)


def _date(value, src, estimate):
    return cards.Num(value, "data", src, estimate)


def _outcome(results, dossier):
    firma = (dossier or {}).get("firma", {})
    nip, regon = firma.get("nip"), firma.get("regon")
    parts = []
    for r in results:
        mine = bzp.names_company(r["winner_id"], nip, regon) if dossier else None
        no_regon = mine is None and not regon and any(len(re.sub(r"\D", "", x)) in (9, 14)
                                                      for x in bzp.ID_RUN.findall(r["winner_id"] or ""))
        why = "brak teczki" if not dossier else "brak REGON w teczce" if no_regon else \
            "identyfikator nie jest NIP ani REGON" if mine is None else \
            "NIP z teczki" if bzp.names_company(r["winner_id"], nip, None) == mine else "REGON z teczki"
        parts.append({"czesc": r["part_no"], "rozstrzygniecie": r["outcome"], "wykonawca": r["winner_name"],
                      "to_ty": mine, "dlaczego": why})
    return {"ogloszenie": results[0]["bzp_number"] if results else None, "czesci": parts,
            "uwaga": "przy ofercie wspólnej BZP podaje tylko pełnomocnika"}


def _todo(wadium_required, dossier):
    if dossier is None:
        return ["brak teczki: uzupełnij ją (get_dossier), żeby plan sprawdził wadium, podpis i wynik z BZP"]
    todo = []
    w = dossier.get("wadium")
    if wadium_required and w is None:
        todo.append("wadium wymagane, a teczka nie mówi, jak je wniesiesz")
    elif wadium_required and not (w["pieniadz"] or w["gwarancja"]):
        todo.append("wadium wymagane, a teczka nie przewiduje ani pieniądza, ani gwarancji")
    if not set(dossier.get("podpis", [])) & set(profile.SIGNATURES):
        todo.append("w teczce brak podpisu przyjmowanego przez art. 63 ust. 2")
    if not dossier["firma"].get("regon"):
        todo.append("brak REGON w teczce: wynik z BZP podany REGON-em nie wskaże Twojej wygranej")
    return todo


def plan(n, deadline, updates, docs, dossier, lines, results):
    """The plan of one tender. `n`: its CN row (its own deadline); `deadline`: (deadline_utc, deadline_src) of the
    tender from `cards.open_cns` while it is open, else None; `updates`: `cards.updates`; `docs`: `docs.for_tender`;
    `dossier`: the latest dossier or None; `lines`: this user's (tender_id, line, at) of the tender, oldest first;
    `results`: the tender's `result_lot` rows. Dates are `cards.Num`."""
    terminy = {}
    if deadline:
        due, src = deadline
        kind = "ogłoszenie o zamówieniu" if src == n["bzp_number"] else "ogłoszenie o zmianie"
        terminy["skladanie_ofert"] = _date(_local(due), f"{src} ({kind})", False)
        terminy["pytania_do_zamawiajacego"] = _date(question_day(due).isoformat(), QUESTION_SRC, True)
        if n["deadline_utc"] and n["deadline_utc"] != due:
            terminy["pytania_od_pierwotnego_terminu"] = _date(
                question_day(n["deadline_utc"]).isoformat(),
                f"art. 284 ust. 5 Pzp; wcześniejsza z dwóch dat, bezpieczna; pierwotny termin z {n['bzp_number']}", True)
    history = [line | {"zapisano": _local(at)} for _, line, at in reversed(lines)]
    terminy["pisma"] = [_date(x["termin"], f"pismo z {x['otrzymane']} ({x['typ']}), termin podany przez osobę", False)
                        for x in history if x.get("termin")]
    w = cards.wadium(n)
    wadium = {"wymagane": w["required"], "kwota": w["amount"], "tekst": w["text"]}
    if w["required"]:
        wadium |= {"formy": "art. 97 ust. 7", "gwarancja": "art. 97 ust. 10"} | (
            {"wniesc_przed": _date(_local(deadline[0]), "art. 97 ust. 5 Pzp", False)} if deadline else {})
    status = next((x for x in history if x["rodzaj"] == "status"), None)
    return {
        "przetarg": {"bzp_number": n["bzp_number"], "tender_id": n["tender_id"], "tytul": n["title"],
                     "zamawiajacy": {"nazwa": n["buyer_name"], "id": n["buyer_id"]}, "main_cpv": n["main_cpv"],
                     "strona_postepowania": n["platform_url"], "otwarty": bool(deadline),
                     "dlaczego_zamkniety": None if deadline else "jest ogłoszenie o wyniku" if results else "termin minął"},
        "terminy": terminy,
        "aktualizacje": updates,
        "wadium": wadium,
        "podpis": {"przyjmowane": list(profile.SIGNATURES),
                   "przepisy": ["art. 63 ust. 2 Pzp", "art. 78¹ § 1 KC (Dz.U. 2026 poz. 795)"]},
        "do_zrobienia": _todo(w["required"], dossier),
        "dokumenty": docs,
        "teczka": dossier,
        "oferta": {"stan_wg_ciebie": status and {"status": status["status"], "od": status["zapisano"],
                                                 "notatka": status.get("notatka", "")},
                   "historia": history, "wynik_bzp": _outcome(results, dossier)}}


def nearest(terminy, now):
    """The earliest date of a plan's `terminy` that is not past, or None (`my_bids` sorts by it)."""
    dates = [x for x in [*terminy.values(), *terminy.get("pisma", [])] if isinstance(x, cards.Num)]
    return min((x for x in dates if dt.datetime.fromisoformat(x.value) >= now),
               key=lambda x: dt.datetime.fromisoformat(x.value), default=None)
