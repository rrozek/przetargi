"""report over a seeded DB (rows inserted directly). Each test name says the regression it catches."""

import datetime as dt
import json
import os
import subprocess
import sys

import pytest

from conftest import example
from przetargi import bzp, db, profile, report

CPV = "72260000-5"


def seed(conn, i, *, cn=True, estimate=None, weight=100.0, outcome="award", offers=3, lowest=900.0, winning=1000.0,
         province="PL14", buyer="B1", published="2026-10-01T00:00:00Z", reason=None, order_type="Services",
         description=None, criteria=()):
    """One result lot (bzp R<i>), optionally with its CN (bzp C<i>) on the same tender."""
    base = {"tender_id": f"t{i}", "object_id": str(i), "order_type": order_type, "main_cpv": CPV, "cpvs": CPV,
            "buyer_name": f"Zamawiający {buyer}", "buyer_id": buyer, "province": province, "title": "usługi", "page_path": "p"}
    rows = [dict(base, bzp_number=f"R{i}", notice_type="TenderResultNotice", published_at=published, cn_number=f"C{i}")]
    if cn:
        rows.append(dict(base, bzp_number=f"C{i}", notice_type="ContractNotice", published_at="2026-01-01T00:00:00Z",
                         description=description))
        for idx, (name, w, is_price) in enumerate(criteria):
            conn.execute("INSERT INTO criterion VALUES (%s, 1, %s, %s, %s, %s)", (f"C{i}", idx, name, w, is_price))
        conn.execute("INSERT INTO lot(bzp_number, part_no, estimate_pln, price_weight) VALUES (%s, 1, %s, %s)",
                     (f"C{i}", estimate, weight))
    for r in rows:
        conn.execute(f"INSERT INTO notice({','.join(r)}) VALUES ({','.join(['%s'] * len(r))})", list(r.values()))
    conn.execute("INSERT INTO lot(bzp_number, part_no, outcome, cancel_reason, offers, lowest_pln, winning_pln, winner_id, "
                 "winner_name) VALUES (%s, 1, %s, %s, %s, %s, %s, 'W', 'Firma W')", (f"R{i}", outcome, reason, offers, lowest, winning))
    db.refresh(conn)


def test_ratio_uses_n_est_only(conn):
    for i in range(6):
        seed(conn, i, estimate=1000.0 if i < 5 else None, winning=800.0 if i < 5 else 50.0)
    s = report.stats(report.lots(conn))
    assert (s["ratio_median"], s["n_est"], s["n_award"]) == (0.8, 5, 6)  # the no-estimate lot is not a ratio of 0 or ∞
    assert report.cells(s)[6] == "0,80 (5 z 6)"


def test_n_below_5_suppressed(conn):
    for i in range(4):
        seed(conn, i)
    (key, s), = report.niches(report.lots(conn), report._province)
    assert key == "7226 × mazowieckie"
    assert report.cells(s)[:2] == ["4", report.TOO_FEW] and set(report.cells(s)[2:]) == {""}


def test_result_without_cn_counted(conn):
    for i in range(5):
        seed(conn, i, cn=i < 3)
    s = report.stats(report.lots(conn))
    assert (s["n"], s["n_award"], s["n_offers"]) == (5, 5, 5)
    assert sum(n for _, n in s["lowest_wins"].values()) == 3  # only joined lots have a price weight


def test_winner_is_lowest_per_bucket(conn):
    for i in range(5):  # price-only: the cheapest always wins
        seed(conn, i, weight=100.0, lowest=1000.0, winning=1000.0)
    for i in range(5, 10):  # price weight 60: the cheapest wins 1 of 5
        seed(conn, i, weight=60.0, lowest=900.0, winning=1000.0 if i > 5 else 900.0)
    s = report.stats(report.lots(conn))
    assert s["lowest_wins"] == {"100%": (5, 5), "80–99%": (0, 0), "60–79%": (1, 5), "<60%": (0, 0)}


def test_comparables_cpv4_then_cpv2(conn):
    now = dt.datetime(2026, 11, 7, tzinfo=dt.UTC)
    for i in range(5):
        seed(conn, i)
    seed(conn, 9, published="2024-01-01T00:00:00Z")  # older than 24 months
    c = report.comparables(conn, "72261000-2", "B1", now)
    assert (c["n"], c["n_buyer"], c["src"]) == (5, 5, "comparables CPV 7226, n=5, 2026-10-01..2026-10-01")
    assert report.comparables(conn, "72000000-5", "B1", now)["src"].startswith("comparables CPV 72,")
    assert report.comparables(conn, "48000000-8", "B1", now) is None


