// profile.ts on the tracked profile.example.toml. Each test name says the regression it catches.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import _ from "lodash";
import { z } from "zod";
import { WEB } from "../src/paths.ts";
import * as profile from "../src/profile.ts";
import { example } from "./helpers/profile.ts";

const CN = {
  bzp_number: "2026/BZP 00517340", order_type: "Services", main_cpv: "72000000-5", cpvs: "72000000-5",
  buyer_id: "b1", title: "Usługa", description: null, conditions_text: null,
};
const prof = example();

function verdict(card: string, v: string | undefined, reason = "", chips: Record<string, unknown> = {}) {
  return { card_id: card, run_id: "20261107T1800Z", ...(v === undefined ? {} : { verdict: v }), reason,
    at: "2026-11-07T19:00:00+01:00", ...chips };
}
const fold = (rows: unknown[], p: profile.Profile = prof) => profile.foldFeedback(p, rows.map(profile.checkFeedback));
const raw = () => profile.example() as any;
const invalid = (p: unknown) => {
  try {
    profile.validate(p);
  } catch (e) {
    assert.ok(e instanceof profile.Invalid);
    return e.message;
  }
  assert.fail("validate accepted it");
};

test("works and delivery excluded with reason, not silently dropped", () => {
  assert.deepEqual(profile.screen({ ...CN, order_type: "Works" }, prof), [null, "rodzaj zamówienia: Works"]);
  const hw = { order_type: "Delivery", main_cpv: "30200000-1", cpvs: "30200000-1 48000000-8",
    title: "Dostawa laptopów z oprogramowaniem" }; // pool CPV and keyword, but hardware is the main CPV
  assert.deepEqual(profile.screen({ ...CN, ...hw }, prof), [null, "rodzaj zamówienia: Delivery"]);
  assert.deepEqual(profile.screen(CN, prof), ["core", null]);
  assert.deepEqual(profile.screen({ ...CN, main_cpv: "79000000-4", cpvs: "79000000-4" }, prof), [null, "poza profilem"]);
});

test("regulated phrase in conditions excludes with the phrase, also inflected with Polish letters", () => {
  const want = [null, "uprawnienia: uprawnienia budowlane"];
  const n = { ...CN, conditions_text: "Wykonawca dysponuje osobą posiadającą uprawnienia budowlane w specjalności…" };
  assert.deepEqual(profile.screen(n, prof), want);
  assert.deepEqual(profile.screen({ ...CN, conditions_text: "Uprawnienia budowlane w specjalności drogowej." }, prof), want);
  // Python's \w is Unicode: `uprawnie\w*` must reach past „ń” (JS's ASCII \w stops there)
  assert.deepEqual(profile.screen({ ...CN, conditions_text: "posiadanie uprawnień budowlanych" }, prof), want);
});

test("a stored phrase runs in linear time: a polynomial pattern on a long description never holds the process (B1)", () => {
  const p = { ...prof, exclude: { ...prof.exclude, phrases: { wolna: "\\w*\\w*\\w*\\w*!", grupa: "(a|aa)*b" } } };
  const t0 = performance.now();
  for (const description of ["a".repeat(3000), "ą".repeat(3000), ("słowo ".repeat(500) + "a".repeat(500))])
    assert.deepEqual(profile.screen({ ...CN, description }, p), ["core", null]);
  assert.ok(performance.now() - t0 < 1000, `${performance.now() - t0} ms`); // a backtracking engine takes minutes
});

test("phrase word boundaries are Unicode, as in Python: \\b next to a Polish letter (RE2's own \\b is ASCII)", () => {
  const hit = (rx: string, text: string) => profile.phraseRegex(rx).matcher(text).find();
  assert.ok(hit("\\bSEP\\b", "uprawnienia SEP do 1 kV") && !hit("\\bSEP\\b", "SEPą") && !hit("\\bSEP\\b", "ŁSEP"));
  assert.ok(hit("\\bradcą\\b", "z radcą prawnym") && !hit("radcą\\b", "radcąż"));
  assert.ok(hit("\\b(SEP|UDT)\\b", "a UDT.") && !hit("\\b(SEP|UDT)\\b", "aUDT.")); // moved into the group
  assert.ok(hit("SEP\\b uprawn", "SEP uprawnienia") && hit("(SEP\\b) x", "SEP x")); // a boundary before a space
  assert.ok(hit("\\Bść", "cześć") && !hit("\\Bść", "x ść"));
  assert.ok(hit("uprawnie\\w* budowlan", "UPRAWNIEŃ BUDOWLANYCH") && hit("a{,2}b", "aab") && hit("\\u0105", "Ą"));
  assert.ok(hit("\\s", "\u00a0") && hit("\\d", "\u0663")); // Python's \s and \d are Unicode too
});

