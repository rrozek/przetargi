"""extract.py (ADR 0002 § 2.6): the SDK on a mock transport serving a captured real answer (fixtures/anthropic:
message.json is the response body of one real Haiku call on pages.json). No test touches the network."""

import copy
import json
import traceback
from pathlib import Path

import anthropic
import httpx2
import pytest

from przetargi import extract as x

FIX = Path(__file__).parent / "fixtures" / "anthropic"
PAGES = json.loads((FIX / "pages.json").read_text())
MESSAGE = json.loads((FIX / "message.json").read_text())
FAKE_KEY = "sk-ant-api03-fake-key-for-tests-only"


def answer_of(message):
    return json.loads(next(b["text"] for b in message["content"] if b["type"] == "text"))


def with_answer(answer, **top):
    m = copy.deepcopy(MESSAGE) | top
    next(b for b in m["content"] if b["type"] == "text")["text"] = json.dumps(answer, ensure_ascii=False)
    return m


def client(respond, sent=None):
    def handler(request):
        if sent is not None:
            sent.append(json.loads(request.content))
        return respond(request)
    return anthropic.Anthropic(api_key=FAKE_KEY, max_retries=0,
                               http_client=anthropic.DefaultHttpxClient(transport=httpx2.MockTransport(handler)))


def serving(message, sent=None):
    return client(lambda r: httpx2.Response(200, json=message), sent)


def test_captured_answer_is_valid_and_grounded():
    out = x.extract(PAGES, client=serving(MESSAGE))
    assert (out["status"], out["calls"], out["dropped"], out["truncated_pages"]) == ("ok", 1, 0, 0)
    assert out["fields"]["wadium"][0]["cytat"] == "Zamawiający nie żąda wniesienia wadium w postępowaniu."
    usage = MESSAGE["usage"]
    assert (out["input_tokens"], out["output_tokens"]) == (usage["input_tokens"], usage["output_tokens"])
    assert out["usd"] == pytest.approx(x.cost(x.MODEL, usage["input_tokens"], usage["output_tokens"]))


def test_request_has_no_tools_and_has_schema():  # D6
    sent = []
    x.extract(PAGES, client=serving(MESSAGE, sent))
    [body] = sent
    assert "tools" not in body and "tool_choice" not in body
    assert body["output_config"] == {"format": {"type": "json_schema", "schema": x.WIRE}}
    assert (body["model"], body["max_tokens"], body["system"]) == (x.HAIKU, 8000, x.SYSTEM)
    assert all(f'<strona plik="swz-1401150.pdf" nr="{p["page"]}">' in body["messages"][0]["content"] for p in PAGES)


@pytest.mark.parametrize("break_it", [
    lambda a: a["termin_realizacji"][0].update(strona=0),
    lambda a: a["warunki_udzialu"][0].update(tekst="x" * 301),
    lambda a: a["wadium"][0].update(kwota="1000 zł"),
    lambda a: a.update(gwarancja=[a["wadium"][0]] * 6),
    lambda a: a.pop("przedmiar"),
])
def test_invalid_at_depth_is_not_stored(break_it):  # D6
    answer = answer_of(MESSAGE)
    break_it(answer)
    out = x.extract(PAGES, client=serving(with_answer(answer)))
    assert out["status"] == "invalid" and not any(out["fields"].values())
    assert out["usd"] > 0  # billed all the same


@pytest.mark.parametrize("stop, status", [("refusal", "refusal"), ("max_tokens", "truncated")])
def test_refusal_and_truncation(stop, status):
    out = x.extract(PAGES, client=serving(MESSAGE | {"stop_reason": stop}))
    assert out["status"] == status and not any(out["fields"].values())


def test_ungrounded_item_dropped():  # D4
    good = answer_of(MESSAGE)["wadium"][0]  # page 17
    term = answer_of(MESSAGE)["termin_realizacji"][0]  # page 6
    other_file = good | {"plik": "umowa.pdf"}
    page_not_sent = good | {"strona": 18}
    quote_from_other_page = good | {"strona": 6}
    empty_quote = good | {"cytat": "  "}
    variant = term | {"cytat": "TERMIN wykonania  zamó-\n   wienia:\tod dnia 1 stycznia"}
    answer = {k: [] for k in x.CAPS} | {
        "wadium": [other_file, page_not_sent, quote_from_other_page, empty_quote, good],
        "termin_realizacji": [variant]}
    fields, dropped = x.grounded(answer, PAGES)
    assert dropped == 4
    assert fields["wadium"] == [good] and fields["termin_realizacji"] == [variant]