def test_comparables_same_order_type_and_src_from_found_dates(conn):
    now = dt.datetime(2026, 11, 7, tzinfo=dt.UTC)
    for i in range(5):
        seed(conn, i, published=f"2026-0{i + 1}-15T00:00:00Z")
    for i in range(5, 10):  # deliveries must not feed a services CN's history
        seed(conn, i, order_type="Delivery")
    c = report.comparables(conn, CPV, "B1", now, order_type="Services")
    assert (c["n"], c["src"]) == (5, "comparables CPV 7226 Services, n=5, 2026-01-15..2026-05-15")


def test_cheapest_wins_ignores_single_offer_lots(conn):
    for i in range(5):  # a lone bidder is the cheapest by definition
        seed(conn, i, weight=60.0, offers=1, lowest=1000.0, winning=1000.0)
    for i in range(5, 10):
        seed(conn, i, weight=60.0, offers=3, lowest=900.0, winning=1000.0 if i > 5 else 900.0)
    assert report.stats(report.lots(conn))["lowest_wins"]["60–79%"] == (1, 5)


def test_unit_price_ratio_outside_0_3_to_3_excluded_and_counted(conn):
    for i in range(6):
        seed(conn, i, estimate=1000.0, winning=1100.0 if i < 5 else 100.0)  # 0,10 = a unit price vs a total estimate
    s = report.stats(report.lots(conn))
    assert (s["ratio_median"], s["n_est"], s["n_ratio_out"]) == (1.1, 5, 1)
    assert report.cells(s)[6] == "1,10 (5 z 6; 1 poza 0,3–3 pominięte)"


@pytest.mark.parametrize("reason, offers, kind", [  # verbatim reasons from the index, 2026-12-12
    ("nie złożono żadnej oferty", None, "brak_ofert"),
    ("Brak ofert", None, "brak_ofert"),
    ("Nie wpłynęła żadna oferta", None, "brak_ofert"),
    ("nie złożono żadnego wniosku o dopuszczenie do udziału w postępowaniu albo żadnej oferty", None, "brak_ofert"),
    ("Unieważnienie części postępowania zgodnie z art. 255 pkt 1 ustawy PZP.", 0, "brak_ofert"),
    ("Brak złożonych ofert.", None, "brak_ofert"),
    ("Nie złożono żadnej oferty.", 2, "inne"),
    ("Cena najkorzystniejszej oferty przewyższa kwotę, którą zamawiający zamierza przeznaczyć na sfinansowanie "
     "zamówienia.", None, "cena_ponad_budzet"),
    ("Oferta z najniższą ceną przewyższa kwotę, którą Zamawiający zamierza przeznaczyć na sfinansowanie zamówienia.",
     2, "cena_ponad_budzet"),
    ("Cena najkorzystniejszej oferty niepodlegającej odrzuceniu znacznie przewyższa kwotę jaką Zamawiający planował "
     "przeznaczyć na sfinansowanie zamówienia.", 3, "cena_ponad_budzet"),
    ("Cena najkorzystniejszej oferty przekracza kwotę przeznaczoną na sfinansowanie zamówienia.", 1, "cena_ponad_budzet"),
    ("Wszystkie złożone oferty podlegały odrzuceniu.", None, "wszystkie_odrzucone"),
    ("brak ważnych ofert", None, "inne"),
    ("nie złożono żadnej oferty niepodlegającej odrzuceniu", None, "wszystkie_odrzucone"),
    ("Postępowanie obarczone jest niemożliwą do usunięcia wadą uniemożliwiającą zawarcie niepodlegającej unieważnieniu "
     "umowy w sprawie zamówienia publicznego.", None, "inne"),
    ("Wykonawca uchylił się od zawarcia umowy w sprawie zamówienia publicznego.", 3, "inne")])
def test_cancel_kind_on_captured_reasons(reason, offers, kind):
    assert report.cancel_kind({"outcome": "cancelled", "offers": offers, "cancel_reason": reason}) == kind
    assert report.cancel_kind({"outcome": "award", "offers": offers, "cancel_reason": reason}) is None