test("a phrase RE2 cannot run (lookahead, backreference, atomic group) is refused when the profile is saved", () => {
  const p = raw();
  p.exclude.phrases = { ahead: "SEP(?=\\s)", back: "(a)\\1", atomic: "(?>a)b" };
  const msg = invalid(p);
  for (const label of ["'ahead': zły regex", "'back': zły regex", "'atomic': zły regex"]) assert.ok(msg.includes(label), msg);
});

test("a stored phrase RE2 refuses (saved before RE2) is skipped and logged, never fails screening (review M-b)", (t) => {
  const errors = t.mock.method(console, "error", () => {});
  const p = { ...prof, exclude: { ...prof.exclude, phrases: { stara: "SEP(?=\\s)", dobra: "koncesj" } } };
  assert.deepEqual(profile.screen({ ...CN, conditions_text: "SEP do 1 kV" }, p), ["core", null]);
  assert.deepEqual(profile.screen({ ...CN, conditions_text: "koncesja" }, p), [null, "uprawnienia: dobra"]);
  assert.deepEqual(profile.screen({ ...CN, conditions_text: "SEP do 1 kV, znowu" }, p), ["core", null]);
  assert.equal(errors.mock.callCount(), 1); // once per process, without the phrase or its label
  const line = String(errors.mock.calls[0].arguments[0]);
  assert.ok(line.startsWith("exclude phrase compile") && !line.includes("SEP") && !line.includes("stara"), line);
  assert.equal(profile.phraseError("SEP(?=\\s)") !== null && profile.phraseError("SEP"), null);
});

test("\\W and \\S inside a class are refused with the fix; \\D and \\d inside one are Unicode (review m3)", () => {
  const p = raw();
  p.exclude.phrases = { w: "a[\\W]b", s: "a[^\\S]b" };
  const msg = invalid(p);
  assert.ok(msg.includes("'w': zły regex (\\W wewnątrz […] niedozwolone: zapisz je poza nawiasem"), msg);
  assert.ok(msg.includes("'s': zły regex (\\S wewnątrz […]"), msg);
  const hit = (rx: string, text: string) => profile.phraseRegex(rx).matcher(text).find();
  assert.ok(hit("a[\\D]b", "aąb") && !hit("a[\\D]b", "a\u0663b") && hit("a[\\d]b", "a\u0663b"));
  assert.ok(hit("a(?:x|\\W)b", "a b") && !hit("a(?:x|\\W)b", "aąb")); // the spelling the message suggests
});

test("$ matches at the end and before a final newline, as in Python (review m3)", () => {
  const hit = (rx: string, text: string) => profile.phraseRegex(rx).matcher(text).find();
  assert.ok(hit("SEP$", "uprawnienia SEP") && hit("SEP$", "uprawnienia SEP\n") && !hit("SEP$", "SEP\nx") && !hit("SEP$", "SEP\n\n"));
  assert.ok(hit("(SEP$|UDT)", "a SEP\n") && hit("x|SEP$", "SEP\n"));
  assert.ok(hit("(?m)SEP$", "SEP\nx") && hit("(?m)SEP$", "SEP")); // m: before every newline, as in Python
  assert.throws(() => profile.phraseRegex("SEP$x"), /\$ tylko na końcu frazy lub alternatywy/);
});

test("phrase on an out-of-profile notice counts as poza profilem, not uprawnienia", () => {
  const n = { ...CN, main_cpv: "79710000-4", cpvs: "79710000-4", title: "Ochrona mienia", conditions_text: "koncesja MSWiA" };
  assert.deepEqual(profile.screen(n, prof), [null, "poza profilem"]);
});

test("negated phrase does not exclude", () => {
  const n = { ...CN, conditions_text: "Zamawiający nie stawia warunku w zakresie zezwolenia, licencji, koncesji." };
  assert.deepEqual(profile.screen(n, prof), ["core", null]);
});

