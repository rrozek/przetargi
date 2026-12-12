"""Niche statistics ("wspólny klucz"), `comparables`, the niche report (docs/architecture.md). Reads the DB only."""

import datetime as dt
import functools
import re
import statistics
from collections import Counter

from przetargi import profile as prof

MIN_N = 5      # below this a statistic is „za mało danych” (architecture.md decision 4)
MIN_NICHE = 3  # a niche is listed from this many result lots
TOP = 20       # rows per niche table in the report
BUCKETS = ("100%", "80–99%", "60–79%", "<60%")
NO_OFFERS = re.compile(r"żadn\w* ofert|brak\w*(?:\s+(?!ważn)\w+)?\s+ofert|nie złożono ofert|nie wpłynęł\w* ofert", re.I)
OVER_BUDGET = re.compile(r"(?:przewyższa|przekracza)\w*\s+kwot", re.I)
CANCEL_KINDS = ("brak_ofert", "cena_ponad_budzet", "wszystkie_odrzucone", "inne")
PROVINCES = {"PL02": "dolnośląskie", "PL04": "kujawsko-pomorskie", "PL06": "lubelskie", "PL08": "lubuskie",
             "PL10": "łódzkie", "PL12": "małopolskie", "PL14": "mazowieckie", "PL16": "opolskie", "PL18": "podkarpackie",
             "PL20": "podlaskie", "PL22": "pomorskie", "PL24": "śląskie", "PL26": "świętokrzyskie",
             "PL28": "warmińsko-mazurskie", "PL30": "wielkopolskie", "PL32": "zachodniopomorskie"}
TOO_FEW = "za mało danych"
VAT = 1.23        # a winning price is usually brutto, the estimate and the cap netto
MIN_NICHE_TIP = 10  # a niche named in „Wnioski” needs this many result lots
CHUNK = 1         # profiles screened per pass over result_lot in `render`: the peak memory holds this many pools
# the columns `_render` reads: a pool row keeps only these (risk 2)
POOL_COLUMNS = ("outcome", "offers", "cancel_reason", "winning_pln", "lowest_pln", "estimate_pln", "price_weight",
                "winner_id", "winner_name", "criteria", "order_type", "main_cpv", "province", "buyer_id", "buyer_name")


def bucket(w):
    if w is None:
        return None
    return BUCKETS[0] if w >= 100 else BUCKETS[1] if w >= 80 else BUCKETS[2] if w >= 60 else BUCKETS[3]


# Non-price criteria named many ways → one label; True = scored on the bidder's own declaration (cheap points).
# Order matters: "skrócenie terminu usunięcia awarii" is a response time, "termin gwarancji" a warranty.
KINDS = (("gwarancja / rękojmia", re.compile(r"gwaranc|rękojm"), True),
         ("czas reakcji / usunięcia awarii", re.compile(r"reakcj|usunięci|napraw"), True),
         ("termin płatności", re.compile(r"płatnoś"), True),
         ("termin realizacji / dostawy", re.compile(r"termin|czas\w* (dostaw|realizac|wykonani)"), True),
         ("dostosowanie", re.compile(r"dostosow"), True),
         ("doświadczenie", re.compile(r"doświadcz"), False),
         ("aspekty społeczne", re.compile(r"społeczn"), False))
DECLARED = {k for k, _, d in KINDS if d}
RATIO_OK = (0.3, 3)  # outside: unit-price tenders or a typo, not a price level (Kraków 7135 00169871: 0,10)


@functools.lru_cache(maxsize=2**14)  # 120k distinct names, a few hundred common ones
def criterion_label(name):
    t = " ".join((name or "").lower().split())
    k = next((k for k, rx, _ in KINDS if rx.search(t)), None)
    t = k or re.sub(r"^\W*\w{1,2}[).]\s*", "", t).strip(" .:;–-")
    return t[:60] + "…" * (len(t) > 60)


def cancel_kind(r):
    """Why a part was cancelled (one of CANCEL_KINDS), None when it was not. Nobody bid: offers = 0, or with the count
    unknown the reason says so ("żadnej oferty niepodlegającej odrzuceniu" is all offers rejected). The price over
    budget is checked before a rejection: its reason often names the best offer "niepodlegającej odrzuceniu"."""
    if r["outcome"] != "cancelled":
        return None
    t = r["cancel_reason"] or ""
    if r["offers"] == 0:
        return "brak_ofert"
    if OVER_BUDGET.search(t):
        return "cena_ponad_budzet"
    if "odrzuc" in t.lower():
        return "wszystkie_odrzucone"
    if r["offers"] is None and NO_OFFERS.search(t):
        return "brak_ofert"
    return "inne"


