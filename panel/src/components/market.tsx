import { lazy, Suspense, useState } from "react";
import { Link } from "react-router";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import type { Fact, Market as MarketDoc, PanelState, Segment } from "@/lib/api.ts";
import { cardPath, TAB_PATH } from "@/lib/deep-link.ts";
import { amount, month, span, when } from "@/lib/format.ts";
import { cn } from "@/lib/utils";

// the full tables (the markdown rendering of the same document) load only when opened
const Report = lazy(() => import("@/components/report.tsx").then((m) => ({ default: m.Report })));

const TOO_FEW = "za mało danych";
const pct = (x: number) => `${x}%`;
const comma = (x: number) => String(x).replace(".", ",");
const values = (f: Fact): number[] | null => (Array.isArray(f.value) ? f.value : null);
const value = (f: Fact): number | null => (typeof f.value === "number" ? f.value : null);
const OFFERS_SAY = ["1 oferta", "2 oferty", "3 oferty", "4 oferty", "5 ofert", "6 i więcej ofert"];

/** „Rynek” (ADR 0006 § 8, direction A): the six questions of the stored market report for one segment, every chart
 * readable by keyboard and screen reader, the source under each answer, the full tables collapsed. */
export function Market({ state }: { state: PanelState }) {
  const doc = state.market;
  const [key, setKey] = useState<Segment["key"]>("all");
  if (!doc) {
    return state.report ? (
      <Suspense fallback={<Skeleton className="h-40 w-full" />}>
        <Report report={state.report} />
      </Suspense>
    ) : (
      <Alert>
        <AlertTitle>Nie ma jeszcze danych o rynku</AlertTitle>
        <AlertDescription>Przegląd rynku w Twojej branży powstaje w nocy po zapisaniu profilu. Zajrzyj tu jutro.</AlertDescription>
      </Alert>
    );
  }
  const seg = doc.segments.find((s) => s.key === key) ?? doc.segments[0];
  const onList = new Set((state.card_set?.cards ?? []).map((c) => c.card_id));
  return (
    <div className="grid min-w-0 gap-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="grid min-w-0 flex-[1_1_32rem] gap-1.5">
          <p className="text-sm text-muted-foreground">
            Stan z {when(doc.generated_at)}, dla profilu w wersji {doc.profile_version}; przeliczane co noc.
          </p>
          <h1 className="text-2xl font-extrabold tracking-tight sm:text-3xl">Twój rynek</h1>
          <p className="text-muted-foreground">
            Przetargi z Twojej specjalności, ostatnie 12 miesięcy: {span(seg.work.per_month.window)}.
          </p>
        </div>
        {doc.segments.length > 1 && <SegmentSwitch doc={doc} current={seg.key} onPick={setKey} />}
      </div>
      <section aria-label="W skrócie" className="flex flex-wrap items-center gap-x-6 gap-y-3 rounded-2xl border border-opinion bg-opinion-soft px-5 py-4">
        <div className="min-w-0 flex-[1_1_32rem]">
          <h2 className="text-lg font-bold">{seg.headline}</h2>
          <p className="text-sm text-muted-foreground">Poniżej odpowiedzi na sześć pytań, każda z tym, co z niej wynika.</p>
        </div>
        <Link
          to={TAB_PATH.karty}
          className="inline-flex min-h-11 items-center rounded-lg bg-opinion-fill px-4 text-sm font-semibold text-opinion-fill-foreground focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-opinion"
        >
          Otwarte teraz w Twojej specjalności: {value(seg.open) ?? 0}
        </Link>
      </section>
      <div className="grid items-start gap-5 [grid-template-columns:repeat(auto-fit,minmax(min(34rem,100%),1fr))]">
        <Work seg={seg} />
        <Trend seg={seg} />
        <Price seg={seg} />
        <Competition seg={seg} />
        <Buyers seg={seg} onList={onList} />
        <Winners seg={seg} />
      </div>
      <details className="rounded-2xl border bg-card px-5 py-1">
        <summary className="flex min-h-12 cursor-pointer items-center font-semibold">Skąd te liczby</summary>
        <ul className="grid list-disc gap-1.5 pb-4 pl-5 text-sm text-muted-foreground">
          <li>
            Z Biuletynu Zamówień Publicznych (BZP): przetargi z Twojej specjalności według profilu (kody CPV i słowa w tytule
            z części „Co robisz” w zakładce Twoja firma), po Twoich wykluczeniach.
          </li>
          <li>Okno to pełne miesiące kalendarzowe przed dniem raportu; „otwarte teraz” liczymy na chwilę raportu.</li>
          <li>Gdy przypadków jest mniej niż 5, piszemy „{TOO_FEW}” zamiast liczby.</li>
          <li>„≈ przybliżenie” znaczy, że liczbę wyliczamy z założeniem (VAT 23%), a nie wprost z ogłoszenia.</li>
          <li>
            Twój Claude zna te same liczby (narzędzie market_report) i pełne tabele niszy: napisz „pokaż statystyki mojej
            niszy”.
          </li>
        </ul>
      </details>
      {state.report && (
        <details className="rounded-2xl border bg-card px-5 py-1">
          <summary className="flex min-h-12 cursor-pointer items-center font-semibold">Pełne tabele</summary>
          <div className="pb-4">
            <Suspense fallback={<Skeleton className="h-40 w-full" />}>
              <Report report={state.report} />
            </Suspense>
          </div>
        </details>
      )}
    </div>
  );
}