test("delivery with a pool main CPV kept", () => {
  const n = { ...CN, order_type: "Delivery", main_cpv: "48000000-8", cpvs: "48000000-8", title: "Dostawa i wdrożenie ERP" };
  assert.deepEqual(profile.screen(n, prof), ["core", null]);
});

test("keyword in the description only does not enter a pool", () => {
  const n = { ...CN, main_cpv: "90620000-9", cpvs: "90620000-9", title: "Zimowe utrzymanie dróg",
    description: "zgłoszenia przez aplikację mobilną" };
  assert.deepEqual(profile.screen(n, prof), [null, "poza profilem"]);
});

test("training main CPV ranked below unboosted", () => {
  assert.equal(profile.boost({ ...CN, main_cpv: "80500000-9", title: "Szkolenie z wdrożenia systemu" }, prof), -1);
  assert.equal(profile.boost(CN, prof), 0);
});

test("delivery ranked below services, reseller cards last", () => {
  assert.equal(profile.boost({ ...CN, order_type: "Delivery", title: "Dostawa oprogramowania" }, prof), -1);
});

test("keyword outside the pool CPVs goes to explore, multi-word stem", () => {
  const n = { ...CN, main_cpv: "39100000-3", cpvs: "39100000-3", title: "Wykonanie mebli na wymiar do szkoły" };
  assert.deepEqual(profile.screen(n, prof), ["explore", null]);
  assert.deepEqual(profile.matches(n, prof.pools.explore), ["kw:mebl na wymiar"]);
});

test("feedback: the last verdict per card wins (I10)", () => {
  const [a, b] = ["bzp:2026/BZP 00517340", "bzp:2026/BZP 00000001"];
  const p = fold([verdict(a, "good"), verdict(b, "bad"), verdict(a, "bad"), verdict(b, "good")]);
  assert.deepEqual(p.feedback.verdicts, { [a]: "bad", [b]: "good" });
});

test("an exclude chip becomes a rule with its origin", () => {
  const p = fold([verdict("bzp:X", "bad", "to szpital", { exclude: { buyer_id: ["b1"] } })]);
  assert.deepEqual(profile.screen(CN, p), [null, "ocena bzp:X: to szpital"]);
});

test("a boost chip adds one", () => {
  const p = fold([verdict("bzp:X", "good", "", { boost: { cpv: ["7200"], keyword: ["usług"] } })]);
  assert.equal(profile.boost(CN, p), 2);
  assert.equal(profile.boost({ ...CN, main_cpv: "48000000-8", title: "x" }, p), 0);
});

test("chips from a superseded line are dropped", () => {
  const p = fold([verdict("bzp:X", "bad", "x", { exclude: { buyer_id: ["b1"] }, boost: { cpv: ["72"] } }),
    verdict("bzp:X", "good")]);
  assert.deepEqual(profile.screen(CN, p), ["core", null]);
  assert.equal(profile.boost(CN, p), 0);
});

const MALFORMED: [string, unknown][] = [
  ["not an object", "x"],
  ["verdict off the enum", verdict("bzp:X", "meh")],
  ["only a card id", { card_id: "bzp:X" }],
  ["boost not an object", verdict("bzp:X", "good", "", { boost: ["72"] })],
  ["exclude null", verdict("bzp:X", "good", "", { exclude: null })],
  ["unknown chip kind", verdict("bzp:X", "good", "", { exclude: { title: ["x"] } })],
  // review 10 M2, H1: an empty chip matches every notice; chips are bounded
  ["empty chip", verdict("bzp:X", "bad", "", { exclude: { cpv: [""] } })],
  ["blank chip", verdict("bzp:X", "bad", "", { exclude: { keyword: [" "] } })],
  ["chip too long", verdict("bzp:X", "bad", "", { boost: { keyword: ["k".repeat(201)] } })],
  ["21 chips", verdict("bzp:X", "bad", "", { boost: { cpv: Array(21).fill("72") } })],
  // ADR 0004 § 3.6: a line rates something, and a line without a verdict carries no chips (I15)
  ["neither verdict nor can_bid", verdict("bzp:X", undefined)],
  ["can_bid off the enum", { ...verdict("bzp:X", undefined), can_bid: "moze" }],
  ["chips without a verdict", { ...verdict("bzp:X", undefined, "", { exclude: { cpv: ["72"] } }), can_bid: "nie" }],
];
for (const [name, bad] of MALFORMED) {
  test(`malformed feedback line rejected: ${name}`, () => {
    profile.checkFeedback(verdict("bzp:Y", "good"));
    profile.checkFeedback({ ...verdict("bzp:Y", undefined), can_bid: "nie_wiem" });
    assert.throws(() => profile.checkFeedback(bad), profile.Invalid);
  });
}