def lots(conn):
    """Every result lot of `result_lot` as a dict, plus the joined CN's description/conditions_text (for screening) and
    `criteria` = [(label, share of all weights in % or None)] of the non-price criteria of its CN part."""
    return list(_stream(conn))


def _stream(conn):
    """`lots`, read through a server-side cursor: one pass over the view without holding all of it. Postgres attaches
    to each lot its CN part's criteria and the join check, so Python holds no per-part map of the index (risk 2)."""
    with conn.transaction(), conn.cursor(name="result_lots") as cur:
        cur.itersize = 200  # a CN description runs up to 300 KB: 2000 rows per fetch cost ≈ 125 MiB of peak
        # sorted before the CN texts are joined; price_weight is NULL when weights are a ranking, not shares;
        # criteria in notice order: ties in criteria_table keep it; cn_same_tender: architecture.md, same tender_id,
        # not string equality
        cur.execute("SELECT s.*, c.description, c.conditions_text, k.names, k.shares FROM (SELECT rl.*, "
                    "t.tender_id IS NOT DISTINCT FROM rl.tender_id AS cn_same_tender FROM result_lot rl "
                    "LEFT JOIN notice t ON t.bzp_number = rl.cn_number "
                    "ORDER BY rl.published_at, rl.bzp_number, rl.part_no) s "
                    "LEFT JOIN notice c ON c.bzp_number = s.cn_bzp_number "
                    "LEFT JOIN LATERAL (SELECT array_agg(name ORDER BY idx) AS names, array_agg(CASE WHEN "
                    "s.price_weight IS NOT NULL THEN weight * 100.0 / NULLIF(total, 0) END ORDER BY idx) AS shares "
                    "FROM (SELECT idx, name, weight, is_price, sum(weight) OVER () AS total FROM criterion "
                    "WHERE bzp_number = s.cn_bzp_number AND part_no = s.cn_part_no) x WHERE is_price = 0) k ON true "
                    "ORDER BY s.published_at, s.bzp_number, s.part_no")  # order: ties in most_common
        cols = [c[0] for c in cur.description]
        for x in cur:
            r = dict(zip(cols, x))
            names, shares = r.pop("names") or [], r.pop("shares") or []
            yield r | {"criteria": [(criterion_label(n), s) for n, s in zip(names, shares)]}


def totals(rows=()):
    """The profile-independent counters of `_coverage` and `_legend`, over `rows` and any later `_count`."""
    t = {"rows": 0, "joined": 0, "check": 0, "src": Counter(), "vat": 0, "same": 0, "c23": 0, "c08": 0}
    for r in rows:
        _count(t, r)
    return t


def _count(t, r):
    t["rows"] += 1
    t["src"][r["estimate_src"]] += 1
    if r["cn_bzp_number"]:
        t["joined"] += 1
        t["check"] += r["cn_same_tender"]  # 2.14 may name the CN's update notice
    if r["outcome"] == "award" and r["winning_pln"] and r["estimate_pln"]:
        t["vat"] += abs(r["winning_pln"] / r["estimate_pln"] - VAT) < 0.005
        t["same"] += abs(r["winning_pln"] / r["estimate_pln"] - 1) < 0.005
    if r["contract_pln"] and r["winning_pln"]:
        t["c23"] += abs(r["contract_pln"] / r["winning_pln"] - VAT) < 0.005
        t["c08"] += abs(r["contract_pln"] / r["winning_pln"] - 1.08) < 0.005


def render(conn, profiles):
    """{key: report markdown} for every effective profile of `profiles` ({key: profile}), from one streamed pass over
    `result_lot` per CHUNK profiles: each lot is screened against the chunk's profiles and kept only for the pools it
    falls in (ADR 0001 S5); a chunk's pools are dropped before the next pass, so the peak memory does not grow with
    the number of profiles (risk 2)."""
    keys, out = list(profiles), {}
    for i in range(0, len(keys), CHUNK):
        out |= _render_chunk(conn, {k: profiles[k] for k in keys[i:i + CHUNK]})
    return out