def test_merge_across_chunks_dedupes_and_caps():
    big = [p | {"text": p["text"] + "\n" + "x" * 200_000} for p in PAGES]  # one page a chunk: 6, 14, 17
    good = answer_of(MESSAGE)["wadium"][0]

    def quotes(page):  # five distinct quotes on one page
        lines = [ln.strip() for ln in page["text"].splitlines() if len(ln.strip()) > 30][:5]
        return [good | {"strona": page["page"], "cytat": ln} for ln in lines]
    on6, on17 = quotes(PAGES[0]), quotes(PAGES[2])
    empty = {k: [] for k in x.CAPS}
    answers = iter([empty | {"gwarancja": on6},
                    empty | {"wadium": [good]},  # page 17's quote cited in the chunk of page 14: dropped
                    empty | {"wadium": [good | {"cytat": good["cytat"].upper()}, good], "gwarancja": on17}])
    out = x.extract(big, client=client(lambda r: httpx2.Response(200, json=with_answer(next(answers)))))
    assert (out["status"], out["calls"], out["dropped"]) == ("ok", 3, 1)
    assert out["fields"]["gwarancja"] == on6  # capped at 5, in chunk order
    assert [i["cytat"] for i in out["fields"]["wadium"]] == [good["cytat"].upper()]  # the same quote once


def test_pack_order_and_cap():
    names = ["inne.pdf", "Przedmiar robót.pdf", "OPZ.docx", "Wzór umowy.pdf", "Załącznik 3 kosztorys.xlsx",
             "SWZ.pdf", "opis przedmiotu zamówienia.pdf", "Specyfikacja.pdf"]
    pages = [{"file": n, "page": 1, "text": "t"} for n in names]
    [chunk], truncated = x.pack(pages)
    assert [p["file"] for p in chunk] == ["SWZ.pdf", "Specyfikacja.pdf", "Wzór umowy.pdf", "OPZ.docx",
                                          "opis przedmiotu zamówienia.pdf", "Przedmiar robót.pdf",
                                          "Załącznik 3 kosztorys.xlsx", "inne.pdf"]
    assert truncated == 0
    # 39 000 estimated tokens a page: two fit in 80 000, a third does not; four chunks, then the rest is truncated
    pages = [{"file": "swz.pdf", "page": n, "text": "a" * 117_000} for n in range(1, 11)]
    chunks, truncated = x.pack(pages)
    assert [[p["page"] for p in c] for c in chunks] == [[1, 2], [3, 4], [5, 6], [7, 8]] and truncated == 2
    assert x.pack([{"file": "swz.pdf", "page": 1, "text": "a" * 241_000}]) == ([], 1)


def test_api_key_not_in_output_or_rows(monkeypatch, capsys):  # D9
    monkeypatch.setenv("ANTHROPIC_API_KEY", FAKE_KEY)
    seen = []

    def handler(request):
        seen.append(request.headers.get("authorization"))
        return httpx2.Response(500, headers={"request-id": "req_test"}, json={
            "type": "error", "error": {"type": "api_error", "message": "Internal server error"}})
    env_client = anthropic.Anthropic(max_retries=0,  # the key from the environment, as in production
                                     http_client=anthropic.DefaultHttpxClient(transport=httpx2.MockTransport(handler)))
    with pytest.raises(x.ApiError) as err:
        x.extract(PAGES, client=env_client)
    assert seen == [f"Bearer {FAKE_KEY}"]  # sent, from the environment
    text = str(err.value) + "".join(traceback.format_exception(err.value))
    assert text.startswith("InternalServerError status=500 request_id=req_test")
    assert FAKE_KEY not in text and "Bearer" not in text
    out, errors = capsys.readouterr()
    assert FAKE_KEY not in out + errors
    assert FAKE_KEY not in json.dumps(x.extract(PAGES, client=serving(MESSAGE)))


def test_cost_arithmetic():
    assert x.cost(x.HAIKU, 1_000_000, 1_000_000) == pytest.approx(0.50 + 2.50)  # over 100k: the long-prompt pair
    assert x.cost(x.HAIKU, 100_000, 8000) == pytest.approx(0.01 + 0.004)
    assert x.cost(x.HAIKU, 100_001, 8000) == pytest.approx(100_001 * 0.50e-6 + 0.02)
    assert x.cost(x.SONNET, 200_000, 8000) == pytest.approx(0.40 + 0.08)
    chunk = [{"file": "swz.pdf", "page": 1, "text": "a" * 30_000}]
    est = len(x.SYSTEM + json.dumps(x.WIRE) + x._content(chunk)) // 3
    assert x.worst_case(x.SONNET, chunk) == pytest.approx(est * 2e-6 + 8000 * 10e-6)


def test_schema_id_is_pinned():  # a changed SCHEMA re-pays every stored extraction: change this value on purpose
    assert x.SCHEMA_ID == "99104751a86988f7"
