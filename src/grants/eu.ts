// The EU Funding & Tenders portal's cascade calls (ADR 0007 § 3): small grants that EU projects hand out themselves, many for
// small companies and start-ups. One search answer holds the whole call, in English. The API's status is stale, so the deadline
// decides; which countries may apply is only in the text.
import _ from "lodash";
import { z } from "zod";
import { https } from "../platforms/core.ts";
import { all, dom, lines, scrub, text } from "../platforms/html.ts";
import { deadlineOf, type Grant, type Item, ok, OffShape, type Searcher, type Section, sha, type Source } from "./core.ts";
import { WARSAW } from "../platforms/match.ts";

const HOST = "api.tech.ec.europa.eu";
const SEARCH = https(HOST, "/search-api/prod/rest/search");
const SIZE = 100;
const MAX_PAGES = 20;
// type 8 = cascade calls; the two statuses are forthcoming and open
const QUERY = '{"bool":{"must":[{"terms":{"type":["8"]}},{"terms":{"status":["31094501","31094502"]}}]}}';

const first = z.array(z.string()).nullish().transform((xs) => xs?.[0] ?? "");
const META = z.object({
  caName: first, callTitle: first, title: first, frameworkProgramme: first, budget: first, description: first, duration: first,
  beneficiaryAdministration: first, furtherInformation: first, url: first, projectAcronym: first, startDate: first,
  deadlineDate: z.array(z.string()).nullish().transform((xs) => xs ?? []),
});
type Meta = z.infer<typeof META>;
export const ANSWER = z.object({
  totalResults: z.int(),
  results: z.array(z.object({ reference: z.string().min(1), metadata: META })),
});

/** A time of the API. It writes Brussels time (Warsaw's clock) and calls it UTC: „17:00+0000” is „17:00 CET” in the call's own text.
 * One minute before midnight, there, in UTC or an hour or two east, is how it writes a day. */
function time(s: string): ReturnType<typeof deadlineOf> {
  const at = Temporal.PlainDateTime.from(s.replace(/[+-]\d{4}$/, ""));
  const day = at.minute !== 59 ? null : at.hour >= 21 ? at.toPlainDate() : at.hour <= 1 ? at.toPlainDate().subtract({ days: 1 }) : null;
  return deadlineOf((day ?? at).toString());
}
const STUDENTS = /scholarship|internship|traineeship|master'?s? (?:student|thesis|degree)|mobility grant/i;
const SME = /\bSMEs?\b|small and medium|micro, small|start-?ups?\b|enterprises?\b|compan(?:y|ies)\b/i;

function grant(m: Meta, deadline: ReturnType<typeof deadlineOf>, now: Temporal.Instant): Grant {
  const section = (heading: string, html: string): Section => {
    const d = dom(html);
    const links = all("a[href]", d).flatMap((a) => {
      const u = URL.parse(a.attribs.href);
      return u && /^https?:$/.test(u.protocol) ? [{ text: scrub(text(a)) || u.hostname, url: u.href }] : [];
    });
    return { heading, text: scrub(lines(d.children)), links: _.uniqBy(links, "url") };
  };
  const title = m.caName || m.callTitle || m.title;
  const body = [m.description, m.beneficiaryAdministration].map((h) => text(dom(h))).join(" ");
  const named = SME.exec(body);
  const opens_on = m.startDate.slice(0, 10) || null;
  return {
    url: m.url, title: text(dom(title)), programme: text(dom(m.title)) || null, kind: "grant", opens_on,
    planned: opens_on !== null && opens_on > now.toZonedDateTimeISO(WARSAW).toPlainDate().toString(),
    ...deadline,
    regions: null,
    ...(STUDENTS.test(title)
      ? { company: "no" as const, why: "stypendium albo staż dla studentów" }
      : named
        ? { company: "check" as const, why: `opis wymienia firmy („…${body.slice(Math.max(0, named.index - 60), named.index + 80).trim()}…”); sprawdź, czy z Polski` }
        : { company: "check" as const, why: "opis nie mówi jasno, czy firma może składać wniosek; sprawdź też, czy z Polski" }),
    sections: [
      section("Opis i kto może składać wnioski (po angielsku)", m.description),
      section("Jak złożyć wniosek i jak oceniają", m.beneficiaryAdministration),
      section("Terminy", m.duration),
      section("Więcej informacji", m.furtherInformation),
      section("Jaka jest pula środków na nabór wniosków?", m.budget ? `${m.budget} EUR` : ""),
    ].filter((s) => s.text || s.links.length),
    files: [],
  };
}

async function list(http: Searcher, now: Temporal.Instant): Promise<{ items: Item[]; complete: boolean }> {
  const json = (s: string) => new Blob([s], { type: "application/json" });
  const found = new Map<string, Meta>();
  let total = Infinity;
  for (let page = 1; (page - 1) * SIZE < total && page <= MAX_PAGES; page++) {
    const form = new FormData();
    form.set("query", json(QUERY));
    form.set("languages", json('["en"]'));
    const url = new URL(SEARCH);
    for (const [k, v] of Object.entries({ apiKey: "SEDIA", text: "***", pageSize: SIZE, pageNumber: page })) url.searchParams.set(k, String(v));
    const answer = ANSWER.safeParse(ok(await http.search(url.href, form)).json());
    if (!answer.success) throw new OffShape("the search answer");
    total = answer.data.totalResults;
    for (const r of answer.data.results) found.set(r.reference, r.metadata);
  }
  const items = [...found].flatMap(([reference, m]): Item[] => {
    const next = _.minBy(m.deadlineDate.map(time).filter((t) => Temporal.Instant.compare(t.deadline!, now) > 0), "deadline");
    return next ? [{ key: `eu:${reference}`, sha: sha([m, next]), load: async () => grant(m, next, now) }] : [];
  });
  return { items, complete: found.size >= total };
}

export const EU: Source = {
  id: "eu",
  name: "EU Funding & Tenders Portal, Komisja Europejska",
  licence: "CC BY 4.0, dane przetworzone",
  DOMAINS: [HOST],
  SEARCHES: [SEARCH],
  list,
};
