"""bzp.py on verbatim BZP fixtures. Each test name says the regression it catches."""

import datetime as dt
import json
import re
from pathlib import Path

import pytest

from przetargi import bzp

FIX = Path(__file__).resolve().parents[1] / "fixtures" / "bzp"


def rec(name):
    return json.loads((FIX / f"{name}.json").read_text())[0]


def crits(criteria, part=1):
    return [(c["name"], c["weight"], c["is_price"]) for c in criteria if c["part_no"] == part]


def test_criteria_link_and_deadline_from_json_not_stale_html():
    notice, lots, criteria = bzp.parse_cn(rec("contract_notice_it72_criteria_2026-BZP-00388815"))
    assert crits(criteria) == [("Cena", 45.0, 1), ("doświadczenie zawodowe osób skierowanych do realizacji zamówienia",
                                                   55.0, 0)]
    assert lots == [{"bzp_number": "2026/BZP 00388815", "part_no": 1, "estimate_pln": None, "price_weight": 45.0,
                     "weight_mode": "Procentowo", "criteria_kind": "Kryterium ceny oraz kryteria jakościowe"}]
    assert notice["platform_url"] == ("https://ezamowienia.gov.pl/mp-client/search/list/"
                                      "ocds-148610-3fb2393d-2d0d-4606-95ee-51491eb54fea")
    assert notice["deadline_utc"] == dt.datetime.fromisoformat("2026-08-27T13:00:00Z")  # JSON tracks the extension
    assert notice["deadline_local"] == "2026-08-24 15:00"  # HTML 8.1 as first published


def test_label_anchored_5_4_not_taken_from_1_5_4():
    notice, _, criteria = bzp.parse_cn(rec("contract_notice_cpv73_2026-BZP-00517340"))
    assert crits(criteria) == [("Cena", 40.0, 1), ("kwalifikacje zawodowe", 60.0, 0)]
    assert notice["conditions_text"].startswith("1. O udzielenie zamówienia mogą ubiegać się Wykonawcy")
    labels = [l for *_, l, _ in bzp.linearize(rec("contract_notice_cpv73_2026-BZP-00517340")["htmlBody"])]
    assert "Województwo" in labels
    # only the leading number goes: „1.5.6.) Lokalizacja NUTS 3”, „2.11.) … w art. 94 ustawy”
    assert "Lokalizacja NUTS 3" in labels
    assert "O udzielenie zamówienia mogą ubiegać się wyłącznie wykonawcy, o których mowa w art. 94 ustawy" in labels


def test_padded_estimate_and_wadium_money_with_spaces():
    notice, lots, _ = bzp.parse_cn(rec("contract_notice_value_wadium_2026-BZP-00515030"))
    assert lots[0]["estimate_pln"] == 184700.05
    assert notice["wadium_required"] == 1
    assert notice["wadium_pln"] == 2500.0


def test_parse_pln_formats_and_foreign_currency_is_none():
    assert bzp.parse_pln("449519,49 PLN") == 449519.49
    assert bzp.parse_pln("999999 PLN") == 999999.0
    assert bzp.parse_pln("pkt 3 2 500,00 zł") == 2500.0  # NBSP thousands, a preceding number not glued on
    assert bzp.parse_pln("1 000,00 EUR") is None
    assert bzp.parse_pln(None) is None


