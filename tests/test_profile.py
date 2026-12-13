"""profile.py on the tracked profile.example.toml. Each test name says the regression it catches."""

import tomllib

import pytest

from conftest import example
from przetargi import profile

CN = {"bzp_number": "2026/BZP 00517340", "order_type": "Services", "main_cpv": "72000000-5", "cpvs": "72000000-5",
      "buyer_id": "b1", "title": "Usługa", "description": None, "conditions_text": None}


@pytest.fixture
def prof():
    return example()


def verdict(card, v, reason="", **chips):
    return {"card_id": card, "run_id": "20261107T1800Z", "verdict": v, "reason": reason,
            "at": "2026-11-07T19:00:00+01:00", **chips}


def test_works_and_delivery_excluded_with_reason_not_silently_dropped(prof):
    assert profile.screen(CN | {"order_type": "Works"}, prof) == (None, "rodzaj zamówienia: Works")
    hw = {"order_type": "Delivery", "main_cpv": "30200000-1", "cpvs": "30200000-1 48000000-8",
          "title": "Dostawa laptopów z oprogramowaniem"}  # pool CPV and keyword, but hardware is the main CPV
    assert profile.screen(CN | hw, prof) == (None, "rodzaj zamówienia: Delivery")
    assert profile.screen(CN, prof) == ("core", None)
    assert profile.screen(CN | {"main_cpv": "79000000-4", "cpvs": "79000000-4"}, prof) == (None, "poza profilem")


def test_regulated_phrase_in_conditions_excludes_with_phrase(prof):
    n = CN | {"conditions_text": "Wykonawca dysponuje osobą posiadającą uprawnienia budowlane w specjalności…"}
    assert profile.screen(n, prof) == (None, "uprawnienia: uprawnienia budowlane")
    n = CN | {"conditions_text": "Uprawnienia budowlane w specjalności drogowej."}  # sentence start, capitalised
    assert profile.screen(n, prof) == (None, "uprawnienia: uprawnienia budowlane")


def test_phrase_on_out_of_profile_notice_counts_as_poza_profilem_not_uprawnienia(prof):
    n = CN | {"main_cpv": "79710000-4", "cpvs": "79710000-4", "title": "Ochrona mienia", "conditions_text": "koncesja MSWiA"}
    assert profile.screen(n, prof) == (None, "poza profilem")


def test_negated_phrase_does_not_exclude(prof):
    n = CN | {"conditions_text": "Zamawiający nie stawia warunku w zakresie zezwolenia, licencji, koncesji."}
    assert profile.screen(n, prof) == ("core", None)


def test_delivery_with_pool_cpv_kept(prof):
    n = CN | {"order_type": "Delivery", "main_cpv": "48000000-8", "cpvs": "48000000-8", "title": "Dostawa i wdrożenie ERP"}
    assert profile.screen(n, prof) == ("core", None)


def test_keyword_in_description_only_does_not_enter_pool(prof):
    n = CN | {"main_cpv": "90620000-9", "cpvs": "90620000-9", "title": "Zimowe utrzymanie dróg",
              "description": "zgłoszenia przez aplikację mobilną"}
    assert profile.screen(n, prof) == (None, "poza profilem")


def test_training_main_cpv_ranked_below_unboosted(prof):
    assert profile.boost(CN | {"main_cpv": "80500000-9", "title": "Szkolenie z wdrożenia systemu"}, prof) == -1
    assert profile.boost(CN, prof) == 0


def test_delivery_ranked_below_services_reseller_cards_first(prof):
    assert profile.boost(CN | {"order_type": "Delivery", "title": "Dostawa oprogramowania"}, prof) == -1


def test_keyword_outside_pool_cpvs_goes_to_explore_multiword_stem(prof):
    n = CN | {"main_cpv": "39100000-3", "cpvs": "39100000-3", "title": "Wykonanie mebli na wymiar do szkoły"}
    assert profile.screen(n, prof) == ("explore", None)
    assert profile.matches(n, prof["pools"]["explore"]) == ["kw:mebl na wymiar"]


def test_feedback_last_verdict_per_card_wins(prof):  # I10; hiding is test_cards::bad_verdict_hides_…
    a, b = "bzp:2026/BZP 00517340", "bzp:2026/BZP 00000001"
    p = profile.fold_feedback(prof, [verdict(a, "good"), verdict(b, "bad"), verdict(a, "bad"), verdict(b, "good")])
    assert p["feedback"]["verdicts"] == {a: "bad", b: "good"}


