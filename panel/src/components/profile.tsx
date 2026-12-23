import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CheckIcon, PencilIcon } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { postProfile, postRule, type Profile as ProfileView, type ProfilePatch, type RuleBody } from "@/lib/api.ts";
import { ORDER_TYPE, PROVINCE, say, when, whole } from "@/lib/format.ts";
import { cn } from "@/lib/utils";

// --- reading the stored profile (a JSON object: read defensively, it is the person's and the agent's) ---

type Doc = Record<string, unknown>;
const isRecord = (v: unknown): v is Doc => typeof v === "object" && v !== null && !Array.isArray(v);
const at = (d: unknown, path: string): unknown => path.split(".").reduce<unknown>((v, k) => (isRecord(v) ? v[k] : undefined), d);
const str = (d: unknown, path: string) => (typeof at(d, path) === "string" ? (at(d, path) as string) : "");
const strs = (d: unknown, path: string) => {
  const v = at(d, path);
  return Array.isArray(v) ? v.map(String) : [];
};
const numAt = (d: unknown, path: string) => (typeof at(d, path) === "number" ? (at(d, path) as number) : null);

// --- sources (ADR 0006 § 5) ---

type Source = "agent" | "panel" | "domyslne" | "oceny";
const SOURCE: Record<Source, [string, string]> = {
  agent: ["od Ciebie", "bg-opinion-soft text-opinion"],
  panel: ["zmienione w panelu", "bg-ok-soft text-ok"],
  domyslne: ["domyślne, jeszcze nie pytaliśmy", "bg-warn-soft text-warn"],
  oceny: ["z Twoich ocen", "bg-ai-soft text-ai"],
};
function SourceBadge({ s }: { s: Source }) {
  const [label, tone] = SOURCE[s];
  return <span className={cn("rounded-md px-2 py-px text-xs font-semibold whitespace-nowrap", tone)}>{label}</span>;
}
/** One section's source from its key paths: open question first, then a panel edit, else the person through the assistant. */
function sourceOf(p: ProfileView, prefixes: string[]): Source {
  const hits = Object.entries(p.sources).filter(([k]) => prefixes.some((x) => k === x || k.startsWith(x + ".")));
  if (hits.some(([, s]) => s === "domyslne")) return "domyslne";
  if (hits.some(([, s]) => s === "panel")) return "panel";
  return "agent";
}

// --- „Popraw w rozmowie z asystentem”: a ready sentence to paste ---

function AskAssistant({ text, label = "Popraw w rozmowie z asystentem", className }: { text: string; label?: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="ghost"
      className={cn("min-h-11 self-start text-opinion hover:bg-opinion-soft", className)}
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(
          () => setCopied(true),
          () => toast.error("Nie udało się skopiować. Napisz do asystenta: " + text),
        );
      }}
    >
      <span aria-live="polite">{copied ? "Skopiowano: wklej w rozmowie z asystentem" : label}</span>
    </Button>
  );
}

// --- saving ---

function useSave(p: ProfileView, done: () => void) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (patch: Omit<ProfilePatch, "base_version">) => postProfile({ base_version: p.version, ...patch }),
    onSuccess: (r) => {
      toast.success(r.text);
      done();
      void queryClient.invalidateQueries({ queryKey: ["state"] });
    },
    onError: (e) => toast.error("Nie zapisano zmiany.", { description: e.message }),
  });
}