def _render_chunk(conn, profiles):
    t = totals()
    pools, seen = {k: {p: [] for p in prof.POOLS} for k in profiles}, {}
    for r in _stream(conn):
        _count(t, r)
        kept = None
        for k, p in profiles.items():
            pool, _ = prof.screen(r, p)  # with the joined CN's description/conditions, as for cards
            if pool:  # one object per distinct string (buyers, winners, CPVs): a third less per pool row
                kept = kept or {c: seen.setdefault(r[c], r[c]) if isinstance(r[c], str) else r[c] for c in POOL_COLUMNS}
                pools[k][pool].append(kept)
    return {k: _render(conn, p, pools[k], t) for k, p in profiles.items()}


def _median(xs):
    return statistics.median(xs) if xs else None


def stats(rows):
    """Raw numbers of one group of result lots; each ratio carries its own n."""
    award = [r for r in rows if r["outcome"] == "award"]
    offers = [r["offers"] for r in rows if r["offers"] is not None]
    # a lone bidder is the cheapest by definition: only lots with ≥ 2 offers say whether price decides
    priced = [r for r in award if r["winning_pln"] is not None and r["lowest_pln"] is not None
              and (r["offers"] or 0) >= 2 and bucket(r["price_weight"])]
    lowest = {b: [abs(r["winning_pln"] - r["lowest_pln"]) < 0.01 for r in priced if bucket(r["price_weight"]) == b]
              for b in BUCKETS}
    ratio = [r["winning_pln"] / r["estimate_pln"] for r in award if r["winning_pln"] and r["estimate_pln"]]
    kept = [x for x in ratio if RATIO_OK[0] <= x <= RATIO_OK[1]]
    winners = Counter(r["winner_id"] or r["winner_name"] for r in award if r["winner_id"] or r["winner_name"])
    top_id, top_k = winners.most_common(1)[0] if winners else (None, 0)
    # labels counted once per lot, in their order of appearance: equal counts rank the same in every process
    names = Counter(k for r in rows for k in dict.fromkeys(k for k, _ in r["criteria"]))
    return {"n": len(rows), "n_award": len(award),
            "offers_median": _median(offers), "n_offers": len(offers),
            "one_offer": sum(o == 1 for o in offers), "n_some_offer": sum(o >= 1 for o in offers),
            "cancel": Counter(k for k in map(cancel_kind, rows) if k),
            "lowest_wins": {b: (sum(v), len(v)) for b, v in lowest.items()},
            "ratio_median": _median(kept), "n_est": len(kept), "n_ratio_out": len(ratio) - len(kept),
            "price_weight_median": _median([r["price_weight"] for r in rows if r["price_weight"] is not None]),
            "criteria": names.most_common(3),
            "top_winner": next((r["winner_name"] for r in award if (r["winner_id"] or r["winner_name"]) == top_id), None),
            "top_winner_k": top_k}


def criteria_table(rows):
    """[(label, n lots, median share %, declared)] of non-price criteria, most frequent first; plus n lots with criteria."""
    by = {}
    for r in rows:
        per_lot = {}  # "gwarancja" + "rękojmia" in one lot = one label, shares summed (None if any is unknown)
        for k, share in r["criteria"]:
            per_lot[k] = None if share is None or per_lot.get(k, 0) is None else per_lot.get(k, 0) + share
        for k, share in per_lot.items():
            by.setdefault(k, []).append(share)
    table = sorted(((k, len(v), _median([x for x in v if x is not None]), k in DECLARED) for k, v in by.items()),
                   key=lambda x: -x[1])
    return table, sum(bool(r["criteria"]) for r in rows)


def niches(rows, key):
    """[(key, stats)] for groups with ≥ MIN_NICHE result lots, largest first."""
    groups = {}
    for r in rows:
        k = key(r)
        if k:
            groups.setdefault(k, []).append(r)
    return sorted(((k, stats(v)) for k, v in groups.items() if len(v) >= MIN_NICHE), key=lambda x: -x[1]["n"])