test("I15: a line without a verdict never changes a rule, a boost, the hidden set or the next question", () => {
  const judged = [verdict("bzp:1", "bad", "nie moje", { exclude: { buyer_id: ["b1"] } }),
    verdict("bzp:2", "good", "", { boost: { cpv: ["72"] } })];
  const canBid = (card: string, v: string) => ({ ...verdict(card, undefined, "brak referencji"), can_bid: v });
  const before = fold(judged);
  const after = fold([...judged, canBid("bzp:1", "tak"), canBid("bzp:2", "nie"), canBid("bzp:3", "nie_wiem")]);
  assert.deepEqual([after.rules, after.boost, after.feedback.verdicts, after.feedback.reasons],
    [before.rules, before.boost, before.feedback.verdicts, before.feedback.reasons]);
  assert.deepEqual(after.feedback.can_bid, { "bzp:1": "tak", "bzp:2": "nie", "bzp:3": "nie_wiem" });
  const s = profile.starter();
  const rows = [...judged, canBid("bzp:3", "tak"), canBid("bzp:4", "tak"), canBid("bzp:5", "tak")];
  assert.equal(profile.nextQuestion(s, rows.map(profile.checkFeedback))?.id,
    profile.nextQuestion(s, judged.map(profile.checkFeedback))?.id);
});

test("a new line for a card keeps the other rating of its previous line, a can_bid line also its verdict's chips", () => {
  const prev = profile.checkFeedback({ ...verdict("bzp:1", "bad", "x", { exclude: { buyer_id: ["b1"] } }), can_bid: "nie" });
  const bid = profile.checkFeedback({ ...verdict("bzp:1", undefined, "mam referencje"), can_bid: "tak" });
  assert.deepEqual(profile.mergeFeedback(prev, bid),
    { ...bid, verdict: "bad", exclude: { buyer_id: ["b1"] } });
  const good = profile.checkFeedback(verdict("bzp:1", "good"));
  assert.deepEqual(profile.mergeFeedback(prev, good), { ...good, can_bid: "nie" }); // chips: the new verdict's own
  assert.deepEqual(profile.mergeFeedback(undefined, bid), bid);
});

test("explore secondary CPV and EGiB not carded (review 9 item 10)", () => {
  const sweep = { main_cpv: "90915000-4", cpvs: "90915000-4 71356000-8", title: "Czyszczenie przewodów kominowych" };
  assert.deepEqual(profile.screen({ ...CN, ...sweep }, prof), [null, "poza profilem"]);
  assert.deepEqual(profile.screen({ ...CN, ...sweep, main_cpv: "71356000-8" }, prof), ["explore", null]);
  const egib = { ...CN, main_cpv: "73000000-2", cpvs: "73000000-2", title: "Modernizacja EGiB dla obrębu Zalesie" };
  assert.deepEqual(profile.screen(egib, prof), [null, "uprawnienia: geodezja i kartografia"]);
});

test("resale title ranked below but kept (round B)", () => {
  const n = { ...CN, title: "Przedłużenie subskrypcji Veeam i wsparcia producenta" };
  assert.deepEqual(profile.screen(n, prof), ["core", null]);
  assert.equal(profile.boost(n, prof), -1);
  assert.equal(profile.penaltyKeyword(n, prof), "subskrypc");
  assert.equal(profile.penaltyKeyword(CN, prof), null);
  assert.equal(profile.penaltyKeyword({ ...CN, title: "Usługi serwisowe wraz z nadzorem autorskim AMMS" }, prof), "nadz autorsk");
  assert.equal(profile.penaltyKeyword({ ...CN, title: "Wykonanie serwisu internetowego" }, prof), null); // a website job
});

for (const title of ["Zakup i wdrożenie systemu elektronicznego obiegu dokumentów", "Zakup usługi wykonania aplikacji mobilnej",
  "Odnowienie strony internetowej gminy", "Zapewnienie dostępu do platformy e-learningowej wraz z wdrożeniem"]) {
  test(`own-work title with a penalty word not penalised: ${title}`, () => {
    const n = { ...CN, title };
    assert.equal(profile.penaltyKeyword(n, prof), null);
    assert.equal(profile.boost(n, prof), 0);
  });
}