/** A section card: title, source, the view or its form, and the conversation sentence. */
function Section(p: {
  id: string;
  title: string;
  source: Source;
  view: React.ReactNode;
  ask?: string;
  form?: (close: () => void) => React.ReactNode;
  wide?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  return (
    <section aria-labelledby={p.id} className={cn("flex flex-col gap-3 rounded-2xl border bg-card px-5 py-5", p.wide && "col-span-full")}>
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
        <h2 id={p.id} className="flex-auto text-lg font-bold">
          {p.title}
        </h2>
        <SourceBadge s={p.source} />
        {p.form && !editing && (
          <Button variant="outline" className="min-h-10" onClick={() => setEditing(true)}>
            <PencilIcon data-icon="inline-start" />
            Edytuj
          </Button>
        )}
      </div>
      {editing && p.form ? p.form(() => setEditing(false)) : p.view}
      {p.ask && !editing && <AskAssistant text={p.ask} />}
    </section>
  );
}

function Chips({ items, empty = "—" }: { items: string[]; empty?: string }) {
  if (!items.length) return <span className="text-muted-foreground">{empty}</span>;
  return (
    <span className="flex flex-wrap gap-1.5">
      {items.map((x) => (
        <span key={x} className="inline-flex min-h-7 items-center rounded-full border bg-muted px-2.5 text-sm">
          {x}
        </span>
      ))}
    </span>
  );
}

function Pairs({ rows }: { rows: [string, React.ReactNode][] }) {
  return (
    <dl className="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-[minmax(9rem,13rem)_minmax(0,1fr)]">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="mb-1 break-words sm:mb-0">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function Actions({ pending, onCancel }: { pending: boolean; onCancel: () => void }) {
  return (
    <div className="flex flex-wrap gap-2">
      <Button type="submit" className="min-h-11 px-4" disabled={pending}>
        Zapisz
      </Button>
      <Button type="button" variant="outline" className="min-h-11 px-4" onClick={onCancel}>
        Anuluj
      </Button>
    </div>
  );
}

function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <Label className="flex flex-col items-stretch gap-1.5 text-sm font-semibold">
      {label}
      {children}
      {hint && <span className="text-xs font-normal text-muted-foreground">{hint}</span>}
    </Label>
  );
}

const words = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);
const toNumber = (s: string) => (s.trim() === "" ? null : Number(s.replace(/\s/g, "").replace(",", ".")));

// --- the sections' forms ---

function PoolForm({ p, pool, close }: { p: ProfileView; pool: "core" | "explore"; close: () => void }) {
  const [cpv, setCpv] = useState(strs(p.doc, `pools.${pool}.cpv`).join(", "));
  const [kw, setKw] = useState(strs(p.doc, `pools.${pool}.keywords`).join(", "));
  const save = useSave(p, close);
  return (
    <form className="grid gap-3" onSubmit={(e) => {
      e.preventDefault();
      save.mutate({ pools: { [pool]: { cpv: words(cpv), keywords: words(kw) } } });
    }}>
      <Field label="Kody CPV (początki kodów, po przecinku)" hint="np. 72, 48 albo 7226">
        <Input className="min-h-11" value={cpv} onChange={(e) => setCpv(e.target.value)} />
      </Field>
      <Field label="Słowa w tytule (po przecinku)" hint="początki słów: „portal” trafia też „portalu”">
        <Textarea value={kw} onChange={(e) => setKw(e.target.value)} />
      </Field>
      <Actions pending={save.isPending} onCancel={close} />
    </form>
  );
}

function LimitsForm({ p, close }: { p: ProfileView; close: () => void }) {
  const [cap, setCap] = useState(String(numAt(p.doc, "limits.max_contract_pln") ?? ""));
  const [days, setDays] = useState(String(numAt(p.doc, "limits.min_days_left") ?? ""));
  const [cards, setCards] = useState(String(numAt(p.doc, "limits.max_cards") ?? ""));
  const save = useSave(p, close);
  return (
    <form className="grid gap-3" onSubmit={(e) => {
      e.preventDefault();
      const [c, d, k] = [toNumber(cap), toNumber(days), toNumber(cards)];
      save.mutate({ limits: { max_contract_pln: c, ...(d === null ? {} : { min_days_left: d }), ...(k === null ? {} : { max_cards: k }) } });
    }}>
      <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(10rem,1fr))]">
        <Field label="Największy kontrakt (zł netto)" hint="puste = bez limitu">
          <Input className="min-h-11" inputMode="numeric" value={cap} onChange={(e) => setCap(e.target.value)} />
        </Field>
        <Field label="Najmniej dni na ofertę">
          <Input className="min-h-11" inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} />
        </Field>
        <Field label="Przetargów naraz (1–40)">
          <Input className="min-h-11" inputMode="numeric" value={cards} onChange={(e) => setCards(e.target.value)} />
        </Field>
      </div>
      <Actions pending={save.isPending} onCancel={close} />
    </form>
  );
}