# one statement per prefix length with the length as a literal: a prepared (generic) plan keeps the partial index on
# left(main_cpv, k) (schema.sql) for awarded lots; CPV4 first, then CPV2
COMPARABLES = {(k, awarded): "SELECT * FROM result_lot WHERE " + ("outcome = 'award' AND " if awarded else "") +
                             f"left(main_cpv, {k}) = %s AND published_at >= %s AND (%s::text IS NULL OR order_type = %s) "
                             "ORDER BY published_at" for k in (4, 2) for awarded in (True, False)}


def _since(now):
    return ((now or dt.datetime.now(dt.UTC)) - dt.timedelta(days=730)).strftime("%Y-%m-%d")


def _rows(cur):
    cols = [c[0] for c in cur.description]
    return [dict(zip(cols, x)) for x in cur]


def comparables(conn, main_cpv, buyer_id, now=None, order_type=None, awarded=True):
    """History for one CN: result lots (awarded only, or every outcome) of the last 24 months with the same CPV4, else
    CPV2, and the same order type when given; n ≥ MIN_N else None. Returns {"src", "n", "n_buyer", "lots"}; n_buyer =
    lots of the same buyer."""
    for k in (4, 2):
        prefix = (main_cpv or "")[:k]
        if len(prefix) < k:
            return None
        found = _rows(conn.execute(COMPARABLES[k, awarded], (prefix, _since(now), order_type, order_type)))
        if len(found) >= MIN_N:
            kind = f" {order_type}" if order_type else ""
            scope = "" if awarded else "wszystkie wyniki, "
            return {"src": f"comparables CPV {prefix}{kind}, {scope}n={len(found)}, "
                           f"{found[0]['published_at']:%Y-%m-%d}..{found[-1]['published_at']:%Y-%m-%d}",
                    "n": len(found), "n_buyer": sum(r["buyer_id"] == buyer_id for r in found), "lots": found}
    return None


def buyer_lots(conn, buyer_id, now=None):
    """Every result lot of one buyer in the last 24 months, any CPV and outcome: its history next to a niche's."""
    return _rows(conn.execute("SELECT * FROM result_lot WHERE buyer_id = %s AND published_at >= %s ORDER BY published_at",
                              (buyer_id, _since(now))))


# --- formatting (plain Polish, for a programmer who is not a statistician) ---

def _num(x, digits=1):
    return f"{x:.{digits}f}".replace(".", ",").removesuffix(",0") if x is not None else "–"


def _pln(x):
    return f"{x:,.0f}".replace(",", " ")


def _share(k, n):
    return f"{TOO_FEW} (n={n})" if n < MIN_N else f"{round(100 * k / n)}% ({k} z {n})"


def _pct(k, n):
    return f"{round(100 * k / n)}%" if n else "–"


def _cancelled(s):
    c = s["cancel"]
    return f"{_share(sum(c.values()), s['n'])}: " + " / ".join(str(c[k]) for k in CANCEL_KINDS)


def cells(s):
    """Table cells for one stats dict; the whole row is „za mało danych” when n < MIN_N."""
    if s["n"] < MIN_N:
        return [str(s["n"])] + [TOO_FEW] + [""] * 8
    lw = " · ".join(f"cena {b} → {round(100 * k / n)}% ({k}/{n})" for b, (k, n) in s["lowest_wins"].items() if n >= MIN_N)
    out = f"; {s['n_ratio_out']} poza 0,3–3 pominięte" if s["n_ratio_out"] else ""
    return [str(s["n"]), str(s["n_award"]),
            _num(s["offers_median"]) if s["n_offers"] >= MIN_N else f"{TOO_FEW} (n={s['n_offers']})",
            _share(s["one_offer"], s["n_some_offer"]), _cancelled(s),
            lw or TOO_FEW,
            f"{_num(s['ratio_median'], 2)} ({s['n_est']} z {s['n_award']}{out})" if s["n_est"] >= MIN_N
            else f"{TOO_FEW} ({s['n_est']} z {s['n_award']}{out})",
            _num(s["price_weight_median"], 0), ", ".join(f"{c} ({k})" for c, k in s["criteria"]) or "–",
            f"{s['top_winner']} — {_share(s['top_winner_k'], s['n_award'])}" if s["top_winner"] and s["n_award"] >= MIN_N
            else TOO_FEW]


HEAD = ["części", "rozstrzygnięte", "mediana ofert", "dokładnie 1 oferta",
        "unieważnione (brak ofert / cena ponad budżet / wszystkie odrzucone / inne)",
        "najtańsza wygrywa (części z ≥2 ofertami)", "wygrana / szacunek", "mediana wagi ceny", "top kryteria pozacenowe",
        "top zwycięzca (udział w wygranych)"]
