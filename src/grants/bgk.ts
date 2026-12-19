// BGK, the state development bank (ADR 0007 § 3): one page holds its whole catalogue of EU products with who each is for and where;
// each product has a page of its own. Most are loans and guarantees, some with a part that is written off; three are grants
// with a call, whose regulation and form only BGK publishes.
import _ from "lodash";
import { https } from "../platforms/core.ts";
import { all, dom, leading, lines, one, REMOVED, scrub, squash, text } from "../platforms/html.ts";
import { PROVINCES } from "../profile.ts";
import { deadlineOf, type File, type Grant, type Item, type Kind, ok, OffShape, roleOf, type Searcher, type Section, sha, type Source } from "./core.ts";

const HOST = "www.bgk.pl";
const CATALOGUE = https(HOST, "/programy-i-fundusze/fundusze/fundusze-europejskie/");
const SMALL = ["Mikroprzedsiębiorstwa", "Małe przedsiębiorstwa", "Średnie przedsiębiorstwa"];
const KINDS: Record<string, Kind> = { "Pożyczki i kredyty": "loan", "Gwarancje i poręczenia": "guarantee" };

// --- the catalogue ---

interface Row {
  path: string;
  title: string;
  kind: Kind;
  recipients: string[];
  purposes: string[];
  regions: string[];
}

/** The products a small company can take now: the page marks one out of offer, and names each filter's values by number. */
export function parseCatalogue(html: string): Row[] {
  const d = dom(html);
  const labels = (type: string) => new Map(all(`option[data-filter-type="${type}"]`, d).map((o) => [o.attribs.value, text(o)]));
  const [recipients, purposes, provinces, categories] = ["recipients", "financing_purposes", "provinces", "categories"].map(labels);
  const code = _.invert(PROVINCES);
  const products = all("[data-product-item]", d);
  if (!products.length) throw new OffShape("the catalogue holds no products");
  const rows = products.map((p) => {
    const named = (attribute: string, of: Map<string, string>) => (p.attribs[attribute] ?? "").split("|").filter(Boolean).map((id) => {
      const label = of.get(id);
      if (!label) throw new OffShape(`the catalogue names no ${attribute} ${id}`);
      return label;
    });
    const href = one("a[href]", p)?.attribs.href;
    const title = squash(p.attribs["data-product-item"]);
    if (!href || !title) throw new OffShape("a product without a title or a link");
    const where = named("data-products-provinces", provinces).map((name) => {
      if (!code[name]) throw new OffShape(`the catalogue's region „${name}”`);
      return code[name];
    });
    return {
      path: new URL(href, CATALOGUE).pathname.replace(/\/?$/, "/"), title, available: !/\bunavailable/.test(p.attribs.class ?? ""),
      category: named("data-products-categories", categories)[0] ?? "",
      recipients: named("data-products-recipients", recipients), purposes: named("data-products-purpose", purposes),
      regions: where.length === Object.keys(PROVINCES).length ? ["PL"] : where.sort(),
    };
  });
  return rows.flatMap(({ available, category, ...r }) =>
    available && r.path.startsWith("/produkty/") && category in KINDS && _.intersection(r.recipients, SMALL).length ? [{ ...r, kind: KINDS[category] }] : []);
}

// --- a product's page ---

const READ = /^(?:O produkcie|O gwarancji|Ogłoszenie o konkursie|Dopłata do kapitału kredytu|Koszty kwalifikowalne|Kryteria dostępu|Wykluczenia|Jak korzystać\?)$/i;
const ASKS = /^(?:Zobacz|Sprawdź|Dowiedz się|Poznaj),? /; // opens a heading inside a part, whatever its level
const ELSEWHERE = /gdzie (?:uzyska|złoży|możesz)|partner|kontakt|masz pytania/i; // the lenders' lists name their staff (G8)
const PAST = /zakończon|archiwaln/i; // an earlier call, kept on the same page

