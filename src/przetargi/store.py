"""Schema `app`, the per-user data (ADR 0001 § 2.1, H1): the one reader and writer of `app.*`. `UserStore(conn,
user_id)` binds every statement to one user; the user id comes only from the caller's token, never from request input.
Callers (`service.*`) validate before a write (`profile.validate`, `profile.check_feedback`, `cards.SCHEMA`), not here."""

import datetime as dt
import hashlib
import secrets

from psycopg import sql
from psycopg.types.json import Jsonb

from przetargi import profile

USER_LOCK = 0x75736572  # pg_advisory_xact_lock(USER_LOCK, hashtext(user_id)): a write against `delete` (review 10 M4)
PROFILE_VERSIONS = 20  # stored versions of one user's profile; older ones are dropped on save (review 10 H1)
DOSSIER_VERSIONS = 5  # the same for the company dossier (ADR 0003)
MAX_BIDS, MAX_BID_LINES = 200, 100  # tracked tenders of one user, lines of one tracked tender (soft, like MAX_RATED)


class Capped(ValueError):
    """A write past a per-user cap; the message is Polish, for the agent."""


class Deleted(PermissionError):
    """The user was deleted (`przetargi delete-user`): a still-valid token stores nothing (review 10 M4)."""


def deleted(conn, user_id):
    """True for a user `delete-user` erased (app.deleted_user, written only by the owner role)."""
    return conn.execute("SELECT 1 FROM app.deleted_user WHERE sub = %s", (user_id,)).fetchone() is not None


def invite(conn, email):
    """A one-time sign-up code sent to `email`, returned once; only its sha256 is stored. It opens one account under any
    email: the auth hook hashes what the person types, marks the row used and writes the account's email into it."""
    code = secrets.token_urlsafe(16)
    with conn.transaction():  # stored normalised; the hook normalises the sign-up email the same way
        conn.execute("INSERT INTO app.invite(code_hash, email) VALUES (%s, %s)",
                     (hashlib.sha256(code.encode()).hexdigest(), email.strip().lower()))
    return code


def revoke_invite(conn, code):
    """Deletes the unused invite `code` (`deploy/invite.sh`, when its e-mail was not sent): no valid code is left that
    nobody received. Returns whether a row was deleted."""
    with conn.transaction():
        return conn.execute("DELETE FROM app.invite WHERE code_hash = %s AND used_at IS NULL",
                            (hashlib.sha256(code.encode()).hexdigest(),)).rowcount == 1


def revoke_invites_of(conn, email):
    """Deletes the unused codes sent to `email` (a code is a bearer token since 2026-12-13, and the owner never sees
    it): the number deleted. A used row holds the account's email and goes with the account."""
    with conn.transaction():
        return conn.execute("DELETE FROM app.invite WHERE email = %s AND used_at IS NULL", (email.strip().lower(),)).rowcount