TYPES = {"Services": "usługi", "Delivery": "dostawy", "Works": "roboty budowlane"}  # report order: services first


def _table(first, rows, label=str):
    out = ["| " + " | ".join([first] + HEAD) + " |", "|" + "---|" * (len(HEAD) + 1)]
    out += ["| " + " | ".join(c.replace("|", "/") for c in [label(k)] + cells(s)) + " |" for k, s in rows]
    return out


def _province(r):
    return f"{r['main_cpv'][:4]} × {PROVINCES.get(r['province'], r['province'])}" if r["main_cpv"] and r["province"] else None


def _buyer(r):
    return f"{r['main_cpv'][:4]} × {r['buyer_name']}" if r["main_cpv"] and r["buyer_id"] else None


def cpv4_names(conn):
    """CPV4 → name as BZP spells it: the name of the lowest code with that prefix (`xxxx0000` when it was seen)."""
    names = {}
    for code, name in conn.execute("SELECT code, name FROM cpv ORDER BY code"):
        names.setdefault(code[:4], name)
    return names


def _cpv_label(names):
    def label(k):
        name = names.get(k[:4])
        return f"{k[:4]} {name[:45] + '…' * (len(name) > 45)}{k[4:]}" if name else k
    return label


def _types(rows):
    present = {r["order_type"] for r in rows}
    return [t for t in TYPES if t in present] + sorted(t or "?" for t in present - set(TYPES))


def in_scale(r, cap):
    """The user's contract size: netto estimate ≤ cap, or without an estimate a (brutto) winning price ≤ cap × VAT."""
    if r["estimate_pln"] is not None:
        return r["estimate_pln"] <= cap
    return r["winning_pln"] is not None and r["winning_pln"] <= cap * VAT


def conclusions(segs, label=str):
    """„Wnioski”: one sentence per topic over segs = [(name, rows)]; the advice („→ …”) follows the numbers of the LAST
    segment and is given only when its numbers support it."""
    st = [(name, stats(rows)) for name, rows in segs]
    last = st[-1][1]
    out = []

    def line(topic, parts, tip=None):
        out.append(f"- **{topic}** — " + "; ".join(parts) + "." + (f" → {tip}." if tip else ""))

    line("Konkurencja", [f"{n}: mediana ofert {_num(s['offers_median'])} (n={s['n_offers']}), dokładnie 1 oferta w "
                         f"{_share(s['one_offer'], s['n_some_offer'])}" if s["n_offers"] >= MIN_N
                         else f"{n}: {TOO_FEW} (n={s['n_offers']})" for n, s in st],
         "często wystarczy złożyć poprawną ofertę"
         if last["n_some_offer"] >= MIN_N and last["one_offer"] / last["n_some_offer"] >= 0.3 else None)

    def by_bucket(s):
        return ", ".join(f"cena {b} → {_share(k, n)}" for b, (k, n) in s["lowest_wins"].items() if n) or f"{TOO_FEW} (n=0)"
    ok = {b: k / n for b, (k, n) in last["lowest_wins"].items() if n >= MIN_N}
    hi, lo = [b for b, x in ok.items() if x >= 0.8], [b for b, x in ok.items() if x <= 0.5]
    line("Czy wygrywa najtańsza (części z ≥ 2 ofertami)", [f"{n}: {by_bucket(s)}" for n, s in st],
         "; ".join(([f"przy wadze ceny {', '.join(hi)} decyduje cena: licz koszt, nie jakość"] if hi else []) +
                  ([f"przy wadze ceny {', '.join(lo)} kryteria pozacenowe realnie decydują"] if lo else [])) or None)

    line("Wygrana / szacunek (mediana)", [f"{n}: {_num(s['ratio_median'], 2)} (z {s['n_est']} rozstrzygnięć)"
                                          if s["n_est"] >= MIN_N else f"{n}: {TOO_FEW} (n={s['n_est']})" for n, s in st],
         f"wyceniając, celuj ok. {_num(last['ratio_median'], 2)} × szacunek netto ({_num(VAT, 2)} = równo szacunek z VAT)"
         if last["n_est"] >= MIN_N else None)

    parts, top = [], []
    for n, rows in segs:
        table, n_crit = criteria_table(rows)
        top = sorted(((k, c, w) for k, c, w, d in table if d and c >= MIN_N and w is not None), key=lambda x: -x[2])[:3]
        parts.append(f"{n}: " + (", ".join(f"{k} — mediana {_num(w, 0)} pkt (w {c} z {n_crit} części)" for k, c, w in top)
                                 or f"{TOO_FEW} (kryteria znane dla {n_crit} części)"))
    line("Punkty za samą deklarację (najwięcej punktów)", parts,
         "to tanie punkty: deklaruj maksimum, jeśli udźwigniesz kary z umowy" if top else None)  # top = last segment's

    name, rows = segs[-1]
    found = [(k, s) for key in (_province, _buyer) for k, s in niches(rows, key)
             if s["n"] >= MIN_NICHE_TIP and s["n_offers"] >= MIN_N]
    found.sort(key=lambda x: (x[1]["offers_median"], -x[1]["one_offer"] / max(x[1]["n_some_offer"], 1), -x[1]["n"]))
    line(f"Nisze z najmniejszą konkurencją ({name}, CPV × województwo lub zamawiający, n ≥ {MIN_NICHE_TIP})",
         [", ".join(f"{label(k)}: mediana ofert {_num(s['offers_median'])}, 1 oferta w "
                    f"{_share(s['one_offer'], s['n_some_offer'])}, n={s['n']}" for k, s in found[:5]) or TOO_FEW],
         "zacznij szukać tutaj" if found else None)

    share = last["top_winner_k"] / last["n_award"] if last["n_award"] >= MIN_N else None
    line("Koncentracja", [f"{n}: największy zwycięzca {s['top_winner']} wygrał {_share(s['top_winner_k'], s['n_award'])}"
                          if s["top_winner"] and s["n_award"] >= MIN_N else f"{n}: {TOO_FEW} (n={s['n_award']})"
                          for n, s in st],
         None if share is None else "jeden gracz bierze dużą część: szukaj nisz, gdzie go nie ma" if share >= 0.25
         else "rynek rozdrobniony: nikt nie blokuje wejścia" if share < 0.1 else None)
    return out


