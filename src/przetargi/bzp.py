"""All BZP knowledge: record → metadata, htmlBody linearizer, verbatim label table, notice parsers, PL money."""

import datetime as dt
import re
from html.parser import HTMLParser
from zoneinfo import ZoneInfo

NUM_PREFIX = re.compile(r"^\d+(\.\d+)*\.?\)?\s*")  # "4.3.6.) ", "1.4) ", "4.2.9) " — numbering is irregular (DS §1)
PART = re.compile(r"^Część (\d+)$")
CRIT = re.compile(r"^Kryterium (\d+)$")
FOR_PART = re.compile(r"\(dla części (\d+)\)$")  # result-notice sections V–VIII repeat per part as h2 "… (dla części N)"


def clean(s):
    return " ".join(s.split())  # str.split() also splits on NBSP


class _Linearizer(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.rows, self.part, self.crit = [], 0, 0
        self.in_main = self.done = False
        self.tag = None  # "h2" | "h3" while inside one
        self.span = 0
        self.label, self.value, self.bare = [], [], []
        self.open = None  # [part, crit, label, span_value] waiting for bare text up to the next h2/h3

    def flush(self):
        if self.open:
            part, crit, label, value = self.open
            self.rows.append((part, crit, label, value if value is not None else clean("".join(self.bare))))
        self.open, self.bare = None, []

    def handle_starttag(self, tag, attrs):
        if self.done:
            return
        if tag == "main":
            self.in_main = True
        elif self.in_main and tag in ("h2", "h3"):
            self.flush()
            self.tag, self.label, self.value = tag, [], []
        elif tag == "span" and self.tag == "h3":
            self.span += 1
        elif tag in ("br", "p", "li") and self.open:
            self.bare.append(" ")

    def handle_endtag(self, tag):
        if self.done or not self.in_main:
            return
        if tag == "main":
            self.flush()
            self.done = True  # a <footer hidden> follows and would glue onto the last value (DS §1)
        elif tag == "span" and self.span:
            self.span -= 1
        elif tag == self.tag:
            text = clean("".join(self.label))
            if tag == "h2":
                self.part, self.crit = int(m[1]) if (m := FOR_PART.search(text)) else 0, 0
            elif m := PART.match(text):
                self.part, self.crit = int(m[1]), 0
            elif m := CRIT.match(text):
                self.crit = int(m[1])
            else:
                label = NUM_PREFIX.sub("", text).rstrip(":").strip()
                self.open = [self.part, self.crit, label, clean("".join(self.value)) if self.value else None]
            self.tag = None

    def handle_data(self, data):
        if self.done or not self.in_main:
            return
        if self.tag:  # h2 text is needed for "(dla części N)"; the span counter only runs inside h3
            (self.value if self.span else self.label).append(data)
        elif self.open and self.tag is None:
            self.bare.append(data)


def linearize(html):
    """htmlBody → ordered [(part_no, crit_no, label, value)]; part 0 = outside any „Część N” block."""
    p = _Linearizer()
    p.feed(html)
    p.close()
    p.flush()
    return p.rows


CPV = re.compile(r"\b\d{8}-\d\b")
CPV_ITEM = re.compile(r"(?:^|,)(\d{8}-\d) \(")  # cpvCode = "<code> (<name>),<code> (<name>)"; names nest parentheses
FOREIGN = ("EUR", "USD", "GBP", "CHF", "CZK", "SEK", "NOK", "DKK", "JPY", "CNY", "UAH")  # live store: EUR 229, USD 90, GBP 32
# thousands: space/NBSP/dot ("18.000,00 zł"); decimals: comma or dot ("4 000.00 PLN"), "460,- zł", "9 500 ,00 zł";
# the lookbehind stops a match starting mid-number ("18." → "000,00 zł" = 0.0); between amount and currency an optional
# „(słownie: … złotych 00/100)” / „słownie … zł” (no other digits); only real currencies, so "13 SWZ" is never an amount
MONEY = re.compile(r"(?<![\d.,])(\d{1,3}(?:[ \u00a0.]\d{3})+|\d+)(?: ?, ?(\d+)|\.(\d\d)(?!\d)|,-)?\s*"
                   r"(?:\([^()\d]*?(?:\d\d/100\s*)?\)?\s*|słownie\b[^()\d]*?)??"
                   r"((?i:PLN|złotych|zł)|" + "|".join(FOREIGN) + r")\b")

# Verbatim CN labels (numbering stripped, trailing colon dropped) — DS §1 htmlBody table
CN = {
    "platform_url": "Adres strony internetowej prowadzonego postępowania",
    "estimate": "Wartość zamówienia",
    "part_estimate": "Wartość części",
    "description": "Krótki opis przedmiotu zamówienia",
    "weight_mode": "Sposób określania wagi kryteriów oceny ofert",
    "criteria_kind": "Stosowane kryteria oceny ofert",
    "crit_type": "Rodzaj kryterium",  # absent for the price/cost criterion (DS §1)
    "crit_name": "Nazwa kryterium",
    "crit_weight": "Waga",
    "conditions": "Warunki udziału w postępowaniu",
    "conditions_text": "Nazwa i opis warunków udziału w postępowaniu.",
    "wadium": "Zamawiający wymaga wadium",
    "wadium_text": "Informacje dotyczące wadium",
    "deadline_local": "Termin składania ofert",
    "duration": "Okres realizacji zamówienia albo umowy ramowej",
}
PRICE_ONLY = "Wyłącznie kryterium ceny"
RANKING = "Wg kolejności"  # criteria ranked, Waga is not a weight
# the whole text says there are no conditions (00514600); per-scope "… w tym zakresie" inside real conditions stays stated
NO_CONDITIONS = re.compile(r"Zamawiający nie (wskazuje|stawia)( żadnych)? warunk\w*( udziału w postępowaniu)?\.?")
POINTER = re.compile(r"\bSWZ\b|dokument|specyfikacj", re.I)


PLN = ("pln", "zł", "złotych")
# live CN 4.2.10, 3 106 notices 2026-11: "12 miesiące", "30 dni", "do 2028-10-31", "od 2027-01-01 do 2028-12-31" (all forms)
DURATION = re.compile(r"^(\d+) (dni|miesiąc|miesiące|miesięcy)$|^(?:od (\d{4}-\d\d-\d\d) )?do (\d{4}-\d\d-\d\d)$")


def duration_days(text, start):
    """Contract duration in days from 4.2.10 (a month = 30 days); "do <date>" counts from `start` (a datetime). None when
    unparsed or not positive."""
    m = DURATION.match(text or "")
    if not m:
        return None
    if m[1]:
        days = int(m[1]) * (1 if m[2] == "dni" else 30)
    else:
        days = (dt.date.fromisoformat(m[4]) - (dt.date.fromisoformat(m[3]) if m[3] else start.date())).days
    return days if days > 0 else None


def parse_pln(s):
    """First amount in `s` as float PLN; None when absent or in another currency."""
    m = MONEY.search(s or "")
    if not m or m[4].lower() not in PLN:
        return None
    return float(re.sub(r"\D", "", m[1]) + "." + (m[2] or m[3] or "0"))


def non_pln(*texts):
    """How many of `texts` hold an amount in another currency (parse_pln gives None for them; ingest counts them)."""
    return sum(bool((m := MONEY.search(t or "")) and m[4] in FOREIGN) for t in texts)


def _num(s):
    try:
        return float(s.replace(",", "."))
    except (AttributeError, ValueError):
        return None


def _stamp(s):
    """BZP JSON timestamp → aware datetime. A value without an offset would be stored as UTC by the session zone."""
    t = dt.datetime.fromisoformat(s)
    if t.tzinfo is None:
        raise ValueError(f"timestamp without a UTC offset: {s!r}")
    return t


def metadata(rec):
    """JSON record → `notice` columns; same shape for every notice type (DS §1 record fields)."""
    cpvs = list(dict.fromkeys(CPV.findall(rec.get("cpvCode") or "")))  # CPV names contain commas: never split on ","
    return {
        "bzp_number": rec["bzpNumber"], "notice_type": rec["noticeType"], "tender_id": rec["tenderId"],
        "object_id": rec["objectId"], "published_at": _stamp(rec["publicationDate"]),
        "deadline_utc": (d := rec.get("submittingOffersDate")) and _stamp(d),  # tracks extensions
        "order_type": rec.get("orderType"), "tender_type": rec.get("tenderType"),
        "main_cpv": cpvs[0] if cpvs else None, "cpvs": " ".join(cpvs),
        "buyer_name": rec.get("organizationName"),
        "buyer_id": rec.get("organizationId"),  # BZP's own buyer id; organizationNationalId mixes NIP and REGON
        "province": rec.get("organizationProvince"), "title": rec.get("orderObject"),
        "procedure_result": rec.get("procedureResult"),
        "cpv_names": cpv_names(rec.get("cpvCode")),
    }


def cpv_names(text):
    """{code: name} from a cpvCode string; NBSP → space."""
    parts = CPV_ITEM.split((text or "").replace("\xa0", " "))
    return {c: n.strip().removesuffix(")") for c, n in zip(parts[1::2], parts[2::2])}


def conditions_status(flag, text):
    """I11: a text that only points to the SWZ is 'pointer_only', never 'none'."""
    if flag != "Tak" or not text:
        return "none"
    # shortcut: short + mentions SWZ/documents = pointer (live 2026-11-04/05: pointers ≤ 300 chars), revisit if mislabelled
    if len(text) <= 300 and POINTER.search(text):
        return "pointer_only"
    return "none" if NO_CONDITIONS.fullmatch(text) else "stated"


def parse_cn(rec):
    """ContractNotice record → (notice row, lot rows, criterion rows)."""
    rows = linearize(rec["htmlBody"])
    top = {}
    for _, _, label, value in rows:
        top.setdefault(label, value)  # first occurrence (part 0 precedes the parts)
    notice = metadata(rec) | {
        "parsed": 1, "platform_url": top.get(CN["platform_url"]) or None,
        "description": "\n".join(v for _, _, l, v in rows if l == CN["description"]) or None,
        "conditions_text": top.get(CN["conditions_text"]) or None,
        "conditions_status": conditions_status(top.get(CN["conditions"]), top.get(CN["conditions_text"])),
        "wadium_required": {"Tak": 1, "Nie": 0}.get(top.get(CN["wadium"])),
        "wadium_text": top.get(CN["wadium_text"]) or None,
        "wadium_pln": parse_pln(top.get(CN["wadium_text"])),
        "deadline_local": top.get(CN["deadline_local"]),
    }
    # "do <date>": counted from the offer deadline — the contract cannot start earlier
    notice["duration_days"] = duration_days(top.get(CN["duration"]), notice["deadline_utc"] or notice["published_at"])
    parts = sorted({p for p, *_ in rows if p}) or [0]
    lots, criteria = [], []
    notice["non_pln"] = non_pln(top.get(CN["wadium_text"]))
    for p in parts:
        mine, crits = {}, {}
        for part, crit, label, value in rows:
            if part != p:
                continue
            if crit and label in (CN["crit_type"], CN["crit_name"], CN["crit_weight"]):
                crits.setdefault(crit, {})[label] = value
            else:
                mine.setdefault(label, value)
        part_no = p or 1
        own = [{"bzp_number": notice["bzp_number"], "part_no": part_no, "idx": idx, "name": c.get(CN["crit_name"]),
                "weight": _num(c.get(CN["crit_weight"])), "is_price": int(CN["crit_type"] not in c)}
               for idx, c in sorted(crits.items())]
        criteria += own
        price = [c["weight"] for c in own if c["is_price"] and c["weight"] is not None]
        total = sum(c["weight"] for c in own if c["weight"] is not None)
        if mine.get(CN["criteria_kind"]) == PRICE_ONLY:
            price_weight = 100.0  # price-only lots often omit 4.3.6 Waga (86 lots on live day 2026-11-05)
        elif price and total and mine.get(CN["weight_mode"]) != RANKING:
            price_weight = round(sum(price) / total * 100, 2)  # a share, so Punktowo 0,6/0,4 → 60 (00238680)
        else:
            price_weight = None
        notice["non_pln"] += non_pln(mine.get(CN["part_estimate"] if p else CN["estimate"]))
        lots.append({"bzp_number": notice["bzp_number"], "part_no": part_no,
                     "estimate_pln": parse_pln(mine.get(CN["part_estimate"] if p else CN["estimate"])),
                     "price_weight": price_weight,
                     "weight_mode": mine.get(CN["weight_mode"]), "criteria_kind": mine.get(CN["criteria_kind"])})
    return notice, lots, criteria


# Verbatim result labels (sections II, IV–VIII) — DS §1 htmlBody table
TR = {
    "outcome": "Postępowanie zakończyło się zawarciem umowy albo unieważnieniem postępowania",
    "cancel_reason": "Przyczyna unieważnienia postępowania",
    "offers": "Liczba otrzymanych ofert lub wniosków",
    "lowest": "Cena lub koszt oferty z najniższą ceną lub kosztem",
    "highest": "Cena lub koszt oferty z najwyższą ceną lub kosztem",
    "winning": "Cena lub koszt oferty wykonawcy, któremu udzielono zamówienia",
    "winner_size": "Wielkość przedsiębiorstwa wykonawcy",
    "winner_name": "Nazwa (firma) wykonawcy, któremu udzielono zamówienia",
    "winner_id": "Krajowy Numer Identyfikacyjny",  # also the buyer's in section I → read only from the tail
    "contract": "Wartość umowy/umowy ramowej",
    "cn_number": "Numer ogłoszenia",  # 2.14 = the CN; 2.5 (first occurrence) = this notice itself
    # estimate: 4.5.5 per part; else 4.3.1 (this procedure of a split order) or 4.3 — never both in one notice
    "part_estimate": "Wartość części",
    "proc_estimate": "Wartość zamówienia stanowiącego przedmiot tego postępowania (bez VAT)",
    "estimate": "Wartość zamówienia",
}
NUMBER = re.compile(r"\d{4}/BZP \d{8}")


def _is(label, key):
    """Exact label, or it with a parenthesised suffix: joint bids say "… zamówienia (dotyczy pełnomocnika, …)"."""
    return label == TR[key] or label.startswith(TR[key] + " (")


def _outcome(text):
    if not text:
        return "unresolved"
    return "award" if "zawarciem umowy" in text else "cancelled" if "unieważnieniem" in text else "unresolved"


def _winner_id(s):
    """10 digits = NIP, any separators/prefix stripped ('851 010 93 26', 'NIP 524-28-32-698', 'PL …');
    other ids (9/14-digit REGON, foreign, 'nie dotyczy') kept verbatim."""
    d = re.sub(r"\D", "", s or "")
    return d if len(d) == 10 else (s or None)


ID_RUN = re.compile(r"\d(?:[ \u00a0-]?\d)*")


def names_company(winner_id, nip, regon):
    """Whether a result's winner id names the company of this NIP or REGON, and why: (True or False, the id that
    decided) or (None, why it cannot be compared: no id of the dossier's kind in it). Ids are whole digit runs of 10
    (NIP), 9 or 14 (REGON, compared on its first 9 digits: a 14-digit REGON is a unit of the 9-digit one), never
    substrings of a longer run."""
    runs = [re.sub(r"\D", "", r) for r in ID_RUN.findall(winner_id or "")]
    nips = {r for r in runs if len(r) == 10}
    regons = {r[:9] for r in runs if len(r) in (9, 14)}
    if nip and nip in nips:
        return True, "NIP z teczki"
    if regon and regon[:9] in regons:
        return True, "REGON z teczki"
    if nip and nips:
        return False, "NIP z teczki"
    if regon and regons:
        return False, "REGON z teczki"
    return None, "brak REGON w teczce" if regons else "identyfikator nie jest NIP ani REGON"


def parse_result(rec):
    """TenderResultNotice record → (notice row, lot rows). Lot = part; part_no 1 when not multi-part."""
    rows = linearize(rec["htmlBody"])
    numbers = [v for p, _, l, v in rows if l == TR["cn_number"]]
    notice = metadata(rec) | {
        "parsed": 1,
        "platform_url": next((v for _, _, l, v in rows if l == CN["platform_url"]), None) or None,
        "description": "\n".join(v for _, _, l, v in rows if l == CN["description"]) or None,
        # 2.14 may carry "/01" or name the CN's NoticeUpdateNotice; only for the report's same-tender_id join check
        "cn_number": (m[0] if (m := NUMBER.search(numbers[1])) else numbers[1]) if len(numbers) > 1 else None,
        "non_pln": 0,
    }
    # a part is a lot when its section V is headed "(dla części N)"; single-part notices keep everything in part 0
    parts = sorted({p for p, _, l, _ in rows if p and l == TR["outcome"]}) or [0]
    lots = []
    for p in parts:
        mine = [(l, v) for part, _, l, v in rows if part == p]
        start = next((i for i, (l, _) in enumerate(mine) if l == TR["outcome"]), len(mine))
        tail = mine[start:]  # sections V–VIII; drops section I's buyer id and 4.x part data
        get = lambda key, rs=tail: next((v for l, v in rs if _is(l, key)), None)
        offers = get("offers")
        head = dict(reversed(mine[:start]))  # section IV of this part (or part 0): first occurrence wins
        estimate = head.get(TR["part_estimate"]) if p else head.get(TR["proc_estimate"]) or head.get(TR["estimate"])
        notice["non_pln"] += non_pln(estimate, *map(get, ("lowest", "highest", "winning", "contract")))
        # one winner per part: for joint bids BZP lists only the pełnomocnik (0 multi-winner parts in the store)
        lots.append({
            "bzp_number": notice["bzp_number"], "part_no": p or 1, "estimate_pln": parse_pln(estimate),
            "outcome": _outcome(get("outcome")),
            "cancel_reason": get("cancel_reason"), "offers": int(offers) if offers and offers.isdigit() else None,
            "lowest_pln": parse_pln(get("lowest")), "highest_pln": parse_pln(get("highest")),
            "winning_pln": parse_pln(get("winning")), "winner_name": get("winner_name"),
            "winner_id": _winner_id(get("winner_id")), "winner_size": get("winner_size"),
            "contract_pln": parse_pln(get("contract")),
        })
    return notice, lots


CHANGE = "Opis zmiany, w tym tekst, który należy dodać lub zmienić"  # one row per changed field
# the 8.1 label, not the phrase: other rows mention it in free text, and 8.3 has its own „Po zmianie” date
DEADLINE_CHANGE = re.compile(r"^8\.1\.?\)?\s*Termin składania ofert\b.*?"
                             r"Po zmianie:\s*(\d{4}-\d\d-\d\d)\s+(\d{1,2}:\d\d)")
WARSAW = ZoneInfo("Europe/Warsaw")


def parse_update(rec):
    """NoticeUpdateNotice record → notice row; `deadline_utc` = the first 8.1 change row's „Po zmianie” (Warsaw local)."""
    changes = [v for _, _, l, v in linearize(rec["htmlBody"]) if l == CHANGE]
    m = next(filter(None, map(DEADLINE_CHANGE.match, changes)), None)
    deadline = None
    if m:
        local = dt.datetime.strptime(f"{m[1]} {m[2]}", "%Y-%m-%d %H:%M").replace(tzinfo=WARSAW)
        deadline = local.astimezone(dt.UTC)
    return metadata(rec) | {"parsed": 1, "deadline_utc": deadline, "description": "\n".join(changes) or None}