def test_criteria_ties_rank_in_order_of_appearance_under_any_hash_seed():
    """stats counted each lot's labels through a set, so the order of equal counts (and the top 3 shown) followed the
    string hash: two runs of `przetargi reports` could print different criteria."""
    labels = ["gwarancja / rękojmia", "doświadczenie", "termin", "jakość", "aspekty społeczne", "serwis"]
    code = ("import json, sys; from przetargi import report; row = {'outcome': 'award', 'offers': None, "
            "'winning_pln': None, 'lowest_pln': None, 'price_weight': None, 'estimate_pln': None, 'winner_id': None, "
            "'winner_name': None, 'criteria': [(k, None) for k in json.loads(sys.argv[1])]}; "
            "print(json.dumps([k for k, _ in report.stats([row])['criteria']]))")
    for seed in range(8):
        out = subprocess.run([sys.executable, "-c", code, json.dumps(labels)], capture_output=True, text=True,
                             check=True, env=os.environ | {"PYTHONHASHSEED": str(seed)}).stdout
        assert json.loads(out) == labels[:3], seed


def test_criteria_grouped_by_kind_weight_is_share_declaration_flagged(conn):
    for i in range(5):  # Punktowo-style weights 6/3/1 → shares 60/30/10
        seed(conn, i, weight=60.0, criteria=[("Cena", 6.0, 1), ("Okres gwarancji" if i % 2 else "Długość okresu rękojmi",
                                                                3.0, 0), ("Doświadczenie kierownika projektu", 1.0, 0)])
    table, n = report.criteria_table(report.lots(conn))
    assert n == 5
    assert table == [("gwarancja / rękojmia", 5, 30.0, True), ("doświadczenie", 5, 10.0, False)]


def test_report_pool_screen_reads_joined_cn_description(conn):
    p = example()
    seed(conn, 1, description="Wykonawca musi dysponować osobą z uprawnieniami budowlanymi w specjalności drogowej")
    seed(conn, 2, cn=False)
    a, b = sorted(report.lots(conn), key=lambda r: r["bzp_number"])
    assert profile.screen(a, p) == (None, "uprawnienia: uprawnienia budowlane")
    assert profile.screen(b, p) == ("core", None)


def test_in_scale_estimate_is_netto_cap_winning_only_without_estimate():
    row = {"estimate_pln": None, "winning_pln": None}
    assert report.in_scale(row | {"estimate_pln": 100_000.0, "winning_pln": 900_000.0}, 100_000)  # estimate decides
    assert not report.in_scale(row | {"estimate_pln": 100_001.0, "winning_pln": 1.0}, 100_000)
    assert report.in_scale(row | {"winning_pln": 123_000.0}, 100_000)  # brutto price vs netto cap
    assert not report.in_scale(row | {"winning_pln": 123_001.0}, 100_000)
    assert not report.in_scale(row, 100_000)  # nothing known: not counted as small


def _line(lines, topic):
    return next(x for x in lines if x.startswith(f"- **{topic}"))


def test_wnioski_scale_numbers_from_scale_segment_not_whole_pool_and_tip_follows_last(conn):
    for i in range(5):
        seed(conn, i, estimate=1000.0, offers=1, lowest=1000.0)
    for i in range(5, 10):
        seed(conn, i, estimate=500_000.0, offers=5)
    rows = report.lots(conn)
    small = [r for r in rows if report.in_scale(r, 100_000)]
    line = _line(report.conclusions([("pula", rows), ("skala", small)]), "Konkurencja")
    assert "pula: mediana ofert 3 (n=10), dokładnie 1 oferta w 50% (5 z 10)" in line
    assert "skala: mediana ofert 1 (n=5), dokładnie 1 oferta w 100% (5 z 5)" in line
    assert line.endswith("→ często wystarczy złożyć poprawną ofertę.")
    big = [r for r in rows if r not in small]  # advice follows the last segment's numbers, not the first one's
    assert "→" not in _line(report.conclusions([("skala", small), ("duże", big)]), "Konkurencja")


def test_wnioski_below_5_too_few_and_no_advice(conn):
    for i in range(4):
        seed(conn, i, estimate=1000.0, offers=1)
    lines = report.conclusions([("skala", report.lots(conn))])
    assert "skala: za mało danych (n=4)" in _line(lines, "Konkurencja")
    assert "skala: za mało danych (n=4)" in _line(lines, "Wygrana / szacunek")
    assert not any("→" in x for x in lines)