class UserStore:
    def __init__(self, conn, user_id):
        if not isinstance(user_id, str) or not user_id:  # H2 fail-closed: no shared "" or None bucket
            raise ValueError("UserStore needs a non-empty user id")
        self.conn, self.user_id = conn, user_id

    def _one(self, sql, args=()):
        return self.conn.execute(sql, (self.user_id, *args)).fetchone()

    def _alive(self):
        """Inside a write's transaction: wait out a running `delete`, then refuse a deleted user. Either the write
        commits before `delete` (which then erases it) or it sees the tombstone."""
        self.conn.execute("SELECT pg_advisory_xact_lock_shared(%s, hashtext(%s))", (USER_LOCK, self.user_id))
        if deleted(self.conn, self.user_id):
            raise Deleted(self.user_id)

    def _write(self, sql, args=()):
        with self.conn.transaction():
            self._alive()
            return self.conn.execute(sql, (self.user_id, *args, dt.datetime.now(dt.UTC)))

    def profile(self):
        """(version, doc) of the latest profile, or None for a new user."""
        return self._one("SELECT version, doc FROM app.profile WHERE user_id = %s ORDER BY version DESC LIMIT 1")

    def _save_version(self, table, doc, keep):
        """A new version of a versioned document (profile, dossier); the newest `keep` stay. Returns its number."""
        t = sql.Identifier(table)
        with self.conn.transaction():
            version = self._write(sql.SQL("INSERT INTO app.{}(user_id, doc, at) VALUES (%s, %s, %s) RETURNING version")
                                  .format(t), (Jsonb(doc),)).fetchone()[0]
            self.conn.execute(sql.SQL("DELETE FROM app.{0} WHERE user_id = %s AND version NOT IN (SELECT version FROM "
                                      "app.{0} WHERE user_id = %s ORDER BY version DESC LIMIT %s)").format(t),
                              (self.user_id, self.user_id, keep))
        return version

    def save_profile(self, doc):
        """A new version; the newest PROFILE_VERSIONS stay. Returns its number."""
        return self._save_version("profile", doc, PROFILE_VERSIONS)

    def dossier(self):
        """(version, doc) of the latest company dossier, or None."""
        return self._one("SELECT version, doc FROM app.dossier WHERE user_id = %s ORDER BY version DESC LIMIT 1")

    def save_dossier(self, doc):
        return self._save_version("dossier", doc, DOSSIER_VERSIONS)

    def delete_dossier(self):
        """Every version; returns how many."""
        with self.conn.transaction():
            return self.conn.execute("DELETE FROM app.dossier WHERE user_id = %s", (self.user_id,)).rowcount

    def bid_lines(self, tender_id=None):
        """[(tender_id, line, at)] of the tracked tenders (of one with `tender_id`), oldest first."""
        return self.conn.execute("SELECT tender_id, line, at FROM app.bid WHERE user_id = %s "
                                 "AND (%s::text IS NULL OR tender_id = %s) ORDER BY id",
                                 (self.user_id, tender_id, tender_id)).fetchall()

    def add_bid_line(self, tender_id, line):
        """Appends `line` (valid against bids.LINE) to a tracked tender. Capped past MAX_BIDS tenders or
        MAX_BID_LINES lines, counted in the write's transaction."""
        with self.conn.transaction():
            self._alive()
            tenders, lines = self.conn.execute(
                "SELECT count(DISTINCT tender_id), count(*) FILTER (WHERE tender_id = %s) FROM app.bid "
                "WHERE user_id = %s", (tender_id, self.user_id)).fetchone()
            if not lines and tenders >= MAX_BIDS:
                raise Capped(f"Śledzisz już {tenders} przetargów, najwięcej {MAX_BIDS}; użyj forget_bid.")
            if lines >= MAX_BID_LINES:
                raise Capped(f"Ten przetarg ma już {lines} wpisów, najwięcej {MAX_BID_LINES}.")
            self.conn.execute("INSERT INTO app.bid(user_id, tender_id, line, at) VALUES (%s, %s, %s, %s)",
                              (self.user_id, tender_id, Jsonb(line), dt.datetime.now(dt.UTC)))

    def forget_bid(self, tender_id):
        """Every line of one tracked tender; returns how many."""
        with self.conn.transaction():
            return self.conn.execute("DELETE FROM app.bid WHERE user_id = %s AND tender_id = %s",
                                     (self.user_id, tender_id)).rowcount

    def feedback(self):
        """Every stored feedback line (one per card: the card's latest), oldest first (the order
        `profile.fold_feedback` folds)."""
        return [line for (line,) in self.conn.execute("SELECT line FROM app.feedback WHERE user_id = %s ORDER BY id",
                                                      (self.user_id,))]

    def add_feedback(self, line):
        """Stores `line` in place of the card's earlier line: `fold_feedback` reads only the latest line per card, so
        the stored lines stay one per rated card (review 10 H1)."""
        with self.conn.transaction():
            self._alive()
            self.conn.execute("DELETE FROM app.feedback WHERE user_id = %s AND line->>'card_id' = %s",
                              (self.user_id, line["card_id"]))
            self.conn.execute("INSERT INTO app.feedback(user_id, line, at) VALUES (%s, %s, %s)",
                              (self.user_id, Jsonb(line), dt.datetime.now(dt.UTC)))

    def answers(self, keys, schema_id):
        """{bzp_number: {answer, client, at}} for the validity keys (bzp_number, company_sha, basis_published_at) that
        have an assessment given against the answer schema `schema_id`: what `cards.make` takes."""
        b, sha, basis = map(list, zip(*keys)) if keys else ([], [], [])
        rows = self.conn.execute(
            "SELECT bzp_number, answer, client, at FROM app.assessment WHERE user_id = %s AND answer_schema = %s AND "
            "(bzp_number, company_sha, basis_published_at) IN "
            "(SELECT * FROM unnest(%s::text[], %s::text[], %s::timestamptz[]))", (self.user_id, schema_id, b, sha, basis))
        return {n: {"answer": a, "client": c, "at": at} for n, a, c, at in rows}

    def assessed(self):
        """The bzp numbers this user has ever assessed (the candidates for `answers`)."""
        return [b for (b,) in self.conn.execute("SELECT DISTINCT bzp_number FROM app.assessment WHERE user_id = %s",
                                                (self.user_id,))]

    def save_assessment(self, bzp_number, company_sha, basis_published_at, answer, client, schema_id):
        """The agent's answer under its validity key; a second answer for the same key replaces the first."""
        self._write("INSERT INTO app.assessment(user_id, bzp_number, company_sha, basis_published_at, answer, client, "
                    "answer_schema, at) VALUES (%s, %s, %s, %s, %s, %s, %s, %s) "
                    "ON CONFLICT (user_id, bzp_number, company_sha, basis_published_at) DO UPDATE SET "
                    "answer = EXCLUDED.answer, client = EXCLUDED.client, answer_schema = EXCLUDED.answer_schema, "
                    "at = EXCLUDED.at", (bzp_number, company_sha, basis_published_at, Jsonb(answer), client, schema_id))

    def card_sets(self, n=2):
        """[(run_id, doc, reasons)] of the latest `n` served sets, newest first."""
        return self.conn.execute("SELECT run_id, doc, reasons FROM app.card_set WHERE user_id = %s "
                                 "ORDER BY run_id DESC LIMIT %s", (self.user_id, n)).fetchall()

    def card_set_locked(self, run_id):
        """Inside the caller's transaction: (doc, reasons) of the set served on `run_id`, row-locked until it ends, so
        two re-judgements of one set never lose each other's card (review 10 L3). The user's advisory lock comes
        first, in the order `delete` takes them."""
        self._alive()
        return self.conn.execute("SELECT doc, reasons FROM app.card_set WHERE user_id = %s AND run_id = %s FOR UPDATE",
                                 (self.user_id, run_id)).fetchone()

    def save_card_set(self, run_id, doc, reasons):
        """The set served on `run_id` (a UTC day): the day's latest serve replaces the earlier one."""
        self._write("INSERT INTO app.card_set(user_id, run_id, doc, reasons, at) VALUES (%s, %s, %s, %s, %s) "
                    "ON CONFLICT (user_id, run_id) DO UPDATE SET doc = EXCLUDED.doc, reasons = EXCLUDED.reasons, "
                    "at = EXCLUDED.at", (run_id, Jsonb(doc), Jsonb(reasons)))

    def report(self):
        """(profile_version, md, at) of the latest niche report, or None."""
        return self._one("SELECT profile_version, md, at FROM app.report WHERE user_id = %s")

    def save_report(self, profile_version, md):
        self._write("INSERT INTO app.report(user_id, profile_version, md, at) VALUES (%s, %s, %s, %s) "
                    "ON CONFLICT (user_id) DO UPDATE SET profile_version = EXCLUDED.profile_version, md = EXCLUDED.md, "
                    "at = EXCLUDED.at", (profile_version, md))

    def recording(self):
        """The person's answer about recording their calls in full: True, False, or None (not asked yet)."""
        row = self._one("SELECT enabled FROM app.recording WHERE user_id = %s")
        return row and row[0]

    def set_recording(self, enabled):
        """Stores the answer; False also clears what was recorded. Under the exclusive user lock: a call being recorded
        (telemetry.record holds the shared one) commits first and is cleared, a later one sees the answer."""
        with self.conn.transaction():
            self.conn.execute("SELECT pg_advisory_xact_lock(%s, hashtext(%s))", (USER_LOCK, self.user_id))
            self._write("INSERT INTO app.recording(user_id, enabled, at) VALUES (%s, %s, %s) "
                        "ON CONFLICT (user_id) DO UPDATE SET enabled = EXCLUDED.enabled, at = EXCLUDED.at", (enabled,))
            if not enabled:
                self.conn.execute("UPDATE app.tool_call SET full_args = NULL, reply = NULL, context = NULL "
                                  "WHERE user_id = %s", (self.user_id,))

    def delete(self):
        """Every row of this user in every table of schema `app` that has a `user_id` (a new table is covered without
        a change here), in one transaction that also writes the tombstone (app.deleted_user): a token issued before
        the delete then stores nothing (review 10 M4). Owner role only. Returns the number of rows deleted."""
        with self.conn.transaction():
            self.conn.execute("SELECT pg_advisory_xact_lock(%s, hashtext(%s))", (USER_LOCK, self.user_id))
            self.conn.execute("INSERT INTO app.deleted_user(sub, at) VALUES (%s, now()) ON CONFLICT DO NOTHING",
                              (self.user_id,))
            tables = [t for (t,) in self.conn.execute(
                "SELECT table_name FROM information_schema.columns WHERE table_schema = 'app' AND column_name = 'user_id' "
                "ORDER BY 1")]
            return sum(self.conn.execute(sql.SQL("DELETE FROM app.{} WHERE user_id = %s").format(sql.Identifier(t)),
                                         (self.user_id,)).rowcount for t in tables)


def effective_profiles(conn):
    """{user_id: (profile version, the profile folded with the user's feedback)} of every user with a profile: what
    `reports` renders and what `docs.matches` selects for."""
    out = {}
    for u in users(conn):
        s = UserStore(conn, u)
        row = s.profile()
        if row is not None:  # None: deleted since `users`
            out[u] = (row[0], profile.fold_feedback(row[1], s.feedback()))
    return out


def users(conn):
    """Every user with a stored profile (`przetargi reports`)."""
    return [u for (u,) in conn.execute("SELECT DISTINCT user_id FROM app.profile ORDER BY 1")]
