"""Build the phone review page (published as a private Claude artifact) from one run's cards.json + report.md.

Usage: python3 tools/review_page.py out/<run_id>   → writes out/<run_id>/review.html
Verdicts are stored by the page in the artifact's db collection "feedback"; tools/pull_feedback.md says how they reach
data/feedback.jsonl. Not part of the package (src/ rules R1–R6 do not apply): it only reads local files.
"""
import html, json, pathlib, re, sys

run = pathlib.Path(sys.argv[1])
cards = json.loads((run / "cards.json").read_text())
report = (run / "report.md").read_text() if (run / "report.md").exists() else ""


def md_to_html(md: str) -> str:
    """Tiny markdown subset used by report.md: #-headings, pipe tables, - lists, paragraphs, **bold**, `code`."""
    out, lines, i = [], md.splitlines(), 0
    inline = lambda s: re.sub(r"`([^`]+)`", r"<code>\1</code>", re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", html.escape(s)))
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
            head, body = rows[0], rows[1:]
            out.append('<div class="tbl"><table><thead><tr>' + "".join(f"<th>{inline(c)}</th>" for c in head) + "</tr></thead><tbody>"
                       + "".join("<tr>" + "".join(f"<td>{inline(c)}</td>" for c in r) + "</tr>" for r in body) + "</tbody></table></div>")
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


# JSON inside <script>: escape "<" so no "</script>" or "<!--" in tender text can end the script block.
data = json.dumps(cards, ensure_ascii=False).replace("<", "\\u003c")
slots = {"/*CARDS_JSON*/null": data, "<!--REPORT_HTML-->": md_to_html(report), "{{RUN_ID}}": html.escape(cards["run_id"])}
template = (pathlib.Path(__file__).parent / "review_template.html").read_text()
# One pass, so text inserted into one slot is never scanned for another slot's marker.
page = re.sub("|".join(map(re.escape, slots)), lambda m: slots[m.group(0)], template)
(run / "review.html").write_text(page)
print(run / "review.html")
