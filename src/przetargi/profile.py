"""A user's profile and feedback lines (stored by the server, `store.UserStore`): validation, the effective profile,
screening (docs/architecture.md)."""

import copy
import re
import tomllib
from pathlib import Path

EXAMPLE = Path(__file__).resolve().parents[2] / "profile.example.toml"  # shown to the agent as the template
POOLS = ("core", "explore")  # core is checked first
CHIPS = ("cpv", "buyer_id", "keyword")
REJECTED = "odrzucone przez Ciebie"
OUT_OF_PROFILE = "poza profilem"
NEGATION = re.compile(r"nie (stawia|wymaga)", re.I)  # a licence phrase within 60 chars after this is not a requirement


_STRS, _NUM = "list of strings", (int, float)
SPEC = {  # section → key → type; every key the code reads
    "limits": {"max_contract_pln": _NUM, "rate_pln_h": _NUM, "hours_per_month": _NUM, "min_days_left": int,
               "max_cards": int},
    **{f"pools.{p}": {"share": _NUM, "main_cpv_only": bool, "cpv": _STRS, "keywords": _STRS} for p in POOLS},
    "rank": {"penalty_cpv": _STRS, "penalty_order_types": _STRS, "penalty_title_keywords": _STRS,
             "penalty_unless_title_keywords": _STRS},
    "exclude": {"order_types": _STRS, "order_types_unless_main_cpv_in_pool": _STRS, "main_cpv": _STRS, "phrases": dict},
    "company": {"executor": str, "competences": str, "interests": str, "references": _STRS},
}
# Bounds that keep one profile from stalling the shared process (ADR 0001 S7, review 10 H1/M3): every list is screened
# against every open notice, every number enters the card arithmetic; max_cards: the product's „up to 40 cards”
BOUNDS = {("limits", "max_cards"): (1, 40), ("limits", "max_contract_pln"): (0, 1e10),
          ("limits", "rate_pln_h"): (0, 100_000), ("limits", "hours_per_month"): (0, 10_000),
          ("limits", "min_days_left"): (0, 365), **{(f"pools.{p}", "share"): (0, 1) for p in POOLS}}
MAX_PHRASES, MAX_PHRASE_LEN = 30, 200
MAX_ITEMS, MAX_ITEM_LEN = 50, 200  # a list of CPV prefixes or title stems, and one entry of it
MAX_REFERENCES, MAX_REFERENCE_LEN, MAX_COMPANY_TEXT = 20, 1000, 4000  # [company]: the person's own words
# Questions the short onboarding leaves for later (owner decision 2026-12-13: "po pierwszych danych wyświetlić już
# użytkownikowi podstawowe dopasowania, a … jego profil aktualizować na bieżąco"). The starter profile lists every id
# in `domyslne`; a question is due once the person has rated `after` cards (licences at once: the starter's licence
# phrases can hide a whole trade, and an empty set gives nothing to rate) (`good`: rated good) and is asked until a
# saved profile drops its id. Order = priority: what changes the cards most comes first.
QUESTIONS = (
    {"id": "uprawnienia", "after": 0, "good": 0, "klucze": ["exclude.phrases"],
     "pytanie": "Czy masz uprawnienia zawodowe lub koncesje (np. budowlane, SEP, UDT, geodezyjne)? Przetargi, które ich "
                "wymagają, a Ty ich nie masz, ukrywamy."},
    {"id": "min_dni", "after": 1, "good": 0, "klucze": ["limits.min_days_left"],
     "pytanie": "Ile dni najmniej potrzebujesz na przygotowanie oferty?"},
    {"id": "zainteresowania", "after": 2, "good": 0, "klucze": ["company.interests", "rank.penalty_title_keywords",
                                                                "rank.penalty_cpv", "rank.penalty_order_types"],
     "pytanie": "Jakie zlecenia byłyby ciekawe, a jakie nudne, nawet jeśli dobrze płatne? Czego raczej nie chcesz "
                "(pokażemy to niżej, nie ukryjemy)?"},
    {"id": "referencje", "after": 1, "good": 1, "klucze": ["company.references"],
     "pytanie": "Jakie podobne zlecenia już zrealizowałaś/eś: dla kogo, co dokładnie (wykonanie, wdrożenie, "
                "utrzymanie)? Bez kwot. Z tego ocenimy, czy spełniasz warunek doświadczenia."},
    {"id": "godziny_stawka", "after": 3, "good": 0, "klucze": ["limits.hours_per_month", "limits.rate_pln_h"],
     "pytanie": "Ile godzin w miesiącu możesz poświęcić na zlecenia z przetargów i jaka jest Twoja stawka godzinowa?"},
    {"id": "nowe_obszary", "after": 5, "good": 0, "klucze": ["pools.explore", "pools.core.share"],
     "pytanie": "Czy chcesz też dostawać przetargi spoza swojej głównej branży, do spróbowania? Jakie obszary i jaka "
                "część kart (np. co czwarta)?"},
    {"id": "liczba_kart", "after": 5, "good": 0, "klucze": ["limits.max_cards"],
     "pytanie": "Ile kart przetargów chcesz dostawać za jednym razem (najwyżej 40)?"},
)
QUESTION_IDS = tuple(q["id"] for q in QUESTIONS)
STARTER_CARDS = 15  # few enough to rate in one sitting
MAX_CHIPS = 20  # exclude + boost values on one feedback line
QUANTIFIED_GROUP = re.compile(r"(?<!\\)(?:\\\\)*\)[*+{]")  # an unescaped `)` followed by *, + or {n}: backtracking blow-up
# (?x) / (?x:…) drop whitespace and comments, so `(a+) +b` is `(a+)+b` and slips past QUANTIFIED_GROUP
VERBOSE = re.compile(r"(?<!\\)(?:\\\\)*\(\?[aiLmsu]*x")