def _render(conn, profile, pools, tot):
    """The report markdown of one profile from its pool members and the shared counters."""
    cap = profile["limits"]["max_contract_pln"]
    label = _cpv_label(cpv4_names(conn))
    scale = f"w Twojej skali (≤ {_pln(cap)} zł)"
    core = [r for r in pools["core"] if r["order_type"] == "Services"]
    md = ["# Raport nisz — kto wygrywa jakie przetargi (BZP)", "", "## Wnioski", "",
          f"Liczone z danych przy każdym raporcie, nie pisane ręcznie; n = liczba części (poniżej {MIN_N}: „{TOO_FEW}”). "
          f"„{scale}” = szacunek zamawiającego ≤ {_pln(cap)} zł netto (limit z profilu), a gdy szacunku brak: "
          f"cena zwycięzcy ≤ {_pln(cap * VAT)} zł (limit × {_num(VAT, 2)}, bo cena jest zwykle brutto). Rada po „→” wynika "
          f"z liczb segmentu w Twojej skali.", ""]
    md += conclusions([("core — usługi", core), (scale, [r for r in core if in_scale(r, cap)])], label) + [""]
    md += _coverage(conn, tot)
    md += _legend(tot, cap)
    for p, prow in pools.items():
        for t in _types(prow):
            trow = [r for r in prow if (r["order_type"] or "?") == t]
            for seg, srow in ((f"{p} — {TYPES.get(t, t)}", trow),
                              (f"{p} — {TYPES.get(t, t)}, {scale}", [r for r in trow if in_scale(r, cap)])):
                md += [f"## Pula {seg} ({len(srow)} części)", "",
                       "Cały ten wycinek w jednym wierszu (kolumny jak w „Jak czytać”); to punkt odniesienia dla nisz "
                       "poniżej.", ""]
                md += _table("pula", [(seg, stats(srow))]) + [""]
                md += _criteria_md(srow)
                for title, key, dim in (("CPV × województwo", _province, "cpv_province"),
                                        ("CPV × zamawiający", _buyer, "cpv_buyer")):
                    found = niches(srow, key)
                    md += [f"### Pula {seg}: {title}", "",
                           f"Jeden wiersz to jeden kod CPV (4 cyfry, z nazwą) "
                           f"{'w jednym województwie' if dim == 'cpv_province' else 'u jednego zamawiającego'}, od "
                           f"największych, z co najmniej {MIN_NICHE} częściami; pokazano {min(TOP, len(found))} z "
                           f"{len(found)}.", ""]
                    md += _table("nisza", found[:TOP], label) + [""]
    md += _discovery(conn, profile)
    return "\n".join(md) + "\n"


