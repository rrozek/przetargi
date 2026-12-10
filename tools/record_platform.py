"""Record a replay case for a platform adapter (ADR 0002 § 5): run the adapter on one BZP notice through the real,
polite `Http`, and write tests/fixtures/platforms/<domain>/<case>/ (tender.json, responses.json, bodies,
expected.json). E-mail addresses, phone numbers and cookie values are scrubbed; read every body before committing.

    uv run --env-file .env python tools/record_platform.py '2026/BZP 00574524' deep
"""

import json
import re
import sys
from pathlib import Path

import httpx

from przetargi import db, platforms
from przetargi.platforms import Tender, Unsupported
from przetargi.platforms.http import Http

ROOT = Path(__file__).resolve().parents[1] / "tests" / "fixtures" / "platforms"
EMAIL = re.compile(rb"[\w.+-]+@[\w-]+(\.[\w-]+)+")
PHONE = re.compile(rb"(?<![\w/-])(\+48[ -]?)?\(?\d{2,3}\)?[ -]\d{3}[ -]\d{2,3}[ -]?\d{0,3}(?![\w/-])")
KEEP = ("location", "content-type", "retry-after", "content-disposition")


def scrub(body: bytes) -> bytes:
    return PHONE.sub(b"000 000 000", EMAIL.sub(b"adres@example.invalid", body))


def tender(conn, bzp_number):
    r = conn.execute("SELECT tender_id, bzp_number, platform_url, title, buyer_name, published_at, deadline_utc "
                     "FROM bzp.notice WHERE bzp_number = %s", (bzp_number,)).fetchone()
    if r is None:
        raise SystemExit(f"{bzp_number}: not in the index")
    url = platforms.normalise(r[2])
    if url is None:
        raise SystemExit(f"{bzp_number}: no platform URL in {r[2]!r}")
    return Tender(r[0], r[1], url, " ".join(r[3].split()), r[4], r[5], r[6])


def main(bzp_number, case):
    with db.connect() as conn:
        t = tender(conn, bzp_number)
    adapter = platforms.adapter_for(t.url)
    domain = adapter.DOMAINS[0]
    out = ROOT / domain / case
    out.mkdir(parents=True, exist_ok=True)
    log = []
    real = httpx.HTTPTransport()

    class Recording(httpx.BaseTransport):
        def handle_request(self, request):
            r = real.handle_request(request)
            body = r.read()
            name = None
            if body:
                ext = "json" if "json" in r.headers.get("content-type", "") else "html"
                name = f"{len(log):02d}.{ext}"
                (out / name).write_bytes(scrub(body))
            headers = {k: v for k, v in r.headers.items() if k in KEEP}
            if "set-cookie" in r.headers:
                headers["set-cookie"] = re.sub(r"=[^;]*", "=x", r.headers["set-cookie"], count=1)
            log.append({"url": str(request.url), "status": r.status_code, "headers": headers, "body": name})
            plain = [(k, v) for k, v in r.headers.multi_items()  # body decoded already: never decode it twice
                     if k.lower() not in ("content-encoding", "content-length", "transfer-encoding")]
            return httpx.Response(r.status_code, headers=plain, content=body, request=request)

    http = Http(platforms.DOMAINS, transport=Recording())
    try:
        f = adapter.find(t, http)
        expected = {"page_url": f.page_url, "docs": [{"name": d.name, "url": d.url} for d in f.docs]}
    except Unsupported as e:
        expected = {"unsupported": e.reason}
    (out / "tender.json").write_text(json.dumps(
        {"tender_id": t.tender_id, "bzp_number": t.bzp_number, "url": t.url, "title": t.title,
         "buyer_name": t.buyer_name, "published_at": t.published_at.isoformat(),
         "deadline": t.deadline and t.deadline.isoformat()}, ensure_ascii=False, indent=1))
    (out / "responses.json").write_text(json.dumps(log, ensure_ascii=False, indent=1))
    (out / "expected.json").write_text(json.dumps(expected, ensure_ascii=False, indent=1))
    print(f"{out}: {len(log)} requests, {expected.get('unsupported') or len(expected['docs'])} documents")


if __name__ == "__main__":
    main(*sys.argv[1:3])
