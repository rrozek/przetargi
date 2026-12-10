"""Pages the app server serves as they are, apart from the values that only the deployment knows, and the panel page
filled with one user's data."""

import html
import json
import os
import pathlib
import re
import string

HERE = pathlib.Path(__file__).parent
PRIVACY_KEYS = {"controller": "PRZETARGI_CONTROLLER", "contact": "PRZETARGI_CONTACT"}


def privacy_page():
    """`/privacy` (ADR 0001 § 9) with the controller and the contact from the environment: the names never enter the
    public repo. Without them the start stops, like every other setting (`config.py`)."""
    missing = [k for k in PRIVACY_KEYS.values() if not os.environ.get(k)]
    if missing:
        raise SystemExit(f"przetargi: missing environment: {', '.join(missing)} (see .env.example)")
    page = (HERE / "privacy.html").read_text(encoding="utf-8")
    return string.Template(page).substitute({k: html.escape(os.environ[v]) for k, v in PRIVACY_KEYS.items()})


def landing_page(mcp_url):
    """`/`: what the service is and how to connect an agent to `mcp_url` (the deployment's MCP_RESOURCE_URL)."""
    page = (HERE / "landing.html").read_text(encoding="utf-8")
    return string.Template(page).substitute(mcp_url=html.escape(mcp_url))


INVITE_SUBJECT = "Zaproszenie do przetargi"


def invite_mail(code, email, base_url, mcp_url, contact):
    """The invite e-mail (`deploy/invite.sh`) as the `--content` of `aws sesv2 send-email`: the plain text and the HTML
    part from `invite-mail.txt` and `.html`. Only the HTML part is escaped; every placeholder must be filled."""
    values = {"code": code, "email": email, "base_url": base_url.rstrip("/"), "mcp_url": mcp_url, "contact": contact}

    def part(name, esc):
        page = (HERE / f"invite-mail.{name}").read_text(encoding="utf-8")
        return {"Data": string.Template(page).substitute({k: esc(v) for k, v in values.items()}), "Charset": "UTF-8"}

    return {"Simple": {"Subject": {"Data": INVITE_SUBJECT, "Charset": "UTF-8"},
                       "Body": {"Text": part("txt", str), "Html": part("html", html.escape)}}}


def md_to_html(md):
    """The subset of markdown the niche report uses: #-headings, pipe tables, - lists, paragraphs, **bold**, `code`.
    Every text is escaped first."""
    out, lines, i = [], md.splitlines(), 0

    def inline(s):
        return re.sub(r"`([^`]+)`", r"<code>\1</code>", re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", html.escape(s)))

    while i < len(lines):
        ln = lines[i]
        if ln.startswith("#"):
            lvl = min(len(ln) - len(ln.lstrip("#")) + 1, 4)
            out.append(f"<h{lvl}>{inline(ln.lstrip('#').strip())}</h{lvl}>")
        elif ln.startswith("|"):
            rows = []
            while i < len(lines) and lines[i].startswith("|"):
                if not re.fullmatch(r"\|[\s:|-]+\|?", lines[i]):
                    rows.append([c.strip() for c in lines[i].strip().strip("|").split("|")])
                i += 1
            if not rows:  # separator lines only: nothing to show (rows[0] would fail the whole page)
                continue
            head, body = rows[0], rows[1:]
            out.append('<div class="tbl"><table><thead><tr>' + "".join(f"<th>{inline(c)}</th>" for c in head)
                       + "</tr></thead><tbody>" + "".join("<tr>" + "".join(f"<td>{inline(c)}</td>" for c in r)
                                                          + "</tr>" for r in body) + "</tbody></table></div>")
            continue
        elif ln.lstrip().startswith(("- ", "* ")):
            items = []
            while i < len(lines) and lines[i].lstrip().startswith(("- ", "* ")):
                items.append(f"<li>{inline(lines[i].lstrip()[2:])}</li>")
                i += 1
            out.append("<ul>" + "".join(items) + "</ul>")
            continue
        elif ln.strip():
            out.append(f"<p>{inline(ln)}</p>")
        i += 1
    return "\n".join(out)


def panel_page(view, mcp_url):
    """`/panel` for one user: `view` is `service.panel`'s answer, `mcp_url` the address to connect Claude to (as on
    the landing). The data goes into a JSON block that no browser runs
    ("<" escaped, so no text in it can end the block); the report is HTML from `md_to_html`."""
    report = view.pop("report")
    slots = {"/*DATA*/": json.dumps(view, ensure_ascii=False).replace("<", "\\u003c"),
             "<!--REPORT_HTML-->": md_to_html(report["md"]) if report else
             '<p class="muted">Raport nisz powstaje co noc dla osób z zapisanym profilem; jeszcze go nie ma.</p>',
             "<!--MCP_URL-->": html.escape(mcp_url)}
    page = (HERE / "panel.html").read_text(encoding="utf-8")
    # one pass, so text inserted into one slot is never scanned for another slot's marker
    return re.sub("|".join(map(re.escape, slots)), lambda m: slots[m.group(0)], page)


SCRIPTS = {"/panel/panel.js": (HERE / "panel.js").read_bytes(), "/copy.js": (HERE / "copy.js").read_bytes()}
FONTS = {p.name: p.read_bytes() for p in (HERE / "fonts").glob("*.woff2")}  # /fonts/<name>: only these names