function SegmentSwitch({ doc, current, onPick }: { doc: MarketDoc; current: string; onPick: (k: Segment["key"]) => void }) {
  return (
    <fieldset className="flex flex-wrap gap-1.5">
      <legend className="sr-only">Które przetargi liczyć</legend>
      {doc.segments.map((s) => (
        <button
          key={s.key}
          type="button"
          aria-pressed={s.key === current}
          onClick={() => onPick(s.key)}
          className={cn(
            "inline-flex min-h-11 items-center rounded-lg border border-control bg-card px-4 text-sm font-semibold shadow-xs hover:border-opinion hover:bg-opinion-soft",
            "focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-opinion",
            "aria-pressed:border-opinion-fill aria-pressed:bg-opinion-fill aria-pressed:text-opinion-fill-foreground",
          )}
        >
          {s.label}
        </button>
      ))}
    </fieldset>
  );
}

/** One question's card: the question, the answer, a chart or table, „Co z tego”, the source. */
function Question(p: { n: number; title: string; answer: string; lead?: React.ReactNode; soWhat: string | null; source: string;
  children?: React.ReactNode }) {
  return (
    <article className="grid gap-3.5 rounded-2xl border bg-card p-5" aria-labelledby={`q${p.n}`}>
      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {p.n}. {p.title}
      </p>
      <h3 id={`q${p.n}`} className="text-xl leading-snug font-bold">
        {p.answer}
      </h3>
      {p.lead && <div className="text-sm text-muted-foreground">{p.lead}</div>}
      {p.children}
      {p.soWhat && (
        <p className="rounded-lg bg-muted px-3 py-2.5 text-sm">
          <strong>Co z tego:</strong> {p.soWhat.charAt(0).toUpperCase() + p.soWhat.slice(1)}
        </p>
      )}
      <p className="text-xs text-muted-foreground">{p.source}</p>
    </article>
  );
}

const source = (f: Fact, extra = "") =>
  `Źródło: ${f.src.replace(/^za mało danych \(n=\d+\): /, "")}, ${span(f.window)}, n = ${f.n}${extra}.`;

/** Bars as buttons: each has its own `aria-label`; hover, focus or a click reads it out in the live line above. */
function Bars(p: { values: number[]; labels: string[]; say: (i: number) => string; top?: (i: number) => string; start?: number;
  gap?: string }) {
  const [on, setOn] = useState(p.start ?? p.values.indexOf(Math.max(...p.values)));
  const max = Math.max(...p.values, 1);
  return (
    <div className="grid gap-1.5">
      <p aria-live="polite" className="min-h-5 text-sm font-semibold">
        {p.say(on)}
      </p>
      <div className={cn("flex h-36 border-b border-control", p.gap ?? "gap-1")}>
        {p.values.map((v, i) => (
          <button
            key={i}
            type="button"
            aria-label={p.say(i)}
            onMouseEnter={() => setOn(i)}
            onFocus={() => setOn(i)}
            onClick={() => setOn(i)}
            className="flex h-full min-w-0 flex-1 flex-col items-stretch justify-end rounded-md hover:bg-muted focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-opinion"
          >
            {p.top && <span className="text-center text-xs font-semibold">{p.top(i)}</span>}
            <span
              className={cn("block rounded-t", i === on ? "bg-opinion" : "bg-opinion/45")}
              style={{ height: `${Math.round((v / max) * (p.top ? 80 : 100))}%` }}
            />
          </button>
        ))}
      </div>
      <div aria-hidden className={cn("flex", p.gap ?? "gap-1")}>
        {p.labels.map((l, i) => (
          <span key={i} className="min-w-0 flex-1 text-center text-[11px] text-muted-foreground">
            {l}
          </span>
        ))}
      </div>
    </div>
  );
}