def _text(most, what):
    return {"type": "string", "maxLength": most, "description": what}


_MONTH = {"type": "string", "pattern": r"^[0-9]{4}-(0[1-9]|1[0-2])\Z", "description": "RRRR-MM"}
SIGNATURES = ("kwalifikowany", "zaufany", "osobisty")  # art. 63 ust. 2 Pzp with art. 78¹ § 1 KC
DOSSIER = {  # the company dossier (ADR 0003), shown to the agent as its template; checksums: nip_ok, regon_ok
    "type": "object", "additionalProperties": False, "required": ["firma"],
    "properties": {
        "firma": {"type": "object", "additionalProperties": False, "required": ["nazwa", "nip"],
                  "description": "dane rejestrowe firmy", "properties": {
            "nazwa": _text(300, "pełna nazwa firmy, jak w KRS albo CEIDG"),
            "nip": {"type": "string", "pattern": r"^[0-9]{10}\Z", "description": "10 cyfr, bez kresek"},
            "regon": {"type": "string", "pattern": r"^[0-9]{9}([0-9]{5})?\Z", "description": "9 albo 14 cyfr"},
            "adres": _text(500, "adres siedziby")}},
        "referencje": {"type": "array", "maxItems": 30, "description": "wykonane zamówienia, wpisywane dosłownie",
                       "items": {"type": "object", "additionalProperties": False,
                                 "required": ["przedmiot", "zamawiajacy", "od", "zakres"], "properties": {
                                     "przedmiot": _text(500, "przedmiot zamówienia"),
                                     "zamawiajacy": _text(300, "dla kogo"),
                                     "wartosc_pln": {"type": "number", "minimum": 0, "description": "wartość brutto"},
                                     "od": _MONTH, "do": _MONTH,
                                     "zakres": _text(2000, "co firma wykonała")}}},
        "osoby": {"type": "array", "maxItems": 20, "description": "role w zespole, bez imion i nazwisk",
                  "items": {"type": "object", "additionalProperties": False, "required": ["rola", "kwalifikacje"],
                            "properties": {
                                "rola": _text(200, "np. kierownik projektu"),
                                "kwalifikacje": {"type": "array", "maxItems": 20, "items": _text(300, "uprawnienie, "
                                                 "certyfikat, wykształcenie"), "description": "kwalifikacje tej osoby"},
                                "lata": {"type": "integer", "minimum": 0, "maximum": 70,
                                         "description": "lata doświadczenia"}}}},
        "finanse": {"type": "object", "additionalProperties": False, "description": "obroty i polisa OC",
                    "properties": {
            "obroty": {"type": "array", "maxItems": 5, "description": "roczne obroty",
                       "items": {"type": "object", "additionalProperties": False, "required": ["rok", "pln"],
                                 "properties": {"rok": {"type": "integer", "minimum": 1990, "maximum": 2100,
                                                        "description": "rok obrotowy"},
                                                "pln": {"type": "number", "minimum": 0,
                                                        "description": "obrót w tym roku, zł"}}}},
            "oc": {"type": ["object", "null"], "additionalProperties": False, "required": ["suma_pln", "wazne_do"],
                   "description": "polisa OC albo null", "properties": {
                       "suma_pln": {"type": "number", "minimum": 0, "description": "suma gwarancyjna, zł"},
                       "wazne_do": {"type": "string", "pattern": r"^[0-9]{4}-[0-9]{2}-[0-9]{2}\Z",
                                    "description": "RRRR-MM-DD"}}}}},
        "podpis": {"type": "array", "uniqueItems": True, "items": {"enum": list(SIGNATURES)},
                   "description": "podpisy, którymi firma podpisze ofertę"},
        "wadium": {"type": "object", "additionalProperties": False, "required": ["pieniadz", "gwarancja"],
                   "description": "jak firma może wnieść wadium",
                   "properties": {"pieniadz": {"type": "boolean", "description": "może wnieść wadium w pieniądzu"},
                                  "gwarancja": {"type": "boolean", "description": "może uzyskać gwarancję wadialną"},
                                  "uwagi": _text(1000, "np. limit gwarancji")}}}}