def test_wadium_dot_thousands_not_read_as_zero():
    notice, _, _ = bzp.parse_cn(rec("contract_notice_wadium_dot_thousands_2026-BZP-00238482"))
    assert notice["wadium_pln"] == 18000.0  # "18.000,00 zł", was 0.0 from "000,00 zł"
    assert bzp.parse_pln("2.500,00 zł") == 2500.0
    # verbatim cuts: 00238649, 00239440
    assert bzp.parse_pln("wadium w wysokości: 2 000,00 ZŁ (słownie") == 2000.0
    assert bzp.parse_pln("w wysokości 9.000,00 złotych (słownie") == 9000.0
    assert bzp.parse_pln("w wysokości: 1 460.23 PLN") == 1460.23  # 00240473
    assert bzp.parse_pln("w wysokości: 8 000, 00 zł (słownie") == 8000.0  # 00345269, was 0.0
    # amount, then words, then the currency (verbatim cuts; were None or 100.0 from "00/100 złotych")
    assert bzp.parse_pln("w wysokości 4 000,00 (słownie: cztery tysiące złotych).") == 4000.0  # 00463913
    assert bzp.parse_pln("w wysokości: 2.000,00 (dwa tysiące) złotych. 2.") == 2000.0  # 00466106
    assert bzp.parse_pln("w wysokości: 2 000 (słownie: dwa tysiące 00/100 złotych); 2.") == 2000.0  # 00497990
    assert bzp.parse_pln("w wysokości: 11 000,00 słownie jedenaście tysięcy złotych 2.") == 11000.0  # 00464042
    assert bzp.parse_pln("6000,- (sześć tysięcy złotych)") == 6000.0  # 00465063
    assert bzp.parse_pln("w wysokości 9 500 ,00 zł (słownie") == 9500.0  # 00464867
    assert bzp.parse_pln("ZGODNIE Z PKT. 29 SWZ […] to: 45 000,00 złotych.") == 45000.0  # 00463729, "29 SWZ" not money
    assert bzp.parse_pln("art. 45 (z 2021 r. poz. 1000 zł)") == 1000.0  # digits inside the parenthetical: 45 not taken
    assert bzp.parse_pln("2,500,00 zł") is None  # never a match starting mid-number (500.0)
    assert bzp.parse_pln("wadium 2 000,00 zł, zabezpieczenie 5 000,00 zł") == 2000.0  # the first amount


def test_cn_foreign_currency_wadium_and_estimate_counted_in_non_pln():
    """Test audit 17: only the result side of non_pln was tested; a CN in EUR silently lost its amounts."""
    r = rec("contract_notice_value_wadium_2026-BZP-00515030")
    html, k = re.subn(r"(184700,05\s+)PLN", r"\1EUR", r["htmlBody"].replace("2 500,00 zł", "2 500,00 EUR"))
    assert k == 1 and html.count("2 500,00 EUR") == 1
    notice, [lot], _ = bzp.parse_cn(r | {"htmlBody": html})
    assert (notice["wadium_pln"], lot["estimate_pln"], notice["non_pln"]) == (None, None, 2)


def test_part_estimate_per_part_not_notice_value():
    _, lots, _ = bzp.parse_cn(rec("contract_notice_part_estimate_2026-BZP-00239044"))
    assert [(l["part_no"], l["estimate_pln"]) for l in lots] == [(1, 40000.0), (2, 25000.0)]


def test_price_only_lot_without_waga_is_100():
    _, lots, criteria = bzp.parse_cn(rec("contract_notice_price_only_no_weight_2026-BZP-00239627"))
    assert crits(criteria, 1) == [("Cena", None, 1)]
    assert [(l["part_no"], l["price_weight"]) for l in lots] == [(1, 100.0), (2, 60.0), (3, 100.0)]


def test_price_weight_is_share_of_points_not_raw_weight():
    _, [lot], criteria = bzp.parse_cn(rec("contract_notice_points_weights_2026-BZP-00238680"))
    assert [c["weight"] for c in criteria] == [0.6, 0.4]
    assert (lot["weight_mode"], lot["price_weight"]) == ("Punktowo", 60.0)


def test_multipart_criteria_stay_in_their_part():
    _, lots, _ = bzp.parse_cn(rec("contract_notice_multipart_2026-BZP-00514600"))
    assert [l["part_no"] for l in lots] == [1, 2, 3]
    _, _, criteria = bzp.parse_cn(rec("contract_notice_price_only_no_weight_2026-BZP-00239627"))  # parts differ
    assert crits(criteria, 1) == crits(criteria, 3) == [("Cena", None, 1)]
    assert crits(criteria, 2) == [("Cena", 60.0, 1), ("Ocena jakościowa", 40.0, 0)]


def test_cpvs_by_regex_main_first_not_comma_split():
    page = json.loads((FIX / "list_contract_notice_2026-11-02_pagesize2_page2_searchafter.json").read_text())
    meta = [bzp.metadata(r) for r in page]
    assert meta[1]["main_cpv"] == "64110000-0"
    assert meta[1]["cpvs"] == "64110000-0 64112000-4 64113000-1"
    # the name of 72000000-5 contains commas
    assert bzp.metadata(rec("contract_notice_it72_criteria_2026-BZP-00388815"))["cpvs"] == "72000000-5"