def test_wnioski_cheapest_bucket_and_ratio_use_multi_offer_lots(conn):
    for i in range(5):
        seed(conn, i, weight=100.0, offers=3, lowest=1000.0, winning=1000.0, estimate=1000.0)
    for i in range(5, 10):  # single-offer lots must not make price look decisive
        seed(conn, i, weight=60.0, offers=1, lowest=1000.0, winning=1000.0, estimate=1000.0)
    lines = report.conclusions([("skala", report.lots(conn))])
    line = _line(lines, "Czy wygrywa najtańsza")
    assert "cena 100% → 100% (5 z 5)" in line and "60–79%" not in line
    assert "przy wadze ceny 100% decyduje cena" in line
    assert "skala: 1,00 (z 10 rozstrzygnięć)" in _line(lines, "Wygrana / szacunek")


def test_wnioski_declared_criteria_ranked_by_points_n_at_least_5(conn):
    for i in range(5):
        seed(conn, i, weight=60.0, criteria=[("Cena", 60.0, 1), ("Okres gwarancji", 30.0, 0),
                                             ("Termin płatności", 10.0, 0) if i < 4 else ("Doświadczenie", 10.0, 0)])
    line = _line(report.conclusions([("skala", report.lots(conn))]), "Punkty za samą deklarację")
    assert "skala: gwarancja / rękojmia — mediana 30 pkt (w 5 z 5 części)." in line  # płatności n=4, doświadczenie not declared
    assert "płatnoś" not in line and "doświadcz" not in line


def test_wnioski_niches_need_n_10_fewest_offers_first(conn):
    for i in range(10):
        seed(conn, i, province="PL02", offers=4, buyer=f"B{i}")
    for i in range(10, 20):
        seed(conn, i, province="PL14", offers=1, lowest=1000.0, buyer=f"B{i}")
    for i in range(20, 29):  # n = 9: below MIN_NICHE_TIP even with the fewest offers
        seed(conn, i, province="PL12", offers=1, buyer=f"B{i}")
    line = _line(report.conclusions([("skala", report.lots(conn))]), "Nisze")
    assert line.index("mazowieckie") < line.index("dolnośląskie") and "małopolskie" not in line
    assert "7226 × mazowieckie: mediana ofert 1, 1 oferta w 100% (10 z 10), n=10" in line


def test_wnioski_concentration_share_of_awarded_lots(conn):
    for i in range(5):
        seed(conn, i)
    seed(conn, 9, outcome="cancelled", offers=0)
    line = _line(report.conclusions([("skala", report.lots(conn))]), "Koncentracja")
    assert "Firma W wygrał 100% (5 z 5)" in line and "jeden gracz" in line  # cancelled lot not in the denominator


def test_report_wnioski_first_scale_section_from_profile_cap_no_reasons_or_bucket_table(conn):
    p = example()
    p["limits"] = p["limits"] | {"max_contract_pln": 2000}
    for i in range(6):
        seed(conn, i, estimate=1000.0 if i < 5 else 5000.0)
    md = report.render(conn, {"u": p})["u"]
    assert md.index("## Wnioski") < md.index("## Zakres danych") < md.index("## Jak czytać")
    assert "## Pula core — usługi (6 części)" in md
    assert "## Pula core — usługi, w Twojej skali (≤ 2 000 zł) (5 części)" in md
    assert "odpada:" not in md and "| waga ceny |" not in md


def test_render_in_chunks_equals_each_profile_alone(conn):
    """Risk 2: profiles past the first chunk lost their pools or got another chunk's counters."""
    caps = [500, 2000, 5000]
    ps = {f"u{c}": example() | {"limits": example()["limits"] | {"max_contract_pln": c}} for c in caps}
    for i in range(6):
        seed(conn, i, estimate=1000.0 * i)
    assert len(ps) > report.CHUNK
    assert report.render(conn, ps) == {k: report.render(conn, {k: p})[k] for k, p in ps.items()}


def test_comparables_need_5_awarded_lots_cancelled_do_not_count(conn):
    """Test audit 4: 1–4 lots (or cancelled ones) became „spodziewane oferty” on a card."""
    now = dt.datetime(2026, 11, 7, tzinfo=dt.UTC)
    for i in range(7):
        seed(conn, i, outcome="award" if i < 4 else "cancelled")
    assert report.comparables(conn, CPV, "B1", now) is None


