"""The one rule that says a platform's row is the tender (ADR 0002 §9 risk 2, D12), for every adapter that looks a
tender up on a list or checks a direct link. Platforms carry no BZP number, so the keys are the offer deadline and the
title: among the rows whose deadline equals the tender's current one (Europe/Warsaw, to the minute) the best title must
be acceptable (MIN) and unambiguous, either the only one equal to the tender's or ahead of the runner-up by MARGIN.
Anything else is no row, and the adapter answers `not_found`. A later deadline or a title alone is never enough: a
cancelled and re-announced tender has the same title and a new deadline. Adapters only produce rows."""

import difflib
import re
import unicodedata
from datetime import datetime
from typing import NamedTuple
from zoneinfo import ZoneInfo

from przetargi.platforms import Unsupported

WARSAW = ZoneInfo("Europe/Warsaw")  # every platform shows naive Warsaw times
# measured on the recorded rows of every list-based platform: the lowest true match
# 0.86 (a title the buyer reworded), the highest other tender sharing the deadline 0.83 (bread vs meat, one buyer)
MIN = 0.85
MARGIN = 0.1  # the best title's lead over the runner-up with the same deadline (siblings share one)
COVER_WORDS = 4  # a title shorter than this is compared as a whole, never by the share of its words in the other
ABBREVIATION = 3  # a BZP word of at least this many letters written with a '.' stands for a platform word it starts
# a leading case mark ('DZP.UR.261.547.2026', 'ZP/1/2026:', 'Numer postępowania: X:'): a word with a digit and . or /
CASE_MARK = re.compile(r"^(?:(?:numer|nr\.?)\s+post[eę]powania\s*:?\s*)?\S*(?:\d\S*[./]|[./]\S*\d)\S*\s*:?\s+", re.I)


class Row(NamedTuple):
    key: object  # what the adapter needs back: an id, a URL
    title: str  # as the platform shows it
    deadline: str | None  # as the platform shows it: 'YYYY-MM-DD HH:MM', seconds allowed, Warsaw time


class Score(NamedTuple):
    accept: float  # agreement when one title is cut short, abbreviated or drops a clause: max(ratio, word coverage)
    rank: float  # symmetric closeness: max(ratio, Dice); a wider title of a sibling ranks below an equal one
    equal: bool  # the same words in the same order


def minute(d: datetime | None) -> str | None:
    """A UTC deadline as the platforms show it: 'YYYY-MM-DD HH:MM' in Warsaw time."""
    return d.astimezone(WARSAW).strftime("%Y-%m-%d %H:%M") if d else None


def need_deadline(t) -> str:
    """The tender's deadline minute; a tender without one cannot be matched, so no request is made for it."""
    if t.deadline is None:
        raise Unsupported("not_found", f"{t.bzp_number}: no offer deadline to match on")
    return minute(t.deadline)


def words(title: str) -> list[str]:
    """Lower case, no diacritics (ł too), alphanumeric words, a leading case mark dropped. A word written with a
    trailing '.' and at least ABBREVIATION letters keeps the '.': it may be an abbreviation."""
    t = CASE_MARK.sub("", " ".join(title.split()), count=1)
    t = unicodedata.normalize("NFKD", t.lower().replace("ł", "l"))
    t = "".join(c for c in t if not unicodedata.combining(c))
    return [w + "." if dot and len(w) >= ABBREVIATION else w for w, dot in re.findall(r"([a-z0-9]+)(\.?)", t)]


def score(bzp: str, platform: str) -> Score:
    """How well a platform title matches the BZP one; an abbreviation in the BZP title ('oprogram.', 'sys.') counts
    as the platform word it starts ('oprogramowania', 'systemu')."""
    b = [w.rstrip(".") for w in words(platform)]
    a = [next((p for p in b if p.startswith(w[:-1])), w[:-1]) if w.endswith(".") else w for w in words(bzp)]
    if not a or not b:
        return Score(0.0, 0.0, False)
    if a == b:
        return Score(1.0, 1.0, True)
    na, nb = ({int(n) for w in x for n in re.findall(r"\d+", w)} for x in (a, b))
    sibling = bool(na and nb and not na & nb)  # numbered differently: road no. 1234 vs 1235, the year 2026 vs 2027
    ratio = difflib.SequenceMatcher(None, " ".join(a), " ".join(b)).ratio()
    sa, sb = set(a), set(b)
    shared = len(sa & sb)
    cover = max((shared / len(s) for s in (sa, sb) if len(s) >= COVER_WORDS), default=0.0)
    rank = max(ratio, 2 * shared / (len(sa) + len(sb)))
    # A sibling is never accepted but keeps its rank, so it still stands as a runner-up within MARGIN.
    return Score(0.0 if sibling else max(ratio, cover), min(rank, 0.999), False)  # 1.0 is kept for equal titles


def pick(t, rows) -> Row | None:
    """The one row that is tender `t` (a `Tender`), else None: no row with its deadline, a best title below MIN, or a
    runner-up as close (two equal titles, two parts or regions of one title, a sibling within MARGIN). A key seen in
    several rows (an auction with several stages) counts once, with its best title score."""
    want = minute(t.deadline)
    best = {}
    for r in rows:
        if want is not None and (r.deadline or "")[:16] == want:
            s = score(t.title, r.title)
            if r.key not in best or s > best[r.key][0]:
                best[r.key] = (s, r)
    ranked = sorted(best.values(), key=lambda x: x[0].rank, reverse=True)
    if not ranked or ranked[0][0].accept < MIN:
        return None
    top, row = ranked[0]
    if len(ranked) > 1:
        second = ranked[1][0]
        if not (top.equal and not second.equal) and top.rank - second.rank < MARGIN:
            return None
    return row