def _check_digit(digits, weights):
    return sum(int(d) * w for d, w in zip(digits, weights)) % 11


def nip_ok(nip):
    """A 10-digit NIP with a valid check digit (a remainder of 10 is never valid)."""
    return bool(re.fullmatch(r"[0-9]{10}", nip)) and _check_digit(nip, (6, 5, 7, 2, 3, 4, 5, 6, 7)) == int(nip[9])


def regon_ok(regon):
    """A 9- or 14-digit REGON with a valid check digit (a remainder of 10 counts as 0)."""
    weights = {9: (8, 9, 2, 3, 4, 5, 6, 7), 14: (2, 4, 8, 5, 0, 9, 7, 3, 6, 1, 2, 4, 8)}.get(len(regon))
    return bool(weights and re.fullmatch(r"[0-9]+", regon)) and _check_digit(regon, weights) % 10 == int(regon[-1])


def starter():
    """The profile the short onboarding completes: the example's limits and licence phrases, everything person-specific
    empty (a default must never put the example company's words or trades into someone else's cards), one pool, and
    every question of QUESTIONS still open in `domyslne`."""
    p = tomllib.loads(EXAMPLE.read_text())
    blank = {"share": 0.0, "main_cpv_only": True, "cpv": [], "keywords": []}
    p["limits"]["max_cards"] = STARTER_CARDS
    p["pools"] = {"core": blank | {"share": 1.0}, "explore": copy.deepcopy(blank)}
    p["rank"] = {k: [] for k in p["rank"]}
    p["exclude"] = {"order_types": [], "order_types_unless_main_cpv_in_pool": [], "main_cpv": [],
                    "phrases": p["exclude"]["phrases"]}
    p["company"] = {"executor": "", "competences": "", "interests": "", "references": []}
    p["domyslne"] = list(QUESTION_IDS)
    return p


def next_question(p, rows):
    """The first question of QUESTIONS the profile still lists in `domyslne` and the person's ratings have made due,
    else None. `rows`: their feedback lines (a card rated twice counts once, by its latest verdict)."""
    latest = {r["card_id"]: r["verdict"] for r in rows}
    rated, good = len(latest), sum(v == "good" for v in latest.values())
    open_ids = set(p.get("domyslne", []))
    return next((q for q in QUESTIONS if q["id"] in open_ids and rated >= q["after"] and good >= q["good"]), None)