test("websites keyword hits a plural title (round B)", () => {
  const n = { ...CN, main_cpv: "79340000-9", cpvs: "79340000-9", title: "Modernizacja stron internetowych gminy" };
  assert.deepEqual(profile.screen(n, prof), ["core", null]);
});

test("core secondary CPV and geodesy resource not carded (round B)", () => {
  const geo = { ...CN, main_cpv: "71300000-1", cpvs: "71300000-1 72310000-1", title: "Przetworzenie danych BDOT500" };
  assert.deepEqual(profile.screen(geo, prof), [null, "poza profilem"]);
  const geo2 = { ...geo, main_cpv: "72310000-1", description: "Przetworzenie zasobu geodezyjnego i kartograficznego do BDOT500" };
  assert.deepEqual(profile.screen(geo2, prof), [null, "uprawnienia: geodezja i kartografia"]);
});

test("services with main CPV 45 excluded as construction (test audit 6)", () => {
  const n = { ...CN, main_cpv: "45000000-7", cpvs: "45000000-7 72000000-5", title: "Wdrożenie systemu i roboty" };
  assert.deepEqual(profile.screen(n, prof), [null, "CPV 45*"]);
});

test("core checked before explore (test audit 13)", () => {
  assert.deepEqual(profile.screen({ ...CN, title: "Prototyp aplikacji" }, prof), ["core", null]);
});

test("keyword stem matches a word start, not inside a word (test audit 13)", () => {
  const n = { ...CN, main_cpv: "50000000-5", cpvs: "50000000-5" };
  assert.deepEqual(profile.matches({ ...n, title: "Naprawa urządzeń elektrohydraulicznych" }, prof.pools.explore), []);
  assert.deepEqual(profile.matches({ ...n, title: "Naprawa instalacji hydraulicznej" }, prof.pools.explore), ["kw:hydraul"]);
  // a stem after a Polish letter is inside a word too (JS's ASCII \b would see a boundary after „ó”)
  assert.deepEqual(profile.matches({ ...n, title: "Naprawa układów półautomatyki" }, prof.pools.explore), []);
});

test("feedback reasons are the newest 20", () => {
  const p = fold(Array.from({ length: 25 }, (_x, i) => verdict(`bzp:${i}`, "good", `r${i}`)));
  assert.deepEqual(p.feedback.reasons, Array.from({ length: 20 }, (_x, i) => `r${i + 5}`));
});

test("boost counts every card with the chip", () => {
  const p = fold([verdict("bzp:X", "good", "", { boost: { cpv: ["72"] } }), verdict("bzp:Y", "good", "", { boost: { cpv: ["72"] } })]);
  assert.equal(profile.boost(CN, p), 2);
});

test("the example profile is valid and complete", () => {
  profile.validate(profile.example());
});

const CHECKSUMS: [(s: string) => boolean, string, boolean][] = [
  [profile.nipOk, "5270010985", true], [profile.nipOk, "5270010986", false],
  [profile.nipOk, "1234567080", false], // remainder 10: no check digit is valid
  [profile.regonOk, "241567740", true], [profile.regonOk, "241567741", false],
  [profile.regonOk, "123450080", true], // remainder 10 counts as 0
  [profile.regonOk, "12345678512347", true], [profile.regonOk, "12345678512348", false],
  [profile.regonOk, "1234567851234", false], [profile.nipOk, "527001098", false],
];
for (const [check, number, ok] of CHECKSUMS) {
  test(`${check.name}(${number}) is ${ok}`, () => assert.equal(check(number), ok));
}

test("validate lists every problem at once", () => {
  const p = raw();
  delete p.company.executor;
  p.limits.max_cards = "40";
  p.pools.core.cpv = "72";
  p.exclude.phrases["zły"] = "uprawnie(nia";
  p.limits.min_days_left = true;
  const msg = invalid(p);
  for (const part of ["[limits] min_days_left: zły typ", "[company] executor: brak", "[limits] max_cards: zły typ",
    "[pools.core] cpv: zły typ", "'zły': zły regex"])
    assert.ok(msg.includes(part), `${part} not in ${msg}`);
});

