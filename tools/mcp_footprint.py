"""Measure the MCP interface's footprint for docs/mcp-audit.md: the `tools/list` the server serves (bytes and tokens)
and the replies of one card day for a synthetic user with profile.example.toml on the dev index.

    uv run --env-file .env python tools/mcp_footprint.py [out.json]

Tokens come from Anthropic's count_tokens endpoint (free; only public tool definitions and BZP-derived replies are
sent; needs ANTHROPIC_API_KEY). The synthetic user is created and deleted again; the script refuses a database that is
not on localhost, so it never writes to a hosted index."""

import asyncio
import datetime as dt
import json
import os
import sys
import time
import tomllib
import urllib.parse
from pathlib import Path

import anthropic
from mcp.server.mcpserver import MCPServer

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "src"), str(ROOT / "tests")]
from przetargi import db, profile as prof, server, service, store  # noqa: E402
from test_server import ANSWER, DOSSIER  # noqa: E402

MODEL = os.environ.get("COUNT_MODEL", "claude-sonnet-5-5")


def tools_list():
    """The tools as server.app() registers them (server.register)."""
    mcp = MCPServer(name="przetargi", instructions=server.INSTRUCTIONS)
    for fn in server.TOOLS:
        async def call(**kw):
            return ""
        server.register(mcp, fn, call)
    return [t.model_dump(mode="json", exclude_none=True, by_alias=True) for t in asyncio.run(mcp.list_tools())]


def main(out):
    client = anthropic.Anthropic()

    def tokens(tools=None, text="x"):
        kw = {"tools": tools} if tools else {}
        return client.messages.count_tokens(model=MODEL, messages=[{"role": "user", "content": text}], **kw).input_tokens

    base = tokens()
    listed = tools_list()
    api = [{"name": t["name"], "description": t.get("description", ""), "input_schema": t["inputSchema"]} for t in listed]
    res = {"model": MODEL, "tools_list_bytes": len(json.dumps({"tools": listed}, ensure_ascii=False)),
           "tools_tokens": tokens(api) - base, "instructions_tokens": tokens(text=server.INSTRUCTIONS) - base,
           "per_tool_alone": {a["name"]: tokens([a]) - base for a in api}}

    dsn = os.environ["PRZETARGI_DSN"]
    if urllib.parse.urlsplit(dsn if "://" in dsn else "x://" + dsn).hostname not in ("localhost", "127.0.0.1", None):
        raise SystemExit("mcp_footprint: PRZETARGI_DSN is not on localhost")
    conn = db.connect()
    now = conn.execute("SELECT max(published_at) FROM bzp.notice").fetchone()[0] + dt.timedelta(minutes=5)
    user = f"footprint-{int(time.time())}"
    st = store.UserStore(conn, user)
    c = service.Call(conn, st, "footprint", now)
    calls = []

    def run(name, **kw):
        t0 = time.perf_counter()
        try:
            text = service.render(getattr(service, name)(c, **kw))
        except service.Refused as e:
            text = f"REFUSED {e}"
        calls.append({"tool": name + (" z_zadaniem" if kw.get("z_zadaniem") else ""),
                      "ms": round((time.perf_counter() - t0) * 1000), "chars": len(text)})
        return text

    try:
        run("get_profile")
        run("update_profile", profile=tomllib.loads(prof.EXAMPLE.read_text()))
        run("recommendations")
        ids = [x["card_id"] for x in st.card_sets(1)[0][1]["cards"]]
        for cid in ids:
            run("tender_details", bzp_number=cid)
        if ids:
            first = st.card_sets(1)[0][1]["cards"][0]
            run("tender_details", bzp_number=ids[0], z_zadaniem=True)
            for cid in ids:
                run("submit_assessment", card_id=cid, answer=ANSWER)
            run("niche_stats", cpv=first["main_cpv"][:4], buyer_id=first["buyer"]["id"])
            run("update_dossier", dossier=DOSSIER)
            run("bid_plan", bzp_number=first["bzp_number"])
        for q in ({"query": "remont", "limit": 50}, {"cpv": "45", "limit": 50}):
            run("search_tenders", **q)
    finally:
        st.delete()
        conn.execute("DELETE FROM app.deleted_user WHERE sub = %s", (user,))
    td = sorted(x["chars"] for x in calls if x["tool"] == "tender_details")
    res |= {"data_as_of": str(now), "cards": len(td), "tender_details_chars_sum": sum(td),
            "tender_details_chars_median": td[len(td) // 2] if td else None,
            "submit_assessment_chars_sum": sum(x["chars"] for x in calls if x["tool"] == "submit_assessment"),
            "recommendations_chars": next((x["chars"] for x in calls if x["tool"] == "recommendations"), None),
            "calls": calls}
    Path(out).write_text(json.dumps(res, ensure_ascii=False, indent=1))
    print(json.dumps({k: v for k, v in res.items() if k != "calls"}, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "mcp_footprint.json")