def validate(p, name="profile"):
    """Every key the code reads, with its type; one ValueError listing all problems."""
    errs, shares = [], []
    if "domyslne" in p:
        d = p["domyslne"]
        if not isinstance(d, list) or not all(isinstance(x, str) and x in QUESTION_IDS for x in d) or len(set(d)) < len(d):
            errs.append(f"domyslne: lista bez powtórzeń z wartości {', '.join(QUESTION_IDS)}")
    for section, keys in SPEC.items():
        sec = p
        for part in section.split("."):
            sec = sec.get(part) if isinstance(sec, dict) else None
        if not isinstance(sec, dict):
            errs.append(f"brak sekcji [{section}]")
            continue
        for k, t in keys.items():
            v = sec.get(k)
            ok = (isinstance(v, list) and all(isinstance(x, str) for x in v)) if t == _STRS else \
                isinstance(v, t) and (t is bool or not isinstance(v, bool))
            if not ok:
                errs.append(f"[{section}] {k}: " + ("brak" if v is None else f"zły typ, oczekiwano {'liczby' if t is _NUM else getattr(t, '__name__', t)}"))
            elif (section, k) in BOUNDS and not BOUNDS[section, k][0] <= v <= BOUNDS[section, k][1]:  # NaN too
                errs.append(f"[{section}] {k}: poza zakresem {BOUNDS[section, k][0]:.0f}–{BOUNDS[section, k][1]:.0f}")
            elif t == _STRS:
                most, longest = (MAX_REFERENCES, MAX_REFERENCE_LEN) if k == "references" else (MAX_ITEMS, MAX_ITEM_LEN)
                if len(v) > most:
                    errs.append(f"[{section}] {k}: {len(v)} pozycji, najwyżej {most}")
                if any(len(x) > longest or not x.strip() for x in v):
                    errs.append(f"[{section}] {k}: każda pozycja niepusta, najwyżej {longest} znaków")
            elif t is str and len(v) > MAX_COMPANY_TEXT:
                errs.append(f"[{section}] {k}: dłuższe niż {MAX_COMPANY_TEXT} znaków")
            elif k == "share":
                shares.append(v)
    if round(sum(shares), 9) > 1:  # each share is a part of max_cards; a sum above 1 lets a set outgrow max_cards
        errs.append(f"[pools] suma share: {sum(shares):g}, najwyżej 1")
    phrases = p.get("exclude", {}).get("phrases") if isinstance(p.get("exclude"), dict) else None
    phrases = phrases if isinstance(phrases, dict) else {}
    if len(phrases) > MAX_PHRASES:
        errs.append(f"[exclude.phrases]: {len(phrases)} fraz, najwyżej {MAX_PHRASES}")
    for label, rx in phrases.items():
        if len(label) > MAX_ITEM_LEN:
            errs.append(f"[exclude.phrases] {label[:40]!r}…: nazwa dłuższa niż {MAX_ITEM_LEN} znaków")
        try:
            re.compile(rx)
        except (re.error, TypeError) as e:
            errs.append(f"[exclude.phrases] {label!r}: zły regex ({e})")
            continue
        if len(rx) > MAX_PHRASE_LEN:
            errs.append(f"[exclude.phrases] {label!r}: dłuższa niż {MAX_PHRASE_LEN} znaków")
        if VERBOSE.search(rx):
            errs.append(f"[exclude.phrases] {label!r}: tryb (?x) niedozwolony")
        if QUANTIFIED_GROUP.search(rx):
            errs.append(f"[exclude.phrases] {label!r}: grupa z powtórzeniem, np. (…)* (…)+ (…){{n}}, niedozwolona")
    if errs:
        raise ValueError(f"{name}: " + "; ".join(errs))


def fold_feedback(profile, rows):
    """Adds profile["feedback"] (latest line per card_id wins), exclusion rules and boosts. `rows`: feedback lines,
    oldest first, each already passed `check_feedback`."""
    latest = {}
    for v in rows:
        latest.pop(v["card_id"], None)  # re-insert so dict order = order of each card's latest line
        latest[v["card_id"]] = v
    rules, boost = [], {k: {} for k in CHIPS}
    for v in latest.values():
        for kind, values in v.get("exclude", {}).items():
            rules += [{"kind": kind, "value": x, "origin": f"ocena {v['card_id']}" + (f": {v['reason']}" if v["reason"] else "")} for x in values]
        for kind, values in v.get("boost", {}).items():
            for x in values:
                boost[kind][x] = boost[kind].get(x, 0) + 1
    return profile | {"feedback": {"verdicts": {c: v["verdict"] for c, v in latest.items()},
                                   "reasons": [v["reason"] for v in latest.values() if v["reason"]][-20:]},
                      "rules": rules, "boost": boost}