test("validate bounds limits and rejects quantified groups (ADR 0001 S7)", () => {
  const p = raw();
  p.limits.max_cards = 41;
  p.pools.core.share = 1.5;
  p.exclude.phrases = { star: "(a|aa)*b", plus: "(\\w+\\s?)+x", count: "(ab){3,}", long: "a".repeat(201),
    escaped: "\\(a\\)+", optional: "(a)?b", verbose: "(?x)(a+) +b", verbose_comment: "(?x)(a+)#c\n+b",
    verbose_scoped: "(?ix:(a+) +b)", escaped_paren: "\\(?x" };
  const msg = invalid(p);
  for (const part of ["[limits] max_cards: poza zakresem 1–40", "[pools.core] share: poza zakresem 0–1", "'star': grupa",
    "'plus': grupa", "'count': grupa", "'long': dłuższa niż 200", "'verbose': tryb (?x)", "'verbose_comment': tryb (?x)",
    "'verbose_scoped': tryb (?x)"])
    assert.ok(msg.includes(part), `${part} not in ${msg}`);
  for (const allowed of ["'escaped'", "'optional'", "'escaped_paren'"]) // literal „)+” and „\(”, (…)?
    assert.ok(!msg.includes(allowed), `${allowed} in ${msg}`);
  const q = raw();
  q.pools.core.share = 1;
  q.pools.explore.share = 1; // each in range, 80 cards together
  assert.match(invalid(q), /suma share: 2, najwyżej 1/);
  q.pools.core.share = 0.7;
  q.pools.explore.share = 0.3;
  profile.validate(q);
  q.exclude.phrases = Object.fromEntries(Array.from({ length: 31 }, (_x, i) => [`p${i}`, "x"]));
  assert.match(invalid(q), /31 fraz, najwyżej 30/);
});

test("lists: too many entries and an empty entry both named", () => {
  const p = raw();
  p.pools.core.keywords = [...Array(50).fill("k"), " "];
  p.company.references = Array(21).fill("r");
  const msg = invalid(p);
  for (const part of ["[pools.core] keywords: 51 pozycji, najwyżej 50", "[pools.core] keywords: każda pozycja niepusta",
    "[company] references: 21 pozycji, najwyżej 20"])
    assert.ok(msg.includes(part), `${part} not in ${msg}`);
});

test("a phrase only RE2 cannot compile is refused, not left to throw while screening", () => {
  const p = raw();
  p.exclude.phrases = { scoped_off: "(?-x:a)b" }; // Python accepts it; RE2 has no x flag
  assert.match(invalid(p), /'scoped_off': zły regex/);
});

test("a non-table exclude is reported, not a traceback", () => {
  assert.match(invalid({ ...raw(), exclude: "x" }), /brak sekcji \[exclude\]/);
});

test("the starter profile is valid and carries nothing of the example company", () => {
  const s = profile.starter();
  profile.validate(s);
  assert.deepEqual(s.company, { executor: "", competences: "", interests: "", references: [] });
  assert.ok(profile.POOLS.every((p) => !s.pools[p].cpv.length && !s.pools[p].keywords.length));
  assert.ok(Object.values(s.rank).every((v) => !v.length) && s.pools.explore.share === 0);
  assert.deepEqual(s.domyslne, profile.QUESTION_IDS);
});

test("onboarding asks no contract value; the limit is a later question, asked at once on „za duży”", () => {
  // owner feedback 2026-12-18: „Do jakiej wartości … chcesz startować?” with 100 000 zł read like a floor
  const md = readFileSync(`${WEB}onboarding.md`, "utf8");
  const start = md.slice(md.indexOf("| pytanie |"), md.indexOf("## 2."));
  assert.doesNotMatch(start, /max_contract_pln \||wartości netto|startować\?/);
  assert.equal([...start.matchAll(/^\| (?!pytanie|---)/gmu)].length, 2);
  assert.match(md, /co najmniej 170 000 zł/); // the agent is told never to say it
  const s = profile.starter();
  profile.validate(s);
  assert.ok(!("max_contract_pln" in s.limits));
  const q = profile.QUESTIONS.find((x) => x.id === "limit_kontraktu")!;
  assert.equal(q.pytanie, "Jaki największy kontrakt realnie udźwigniesz? (nie wpływa na mniejsze przetargi)");
  assert.deepEqual(q.klucze, ["limits.max_contract_pln"]);
  assert.ok(s.domyslne!.includes("limit_kontraktu"));
  const tooBig = [verdict("bzp:1", "bad", "ten przetarg jest dla mnie za duży")];
  assert.equal(profile.nextQuestion(s, tooBig.map(profile.checkFeedback))?.id, "limit_kontraktu");
  assert.equal(profile.validate({ ...s, limits: { ...s.limits, max_contract_pln: null } }).limits.max_contract_pln, null);
});