def test_exclude_chip_becomes_rule_with_origin(prof):
    p = profile.fold_feedback(prof, [verdict("bzp:X", "bad", "to szpital", exclude={"buyer_id": ["b1"]})])
    assert profile.screen(CN, p) == (None, "ocena bzp:X: to szpital")


def test_boost_chip_adds_one(prof):
    p = profile.fold_feedback(prof, [verdict("bzp:X", "good", boost={"cpv": ["7200"], "keyword": ["usług"]})])
    assert profile.boost(CN, p) == 2
    assert profile.boost(CN | {"main_cpv": "48000000-8", "title": "x"}, p) == 0


def test_chips_from_superseded_line_dropped(prof):
    p = profile.fold_feedback(prof, [verdict("bzp:X", "bad", "x", exclude={"buyer_id": ["b1"]}, boost={"cpv": ["72"]}),
                                     verdict("bzp:X", "good")])
    assert profile.screen(CN, p) == ("core", None)
    assert profile.boost(CN, p) == 0


@pytest.mark.parametrize("bad", ["x", verdict("bzp:X", "meh"), {"card_id": "bzp:X"},
                                 verdict("bzp:X", "good", boost=["72"]),
                                 verdict("bzp:X", "good", exclude=None),
                                 # review 10 M2, H1: an empty chip matches every notice; chips are bounded
                                 verdict("bzp:X", "bad", exclude={"cpv": [""]}),
                                 verdict("bzp:X", "bad", exclude={"keyword": [" "]}),
                                 verdict("bzp:X", "bad", boost={"keyword": ["k" * 201]}),
                                 verdict("bzp:X", "bad", boost={"cpv": ["72"] * 21})])
def test_malformed_feedback_line_rejected(bad):
    profile.check_feedback(verdict("bzp:Y", "good"))
    with pytest.raises(ValueError):
        profile.check_feedback(bad)


def test_explore_secondary_cpv_and_egib_not_carded(prof):
    """Review 9 item 10: chimney sweeping entered explore via a side CPV 7135; EGiB geodesy slipped the phrase."""
    sweep = {"main_cpv": "90915000-4", "cpvs": "90915000-4 71356000-8", "title": "Czyszczenie przewodów kominowych"}
    assert profile.screen(CN | sweep, prof) == (None, "poza profilem")
    assert profile.screen(CN | sweep | {"main_cpv": "71356000-8"}, prof) == ("explore", None)
    egib = CN | {"main_cpv": "73000000-2", "cpvs": "73000000-2", "title": "Modernizacja EGiB dla obrębu Zalesie"}
    assert profile.screen(egib, prof) == (None, "uprawnienia: geodezja i kartografia")


def test_resale_title_ranked_below_but_kept(prof):
    """Round B: 1/3 of the cards were licence/subscription/vendor-support resale, ranked like implementation work."""
    n = CN | {"title": "Przedłużenie subskrypcji Veeam i wsparcia producenta"}
    assert profile.screen(n, prof) == ("core", None) and profile.boost(n, prof) == -1
    assert profile.penalty_keyword(n, prof) == "subskrypc" and profile.penalty_keyword(CN, prof) is None
    assert profile.penalty_keyword(CN | {"title": "Usługi serwisowe wraz z nadzorem autorskim AMMS"}, prof) == "nadz autorsk"
    assert profile.penalty_keyword(CN | {"title": "Wykonanie serwisu internetowego"}, prof) is None  # a website job


@pytest.mark.parametrize("title", ["Zakup i wdrożenie systemu elektronicznego obiegu dokumentów",
                                   "Zakup usługi wykonania aplikacji mobilnej", "Odnowienie strony internetowej gminy",
                                   "Zapewnienie dostępu do platformy e-learningowej wraz z wdrożeniem"])
def test_own_work_title_with_penalty_word_not_penalised(prof, title):
    """Review fixrounds M1: „zakup”, „odnowieni”, „dostęp do” hit the user's own programming and website jobs."""
    n = CN | {"title": title}
    assert profile.penalty_keyword(n, prof) is None and profile.boost(n, prof) == 0


def test_websites_keyword_hits_plural_title(prof):
    """Round B: „strona internetow” never matched „stron internetowych” (52 titles, 2 hits)."""
    n = CN | {"main_cpv": "79340000-9", "cpvs": "79340000-9", "title": "Modernizacja stron internetowych gminy"}
    assert profile.screen(n, prof) == ("core", None)