function RegionForm({ p, close }: { p: ProfileView; close: () => void }) {
  const [provinces, setProvinces] = useState<string[]>(strs(p.doc, "region.provinces"));
  const [outside, setOutside] = useState<"lower" | "hide">(str(p.doc, "region.outside") === "hide" ? "hide" : "lower");
  const save = useSave(p, close);
  return (
    <form className="grid gap-3" onSubmit={(e) => {
      e.preventDefault();
      save.mutate({ region: provinces.length ? { provinces, outside } : null });
    }}>
      <fieldset className="grid gap-2">
        <legend className="mb-1.5 text-sm font-semibold">Województwa, w których realnie pracujesz (żadne = cała Polska)</legend>
        <div className="grid gap-1 [grid-template-columns:repeat(auto-fill,minmax(12rem,1fr))]">
          {Object.entries(PROVINCE).map(([code, name]) => (
            <Label key={code} className="flex min-h-11 items-center gap-2.5 font-normal">
              <Checkbox
                checked={provinces.includes(code)}
                onCheckedChange={(on) => setProvinces((xs) => (on ? [...xs, code] : xs.filter((x) => x !== code)))}
              />
              {name}
            </Label>
          ))}
        </div>
      </fieldset>
      <fieldset className="grid gap-1">
        <legend className="mb-1.5 text-sm font-semibold">Przetargi spoza tych województw</legend>
        {([["lower", "pokazuj niżej na liście"], ["hide", "ukrywaj"]] as const).map(([v, l]) => (
          <Label key={v} className="flex min-h-11 items-center gap-2.5 font-normal">
            <input type="radio" name="outside" className="size-4 accent-[var(--opinion)]" checked={outside === v} onChange={() => setOutside(v)} />
            {l}
          </Label>
        ))}
      </fieldset>
      <Actions pending={save.isPending} onCancel={close} />
    </form>
  );
}

function TeamForm({ p, close }: { p: ProfileView; close: () => void }) {
  const [f, setF] = useState({
    executor: str(p.doc, "company.executor"),
    competences: str(p.doc, "company.competences"),
    interests: str(p.doc, "company.interests"),
    hours: String(numAt(p.doc, "limits.hours_per_month") ?? ""),
    rate: String(numAt(p.doc, "limits.rate_pln_h") ?? ""),
  });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const save = useSave(p, close);
  return (
    <form className="grid gap-3" onSubmit={(e) => {
      e.preventDefault();
      const [h, r] = [toNumber(f.hours), toNumber(f.rate)];
      save.mutate({
        company: { executor: f.executor, competences: f.competences, interests: f.interests },
        limits: { ...(h === null ? {} : { hours_per_month: h }), ...(r === null ? {} : { rate_pln_h: r }) },
      });
    }}>
      <Field label="Kto wykonuje"><Textarea value={f.executor} onChange={set("executor")} /></Field>
      <Field label="W czym jesteście dobrzy"><Textarea value={f.competences} onChange={set("competences")} /></Field>
      <Field label="Co ciekawe, co nudne"><Textarea value={f.interests} onChange={set("interests")} /></Field>
      <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(10rem,1fr))]">
        <Field label="Godzin w miesiącu"><Input className="min-h-11" inputMode="numeric" value={f.hours} onChange={set("hours")} /></Field>
        <Field label="Stawka (zł/h)"><Input className="min-h-11" inputMode="numeric" value={f.rate} onChange={set("rate")} /></Field>
      </div>
      <Actions pending={save.isPending} onCancel={close} />
    </form>
  );
}

function ReferencesForm({ p, close }: { p: ProfileView; close: () => void }) {
  const [text, setText] = useState(strs(p.doc, "company.references").join("\n"));
  const save = useSave(p, close);
  return (
    <form className="grid gap-3" onSubmit={(e) => {
      e.preventDefault();
      save.mutate({ company: { references: text.split("\n").map((x) => x.trim()).filter(Boolean) } });
    }}>
      <Field label="Referencje, jedna w wierszu" hint="przedmiot i zakres, bez kwot (kwoty i daty do oferty są w teczce firmy)">
        <Textarea rows={5} value={text} onChange={(e) => setText(e.target.value)} />
      </Field>
      <Actions pending={save.isPending} onCancel={close} />
    </form>
  );
}

