"""store.py on the compose Postgres. Each test name says the regression it catches."""

import datetime as dt
import hashlib

import pytest

from przetargi import store

BASIS = dt.datetime(2026, 11, 2, 8, tzinfo=dt.UTC)


def written(s):
    """Everything one user can read back from the store."""
    return (s.profile(), s.feedback(), s.answers([("2026/BZP 1", "sha", BASIS)], "v1"), s.card_sets(), s.report())


def test_two_users_never_see_each_other(conn):
    """H1: a statement not bound to its user (a missing `user_id =`, a key without it) shows A's rows to B, or lets B's
    writes replace A's."""
    a, b = store.UserStore(conn, "user-a"), store.UserStore(conn, "user-b")
    empty = written(b)
    assert empty == (None, [], {}, [], None)
    a.save_profile({"limits": {"max_cards": 10}})
    a.add_feedback({"card_id": "bzp:2026/BZP 1", "verdict": "bad"})
    a.save_assessment("2026/BZP 1", "sha", BASIS, {"fit": 3}, "claude-code", "v1")
    a.save_card_set("2026-11-07", {"cards": ["a"]}, {"x": "y"})
    a.save_report(1, "raport A")
    assert written(b) == empty
    mine = written(a)
    assert mine[0][1] == {"limits": {"max_cards": 10}} and mine[2]["2026/BZP 1"]["answer"] == {"fit": 3}
    b.save_profile({"limits": {"max_cards": 20}})  # same keys as A's rows, other user
    b.save_assessment("2026/BZP 1", "sha", BASIS, {"fit": 9}, "claude-ai", "v1")
    b.save_card_set("2026-11-07", {"cards": ["b"]}, {})
    b.save_report(1, "raport B")
    assert written(a) == mine


def test_invite_stores_only_the_hash_and_the_normalised_email(conn):
    """The auth hook matches sha256(code); a stored plain code would let a database reader sign up. The email is
    stored as revoke_invites_of and account deletion look it up (trimmed, lower-case)."""
    code = store.invite(conn, " Osoba@Example.com ")
    rows = conn.execute("SELECT code_hash, email, used_at FROM app.invite").fetchall()
    assert rows == [(hashlib.sha256(code.encode()).hexdigest(), "osoba@example.com", None)]


def test_revoke_invites_of_an_address_deletes_only_its_unused_codes(conn):
    """A code opens an account under any email, so a misdirected invite must be revocable by the address it was sent
    to, without the code; a used row (the account's record) and other addresses stay."""
    store.invite(conn, "a@example.com"), store.invite(conn, "a@example.com")
    used, other = store.invite(conn, "a@example.com"), store.invite(conn, "b@example.com")
    conn.execute("UPDATE app.invite SET used_at = now() WHERE code_hash = %s", (hashlib.sha256(used.encode()).hexdigest(),))
    assert store.revoke_invites_of(conn, " A@Example.com ") == 2
    left = {h for (h,) in conn.execute("SELECT code_hash FROM app.invite")}
    assert left == {hashlib.sha256(x.encode()).hexdigest() for x in (used, other)}


def test_revoke_invite_deletes_only_that_unused_code(conn):
    """deploy/invite.sh revokes the code whose e-mail was not sent: deleting by email would drop the person's other
    invites, and deleting a used row would erase the record of a sign-up."""
    sent, failed = store.invite(conn, "a@example.com"), store.invite(conn, "a@example.com")
    used = store.invite(conn, "b@example.com")
    conn.execute("UPDATE app.invite SET used_at = now() WHERE code_hash = %s", (hashlib.sha256(used.encode()).hexdigest(),))
    assert store.revoke_invite(conn, failed) and not store.revoke_invite(conn, failed)
    assert not store.revoke_invite(conn, used)
    left = {h for (h,) in conn.execute("SELECT code_hash FROM app.invite")}
    assert left == {hashlib.sha256(c.encode()).hexdigest() for c in (sent, used)}


@pytest.mark.parametrize("user_id", ["", None, 7])
def test_store_refuses_an_empty_or_non_string_user_id(conn, user_id):
    """A token without `sub` mapped to "" or None put every such caller in one shared bucket (H2 fail-closed)."""
    with pytest.raises(ValueError):
        store.UserStore(conn, user_id)
