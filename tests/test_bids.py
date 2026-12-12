import datetime as dt

import pytest

from przetargi import bids

UTC = dt.UTC


@pytest.mark.parametrize("deadline, day", [
    (dt.datetime(2026, 12, 19, 23, 30, tzinfo=UTC), "2026-12-15T23:59:00+01:00"),  # 20 Dec 00:30 in Warsaw
    (dt.datetime(2026, 3, 30, 9, 0, tzinfo=UTC), "2026-03-25T23:59:00+01:00"),  # across the switch to summer time
    (dt.datetime(2026, 6, 19, 22, 30, tzinfo=UTC), "2026-06-15T23:59:00+02:00"),  # 20 Jun 00:30 in Warsaw
])
def test_question_day_counts_polish_days(deadline, day):
    assert bids.question_day(deadline).isoformat() == day


CN = {"bzp_number": "2026/BZP 00000001", "tender_id": "ocds-1", "title": "t", "buyer_name": "b", "buyer_id": "1",
      "main_cpv": "72000000-5", "platform_url": None, "deadline_utc": dt.datetime(2026, 12, 20, 9, tzinfo=UTC),
      "wadium_required": 1, "wadium_text": "3000 zł", "wadium_pln": 3000}
DOSSIER = {"firma": {"nazwa": "F", "nip": "5270010985", "regon": "241567740"}, "podpis": ["zaufany"],
           "wadium": {"pieniadz": False, "gwarancja": True}}
WADIUM = "wadium wymagane, a teczka nie przewiduje ani pieniądza, ani gwarancji"
SIGNATURE = "w teczce brak podpisu przyjmowanego przez art. 63 ust. 2"


@pytest.mark.parametrize("cn, dossier, todo", [
    (CN, DOSSIER, []),
    (CN, DOSSIER | {"wadium": {"pieniadz": False, "gwarancja": False}}, [WADIUM]),
    (CN | {"wadium_required": 0}, DOSSIER | {"wadium": {"pieniadz": False, "gwarancja": False}}, []),
    (CN, DOSSIER | {"podpis": []}, [SIGNATURE]),
    (CN, {k: v for k, v in DOSSIER.items() if k != "wadium"}, ["wadium wymagane, a teczka nie mówi, jak je wniesiesz"]),
    (CN, DOSSIER | {"firma": {"nazwa": "F", "nip": "5270010985"}},
     ["brak REGON w teczce: wynik z BZP podany REGON-em nie wskaże Twojej wygranej"]),
    (CN, None, ["brak teczki: uzupełnij ją (get_dossier), żeby plan sprawdził wadium, podpis i wynik z BZP"]),
])
def test_plan_gaps_from_the_dossier(cn, dossier, todo):
    p = bids.plan(cn, (cn["deadline_utc"], cn["bzp_number"]), [], {}, dossier, [], [])
    assert p["do_zrobienia"] == todo


def test_plan_dates_after_an_update_moved_the_deadline():
    """The ust. 5 date only when the deadline moved later; wadium is due by the moved deadline; the question day is an
    estimate."""
    def plan(days):
        return bids.plan(CN, (CN["deadline_utc"] + dt.timedelta(days=days), "U"), [], {}, DOSSIER, [], [])
    later, same, earlier = plan(7), plan(0), plan(-1)
    assert "pytania_od_pierwotnego_terminu" in later["terminy"]
    assert "pytania_od_pierwotnego_terminu" not in same["terminy"] | earlier["terminy"]
    assert later["wadium"]["wniesc_przed"].value == "2026-12-27T10:00:00+01:00"
    assert later["terminy"]["pytania_do_zamawiajacego"].estimate is True


def test_outcome_says_why_a_regon_winner_is_not_compared():
    result = {"bzp_number": "R", "part_no": 1, "outcome": "award", "winner_name": "w", "winner_id": "REGON: 527 427 667"}
    firma = {"nazwa": "F", "nip": "5270010985"}
    (part,) = bids.plan(CN, None, [], {}, DOSSIER | {"firma": firma}, [], [result])["oferta"]["wynik_bzp"]["czesci"]
    assert (part["to_ty"], part["dlaczego"]) == (None, "brak REGON w teczce")