const fewText = (f: Fact) => <p className="text-sm text-muted-foreground">Za mało danych (n = {f.n}).</p>;

function Work({ seg }: { seg: Segment }) {
  const w = seg.work;
  const counts = values(w.per_month);
  const q = values(w.value_quartiles);
  return (
    <Question n={1} title="Czy jest dość pracy?" answer={w.answer} soWhat={w.so_what} source={source(w.per_month, ". Wartość to szacunek zamawiającego netto")}
      lead={q && `Połowa ma szacunek między ${amount(q[0])} a ${amount(q[1])} netto.`}>
      {counts && counts.some((x) => x > 0) ? (
        <Bars values={counts} start={counts.length - 1} labels={w.months.map((m) => month(m).slice(0, 3))}
          say={(i) => `${month(w.months[i], true)}: ${counts[i]} przetargów`} />
      ) : fewText(w.per_month)}
    </Question>
  );
}

function Trend({ seg }: { seg: Segment }) {
  const t = seg.trend;
  const cur = values(t.current) ?? [0, 0, 0, 0];
  const prev = values(t.previous) ?? [0, 0, 0, 0];
  const max = Math.max(...cur, ...prev, 1);
  return (
    <Question n={2} title="Czy rynek rośnie?" answer={t.answer} soWhat={t.so_what} source={source(t.change_pct)}
      lead="Przetargi w kolejnych trzech miesiącach, ostatni rok obok poprzedniego.">
      <div className="grid gap-1.5">
        <p className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
          <span className="inline-flex items-center gap-1.5"><span aria-hidden className="size-3 rounded-sm bg-muted-foreground/50" />rok wcześniej</span>
          <span className="inline-flex items-center gap-1.5"><span aria-hidden className="size-3 rounded-sm bg-opinion" />ostatnie 12 miesięcy</span>
        </p>
        <div className="flex h-36 gap-4 border-b border-control">
          {t.quarters.map((label, i) => (
            <div key={label} className="flex h-full min-w-0 flex-1 items-end gap-0.5">
              <span className="sr-only">{`${label}: ${cur[i]} przetargów, rok wcześniej ${prev[i]}`}</span>
              {[[prev[i], "bg-muted-foreground/50", ""], [cur[i], "bg-opinion", "font-bold"]].map(([v, bg, weight], j) => (
                <span key={j} aria-hidden className="flex h-full flex-1 flex-col justify-end">
                  <span className={cn("text-center text-[11px]", weight || "text-muted-foreground")}>{v}</span>
                  <span className={cn("block rounded-t", bg as string)} style={{ height: `${Math.round(((v as number) / max) * 82)}%` }} />
                </span>
              ))}
            </div>
          ))}
        </div>
        <div aria-hidden className="flex gap-4">
          {t.quarters.map((label) => (
            <span key={label} className="min-w-0 flex-1 text-center text-xs text-muted-foreground">{label}</span>
          ))}
        </div>
      </div>
    </Question>
  );
}

function Price({ seg }: { seg: Segment }) {
  const p = seg.price;
  const shares = values(p.shares);
  const median = value(p.ratio_median);
  return (
    <Question n={3} title="Jaką cenę dać?" answer={p.answer} soWhat={p.so_what} source={source(p.shares, " rozstrzygnięć ze znanym szacunkiem")}
      lead={
        <span className="flex flex-wrap items-center gap-1.5">
          <span>Cena zwycięzcy jako część szacunku netto, wygrane przetargi.</span>
          {p.shares.estimate && <span className="rounded-md bg-warn-soft px-2 text-xs font-semibold text-warn">≈ przybliżenie: odliczamy VAT 23%</span>}
        </span>
      }>
      {shares ? (
        <Bars values={shares} labels={p.buckets} gap="gap-2" top={(i) => pct(shares[i])}
          start={median === null ? undefined : median < 60 ? 0 : median < 70 ? 1 : median < 80 ? 2 : median < 90 ? 3 : median <= 100 ? 4 : 5}
          say={(i) => `Cena ${p.buckets[i]} szacunku: ${shares[i]}% wygranych`} />
      ) : fewText(p.shares)}
    </Question>
  );
}