for (const bad of [["nieznane"], ["min_dni", "min_dni"], "min_dni", [1]]) {
  test(`domyslne refuses unknown or repeated question ids: ${JSON.stringify(bad)}`, () => {
    assert.match(invalid({ ...prof, domyslne: bad }), /domyslne/);
  });
}

test("questions come due after ratings, in order, references after a good one", () => {
  const s = profile.starter();
  const ask = (p: object, rows: unknown[]) => profile.nextQuestion(p, rows.map(profile.checkFeedback))?.id ?? null;
  const drop = (...ids: string[]) => ({ ...s, domyslne: s.domyslne!.filter((x) => !ids.includes(x)) });
  const bad = [verdict("bzp:1", "bad"), verdict("bzp:1", "bad")];
  assert.equal(ask(s, []), "uprawnienia");
  assert.equal(ask(drop("uprawnienia"), []), null);
  assert.equal(ask(drop("uprawnienia"), bad), "min_dni");
  assert.equal(ask(drop("uprawnienia", "min_dni"), bad), null); // one card rated, none good
  const two = [verdict("bzp:1", "bad"), verdict("bzp:2", "good")];
  assert.equal(ask(drop("uprawnienia", "min_dni"), two), "zainteresowania");
  assert.equal(ask(drop("uprawnienia", "min_dni", "zainteresowania"), two), "referencje");
  assert.equal(ask({ ...s, domyslne: [] }, two), null);
  assert.equal(ask({ ...profile.starter(), domyslne: ["liczba_kart"] }, two), null);
  assert.equal(ask(_.omit(s, "domyslne"), two), null); // a profile from before the short onboarding
});

const FIRMA = { nazwa: "Firma", nip: "5270010985" };

test("a dossier stored before the eligibility fields stays valid; the new reference fields are checked", () => {
  const ref = { przedmiot: "System", zamawiajacy: "Gmina", od: "2024-01", zakres: "wykonanie" };
  assert.ok(profile.DOSSIER.safeParse({ firma: FIRMA, referencje: [ref] }).success);
  const full = { ...ref, rodzaj: "podwykonawstwo", protokol_odbioru: true, umowa: false };
  assert.ok(profile.DOSSIER.safeParse({ firma: FIRMA, referencje: [full] }).success);
  for (const bad of [{ rodzaj: "inne" }, { protokol_odbioru: "tak" }, { umowa: 1 }, { nieznane: 1 }])
    assert.ok(!profile.DOSSIER.safeParse({ firma: FIRMA, referencje: [{ ...ref, ...bad }] }).success, JSON.stringify(bad));
});

test("dossier patterns anchor the whole value, as Python's \\Z did", () => {
  const ok = (firma: object, extra: object = {}) => profile.DOSSIER.safeParse({ firma: { nazwa: "F", ...firma }, ...extra }).success;
  assert.ok(ok({ nip: "5270010985", regon: "241567740" }));
  assert.ok(ok({ nip: "5270010985", regon: "12345678512347" }));
  for (const nip of ["5270010985\n", "527001098", "x5270010985"]) assert.ok(!ok({ nip }), nip);
  assert.ok(!ok({ nip: "5270010985", regon: "2415677401" }));
  const ref = (od: string) => ({ referencje: [{ przedmiot: "S", zamawiajacy: "G", od, zakres: "w" }] });
  assert.ok(ok({ nip: "5270010985" }, ref("2024-12")));
  for (const od of ["2024-13", "2024-1", "2024-01\n"]) assert.ok(!ok({ nip: "5270010985" }, ref(od)), od);
  assert.ok(!ok({ nip: "5270010985" }, { podpis: ["zaufany", "zaufany"] }));
  assert.ok(ok({ nip: "5270010985" }, { podpis: [...profile.SIGNATURES], finanse: { oc: null } }));
});

