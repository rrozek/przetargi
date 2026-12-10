import argparse
import datetime as dt
import sys
from pathlib import Path

COMMANDS = ["check", "fetch", "ingest", "report", "reports", "invite", "delete-user", "serve"]
OUT = Path(__file__).resolve().parents[2] / "out"  # out/<run_id>/


def main(argv=None):
    p = argparse.ArgumentParser(prog="przetargi")
    p.add_argument("command", choices=COMMANDS)
    p.add_argument("arg", nargs="?", help="invite: the person's email; delete-user: the user id (the token's sub)")
    p.add_argument("--since", type=dt.date.fromisoformat, help="fetch: oldest day, remembered for later runs (default: the remembered day, else 2021-01-01)")
    p.add_argument("--root", type=Path, help="fetch, ingest: raw store root (default data/raw/bzp)")
    p.add_argument("--rebuild", action="store_true", help="ingest: re-read every page into a new schema, then swap it in")
    p.add_argument("--host", default="127.0.0.1", help="serve: address to listen on")
    p.add_argument("--port", type=int, default=8000, help="serve: port to listen on")
    args = p.parse_args(argv)
    if args.command in ("check", "report"):  # a broken profile fails before any work
        from przetargi import profile

        try:
            prof = profile.load()
        except ValueError as e:
            sys.exit(f"przetargi {args.command}: {e}")
        if args.command == "check":
            print(_summary(prof))
            return
    run = dt.datetime.now(dt.UTC)
    out = OUT / run.strftime("%Y%m%dT%H%M%SZ")  # one run_id for everything this invocation writes
    if args.command in ("invite", "delete-user") and not args.arg:
        sys.exit(f"przetargi {args.command}: missing argument")
    if args.command == "fetch":
        _fetch(args)
    elif args.command == "ingest":
        _ingest(args)
    elif args.command == "report":
        print(_report(out))
    elif args.command == "reports":
        _reports()
    elif args.command == "invite":
        from przetargi import db, store

        print(store.invite(db.connect(), args.arg))  # shown once: only its hash is stored
    elif args.command == "delete-user":
        _delete_user(args.arg)
    else:
        from przetargi import server

        server.serve(args.host, args.port)


def _summary(p):
    """One screen for `check`: what the profile will look for."""
    lines = ["profil OK"]
    for name in ("core", "explore"):
        pool = p["pools"][name]
        lines.append(f"- pula {name} ({pool['share']:.0%} kart): CPV {', '.join(pool['cpv']) or '—'}; "
                     f"słowa: {', '.join(pool['keywords']) or '—'}")
    lim = p["limits"]
    cap = f"{lim['max_contract_pln']:,}".replace(",", " ")
    lines.append(f"- limit {cap} zł netto na kontrakt, {lim['hours_per_month']} h/mies., "
                 f"stawka {lim['rate_pln_h']} zł/h, do {lim['max_cards']} kart")
    lines.append(f"- referencje: {len(p['company']['references'])}; oceny kart: {len(p['feedback']['verdicts'])}")
    return "\n".join(lines)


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


def _report(out):
    from przetargi import db, profile, report

    return report.write(db.connect(), profile.load(), out)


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


def _delete_user(user_id):
    """The account (sessions, tokens and consents cascade) first, so no new token is issued, then every app row with
    the tombstone that refuses a token issued before (review 10 M4)."""
    from przetargi import auth, db, store

    account = auth.delete_user(user_id)
    rows = store.UserStore(db.connect(), user_id).delete()
    print(f"delete-user: account {'deleted' if account else 'not found'}, {rows} app rows deleted")