function ExcludeForm({ p, close }: { p: ProfileView; close: () => void }) {
  const [types, setTypes] = useState<string[]>(strs(p.doc, "exclude.order_types"));
  const save = useSave(p, close);
  return (
    <form className="grid gap-3" onSubmit={(e) => {
      e.preventDefault();
      save.mutate({ exclude: { order_types: types.filter((t): t is "Services" | "Delivery" | "Works" => t in ORDER_TYPE) } });
    }}>
      <fieldset className="grid gap-1">
        <legend className="mb-1.5 text-sm font-semibold">Ukrywaj zawsze</legend>
        {Object.entries(ORDER_TYPE).map(([code, name]) => (
          <Label key={code} className="flex min-h-11 items-center gap-2.5 font-normal">
            <Checkbox checked={types.includes(code)} onCheckedChange={(on) => setTypes((xs) => (on ? [...xs, code] : xs.filter((x) => x !== code)))} />
            {name}
          </Label>
        ))}
      </fieldset>
      <p className="text-sm text-muted-foreground">Resztę (wyjątki, co pokazujemy niżej) zmienisz w rozmowie z asystentem.</p>
      <Actions pending={save.isPending} onCancel={close} />
    </form>
  );
}

// --- the page ---

const KIND: Record<string, string> = { cpv: "rodzaj (CPV)", buyer_id: "zamawiający", keyword: "słowa w tytule" };
const types = (xs: string[]) => xs.map((x) => say(ORDER_TYPE, x)).join(", ");
const authorText = (p: ProfileView) => (p.author === "panel" ? "zmieniona w panelu" : "zmieniona przez asystenta");

/** „W skrócie”: the profile in sentences, from its own values; nothing written by hand. */
function Summary({ p }: { p: ProfileView }) {
  const d = p.doc;
  const core = [...strs(d, "pools.core.keywords").slice(0, 4)];
  const explore = strs(d, "pools.explore.keywords").slice(0, 3);
  const cap = numAt(d, "limits.max_contract_pln");
  const region = strs(d, "region.provinces").map((x) => PROVINCE[x] ?? x);
  const hidden = strs(d, "exclude.order_types");
  const phrases = Object.keys(isRecord(at(d, "exclude.phrases")) ? (at(d, "exclude.phrases") as Doc) : {});
  const executor = str(d, "company.executor");
  return (
    <section aria-label="W skrócie" className="grid gap-3 rounded-2xl border border-opinion bg-opinion-soft px-5 py-5">
      <h2 className="text-xs font-bold tracking-wide text-opinion uppercase">W skrócie</h2>
      <p className="text-lg leading-relaxed text-pretty">
        {executor && <>Wykonawca: <strong>{executor.length > 120 ? executor.slice(0, 120) + "…" : executor}</strong>. </>}
        Szukasz przetargów {core.length ? <>o <strong>{core.join(", ")}</strong></> : "z Twoich kodów CPV"}
        {region.length ? <> w <strong>{region.join(", ")}</strong></> : <> w <strong>całej Polsce</strong></>}
        {cap ? <>, do <strong>{whole(cap)} zł netto</strong></> : <>, <strong>bez limitu wartości</strong></>}
        {explore.length ? <>, i chcesz spróbować <strong>{explore.join(", ")}</strong></> : null}.
        {hidden.length ? <> Nie bierzesz: {types(hidden)}.</> : null}
        {phrases.length ? <> Nie masz uprawnień: {phrases.slice(0, 4).join(", ")}{phrases.length > 4 ? ` i ${phrases.length - 4} innych` : ""}.</> : null}
      </p>
      <p className="flex flex-wrap items-center gap-x-3.5 gap-y-1.5 text-sm text-muted-foreground">
        <span>Skąd to wiemy:</span>
        {(["agent", "panel", "domyslne", "oceny"] as const).map((s) => <SourceBadge key={s} s={s} />)}
      </p>
    </section>
  );
}

/** „Twoja firma” (ADR 0006 § 8, direction A): the profile as sentences and cards with their sources, edited here or in
 * the conversation with the assistant; the rules learned from ratings with „Cofnij”; the questions still open. */