test("the agent's dossier schema carries the reference kinds, descriptions and uniqueItems", () => {
  const s = z.toJSONSchema(profile.DOSSIER) as any;
  const ref = s.properties.referencje.items;
  assert.deepEqual(ref.properties.rodzaj.enum, [...profile.REFERENCE_KINDS]);
  assert.deepEqual(ref.required, ["przedmiot", "zamawiajacy", "od", "zakres"]);
  assert.equal(ref.additionalProperties, false);
  assert.equal(s.properties.firma.properties.nip.description, "10 cyfr, bez kresek");
  assert.equal(s.properties.podpis.uniqueItems, true);
  assert.deepEqual(s.required, ["firma"]);
});

// --- region of operation (ADR 0006 § 6) ---

const inRegion = (provinces: string[], outside: "lower" | "hide" = "lower") => ({ ...prof, region: { provinces, outside } });

test("a profile without a region screens and ranks as before (owner: existing profiles behave as today)", () => {
  const far = { ...CN, province: "PL32" };
  assert.deepEqual(profile.screen(far, prof), profile.screen(CN, prof));
  assert.equal(profile.boost(far, prof), profile.boost(CN, prof));
  assert.deepEqual(profile.screen(far, inRegion([])), profile.screen(CN, prof)); // empty = cała Polska
  assert.equal(profile.boost(far, inRegion([])), 0);
  assert.equal(profile.outsideRegion(far, prof), null);
});

test("outside the region: lower ranks it −1 and keeps it; hide drops it as „poza regionem”; no province is never outside", () => {
  const far = { ...CN, province: "PL32" };
  const near = { ...CN, province: "PL22" };
  assert.equal(profile.boost(far, inRegion(["PL22", "PL04"])), -1);
  assert.equal(profile.boost(near, inRegion(["PL22", "PL04"])), 0);
  assert.deepEqual(profile.screen(far, inRegion(["PL22"])), ["core", null]);
  assert.deepEqual(profile.screen(far, inRegion(["PL22"], "hide")), [null, "poza regionem: zachodniopomorskie"]);
  assert.deepEqual(profile.screen(near, inRegion(["PL22"], "hide")), ["core", null]);
  assert.deepEqual(profile.screen({ ...CN, province: null }, inRegion(["PL22"], "hide")), ["core", null]);
  assert.equal(profile.outsideRegion(far, inRegion(["PL22"])), "zachodniopomorskie");
  // an out-of-profile notice stays „poza profilem”: the region count holds only notices that would be shown
  assert.deepEqual(profile.screen({ ...far, main_cpv: "33000000-0", cpvs: "33000000-0" }, inRegion(["PL22"], "hide")),
    [null, "poza profilem"]);
});

test("region: known province codes, no repeats, outside lower|hide", () => {
  profile.validate(inRegion(["PL22", "PL04"], "hide"));
  profile.validate(inRegion([]));
  assert.match(invalid({ ...prof, region: { provinces: ["PL99"], outside: "lower" } }), /region/);
  assert.match(invalid({ ...prof, region: { provinces: ["PL22", "PL22"], outside: "lower" } }), /region/);
  assert.match(invalid({ ...prof, region: { provinces: ["PL22"], outside: "zawsze" } }), /region/);
  assert.match(invalid({ ...prof, region: "pomorskie" }), /region/);
});

test("the region question: in the starter, due after one rating when the list shows works or many provinces, at once on „daleko”", () => {
  const s = profile.starter();
  assert.ok(s.domyslne!.includes("region") && !("region" in s));
  const only = { ...s, domyslne: ["region"] };
  const ask = (rows: unknown[], listed?: { order_type: string | null; province: string | null }[]) =>
    profile.nextQuestion(only, rows.map(profile.checkFeedback), listed)?.id ?? null;
  const one = [verdict("bzp:1", "good")];
  assert.equal(ask(one), null); // no list known: after six ratings
  assert.equal(ask(one, [{ order_type: "Works", province: "PL14" }]), "region");
  assert.equal(ask(one, ["PL14", "PL22", "PL32"].map((p) => ({ order_type: "Services", province: p }))), "region");
  assert.equal(ask(one, [{ order_type: "Services", province: "PL14" }]), null);
  assert.equal(ask([verdict("bzp:1", "bad", "za daleko, nie dojeżdżamy tam")]), "region");
  const six = _.range(6).map((i) => verdict(`bzp:${i}`, "bad"));
  assert.equal(ask(six), "region");
  assert.equal(profile.nextQuestion({ ...only, domyslne: undefined }, six.map(profile.checkFeedback))?.id ?? null, null);
});