/** A product's page → its sections and the files of its current call. */
export function parseProduct(html: string, url: string): { sections: Section[]; files: File[]; call: boolean } {
  const sections: Section[] = [];
  const files: File[] = [];
  let [tab, past, call] = ["", false, false];
  let at: { heading: string; parts: string[] } | null = null;
  const close = () => {
    const t = at && scrub(at.parts.join("\n"));
    if (t) sections.push({ heading: at!.heading, text: t, links: [] });
    at = null;
  };
  const plain = (s: string) => s.replace(/\[email\sprotected\]/gu, REMOVED); // an address the site itself hides
  const taken = new Set<unknown>(); // a block inside a block already read
  for (const e of all("h2, h3, p, ul, ol, table, .icons-section__item, a.file-list__item__link[href]", dom(html))) {
    let up = e.parent;
    while (up && !taken.has(up)) up = up.parent;
    if (up) continue;
    const t = text(e);
    const inner = e.name === "h3" || (e.name === "h2" && ASKS.test(t));
    if (e.name === "h2" && !inner) {
      close();
      [tab, past] = [t, false];
      call ||= /^Ogłoszenie o konkursie$/i.test(t);
      if (READ.test(t)) at = { heading: t, parts: [] };
      continue;
    }
    if (inner) past = PAST.test(t);
    if (e.name === "a") {
      const name = leading(e);
      const role = roleOf(name);
      const to = URL.parse(e.attribs.href, url);
      if (/^Dokumenty$/i.test(tab) && !past && role && to && !/obowiązywał/i.test(name)) files.push({ role, name, url: to.href });
      continue;
    }
    if (!READ.test(tab)) continue;
    const strong = e.name === "p" ? one("strong", e) : null;
    if (inner || (strong && t.length < 120 && text(strong) === t)) {
      close();
      at = past ? null : { heading: _.upperFirst(t.replace(ASKS, "").replace(/:$/, "")), parts: [] };
      continue;
    }
    taken.add(e);
    if (!at || (ELSEWHERE.test(at.heading) && !(e.name === "p" && /wnios/i.test(t)))) continue;
    at.parts.push(plain(lines([e])));
  }
  close();
  if (!sections.length) throw new OffShape(`${url}: no „O produkcie”`);
  return { sections, files: _.uniqBy(files, "url"), call };
}

const MONTHS = ["stycznia", "lutego", "marca", "kwietnia", "maja", "czerwca", "lipca", "sierpnia", "września", "października", "listopada", "grudnia"];
/** The day, with its hour when given, of one line of a call's timetable: „28 stycznia 2027 r. godz. 16:00:00 - zakończenie składania wniosków”. */
function dated(whole: string, what: string): string | null {
  const m = new RegExp(String.raw`(\d{1,2}) (\p{L}+) (\d{4})(?: r\.?)?,?(?: (?:do )?godz\. ?(\d{1,2})[:.](\d\d)(?::\d\d)?)? ?[-–] ?${what} składania wniosków`, "iu").exec(whole);
  if (!m) return null;
  const month = MONTHS.indexOf(m[2].toLowerCase()) + 1;
  if (!month) throw new OffShape(`the month „${m[2]}”`);
  const day = [m[3], String(month).padStart(2, "0"), m[1].padStart(2, "0")].join("-");
  return m[4] ? `${day}T${m[4].padStart(2, "0")}:${m[5]}` : day;
}

export function product(r: Row, html: string, url: string, now: Temporal.Instant): Grant {
  const { sections, files, call } = parseProduct(html, url);
  const whole = sections.map((s) => s.text).join("\n");
  const [from, to] = [dated(whole, "rozpoczęcie"), dated(whole, "zakończenie")];
  // without its last day a finished call would stay open for ever
  if (call && !to) throw new OffShape(`${url}: a call without „zakończenie składania wniosków”`);
  const opens_on = from?.slice(0, 10) ?? null;
  const where = r.regions.length === 1 && r.regions[0] !== "PL" ? ` (${PROVINCES[r.regions[0]]})` : ""; // five regions have a „Pożyczka rozwojowa”
  return {
    url, title: r.title + where, programme: "BGK, Fundusze Europejskie", kind: call ? "grant" : r.kind,
    planned: opens_on !== null && Temporal.PlainDate.compare(opens_on, now.toZonedDateTimeISO("Europe/Warsaw").toPlainDate()) > 0,
    opens_on, ...deadlineOf(to), regions: r.regions, company: "yes", why: `odbiorcy w katalogu BGK: ${r.recipients.join(", ")}`,
    sections: [
      { heading: "Kto może składać wnioski?", text: r.recipients.join(", "), links: [] },
      { heading: "Cel finansowania", text: r.purposes.join(", "), links: [] },
      ...sections,
    ].filter((s) => s.text),
    files: call ? files : [],
  };
}

async function list(http: Searcher, now: Temporal.Instant): Promise<{ items: Item[]; complete: boolean }> {
  const items = parseCatalogue(ok(await http.get(CATALOGUE)).text).map((r) => {
    const url = https(HOST, r.path);
    return { key: `bgk:${r.path.split("/")[2]}`, sha: sha(r), load: async () => product(r, ok(await http.get(url)).text, url, now) };
  });
  return { items, complete: true }; // the catalogue is one page: a product off it is gone
}

export const BGK: Source = {
  id: "bgk",
  name: "Bank Gospodarstwa Krajowego (bgk.pl)",
  licence: "strona publiczna, dane przetworzone",
  DOMAINS: [HOST],
  SEARCHES: [],
  list,
};