def test_core_secondary_cpv_and_geodesy_resource_not_carded(prof):
    """Round B: „zasobu geodezyjnego… BDOT500” entered core through a side CPV 7231 and slipped the geodesy phrase."""
    geo = CN | {"main_cpv": "71300000-1", "cpvs": "71300000-1 72310000-1", "title": "Przetworzenie danych BDOT500"}
    assert profile.screen(geo, prof) == (None, "poza profilem")
    geo |= {"main_cpv": "72310000-1", "description": "Przetworzenie zasobu geodezyjnego i kartograficznego do BDOT500"}
    assert profile.screen(geo, prof) == (None, "uprawnienia: geodezja i kartografia")


def test_services_with_main_cpv_45_excluded_as_construction(prof):
    """Test audit 6: the „CPV 45*” reason was shadowed by Works in every test."""
    n = CN | {"main_cpv": "45000000-7", "cpvs": "45000000-7 72000000-5", "title": "Wdrożenie systemu i roboty"}
    assert profile.screen(n, prof) == (None, "CPV 45*")


def test_core_checked_before_explore(prof):
    """Test audit 13: a CPV 72 notice with the explore keyword „prototyp” landed in explore."""
    assert profile.screen(CN | {"title": "Prototyp aplikacji"}, prof) == ("core", None)


def test_keyword_stem_matches_word_start_not_inside_word(prof):
    """Test audit 13: without the word boundary „hydraul” hit „elektrohydraulicznych”."""
    n = CN | {"main_cpv": "50000000-5", "cpvs": "50000000-5"}
    assert profile.matches(n | {"title": "Naprawa urządzeń elektrohydraulicznych"}, prof["pools"]["explore"]) == []
    assert profile.matches(n | {"title": "Naprawa instalacji hydraulicznej"}, prof["pools"]["explore"]) == ["kw:hydraul"]


def test_feedback_reasons_are_newest_20(prof):
    p = profile.fold_feedback(prof, [verdict(f"bzp:{i}", "good", f"r{i}") for i in range(25)])
    assert p["feedback"]["reasons"] == [f"r{i}" for i in range(5, 25)]


def test_boost_counts_every_card_with_the_chip(prof):
    p = profile.fold_feedback(prof, [verdict("bzp:X", "good", boost={"cpv": ["72"]}),
                                     verdict("bzp:Y", "good", boost={"cpv": ["72"]})])
    assert profile.boost(CN, p) == 2


def test_example_profile_is_valid_and_complete():
    """The example drifts from the code (a key the code reads goes missing) and every newcomer copies a broken file."""
    profile.validate(tomllib.loads(profile.EXAMPLE.read_text()))


@pytest.mark.parametrize("check, number, ok", [
    (profile.nip_ok, "5270010985", True), (profile.nip_ok, "5270010986", False),
    (profile.nip_ok, "1234567080", False),  # remainder 10: no check digit is valid
    (profile.regon_ok, "241567740", True), (profile.regon_ok, "241567741", False),
    (profile.regon_ok, "123450080", True),  # remainder 10 counts as 0
    (profile.regon_ok, "12345678512347", True), (profile.regon_ok, "12345678512348", False)])
def test_nip_and_regon_checksums(check, number, ok):
    assert check(number) is ok


def test_validate_lists_every_problem_at_once():
    """A hand-written profile failed with a KeyError deep in cards, one missing key per run."""
    p = tomllib.loads(profile.EXAMPLE.read_text())
    del p["company"]["executor"]
    p["limits"]["max_cards"] = "40"
    p["pools"]["core"]["cpv"] = "72"
    p["exclude"]["phrases"]["zły"] = "uprawnie(nia"
    p["limits"]["min_days_left"] = True  # bool is an int subclass in Python
    with pytest.raises(ValueError) as e:
        profile.validate(p)
    for part in ("[limits] min_days_left: zły typ", "[company] executor: brak", "[limits] max_cards: zły typ", "[pools.core] cpv: zły typ", "'zły': zły regex"):
        assert part in str(e.value)


