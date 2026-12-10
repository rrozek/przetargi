// The panel (/panel): renders the user's latest card set from the page's JSON block, saves ratings through
// POST /panel/api/feedback and asks for a new set through POST /panel/api/recommendations. Same origin only (CSP).
"use strict";
const VIEW = JSON.parse(document.getElementById("data").textContent);
const DATA = VIEW.set;
const LABEL = { go: "idź", rozwaz: "rozważ", no_go: "nie idź", do_oceny: "do oceny" };
const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const docId = id => id.replace(/[^A-Za-z0-9_-]/g, "_");
const fmt = v => typeof v === "number" ? v.toLocaleString("pl-PL", { maximumFractionDigits: 1 }) : Array.isArray(v) ? v.map(fmt).join("–") : (v ?? "—");
const UNIT = { PLN: " zł", "%": "%", h: " h", days: " dni", pts: " pkt", count: "", "0-10": "/10" };
// codes the data carries, in the words a person reads; an unknown code shows as it is
const ORDER_TYPE = { Services: "usługi", Delivery: "dostawy", Works: "roboty budowlane" };
const COND = { stated: "podane w ogłoszeniu", pointer_only: "tylko odesłanie do SWZ, niezweryfikowane", none: "brak" };
const POOL = { core: "główna branża", explore: "nowe obszary" };
const CHIP = { cpv: "CPV", buyer_id: "zamawiający", keyword: "słowo w tytule" };
const say = (map, v) => map[v] ?? v;
// a UTC instant as Polish wall-clock time, the zone named; the UTC value stays in the tooltip
const when = iso => {
  const d = new Date(iso || NaN);
  return isNaN(d) ? (iso || "—") : d.toLocaleString("pl-PL", { timeZone: "Europe/Warsaw", day: "numeric", month: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit" }) + " czasu polskiego";
};
let saved = VIEW.saved || {}, filter = "all";

function setStatus(msg, bad) { const s = $("#status"); s.textContent = msg; s.classList.toggle("bad", !!bad); }

async function post(path, body) {
  const res = await fetch(path, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const out = await res.json().catch(() => ({}));
  if (res.status === 401) { location.assign("/sign-in"); throw new Error("sesja wygasła"); }
  if (!res.ok) throw new Error(out.error || "błąd " + res.status);
  return out;
}

function num(label, n) {
  if (!n) return "";
  const v = n.value == null ? "—" : fmt(n.value) + (UNIT[n.unit] ?? (n.unit ? " " + n.unit : ""));
  return `<div class="num"><span class="k">${esc(label)}</span><span class="v">${esc(v)}${n.estimate && n.value != null ? ' <span class="estl">· szacunek</span>' : ""}</span><span class="s">${esc(n.src)}</span></div>`;
}

function cardHtml(c) {
  const m = c.metrics || {}, d = c.decision || {};
  const crit = (c.criteria || []).map(k => `<li>${c.criteria.some(x => x.part !== c.criteria[0].part) ? "cz. " + esc(k.part) + ": " : ""}${esc(k.name)}: ${esc(fmt(k.weight?.value))}${esc(UNIT[k.weight?.unit] ?? "")} <span class="muted" style="font-size:.75em">(${esc(k.weight?.src)})</span></li>`).join("");
  const parts = (c.parts || []).length > 1 ? `<div class="sec"><h4>Części</h4><ul>${c.parts.map(p => `<li>cz. ${esc(p.part)}: szacunek ${p.estimate.value == null ? "—" : esc(fmt(p.estimate.value)) + " zł"} (${esc(p.estimate.src)})${p.above_cap ? ", powyżej limitu" : ""}</li>`).join("")}</ul></div>` : "";
  const safeUrl = /^https?:\/\//i.test(c.platform_url || "") ? c.platform_url : null;
  const list = (arr, f) => (arr || []).length ? `<ul>${arr.map(f).join("")}</ul>` : '<p class="muted">—</p>';
  const chips = Object.entries(c.chips || {}).flatMap(([kind, vals]) => (vals || []).map(v => ({ kind, v })));
  return `<details class="card" id="c-${docId(c.card_id)}">
  <summary>
    <div class="row"><span class="title">${esc(c.title)}</span><span class="pill ${esc(d.value)}">${esc(LABEL[d.value] || d.value)}</span></div>
    <div class="meta"><span>${esc(c.buyer?.name)}</span><span title="${esc((c.deadline_utc || "") + " UTC; " + (m.days_left?.src || ""))}">termin: ${esc(when(c.deadline_utc))} (${esc(fmt(m.days_left?.value))} dni)</span><span>${esc(say(ORDER_TYPE, c.order_type))}</span><span class="pill pool">${esc(say(POOL, c.pool))}</span><span class="vstate"></span></div>
  </summary>
  <div class="body">
    <div class="nums">
      ${num("Szacunek zamawiającego", m.estimate)}${num("Przedział cen zwycięskich", m.price_band)}${num("Oczekiwane oferty", m.offers_expected)}
      ${num("Punkty poza ceną", m.nonprice_points)}${num("Pracochłonność", m.hours)}${num("Koszt przy stawce", m.cost)}
      ${num("Marża", m.margin_pct)}${num("Dopasowanie", m.fit)}${num("Ciekawość", m.interest)}${num("Szansa", m.chance_pct)}${num("Okres realizacji", m.duration)}
    </div>
    <div class="sec"><h4>Dlaczego taka decyzja</h4>${list(d.reasons, r => `<li>${esc(r)}</li>`)}</div>
    <div class="sec"><h4>Zakres</h4>${list(c.scope, r => `<li>${esc(r)}</li>`)}</div>
    ${parts}<div class="sec"><h4>Kryteria oceny ofert</h4>${crit ? `<ul>${crit}</ul>` : '<p class="muted">—</p>'}</div>
    <div class="sec"><h4>Jak zdobyć punkty poza ceną</h4>${list(c.nonprice_advice, a => `<li><strong>${esc(a.criterion)}</strong>: ${esc(a.how)}</li>`)}</div>
    <div class="sec"><h4>Ryzyka</h4>${list(c.risks, r => `<li>${esc(r)}</li>`)}</div>
    <div class="sec"><h4>Warunki udziału (${esc(say(COND, c.conditions?.status))})</h4><div class="cond">${esc(c.conditions?.text || "—")}</div></div>
    ${c.wadium?.required ? `<div class="sec"><h4>Wadium</h4><p>${esc(c.wadium.amount ? fmt(c.wadium.amount.value) + " zł (" + c.wadium.amount.src + ")" : c.wadium.text)}</p></div>` : ""}
    <p class="meta">${safeUrl ? `<a href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">Dokumenty i SWZ na platformie</a>` : `<span>platforma: ${esc(c.platform_url || "brak linku")}</span>`}<span>${esc(c.bzp_number)}</span><span>CPV ${esc(c.main_cpv)}</span><span>${c.judgement === "agent" ? "ocenił agent" : "czeka na ocenę agenta"}</span>${c.previous_verdict ? `<span>poprzednio: ${esc(c.previous_verdict)}</span>` : ""}</p>
    <form class="verdict" data-card="${esc(c.card_id)}">
      <div class="vbtns"><button type="button" data-v="good" aria-pressed="false">Trafne</button><button type="button" data-v="bad" aria-pressed="false">Nietrafne</button></div>
      <label class="sig" for="r-${docId(c.card_id)}">Powód (opcjonalnie)</label>
      <textarea id="r-${docId(c.card_id)}" maxlength="1000" placeholder="np. to dostawa sprzętu, nie wdrożenie; za daleko; świetne, bo…"></textarea>
      ${chips.length ? `<div class="sig">Szybkie reguły (klik: wyklucz → wzmocnij → wyczyść)</div><div class="chips">${chips.map(x => `<button type="button" class="chip" data-kind="${esc(x.kind)}" data-v="${esc(x.v)}" data-mode="">${esc(say(CHIP, x.kind))}: ${esc(x.v)}</button>`).join("")}</div>` : ""}
      <div class="row"><button type="submit" class="save" disabled>Zapisz ocenę</button><span class="saved" aria-live="polite"></span></div>
    </form>
  </div>
</details>`;
}

function render() {
  const cards = DATA.cards.filter(c => filter === "all" || (filter === "todo" ? !saved[c.card_id] : c.decision?.value === filter || "pool:" + c.pool === filter));
  $("#list").innerHTML = cards.length ? cards.map(cardHtml).join("") : '<p class="muted">Brak kart w tym filtrze.</p>';
  document.querySelectorAll("form.verdict").forEach(wire);
  applySaved();
}

function wire(form) {
  const save = $(".save", form);
  let verdict = null;
  const sync = () => { save.disabled = !verdict; };
  form.querySelectorAll(".vbtns button").forEach(b => b.addEventListener("click", () => {
    verdict = b.dataset.v;
    form.querySelectorAll(".vbtns button").forEach(x => x.setAttribute("aria-pressed", String(x === b)));
    sync();
  }));
  form.querySelectorAll(".chip").forEach(ch => ch.addEventListener("click", () => {
    ch.dataset.mode = { "": "exclude", exclude: "boost", boost: "" }[ch.dataset.mode];
  }));
  form._set = v => { verdict = v; sync(); };
  form.addEventListener("submit", async e => {
    e.preventDefault();
    if (!verdict) return;
    const rules = { exclude: {}, boost: {} };
    form.querySelectorAll(".chip").forEach(ch => { if (ch.dataset.mode) (rules[ch.dataset.mode][ch.dataset.kind] ||= []).push(ch.dataset.v); });
    const line = { card_id: form.dataset.card, verdict, reason: $("textarea", form).value.trim(), exclude: rules.exclude, boost: rules.boost };
    save.disabled = true; $(".saved", form).textContent = "Zapisywanie…";
    try {
      await post("/panel/api/feedback", line);
      saved[line.card_id] = { ...line, at: new Date().toISOString() };
      applySaved();
    } catch (err) { $(".saved", form).textContent = "Nie zapisano: " + err.message; }
    sync();
  });
}

function applySaved() {
  document.querySelectorAll("form.verdict").forEach(form => {
    const s = saved[form.dataset.card], card = form.closest("details");
    if (!s) return;
    card.dataset.verdict = s.verdict;
    $(".vstate", card).textContent = s.verdict === "good" ? "✓ trafne" : "✗ nietrafne";
    if (document.activeElement && form.contains(document.activeElement) && document.activeElement.tagName === "TEXTAREA") return;
    form.querySelectorAll(".vbtns button").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.v === s.verdict)));
    $("textarea", form).value = s.reason || "";
    form.querySelectorAll(".chip").forEach(ch => {
      const k = ch.dataset.kind, v = ch.dataset.v;
      ch.dataset.mode = (s.exclude?.[k] || []).includes(v) ? "exclude" : (s.boost?.[k] || []).includes(v) ? "boost" : "";
    });
    form._set(s.verdict);
    $(".saved", form).textContent = "Zapisano " + when(s.at);
  });
  const rated = $("#rated");
  if (rated) rated.textContent = `ocenione: ${DATA.cards.filter(c => saved[c.card_id]).length} z ${DATA.cards.length}`;
}

function header() {
  $("#run").textContent = `Zestaw z ${DATA.run_id}`;
  const dec = {}; DATA.cards.forEach(c => dec[c.decision?.value] = (dec[c.decision?.value] || 0) + 1);
  const excl = Object.values(DATA.excluded_counts || {}).reduce((a, b) => a + b, 0);
  $("#summary").innerHTML = [`${DATA.cards.length} kart`, ...Object.entries(dec).map(([k, v]) => `${esc(LABEL[k] || k)}: ${v}`),
    `odrzucone automatycznie: ${excl}`, `dane do ${esc(when(DATA.data_as_of))}`].map(s => `<span>${s}</span>`).join("") + '<span id="rated"></span>';
  const pools = [...new Set(DATA.cards.map(c => c.pool))];
  const decisions = Object.keys(LABEL).filter(k => dec[k]);  // only decisions this set has (no_go is not served today)
  const opts = [["all", "wszystkie"], ["todo", "nieocenione"], ...decisions.map(k => [k, LABEL[k]]), ...pools.map(p => ["pool:" + p, say(POOL, p)])];
  $("#filters").innerHTML = opts.map(([k, l]) => `<button type="button" data-f="${esc(k)}" aria-pressed="${k === filter}">${esc(l)}</button>`).join("");
  $("#filters").querySelectorAll("button").forEach(b => b.addEventListener("click", () => {
    filter = b.dataset.f; $("#filters").querySelectorAll("button").forEach(x => x.setAttribute("aria-pressed", String(x === b))); render();
  }));
}

function value(v) {
  if (Array.isArray(v)) return v.length ? (v.every(x => typeof x !== "object") ? esc(v.join(", ")) : `<ul>${v.map(x => `<li>${esc(typeof x === "object" ? JSON.stringify(x) : x)}</li>`).join("")}</ul>`) : '<span class="muted">—</span>';
  if (v && typeof v === "object") return `<dl>${Object.entries(v).map(([k, x]) => `<dt>${esc(say(KEY, k))}</dt><dd>${value(k.includes("order_types") ? known(x) : x)}</dd>`).join("")}</dl>`;
  return v === "" || v == null ? '<span class="muted">—</span>' : esc(typeof v === "boolean" ? (v ? "tak" : "nie") : v);
}

const SECTIONS = { company: "Firma", pools: "Czego szukasz (pule)", limits: "Limity", exclude: "Wykluczenia", rank: "Kolejność kart" };
// profile keys (profile.py SCHEMA) in Polish; a key not listed shows as it is
const KEY = {
  executor: "Kto wykonuje", competences: "Kompetencje", interests: "Co ciekawi, co nudzi", references: "Referencje",
  core: "Główna branża", explore: "Nowe obszary", share: "Udział w kartach", main_cpv_only: "Tylko główny kod CPV",
  cpv: "Kody CPV", keywords: "Słowa kluczowe",
  max_contract_pln: "Maks. wartość części (zł netto)", rate_pln_h: "Stawka (zł/h)", hours_per_month: "Godzin w miesiącu",
  min_days_left: "Min. dni do terminu", max_cards: "Kart w zestawie",
  order_types: "Rodzaje zamówień", order_types_unless_main_cpv_in_pool: "Rodzaje zamówień, chyba że główny CPV jest w puli",
  main_cpv: "Główny kod CPV", phrases: "Wymagania w ogłoszeniu",
  penalty_cpv: "Niżej: główny kod CPV", penalty_order_types: "Niżej: rodzaje zamówień",
  penalty_title_keywords: "Niżej: słowa w tytule", penalty_unless_title_keywords: "…chyba że tytuł zawiera",
};
const known = v => Array.isArray(v) && v.every(x => typeof x === "string") ? v.map(x => say(ORDER_TYPE, x)) : v;

function profile() {
  const p = VIEW.profile, el = $("#view-profile");
  if (!p) { el.innerHTML = '<p class="muted">Nie masz jeszcze profilu. Napisz do Claude: „skonfiguruj mój profil przetargów”.</p>'; return; }
  const order = Object.keys(SECTIONS).filter(k => k in p.doc).concat(Object.keys(p.doc).filter(k => !(k in SECTIONS)));
  const sections = order.map(name => [SECTIONS[name] || name, p.doc[name]]).map(([name, body]) => {
    if (!body || typeof body !== "object" || Array.isArray(body)) return `<section><h3>${esc(name)}</h3>${value(body)}</section>`;
    const flat = Object.entries(body).filter(([, x]) => !(x && typeof x === "object" && !Array.isArray(x)));
    const nested = Object.entries(body).filter(([, x]) => x && typeof x === "object" && !Array.isArray(x));
    const sub = (k, x) => k === "phrases"  // name → regex: the names read, the patterns behind a disclosure
      ? `<h4>${esc(say(KEY, k))}</h4>${value(Object.keys(x))}<details><summary class="muted">szczegóły (wzorce)</summary>${value(x)}</details>`
      : `<h4>${esc(say(KEY, k))}</h4>${value(x)}`;
    return `<section><h3>${esc(name)}</h3>${flat.length ? value(Object.fromEntries(flat)) : ""}${nested.map(([k, x]) => sub(k, x)).join("")}</section>`;
  });
  el.innerHTML = `<p class="muted">Wersja ${esc(p.version)}. Profil zmieniasz w rozmowie z Claude („zmień mój profil przetargów”); każda zmiana to nowa wersja.</p>` + sections.join("");
}

const TABS = ["cards", "profile", "report", "help", "connect"];
const show = t => TABS.forEach(u => { $("#tab-" + u).setAttribute("aria-selected", String(u === t)); $("#view-" + u).hidden = u !== t; });
TABS.forEach(t => $("#tab-" + t).addEventListener("click", () => show(t)));

$("#generate").addEventListener("click", async () => {
  const b = $("#generate");
  b.disabled = true; b.textContent = "Generuję…";
  setStatus("Liczę karty dla Twojego profilu. To może potrwać do kilku minut; nie zamykaj strony.");
  try { await post("/panel/api/recommendations", {}); setStatus("Gotowe. Wczytuję nowe karty…"); location.reload(); }
  catch (err) { setStatus("Nie udało się: " + err.message, true); b.disabled = false; b.textContent = "Wygeneruj rekomendacje"; }
});

$("#signout").addEventListener("click", async () => {
  // only a confirmed sign-out leaves the page: on a shared computer a silent failure would leave the session live
  let ok = false;
  try { ok = (await fetch("/api/auth/sign-out", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: "{}" })).ok; }
  catch { ok = false; }
  if (ok) location.assign("/");
  else setStatus("Nie udało się wylogować. Spróbuj jeszcze raz; do tego czasu jesteś zalogowany.", true);
});

profile();
if (!VIEW.profile) { $("#generate").disabled = true; $("#generate").title = "Najpierw zapisz profil w rozmowie z Claude."; }
if (DATA) { header(); render(); }
else {
  $("#run").textContent = "Brak zestawu";
  $("#list").innerHTML = VIEW.profile
    ? '<p class="muted">Nie masz jeszcze kart. Kliknij „Wygeneruj rekomendacje” albo poproś o nie Claude.</p>'
    : '<p class="muted">Najpierw profil: napisz do Claude „skonfiguruj mój profil przetargów”. Potem wygeneruj rekomendacje.</p>';
  if (!VIEW.profile) {  // a new account: how to connect Claude comes first, its tab in sight on a phone
    show("connect");
    $(".tabs").scrollLeft = $("#tab-connect").offsetLeft;
  }
}
