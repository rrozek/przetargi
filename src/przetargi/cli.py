import argparse
import datetime as dt
import sys
from pathlib import Path

COMMANDS = ["fetch", "ingest", "reports", "invite", "invite-mail", "invite-revoke", "delete-user", "serve"]


def main(argv=None):
    p = argparse.ArgumentParser(prog="przetargi")
    p.add_argument("command", choices=COMMANDS)
    p.add_argument("arg", nargs="?", help="invite, invite-mail: the person's email; invite-revoke: the email its unused codes were sent to (else the code on stdin); delete-user: the user id (the token's sub)")
    p.add_argument("--since", type=dt.date.fromisoformat, help="fetch: oldest day, remembered for later runs (default: the remembered day, else 2021-01-01)")
    p.add_argument("--root", type=Path, help="fetch, ingest: raw store root (default data/raw/bzp)")
    p.add_argument("--rebuild", action="store_true", help="ingest: re-read every page into a new schema, then swap it in")
    p.add_argument("--host", default="127.0.0.1", help="serve: address to listen on")
    p.add_argument("--port", type=int, default=8000, help="serve: port to listen on")
    p.add_argument("--text", action="store_true", help="invite-mail: print the subject and the plain text, not the SES content")
    args = p.parse_args(argv)
    if args.command in ("invite", "invite-mail", "delete-user") and not args.arg:
        sys.exit(f"przetargi {args.command}: missing argument")
    if args.command == "fetch":
        _fetch(args)
    elif args.command == "ingest":
        _ingest(args)
    elif args.command == "reports":
        _reports()
    elif args.command == "invite":
        from przetargi import db, store

        print(store.invite(db.connect(), args.arg))  # shown once: only its hash is stored
    elif args.command == "invite-mail":
        _invite_mail(args.arg, args.text)
    elif args.command == "invite-revoke":
        from przetargi import db, store

        if args.arg and "@" not in args.arg:  # a code typed as an argument would sit in the process list and history
            sys.exit("przetargi invite-revoke: give an email address, or the code on stdin")
        if args.arg:  # by the address it was sent to: the owner never sees a code (deploy/invite.sh)
            print(f"invite-revoke: {store.revoke_invites_of(db.connect(), args.arg)} unused code(s) of this address revoked")
        else:
            revoked = store.revoke_invite(db.connect(), _stdin_code())
            print(f"invite-revoke: {'revoked' if revoked else 'no unused invite with this code'}")
    elif args.command == "delete-user":
        _delete_user(args.arg)
    else:
        from przetargi import server

        server.serve(args.host, args.port)


def _fetch(args):
    from przetargi import fetch

    fetch.fetch(args.since, args.root or fetch.ROOT)


def _ingest(args):
    import time

    from przetargi import db, fetch

    t0, conn = time.monotonic(), db.connect()
    stats = db.ingest(conn, args.root or fetch.ROOT, args.rebuild)
    print(f"ingest{' (full rebuild)' if stats['rebuild'] else ''}: {stats['files']} pages read, {stats['skipped']} undecodable pages skipped (non-done days), "
          f"records {stats['rows']}, result_lot refresh: {stats['refresh']}, {time.monotonic() - t0:.0f} s")
    for t, n, parsed, foreign in conn.execute("SELECT notice_type, count(*), sum(parsed), sum(non_pln) FROM notice "
                                              "GROUP BY 1 ORDER BY 1"):
        print(f"  {t}: {n} notices, {parsed} parsed, {foreign} non-PLN amounts")
    for t, n in [(t, conn.execute(f"SELECT count(*) FROM {t}").fetchone()[0]) for t in ("lot", "criterion", "result_lot")]:
        print(f"  {t}: {n}")


def _reports():
    """The niche report of every user with a profile, into app.report, one pass over the index per report.CHUNK
    users (ADR 0001 S5, risk 2)."""
    import time

    from przetargi import db, profile, report, store

    t0, conn = time.monotonic(), db.connect()
    users = {u: store.UserStore(conn, u) for u in store.users(conn)}
    versions, profiles = {}, {}
    for u, s in users.items():
        row = s.profile()
        if row is not None:  # None: deleted since store.users
            versions[u], doc = row
            profiles[u] = profile.fold_feedback(doc, s.feedback())
    saved = 0
    for u, md in report.render(conn, profiles).items():
        try:
            users[u].save_report(versions[u], md)
            saved += 1
        except store.Deleted:  # `delete-user` during the render: only that user loses the report
            pass
    print(f"reports: {saved} of {len(users)} users, {time.monotonic() - t0:.0f} s")


def _stdin_code():
    """The invite code, read from stdin so it never appears in a process list or a log (deploy/invite.sh)."""
    code = sys.stdin.read().strip()
    if not code:
        sys.exit("przetargi: expected the invite code on stdin")
    return code


def _invite_mail(email, text):
    """The invite e-mail for `email` with the code from stdin: the JSON `--content` of `aws sesv2 send-email`, or with
    `--text` the subject and the plain text (deploy/invite.sh --dry-run)."""
    import json
    import os

    from przetargi import config, web

    s, contact = config.settings(), os.environ.get("PRZETARGI_CONTACT")
    if not contact:
        sys.exit("przetargi: missing environment: PRZETARGI_CONTACT (see .env.example)")
    content = web.invite_mail(_stdin_code(), email, s["BASE_URL"], s["MCP_RESOURCE_URL"], contact)
    mail = content["Simple"]
    if text:
        print(f"Subject: {mail['Subject']['Data']}\n\n{mail['Body']['Text']['Data']}", end="")
    else:
        print(json.dumps(content, ensure_ascii=False))


def _delete_user(user_id):
    """The account (sessions, tokens and consents cascade) first, so no new token is issued, then every app row with
    the tombstone that refuses a token issued before (review 10 M4)."""
    from przetargi import auth, db, store

    account = auth.delete_user(user_id)
    rows = store.UserStore(db.connect(), user_id).delete()
    print(f"delete-user: account {'deleted' if account else 'not found'}, {rows} app rows deleted")