@pytest.mark.parametrize("key", ["publicationDate", "submittingOffersDate"])
@pytest.mark.parametrize("stamp", ["2026-08-27T13:00:00", "2026-08-27"])
def test_timestamp_without_offset_stops_the_parse(key, stamp):
    """fromisoformat takes naive and date-only stamps; Warsaw local time would be stored as UTC, 1-2 h off."""
    r = rec("contract_notice_it72_criteria_2026-BZP-00388815") | {key: stamp}
    with pytest.raises(ValueError, match="offset"):
        bzp.metadata(r)


def test_cpv_names_keep_commas_and_nested_parentheses():
    page = json.loads((FIX / "list_contract_notice_2026-11-02_pagesize2_page2_searchafter.json").read_text())
    assert bzp.metadata(page[1])["cpv_names"] == {"64110000-0": "Usługi pocztowe",
                                                  "64112000-4": "Usługi pocztowe dotyczące listów",
                                                  "64113000-1": "Usługi pocztowe dotyczące paczek"}
    assert bzp.metadata(rec("contract_notice_it72_criteria_2026-BZP-00388815"))["cpv_names"] == {
        "72000000-5": "Usługi informatyczne: konsultacyjne, opracowywania oprogramowania, internetowe i wsparcia"}
    # verbatim live cpvCode (CN page 2026-11): the name itself ends in a parenthesis
    live = "33696500-0 (Odczynniki laboratoryjne),38000000-5 (Sprzęt laboratoryjny, optyczny i\xa0precyzyjny (z\xa0wyjątkiem szklanego))"
    assert bzp.cpv_names(live) == {"33696500-0": "Odczynniki laboratoryjne",
                                   "38000000-5": "Sprzęt laboratoryjny, optyczny i precyzyjny (z wyjątkiem szklanego)"}


def test_update_notice_metadata_without_cpv():
    m = bzp.parse_update(rec("notice_update_notice_deadline_2026-BZP-00514628"))
    assert m["notice_type"] == "NoticeUpdateNotice"
    assert m["tender_id"] == "ocds-148610-99583298-31f1-414c-9585-4dbc71cfb000"
    assert (m["cpvs"], m["main_cpv"], m["order_type"]) == ("", None, None)
    assert m["parsed"] == 1


def test_update_notice_deadline_is_8_1_in_utc():
    """8.1 „Po zmianie: 2026-11-04 10:00” is CET; the 8.3 opening row (10:30) follows it in the same notice."""
    u = bzp.parse_update(rec("notice_update_notice_deadline_2026-BZP-00514628"))
    assert u["deadline_utc"] == dt.datetime.fromisoformat("2026-11-04T09:00:00Z")
    assert u["description"].startswith("8.1. Termin składania ofert Przed zmianą: 2026-11-02 10:00")


def test_update_without_section_3_1_still_parsed():
    """Pre-2026 template: no „Nazwa zmienianego ogłoszenia” row; 8.1 „2024-10-23 09:00” is CEST."""
    u = bzp.parse_update(rec("notice_update_notice_old_template_2024-BZP-00546502"))
    assert u["deadline_utc"] == dt.datetime.fromisoformat("2024-10-23T07:00:00Z")


def test_update_of_another_section_sets_no_deadline():
    """Wadium change that mentions „terminu składania ofert”, plus an 8.3 opening-time row with a date."""
    u = bzp.parse_update(rec("notice_update_notice_wadium_2026-BZP-00148398"))
    assert u["deadline_utc"] is None
    assert "terminu składania ofert" in u["description"] and "Po zmianie: 2026-03-18 09:30" in u["description"]


def test_conditions_pointer_only():
    """I11: a pointer to the SWZ is never 'none' (nor 'stated')."""
    assert bzp.parse_cn(rec("contract_notice_it72_criteria_2026-BZP-00388815"))[0]["conditions_status"] == "pointer_only"
    assert bzp.parse_cn(rec("contract_notice_value_wadium_2026-BZP-00515030"))[0]["conditions_status"] == "stated"
    assert bzp.conditions_status("Nie", None) == "none"
    # whole text says "no conditions" → none; the same phrase per scope inside real conditions stays stated
    assert bzp.parse_cn(rec("contract_notice_multipart_2026-BZP-00514600"))[0]["conditions_status"] == "none"
    assert bzp.conditions_status("Tak", "Zamawiający nie stawia żadnych warunków udziału w postępowaniu.") == "none"
    assert bzp.conditions_status("Tak", "1) zdolności do występowania w obrocie gospodarczym: Zamawiający nie wskazuje "
                                        "warunku w tym zakresie. 2) zdolności technicznej: wykonał 2 usługi") == "stated"