def test_validate_bounds_limits_and_rejects_quantified_groups():
    """ADR 0001 S7: one user's profile must not stall the shared process (40 000 cards, a catastrophic regex)."""
    p = tomllib.loads(profile.EXAMPLE.read_text())
    p["limits"]["max_cards"] = 41
    p["pools"]["core"]["share"] = 1.5
    p["exclude"]["phrases"] = {"star": "(a|aa)*b", "plus": "(\\w+\\s?)+x", "count": "(ab){3,}", "long": "a" * 201,
                               "escaped": "\\(a\\)+", "optional": "(a)?b", "verbose": "(?x)(a+) +b",
                               "verbose_comment": "(?x)(a+)#c\n+b", "verbose_scoped": "(?ix:(a+) +b)",
                               "verbose_off": "(?-x:a)b", "escaped_paren": "\\(?x"}
    with pytest.raises(ValueError) as e:
        profile.validate(p)
    for part in ("[limits] max_cards: poza zakresem 1–40", "[pools.core] share: poza zakresem 0–1", "'star': grupa",
                 "'plus': grupa", "'count': grupa", "'long': dłuższa niż 200", "'verbose': tryb (?x)",
                 "'verbose_comment': tryb (?x)", "'verbose_scoped': tryb (?x)"):
        assert part in str(e.value)
    for allowed in ("'escaped'", "'optional'", "'verbose_off'", "'escaped_paren'"):  # literal „)+” and „\\(”, (…)?, (?-x:…)
        assert allowed not in str(e.value)
    p = tomllib.loads(profile.EXAMPLE.read_text())
    p["pools"]["core"]["share"], p["pools"]["explore"]["share"] = 1, 1  # each in range, 80 cards together
    with pytest.raises(ValueError, match=r"suma share: 2, najwyżej 1"):
        profile.validate(p)
    p["pools"]["core"]["share"], p["pools"]["explore"]["share"] = 0.7, 0.3
    profile.validate(p)
    p["exclude"]["phrases"] = {f"p{i}": "x" for i in range(31)}
    with pytest.raises(ValueError, match=r"31 fraz, najwyżej 30"):
        profile.validate(p)


def test_non_table_exclude_is_reported_not_a_traceback():
    """`exclude = "x"` crashed validate with AttributeError instead of naming the section."""
    p = tomllib.loads(profile.EXAMPLE.read_text()) | {"exclude": "x"}
    with pytest.raises(ValueError, match=r"brak sekcji \[exclude\]"):
        profile.validate(p)


def test_starter_profile_is_valid_and_carries_nothing_of_the_example_company():
    """The short onboarding saves profile.starter() with three answers filled in: it must validate as it is, and no
    default may put the example company's words, trades or references into someone else's cards."""
    s = profile.starter()
    profile.validate(s)
    assert s["company"] == {"executor": "", "competences": "", "interests": "", "references": []}
    assert all(not s["pools"][p][k] for p in profile.POOLS for k in ("cpv", "keywords"))
    assert not any(s["rank"].values()) and s["pools"]["explore"]["share"] == 0
    assert s["domyslne"] == list(profile.QUESTION_IDS)


@pytest.mark.parametrize("bad", [["nieznane"], ["min_dni", "min_dni"], "min_dni", [1]])
def test_domyslne_refuses_unknown_or_repeated_question_ids(prof, bad):
    """An id the server does not know would never be asked or cleared; a repeated one survives its answer."""
    with pytest.raises(ValueError, match="domyslne"):
        profile.validate(prof | {"domyslne": bad})


def test_question_due_after_ratings_in_order_references_after_a_good_one():
    """Before any rating only the licence question (the starter's licence phrases can empty a whole trade's set); then
    the most useful open one first; references only once
    something was rated good; a card rated twice counts once; a question the profile no longer lists is never asked."""
    s, ask = profile.starter(), lambda p, rows: (profile.next_question(p, rows) or {}).get("id")
    drop = lambda *ids: s | {"domyslne": [x for x in s["domyslne"] if x not in ids]}
    bad = [verdict("bzp:1", "bad"), verdict("bzp:1", "bad")]
    assert ask(s, []) == "uprawnienia" and ask(drop("uprawnienia"), []) is None  # licences at once, the rest after ratings
    assert ask(drop("uprawnienia"), bad) == "min_dni"
    assert ask(drop("uprawnienia", "min_dni"), bad) is None  # one card rated, none good
    two = [verdict("bzp:1", "bad"), verdict("bzp:2", "good")]
    assert ask(drop("uprawnienia", "min_dni"), two) == "zainteresowania"
    assert ask(drop("uprawnienia", "min_dni", "zainteresowania"), two) == "referencje"
    assert ask(s | {"domyslne": []}, two) is None and ask(profile.starter() | {"domyslne": ["liczba_kart"]}, two) is None
    assert ask({k: v for k, v in s.items() if k != "domyslne"}, two) is None  # a profile from before this change