def test_join_check_is_same_tender_not_string_equality(conn):
    """Test audit 18 (architecture.md § join keys): 2.14 naming the CN's update notice counted as a mismatch."""
    for i in range(3):
        seed(conn, i)
    conn.execute("INSERT INTO notice(bzp_number, notice_type, tender_id, object_id, published_at, page_path) "
                 "VALUES ('U1', 'NoticeUpdateNotice', 't1', 'u', '2026-02-01T00:00:00.0000000Z', 'p')")
    conn.execute("UPDATE notice SET cn_number = 'U1' WHERE bzp_number = 'R1'")  # the CN's update: same tender
    conn.execute("UPDATE notice SET cn_number = 'C0' WHERE bzp_number = 'R2'")  # another tender's CN
    db.refresh(conn)
    md = "\n".join(report._coverage(conn, report.totals(report.lots(conn))))
    assert "Kontrola połączenia: w 2 z 3 (67%)" in md


def test_wadium_tak_without_pln_amount_counted(conn):
    """Test audit 17: the report's „wadium Tak bez kwoty PLN” query was untested."""
    for i, (req, pln, non_pln) in enumerate([(1, 2500.0, 0), (1, 1000.0, 0), (1, None, 0), (1, None, 1), (0, None, 0)]):
        conn.execute("INSERT INTO notice(bzp_number, notice_type, tender_id, object_id, published_at, page_path, "
                     "wadium_required, wadium_pln, non_pln) VALUES (%s, 'ContractNotice', %s, 'o', '2026-01-01T00:00:00.0000000Z', 'p', %s, %s, %s)",
                     (f"C{i}", f"t{i}", req, pln, non_pln))
    db.refresh(conn)
    md = "\n".join(report._coverage(conn, report.totals(report.lots(conn))))
    assert "Wadium „Tak” bez kwoty w PLN: 1 z 4 ogłoszeń" in md  # the EUR one is counted with foreign currencies


def test_wnioski_tip_nonprice_decides_when_cheapest_wins_half_or_less(conn):
    """Review fixrounds M4 (report.py `x <= 0.5`): the tip „kryteria pozacenowe realnie decydują” was never asserted."""
    for i in range(10):  # weight 60: the cheapest (900) wins 5 of 10
        seed(conn, i, weight=60.0, offers=3, lowest=900.0, winning=900.0 if i < 5 else 1000.0)
    line = _line(report.conclusions([("skala", report.lots(conn))]), "Czy wygrywa najtańsza")
    assert "→ przy wadze ceny 60–79% kryteria pozacenowe realnie decydują." in line


def _winners(conn, names):
    for i, w in enumerate(names):
        seed(conn, i)
        conn.execute("UPDATE lot SET winner_id = %s, winner_name = %s WHERE bzp_number = %s", (w, w, f"R{i}"))
    db.refresh(conn)
    return _line(report.conclusions([("skala", report.lots(conn))]), "Koncentracja")


def test_wnioski_concentration_tip_at_25_percent(conn):
    """Review fixrounds M4: the `share >= 0.25` boundary was untested."""
    assert "→ jeden gracz bierze dużą część" in _winners(conn, ["A"] * 5 + [f"W{i}" for i in range(15)])  # 5/20


def test_wnioski_concentration_tip_fragmented_below_10_percent(conn):
    """Review fixrounds M4: the „rynek rozdrobniony” tip could be deleted unnoticed."""
    line = _winners(conn, [f"W{i}" for i in range(11)])  # 1/11
    assert "→ rynek rozdrobniony: nikt nie blokuje wejścia." in line


def test_wnioski_niche_without_5_offer_counts_skipped_no_crash(conn):
    """Review fixrounds M4: without the n_offers guard, found.sort compared None with int (TypeError)."""
    for i in range(10):
        seed(conn, i, province="PL02", offers=None, buyer=f"B{i}")
    for i in range(10, 20):
        seed(conn, i, province="PL14", offers=1, buyer=f"B{i}")
    line = _line(report.conclusions([("skala", report.lots(conn))]), "Nisze")
    assert "mazowieckie" in line and "dolnośląskie" not in line


def test_report_wnioski_and_tables_split_services_from_deliveries(conn):
    """Review fixrounds M4: Wnioski („core — usługi”) and the per-order-type tables must not mix in deliveries."""
    p = example()
    for i in range(5):
        seed(conn, i, offers=3)
    for i in range(5, 11):
        seed(conn, i, offers=1, order_type="Delivery")  # main CPV 72*: kept by screen
    md = report.render(conn, {"u": p})["u"]
    assert "## Pula core — usługi (5 części)" in md and "## Pula core — dostawy (6 części)" in md
    assert "core — usługi: mediana ofert 3 (n=5)" in _line(md.splitlines(), "Konkurencja")