def test_result_prices_not_mixed_between_6_2_6_3_6_4_and_winner_nip_not_buyer_regon():
    notice, lots = bzp.parse_result(rec("tender_result_notice_it72_2026-BZP-00514730"))
    assert notice["cn_number"] == "2026/BZP 00388815"  # 2.14, not 2.5 (own number)
    assert lots == [{"bzp_number": "2026/BZP 00514730", "part_no": 1, "estimate_pln": None, "outcome": "award", "cancel_reason": None,
                     "offers": 6, "lowest_pln": 280000.0, "highest_pln": 449519.49, "winning_pln": 449519.49,
                     "winner_name": "GMS Projekty Sp.z o.o", "winner_id": "5242832698",
                     "winner_size": "Mikro przedsiębiorca", "contract_pln": 449519.49}]


def test_result_multipart_parts_aligned_cancelled_part_has_no_offers():
    _, lots = bzp.parse_result(rec("tender_result_notice_multipart_mixed_2026-BZP-00516446"))
    p1, p2 = lots
    assert (p1["part_no"], p1["outcome"], p1["cancel_reason"]) == (1, "cancelled", "nie złożono żadnej oferty")
    assert (p1["offers"], p1["winning_pln"], p1["winner_name"]) == (None, None, None)  # not 0, not part 2's
    assert (p2["part_no"], p2["outcome"], p2["offers"], p2["winning_pln"]) == (2, "award", 2, 82542.78)
    assert (p2["winner_name"], p2["winner_id"]) == ('"Farmacol-Logistyka" Sp. z o.o.', "REGON 141107266")


def test_result_cancelled_outcome_and_reason():
    _, [lot] = bzp.parse_result(rec("tender_result_notice_cancelled_2026-BZP-00516880"))
    assert (lot["outcome"], lot["offers"], lot["winner_name"]) == ("cancelled", None, None)
    assert lot["cancel_reason"].startswith("cena najkorzystniejszej oferty przewyższa kwotę")


def test_result_joint_bid_winner_label_variant_not_missed():
    _, [lot] = bzp.parse_result(rec("tender_result_notice_joint_bid_2026-BZP-00523417"))
    assert (lot["winner_name"], lot["winning_pln"]) == ("DROGOMEL SP. Z O.O.", 509854.2)
    assert lot["winner_id"] == "6991025279"


def test_result_spaced_nip_normalised_to_digits_regon_kept():
    _, [lot] = bzp.parse_result(rec("tender_result_notice_spaced_nip_2026-BZP-00521236"))
    assert (lot["winner_name"], lot["winner_id"]) == ("Messer Polska Sp. z o.o.", "8510109326")  # "851 010 93 26"
    assert bzp._winner_id("PL 7371202150") == "7371202150"
    assert bzp._winner_id("357192885") == "357192885"  # 9-digit REGON is not a NIP
    assert bzp._winner_id("nie dotyczy") == "nie dotyczy"


def test_result_contract_value_not_winning_price():
    _, [p1, p2] = bzp.parse_result(rec("tender_result_notice_contract_ne_winning_2026-BZP-00520621"))
    assert (p1["winning_pln"], p1["contract_pln"]) == (173614.5, 51660.0)  # BZP data as published, per part
    assert (p2["winning_pln"], p2["contract_pln"]) == (51660.0, 173614.5)


def test_result_lots_only_for_parts_with_section_v_and_cn_number_without_suffix():
    notice, lots = bzp.parse_result(rec("tender_result_notice_section_v_subset_2026-BZP-00520918"))
    assert [(l["part_no"], l["outcome"], l["winning_pln"]) for l in lots] == [(3, "award", 22755.0)]  # IV has 1,2,3
    assert notice["cn_number"] == "2026/BZP 00435148"  # 2.14 reads "2026/BZP 00435148/01"