def check_feedback(v):
    """A feedback line as docs/architecture.md defines it, else ValueError naming the problem."""
    if not isinstance(v, dict):
        raise ValueError("not an object")
    for k in ("card_id", "run_id", "verdict", "reason", "at"):
        if not isinstance(v.get(k), str):
            raise ValueError(f"{k} must be a string")
    if v["verdict"] not in ("good", "bad"):
        raise ValueError(f"verdict {v['verdict']!r} not good|bad")
    for group in ("exclude", "boost"):
        if not isinstance(v.get(group, {}), dict):
            raise ValueError(f"{group} must be an object")
        for kind, values in v.get(group, {}).items():
            if kind not in CHIPS or not isinstance(values, list) or not all(isinstance(x, str) for x in values):
                raise ValueError(f"{group}.{kind} must be one of {CHIPS} with a list of strings")
            if not all(x.strip() and len(x) <= MAX_ITEM_LEN for x in values):  # "" would match every notice
                raise ValueError(f"{group}.{kind}: every value non-empty, at most {MAX_ITEM_LEN} characters")
    if sum(len(x) for g in ("exclude", "boost") for x in v.get(g, {}).values()) > MAX_CHIPS:
        raise ValueError(f"at most {MAX_CHIPS} exclude and boost values on one line")


def _stem(kw):
    return re.compile(r"\b" + r"\w*\s+".join(map(re.escape, kw.lower().split())))


def _hit(n, kind, value):
    """A feedback chip on a notice: CPV prefix of the main CPV, exact buyer id, or keyword stem in the title."""
    if kind == "cpv":
        return (n.get("main_cpv") or "").startswith(value)
    if kind == "buyer_id":
        return n.get("buyer_id") == value
    return bool(_stem(value).search((n.get("title") or "").lower()))


def matches(n, pool):
    """Match tags of a notice for one pool config: "cpv:<prefix>" (any CPV, or the main one when `main_cpv_only`),
    "kw:<stem>" (title only)."""
    cpvs = [n.get("main_cpv") or ""] if pool.get("main_cpv_only") else (n.get("cpvs") or "").split()
    text = (n.get("title") or "").lower()
    return ([f"cpv:{p}" for p in pool["cpv"] if any(c.startswith(p) for c in cpvs)]
            + [f"kw:{k}" for k in pool["keywords"] if _stem(k).search(text)])


def screen(n, profile):
    """(pool, None) or (None, reason) — the one home of the profile's exclusions (order type, CPV, feedback chips, pool,
    licence phrases), shared by report and cards. cards.select adds the rules that need the open-notice set or the DB:
    bad verdict (I10), estimate cap, duplicate, too few days; the report applies only this."""
    ex = profile["exclude"]
    pool_main_cpv = any(_hit(n, "cpv", c) for p in POOLS for c in profile["pools"][p]["cpv"])
    if n.get("order_type") in ex["order_types"] or (n.get("order_type") in ex["order_types_unless_main_cpv_in_pool"]
                                                    and not pool_main_cpv):
        return None, f"rodzaj zamówienia: {n['order_type']}"
    for p in ex["main_cpv"]:
        if (n.get("main_cpv") or "").startswith(p):
            return None, f"CPV {p}*"
    for r in profile["rules"]:
        if _hit(n, r["kind"], r["value"]):
            return None, r["origin"]
    pool = next((p for p in POOLS if matches(n, profile["pools"][p])), None)
    if pool is None:  # before phrases, so "uprawnienia" counts only notices we would otherwise have shown
        return None, OUT_OF_PROFILE
    text = " ".join(filter(None, (n.get("title"), n.get("description"), n.get("conditions_text"))))
    for label, ph in ex["phrases"].items():
        if any(not NEGATION.search(text, max(0, m.start() - 60), m.start()) for m in re.finditer(ph, text, re.I)):
            return None, f"uprawnienia: {label}"
    return pool, None


def penalty_keyword(n, profile):
    """The first [rank] penalty_title_keywords stem in the title (resale/service of someone else's product), else None;
    None also when a penalty_unless_title_keywords stem (own work: wdrożenie, wykonanie, …) is in the title."""
    rank = profile["rank"]
    if any(_hit(n, "keyword", k) for k in rank["penalty_unless_title_keywords"]):
        return None
    return next((k for k in rank["penalty_title_keywords"] if _hit(n, "keyword", k)), None)


def boost(n, profile):
    """Rank score: +1 per matching boost chip from feedback, −1 if the main CPV starts with a [rank] penalty_cpv prefix,
    −1 if the order type is in [rank] penalty_order_types, −1 if a penalty_title_keywords stem hits the title."""
    return (sum(c for kind, vals in profile["boost"].items() for x, c in vals.items() if _hit(n, kind, x))
            - any(_hit(n, "cpv", p) for p in profile["rank"]["penalty_cpv"])
            - (n.get("order_type") in profile["rank"]["penalty_order_types"])
            - (penalty_keyword(n, profile) is not None))
