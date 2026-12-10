"""Schema `app`, the per-user data (ADR 0001 § 2.1, H1): the one reader and writer of `app.*`. `UserStore(conn,
user_id)` binds every statement to one user; the user id comes only from the caller's token, never from request input.
Validation happens before a write (`profile.validate`, `profile.check_feedback`, `cards.SCHEMA`), not here."""

import datetime as dt
import hashlib
import secrets

from psycopg.types.json import Jsonb


def invite(conn, email):
    """A one-time sign-up code bound to `email`, returned once; only its sha256 is stored (the auth hook hashes what the
    person types and marks the row used)."""
    code = secrets.token_urlsafe(16)
    with conn.transaction():  # stored normalised; the hook normalises the sign-up email the same way
        conn.execute("INSERT INTO app.invite(code_hash, email) VALUES (%s, %s)",
                     (hashlib.sha256(code.encode()).hexdigest(), email.strip().lower()))
    return code


class UserStore:
    def __init__(self, conn, user_id):
        if not isinstance(user_id, str) or not user_id:  # H2 fail-closed: no shared "" or None bucket
            raise ValueError("UserStore needs a non-empty user id")
        self.conn, self.user_id = conn, user_id

    def _one(self, sql, args=()):
        return self.conn.execute(sql, (self.user_id, *args)).fetchone()

    def _write(self, sql, args=()):
        with self.conn.transaction():
            return self.conn.execute(sql, (self.user_id, *args, dt.datetime.now(dt.UTC)))

    def profile(self):
        """(version, doc) of the latest profile, or None for a new user."""
        return self._one("SELECT version, doc FROM app.profile WHERE user_id = %s ORDER BY version DESC LIMIT 1")

    def save_profile(self, doc):
        """A new version (older ones stay); returns its number."""
        return self._write("INSERT INTO app.profile(user_id, doc, at) VALUES (%s, %s, %s) RETURNING version",
                           (Jsonb(doc),)).fetchone()[0]

    def feedback(self):
        """Every feedback line, oldest first (the order `profile.fold_feedback` folds)."""
        return [line for (line,) in self.conn.execute("SELECT line FROM app.feedback WHERE user_id = %s ORDER BY id",
                                                      (self.user_id,))]

    def add_feedback(self, line):
        self._write("INSERT INTO app.feedback(user_id, line, at) VALUES (%s, %s, %s)", (Jsonb(line),))

    def answers(self, keys):
        """{bzp_number: {answer, client, at}} for the validity keys (bzp_number, company_sha, basis_published_at) that
        have an assessment: what `cards.make` takes."""
        b, sha, basis = map(list, zip(*keys)) if keys else ([], [], [])
        rows = self.conn.execute(
            "SELECT bzp_number, answer, client, at FROM app.assessment WHERE user_id = %s AND "
            "(bzp_number, company_sha, basis_published_at) IN "
            "(SELECT * FROM unnest(%s::text[], %s::text[], %s::timestamptz[]))", (self.user_id, b, sha, basis))
        return {n: {"answer": a, "client": c, "at": at} for n, a, c, at in rows}

    def save_assessment(self, bzp_number, company_sha, basis_published_at, answer, client):
        """The agent's answer under its validity key; a second answer for the same key replaces the first."""
        self._write("INSERT INTO app.assessment(user_id, bzp_number, company_sha, basis_published_at, answer, client, at) "
                    "VALUES (%s, %s, %s, %s, %s, %s, %s) ON CONFLICT (user_id, bzp_number, company_sha, basis_published_at) "
                    "DO UPDATE SET answer = EXCLUDED.answer, client = EXCLUDED.client, at = EXCLUDED.at",
                    (bzp_number, company_sha, basis_published_at, Jsonb(answer), client))

    def card_sets(self, n=2):
        """[(run_id, doc, reasons)] of the latest `n` served sets, newest first."""
        return self.conn.execute("SELECT run_id, doc, reasons FROM app.card_set WHERE user_id = %s "
                                 "ORDER BY run_id DESC LIMIT %s", (self.user_id, n)).fetchall()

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