def test_result_estimate_per_part_never_whole_order_value():
    _, lots = bzp.parse_result(rec("tender_result_notice_multipart_mixed_2026-BZP-00516446"))
    assert [l["estimate_pln"] for l in lots] == [53003.6, 80325.0]  # 4.5.5 per part, not 4.3 133328,60
    _, [lot] = bzp.parse_result(rec("tender_result_notice_section_v_subset_2026-BZP-00520918"))
    assert lot["estimate_pln"] == 17564.42  # part 3's own 4.5.5, not part 1's
    assert bzp.parse_result(rec("tender_result_notice_joint_bid_2026-BZP-00523417"))[1][0]["estimate_pln"] == 664059.0  # 4.3.1
    assert bzp.parse_result(rec("tender_result_notice_spaced_nip_2026-BZP-00521236"))[1][0]["estimate_pln"] == 206910.0  # 4.3


def test_result_part_without_own_estimate_gets_none_not_order_value():
    """Test audit 3 (I9): a part without 4.5.5 took the whole order's 4.3 (133328,60)."""
    r = rec("tender_result_notice_multipart_mixed_2026-BZP-00516446")
    html, k = re.subn(r'<h3 class="mb-0">4\.5\.5\.\) Wartość części:\s*<span class="normal">\s*80325,00\s*PLN\s*</span>\s*</h3>',
                      "", r["htmlBody"])  # verbatim notice with part 2's 4.5.5 cut out
    assert k == 1
    assert [l["estimate_pln"] for l in bzp.parse_result(r | {"htmlBody": html})[1]] == [53003.6, None]


def test_contract_duration_all_live_forms_not_hours_per_contract():
    """Review 9 item 3: without 4.2.10 the hours check compared hours per contract with hours per month."""
    days = {name: bzp.parse_cn(rec(name))[0]["duration_days"] for name in (
        "contract_notice_multipart_2026-BZP-00514600",       # "30 dni"
        "contract_notice_points_weights_2026-BZP-00238680",  # "6 miesiące"
        "contract_notice_value_wadium_2026-BZP-00515030",    # "od 2027-01-01 do 2028-12-31"
        "contract_notice_cpv73_2026-BZP-00517340")}          # "do 2027-12-31", deadline 2026-11-12
    assert list(days.values()) == [30, 180, 730, 414]
    assert bzp.duration_days("do 2026-01-01", dt.datetime.fromisoformat("2026-11-12T10:00:00Z")) is None
    assert bzp.duration_days("brak", "x") is None


@pytest.mark.parametrize("winner_id, nip, regon, named", [  # winner ids as BZP carries them, 2026-12-12
    ("5270010985", "5270010985", None, (True, "NIP z teczki")),
    ("NIP : 6832114680, Regon: 388852797", "6832114680", None, (True, "NIP z teczki")),
    ("NIP : 6832114680, Regon: 388852797", "5270010985", "388852797", (True, "REGON z teczki")),
    ("REGON: 527 427 667", None, "527427667", (True, "REGON z teczki")),
    ("REGON: 14250382800000", None, "142503828", (True, "REGON z teczki")),  # a unit's 14-digit REGON names its 9-digit company
    ("REGON: 142503828", None, "14250382800000", (True, "REGON z teczki")),  # and a dossier's 14-digit REGON its company's 9-digit one
    ("5527427667", "5270010985", "527427667", (False, "NIP z teczki")),  # another NIP ending in the REGON: whole runs only
    ("5270010985", "5732395101", None, (False, "NIP z teczki")),
    ("REGON: 241567740", "5270010985", "142503828", (False, "REGON z teczki")),
    ("Regon. 241567740", "5270010985", None, (None, "brak REGON w teczce")),  # a REGON, and the dossier has only a NIP: cannot tell
    ("69111502120", "5270010985", "142503828", (None, "identyfikator nie jest NIP ani REGON")),  # PESEL-shaped
    ("CHE-106.032.128", "5270010985", "142503828", (None, "identyfikator nie jest NIP ani REGON")),
    ("nie dotyczy", "5270010985", "142503828", (None, "identyfikator nie jest NIP ani REGON"))])
def test_names_company_on_captured_winner_ids(winner_id, nip, regon, named):
    assert bzp.names_company(winner_id, nip, regon) == named