function Competition({ seg }: { seg: Segment }) {
  const c = seg.competition;
  const shares = values(c.shares);
  return (
    <Question n={4} title="Ilu masz konkurentów?" answer={c.answer} soWhat={c.so_what} source={source(c.shares, " przetargów ze znaną liczbą ofert")}
      lead="Ile ofert wpłynęło, odsetek przetargów.">
      {shares ? (
        <Bars values={shares} labels={c.buckets} gap="gap-2" start={0} top={(i) => pct(shares[i])}
          say={(i) => `${OFFERS_SAY[i]}: ${shares[i]}% przetargów`} />
      ) : fewText(c.shares)}
    </Question>
  );
}

function Buyers({ seg, onList }: { seg: Segment; onList: Set<string> }) {
  const b = seg.buyers;
  return (
    <Question n={5} title="Kto kupuje?" answer={b.answer} soWhat={b.so_what}
      source={`Źródło: BZP, ogłoszenia o zamówieniu i o wyniku, ${span(b.window)}. „Typowo” = mediana szacunku netto.`}
      lead="Od najczęściej kupujących w Twojej specjalności.">
      {b.rows.length > 0 && (
        <div className="-mx-2.5 overflow-x-auto">
          <table className="w-full min-w-[32rem] text-sm">
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground">
                <th scope="col" className="w-2/5 px-2.5 py-2 font-semibold">Zamawiający</th>
                <th scope="col" className="px-2.5 py-2 text-right font-semibold">Przetargi w roku</th>
                <th scope="col" className="px-2.5 py-2 text-right font-semibold">Typowo</th>
                <th scope="col" className="px-2.5 py-2 text-right font-semibold">Ofert</th>
                <th scope="col" className="px-2.5 py-2 font-semibold">Otwarte teraz</th>
              </tr>
            </thead>
            <tbody>
              {b.rows.map((r) => {
                const listed = r.open.find((o) => onList.has(o.card_id));
                const label = `${r.open.length} ${r.open.length === 1 ? "otwarty" : "otwarte"}`;
                return (
                  <tr key={r.id ?? r.name} className="border-b last:border-0">
                    <th scope="row" className="px-2.5 py-2.5 text-left font-semibold break-words">{r.name ?? r.id ?? "—"}</th>
                    <td className="px-2.5 text-right">{r.notices}</td>
                    <td className="px-2.5 text-right whitespace-nowrap">{amount(r.value_median)}</td>
                    <td className="px-2.5 text-right">{r.offers_median === null ? "—" : comma(r.offers_median)}</td>
                    <td className="px-2.5">
                      {!r.open.length ? (
                        <span className="text-muted-foreground">brak</span>
                      ) : listed ? (
                        <Link to={cardPath(listed.card_id)} className="inline-flex min-h-11 items-center font-semibold text-opinion underline-offset-4 hover:underline">
                          {label} →
                        </Link>
                      ) : (
                        <span>{label} <span className="text-muted-foreground">(poza listą)</span></span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Question>
  );
}

function Winners({ seg }: { seg: Segment }) {
  const w = seg.winners;
  return (
    <Question n={6} title="Kto wygrywa?" answer={w.answer} soWhat={w.so_what} source={source(w.top5_share, " wygranych")}
      lead="Udział w wygranych przetargach, pięć firm z największą liczbą wygranych. Pełny pasek = 25%.">
      {w.rows.length > 0 && (
        <ol className="grid gap-2.5">
          {w.rows.map((r) => (
            <li key={`${r.nip}-${r.name}`} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_4.5rem] items-center gap-3">
              <span className="truncate text-sm font-semibold" title={r.name ?? undefined}>{r.name ?? r.nip ?? "—"}</span>
              <span aria-hidden className="h-3.5 overflow-hidden rounded bg-muted">
                <span className="block h-full rounded bg-opinion" style={{ width: `${Math.min(100, r.share * 4)}%` }} />
              </span>
              <span className="text-right text-sm"><strong>{pct(r.share)}</strong> <span className="text-muted-foreground">({r.wins})</span></span>
            </li>
          ))}
        </ol>
      )}
    </Question>
  );
}