def _criteria_md(rows):
    table, n_crit = criteria_table(rows)
    md = ["Tanie punkty poza ceną: każdy wiersz to rodzaj kryterium, w ilu częściach wystąpił i ile punktów (na 100) "
          "zwykle daje; ✱ = punkty za samą deklarację w ofercie (np. dłuższa gwarancja, krótszy termin), czyli "
          "punkty, które można wziąć bez przewagi jakościowej, za to z ryzykiem kar w umowie.", ""]
    if n_crit < MIN_N:
        return md + [f"{TOO_FEW} (kryteria znane dla {n_crit} części).", ""]
    md += [f"| kryterium | części (z {n_crit} ze znanymi kryteriami) | mediana wagi (pkt na 100) | za deklarację |",
           "|---|---|---|---|"]
    md += [f"| {k.replace('|', '/')} | {n} ({_pct(n, n_crit)}) | {_num(w, 0) if w is not None else '–'} | "
           f"{'✱' if d else ''} |" for k, n, w, d in table[:12]]
    return md + [""]


def _legend(t, cap):
    vat, same, c23, c08 = t["vat"], t["same"], t["c23"], t["c08"]
    return ["## Jak czytać tabele", "",
            "- **części** — wszystkie części postępowań z ogłoszonym wynikiem w grupie: wybrany wykonawca, unieważnione "
            "i nierozstrzygnięte. Przy mniej niż 5 piszemy „za mało danych”.",
            "- **rozstrzygnięte** — części, w których wybrano wykonawcę.",
            "- **dokładnie 1 oferta** — procent części z jedną ofertą wśród części, do których wpłynęła co najmniej "
            "jedna oferta.",
            "- **unieważnione** — procent unieważnionych części, a po dwukropku ich liczba według powodu: nikt nie "
            "złożył oferty / cena najkorzystniejszej oferty ponad budżet zamawiającego / wszystkie oferty odrzucone / "
            "inny powód. Powód czytamy z tekstu ogłoszenia o wyniku, więc nietypowo opisane trafiają do „inne”.",
            "- **najtańsza wygrywa** — tylko części z co najmniej 2 ofertami (przy jednej ofercie najtańsza wygrywa z "
            "definicji). Zapis „cena 60–79% → 58% (7/12)” znaczy: w przetargach, gdzie cena waży 60–79 punktów na 100, "
            "najtańsza oferta wygrała w 7 z 12 części. Niski procent = kryteria pozacenowe naprawdę decydują. Wynik poniżej 100% przy cenie 100% to szum: "
            "najniższa cena podana w wyniku nie należy do zwycięzcy (np. najtańszą ofertę odrzucono).",
            "- **wygrana / szacunek** — mediana: cena zwycięzcy podzielona przez szacunek zamawiającego. Szacunek jest "
            "netto, a cena oferty zwykle (nie zawsze) brutto, najczęściej z VAT 23%, bywa też 8% lub 0%: "
            f"w bazie {vat} wygranych to dokładnie szacunek × {_num(VAT, 2)}, a {same} dokładnie szacunek; {c23} umów to "
            f"wygrana × {_num(VAT, 2)}, a {c08} wygrana × 1,08. Czyli ok. {_num(VAT, 2)} ≈ cena równa szacunkowi. W nawiasie: z ilu "
            "rozstrzygnięć dało się to policzyć; wyniki poza przedziałem 0,3–3 pomijamy i liczymy osobno (to zwykle "
            "przetargi na ceny jednostkowe).",
            "- **mediana wagi ceny** — ile punktów na 100 daje cena (100 = liczy się tylko cena).",
            "- **CPV** — pierwsze 4 cyfry kodu głównego przedmiotu zamówienia, z nazwą taką, jak w BZP; województwo i "
            "zamawiający pochodzą z ogłoszenia o wyniku.",
            f"- **w Twojej skali** — tylko części z szacunkiem ≤ {_pln(cap)} zł netto, a bez szacunku z ceną "
            f"zwycięzcy ≤ {_pln(cap * VAT)} zł; części bez szacunku i bez ceny (np. unieważnione) tu nie wchodzą, "
            "więc „unieważnione” jest w tym segmencie zaniżone.",
            "- Tabele są osobno dla usług i dostaw: dostawy w IT to zwykle odsprzedaż sprzętu i licencji, usługi to "
            "programowanie i wdrożenia.", ""]