export function Profile({ profile: p }: { profile: ProfileView | null }) {
  if (!p) {
    return (
      <Alert>
        <AlertTitle>Nie masz jeszcze profilu</AlertTitle>
        <AlertDescription>Napisz do asystenta: „Skonfiguruj mój profil przetargów”.</AlertDescription>
      </Alert>
    );
  }
  const d = p.doc;
  const share = (pool: string) => numAt(d, `pools.${pool}.share`);
  const cap = numAt(d, "limits.max_contract_pln");
  const region = strs(d, "region.provinces").map((x) => PROVINCE[x] ?? x);
  const phrases = Object.keys(isRecord(at(d, "exclude.phrases")) ? (at(d, "exclude.phrases") as Doc) : {});
  const refs = strs(d, "company.references");
  const limitSrc = (k: string): Source => p.sources[`limits.${k}`] ?? "agent";
  return (
    <div className="grid gap-5">
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="grid min-w-0 flex-[1_1_32rem] gap-1">
          <p className="text-sm text-muted-foreground">
            Wersja {p.version}, {authorText(p)} {when(p.at)}
          </p>
          <h1 className="text-2xl font-extrabold tracking-tight sm:text-3xl">Twoja firma</h1>
          <p className="text-muted-foreground">Tak asystent widzi Twoją firmę i według tego wybiera przetargi. Coś się nie zgadza? Popraw to.</p>
        </div>
        <AskAssistant text="Zmień mój profil przetargów: " className="border border-opinion-fill bg-opinion-fill px-4 text-opinion-fill-foreground hover:bg-opinion-fill/90" />
      </div>
      <Summary p={p} />
      <div className="grid items-start gap-5 [grid-template-columns:repeat(auto-fit,minmax(min(34rem,100%),1fr))]">
        <Section id="s-core" title="Co robisz" source={sourceOf(p, ["pools.core"])}
          ask="Zmień w moim profilu przetargów, czym się zajmuję: "
          form={(close) => <PoolForm p={p} pool="core" close={close} />}
          view={<>
            {share("core") !== null && <p>To <strong>{Math.round(share("core")! * 100)}% przetargów</strong> na Twojej liście.</p>}
            <Pairs rows={[["Kody CPV", <Chips key="c" items={strs(d, "pools.core.cpv")} />], ["Słowa w tytule", <Chips key="k" items={strs(d, "pools.core.keywords")} />]]} />
          </>} />
        <Section id="s-explore" title="Nowe obszary do spróbowania" source={sourceOf(p, ["pools.explore"])}
          ask="Zmień w moim profilu przetargów nowe obszary do spróbowania: "
          form={(close) => <PoolForm p={p} pool="explore" close={close} />}
          view={<>
            {share("explore") !== null && <p>To <strong>{Math.round(share("explore")! * 100)}% przetargów</strong> na liście.</p>}
            <Pairs rows={[["Kody CPV", <Chips key="c" items={strs(d, "pools.explore.cpv")} />], ["Słowa w tytule", <Chips key="k" items={strs(d, "pools.explore.keywords")} />]]} />
          </>} />
        <Section id="s-limits" title="Wielkość zleceń" source={sourceOf(p, ["limits.max_contract_pln", "limits.min_days_left", "limits.max_cards"])}
          form={(close) => <LimitsForm p={p} close={close} />}
          view={<>
            <Pairs rows={[
              ["Największy kontrakt", <span key="cap" className="flex flex-wrap items-center gap-1.5"><strong>{cap ? `${whole(cap)} zł netto` : "bez limitu"}</strong><SourceBadge s={limitSrc("max_contract_pln")} /></span>],
              ["Najmniej dni na ofertę", <span key="days" className="flex flex-wrap items-center gap-1.5"><strong>{numAt(d, "limits.min_days_left") ?? "—"} dni</strong><SourceBadge s={limitSrc("min_days_left")} /></span>],
              ["Przetargów na liście", <span key="cards" className="flex flex-wrap items-center gap-1.5"><strong>{numAt(d, "limits.max_cards") ?? "—"} naraz</strong><SourceBadge s={limitSrc("max_cards")} /></span>],
            ]} />
            <p className="text-sm text-muted-foreground">Mniejsze przetargi widzisz zawsze; większe niż limit ukrywamy.</p>
          </>} />
        <Section id="s-region" title="Gdzie pracujesz" source={sourceOf(p, ["region"])}
          ask="Chcę dostawać przetargi tylko z województw: "
          form={(close) => <RegionForm p={p} close={close} />}
          view={region.length ? (
            <p><strong>{region.join(", ")}.</strong> Przetargi spoza nich {str(d, "region.outside") === "hide" ? "ukrywamy" : "pokazujemy niżej na liście"}.</p>
          ) : (
            <p><strong>Cała Polska.</strong> Widzisz przetargi z każdego województwa; region ustawisz, gdy dojazd ma znaczenie.</p>
          )} />
        <Section id="s-team" title="Twój zespół i czas" source={sourceOf(p, ["company.executor", "company.competences", "company.interests", "limits.hours_per_month", "limits.rate_pln_h"])}
          ask="Zmień w moim profilu przetargów zespół, czas i stawkę: "
          form={(close) => <TeamForm p={p} close={close} />}
          view={<>
            <Pairs rows={[
              ["Kto wykonuje", str(d, "company.executor") || "—"],
              ["W czym jesteście dobrzy", str(d, "company.competences") || "—"],
              ["Co ciekawe, co nudne", str(d, "company.interests") || "—"],
              ["Czas i stawka", `${numAt(d, "limits.hours_per_month") ?? "—"} godzin w miesiącu, ${numAt(d, "limits.rate_pln_h") ?? "—"} zł/h`],
            ]} />
            <p className="text-sm text-muted-foreground">Z tego asystent liczy, ile godzin zajmie zlecenie i czy się zmieścicie.</p>
          </>} />
        <Section id="s-phrases" title="Uprawnienia, których nie masz" source={sourceOf(p, ["exclude.phrases"])}
          ask="Mam uprawnienia: "
          view={<>
            <p>Przetargi, które ich wymagają, ukrywamy.</p>
            <Chips items={phrases} empty="brak: widzisz przetargi z każdym wymaganiem" />
          </>} />
        <Section id="s-refs" title="Twoje referencje" source={sourceOf(p, ["company.references"])}
          ask="Dodaj do moich referencji: "
          form={(close) => <ReferencesForm p={p} close={close} />}
          view={<>
            {refs.length ? (
              <ul className="grid list-disc gap-1.5 pl-5">{refs.map((r, i) => <li key={i}>{r}</li>)}</ul>
            ) : <p className="text-muted-foreground">Brak referencji.</p>}
            <p className="text-sm text-muted-foreground">Z nich asystent ocenia, czy spełniasz warunek doświadczenia. Kwoty i daty do oferty są w teczce firmy.</p>
          </>} />
        <Section id="s-exclude" title="Czego nie chcesz" source={sourceOf(p, ["exclude.order_types", "exclude.order_types_unless_main_cpv_in_pool", "exclude.main_cpv", "rank"])}
          ask="Zmień w moim profilu przetargów, czego nie chcę: "
          form={(close) => <ExcludeForm p={p} close={close} />}
          view={<Pairs rows={[
            ["Ukrywamy", [types(strs(d, "exclude.order_types")),
              strs(d, "exclude.order_types_unless_main_cpv_in_pool").length ? `${types(strs(d, "exclude.order_types_unless_main_cpv_in_pool"))}, chyba że główny kod CPV jest Twój` : "",
              strs(d, "exclude.main_cpv").length ? `główny CPV ${strs(d, "exclude.main_cpv").join(", ")}` : ""].filter(Boolean).join("; ") || "nic"],
            ["Pokazujemy niżej", [types(strs(d, "rank.penalty_order_types")),
              strs(d, "rank.penalty_cpv").length ? `CPV ${strs(d, "rank.penalty_cpv").join(", ")}` : "",
              strs(d, "rank.penalty_title_keywords").length ? `tytuły z „${strs(d, "rank.penalty_title_keywords").slice(0, 4).join("”, „")}”` : ""].filter(Boolean).join("; ") || "nic"],
          ]} />} />
      </div>
      <Rules p={p} />
      {p.questions.length > 0 && (
        <section aria-labelledby="s-questions" className="flex flex-wrap items-center gap-x-5 gap-y-3 rounded-2xl border bg-card px-5 py-5">
          <div className="grid min-w-0 flex-[1_1_30rem] gap-1">
            <h2 id="s-questions" className="text-lg font-bold">
              Asystent zapyta jeszcze o {p.questions.length} {p.questions.length === 1 ? "rzecz" : p.questions.length < 5 ? "rzeczy" : "rzeczy"}
            </h2>
            <ul className="grid gap-1">{p.questions.map((q) => <li key={q.id}>{q.pytanie}</li>)}</ul>
          </div>
          <AskAssistant text="Zadaj mi następne pytanie do mojego profilu przetargów." label="Odpowiedz w rozmowie z asystentem" className="border border-control" />
        </section>
      )}
    </div>
  );
}

