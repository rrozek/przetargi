import argparse
import datetime as dt
import sys
from pathlib import Path

COMMANDS = ["check", "fetch", "ingest", "report"]
OUT = Path(__file__).resolve().parents[2] / "out"  # out/<run_id>/


def main(argv=None):
    p = argparse.ArgumentParser(prog="przetargi")
    p.add_argument("command", choices=COMMANDS)
    p.add_argument("--since", type=dt.date.fromisoformat, help="fetch: oldest day, remembered for later runs (default: the remembered day, else 2021-01-01)")
    p.add_argument("--root", type=Path, help="fetch, ingest: raw store root (default data/raw/bzp)")
    p.add_argument("--rebuild", action="store_true", help="ingest: re-read every page into a new schema, then swap it in")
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
    if args.command == "fetch":
        _fetch(args)
    elif args.command == "ingest":
        _ingest(args)
    elif args.command == "report":
        print(_report(out))
    else:
        sys.exit(f"przetargi {args.command}: not implemented yet")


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