def _coverage(conn, t):
    md = ["## Zakres danych", "",
          "Tabela mówi, jakie ogłoszenia są w bazie i z jakiego okresu.", "",
          "| typ ogłoszenia | od | do | ogłoszeń |", "|---|---|---|---|"]
    for kind, lo, hi, k in conn.execute("SELECT notice_type, min(published_at), max(published_at), count(*) "
                                        "FROM notice GROUP BY 1 ORDER BY 1"):
        md.append(f"| {kind} | {lo:%Y-%m-%d} | {hi:%Y-%m-%d} | {k} |")
    n, joined, check, src = t["rows"], t["joined"], t["check"], t["src"]
    wad, wad_none = conn.execute("SELECT count(*) FILTER (WHERE wadium_required = 1), count(*) FILTER (WHERE "
                                 "wadium_required = 1 AND wadium_pln IS NULL AND non_pln = 0) FROM notice "
                                 "WHERE notice_type = 'ContractNotice'").fetchone()
    md += ["", f"- Części z wynikiem: **{n}**; połączone z ogłoszeniem o zamówieniu: **{joined}** "
               f"({_pct(joined, n)}) — tylko te mają wagi kryteriów.",
           f"- Kontrola połączenia: w {check} z {joined} ({_pct(check, joined)}) numer ogłoszenia podany w wyniku "
           f"(pkt 2.14) wskazuje ogłoszenie tego samego postępowania.",
           f"- Szacunek zamawiającego znany dla {n - src[None]} z {n} części "
           f"({_pct(n - src[None], n)}): {src['cn']} z ogłoszenia o zamówieniu, {src['result']} z "
           f"ogłoszenia o wyniku (gdy brak w ogłoszeniu o zamówieniu).",
           f"- Wadium „Tak” bez kwoty w PLN: {wad_none or 0} z {wad or 0} ogłoszeń o zamówieniu z wadium "
           f"(kwota tylko w SWZ albo zapis, którego nie umiemy odczytać; waluty obce liczone osobno).", ""]
    return md


def _discovery(conn, profile):
    """Profile keywords over the titles of all contract notices → which main CPV4 such tenders use."""
    kws = {k: (p, Counter()) for p in prof.POOLS for k in profile["pools"][p]["keywords"]}
    pool_cpv = [c for p in prof.POOLS for c in profile["pools"][p]["cpv"]]
    with conn.transaction(), conn.cursor(name="cn_titles") as cur:  # streamed, not 730k titles at once
        cur.itersize = 2000
        cur.execute("SELECT title, main_cpv FROM notice WHERE notice_type = 'ContractNotice' "
                    "ORDER BY published_at, bzp_number")
        for title, cpv in cur:
            for k, (p, cnt) in kws.items():
                if prof.matches({"title": title}, {"cpv": [], "keywords": [k]}):
                    cnt[(cpv or "?")[:4]] += 1
    md = ["## Odkrywanie CPV", "",
          "Tabela mówi, pod jakimi kodami CPV zamawiający publikują przetargi, których tytuł zawiera słowo z Twojego "
          "profilu; ✱ = kod już jest w Twoich pulach, reszta to kandydaci do dodania (albo do świadomego pominięcia). "
          "n = liczba ogłoszeń o zamówieniu.", "",
          "| słowo (pula) | n | najczęstsze CPV (4 cyfry, n) |", "|---|---|---|"]
    for k, (p, cnt) in kws.items():
        top = ", ".join(f"{c}{'✱' if any(c.startswith(x) for x in pool_cpv) else ''} ({m})"
                        for c, m in cnt.most_common(5))
        md.append(f"| {k} ({p}) | {sum(cnt.values())} | {top or '–'} |")
    return md + [""]