/** „Czego nauczyliśmy się z Twoich ocen”: each exclusion with its card and reason, undone (and restored) here. */
function Rules({ p }: { p: ProfileView }) {
  const queryClient = useQueryClient();
  // the rules undone on this page, with their card's title, until „Przywróć”
  const [undone, setUndone] = useState<Record<string, RuleBody & { title: string | null }>>({});
  const rule = useMutation({
    mutationFn: postRule,
    onSuccess: (r, body) => {
      const k = `${body.card_id} ${body.kind} ${body.value}`;
      setUndone((u) => {
        const next = { ...u };
        if (body.action === "undo") next[k] = { ...body, title: p.rules.find((x) => `${x.card_id} ${x.kind} ${x.value}` === k)?.title ?? null };
        else delete next[k];
        return next;
      });
      toast.success(r.text);
      void queryClient.invalidateQueries({ queryKey: ["state"] });
    },
    onError: (e) => toast.error("Nie udało się zmienić reguły.", { description: e.message }),
  });
  const rows = [...p.rules.map((r) => ({ ...r, gone: false })),
    ...Object.values(undone).filter((u) => !p.rules.some((r) => r.card_id === u.card_id && r.kind === u.kind && r.value === u.value))
      .map((u) => ({ ...u, reason: "", at: "", hidden: 0, gone: true }))];
  return (
    <section aria-labelledby="s-rules" className="grid gap-3 rounded-2xl border bg-card px-5 py-5">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
        <h2 id="s-rules" className="flex-auto text-lg font-bold">Czego nauczyliśmy się z Twoich ocen</h2>
        <SourceBadge s="oceny" />
      </div>
      <p>
        Gdy oceniasz przetarg „Nie interesuje” i podajesz powód, asystent może dodać regułę. Te reguły ukrywają przetargi;
        cofnięta przestaje działać od następnej listy.
      </p>
      {rows.length ? (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[46rem] text-sm">
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground">
                <th scope="col" className="w-1/4 px-2.5 py-2 font-semibold">Ukrywamy</th>
                <th scope="col" className="w-2/5 px-2.5 py-2 font-semibold">Z Twojej oceny</th>
                <th scope="col" className="px-2.5 py-2 text-right font-semibold">Ukryło ostatnio</th>
                <th scope="col" className="px-2.5 py-2 font-semibold">Zmień</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={`${r.card_id} ${r.kind} ${r.value}`} className="border-b last:border-0">
                  <td className="px-2.5 py-2.5"><strong className={cn(r.gone && "line-through")}>{say(KIND, r.kind)}: {r.value}</strong></td>
                  <td className="px-2.5 py-2.5">
                    <span className="block">{r.title ? `„${r.title}”` : r.card_id}</span>
                    {r.at && <span className="text-xs text-muted-foreground">{when(r.at)}{r.reason ? `: „${r.reason}”` : ""}</span>}
                  </td>
                  <td className="px-2.5 text-right">{r.gone ? "—" : r.hidden}</td>
                  <td className="px-2.5">
                    {r.gone ? (
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span aria-live="polite" className="inline-flex items-center gap-1 text-sm font-semibold text-ok"><CheckIcon className="size-4" aria-hidden />Cofnięta</span>
                        <Button variant="ghost" className="min-h-11 text-opinion" disabled={rule.isPending}
                          onClick={() => rule.mutate({ card_id: r.card_id, kind: r.kind, value: r.value, action: "restore" })}>Przywróć</Button>
                      </span>
                    ) : (
                      <Button variant="outline" className="min-h-11" disabled={rule.isPending}
                        onClick={() => rule.mutate({ card_id: r.card_id, kind: r.kind, value: r.value, action: "undo" })}>Cofnij regułę</Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">Jeszcze żadnych reguł: powstają z Twoich ocen „Nie interesuje” z powodem.</p>
      )}
      <p className="text-sm text-muted-foreground">
        Cofnięcie zapisuje nową ocenę tego samego przetargu, bez reguły. Reguły z przetargów spoza dwóch ostatnich list cofniesz w
        rozmowie z asystentem.
      </p>
    </section>
  );
}
