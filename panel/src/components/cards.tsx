import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ErrorBoundary } from "react-error-boundary";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertCircleIcon, ArrowLeftIcon, CheckCircle2Icon, ChevronDownIcon, ChevronUpIcon, CircleIcon, ExternalLinkIcon, KeyboardIcon, LinkIcon, RefreshCwIcon, SparklesIcon, XCircleIcon } from "lucide-react";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Kbd } from "@/components/ui/kbd";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Textarea } from "@/components/ui/textarea";
import { Toggle } from "@/components/ui/toggle";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { postFeedback, postRecommendations, type FeedbackBody, type PanelCard, type PanelState } from "@/lib/api.ts";
import { CONDITIONS, DECISION, ELIGIBILITY, ORDER_TYPE, POOL, PROVINCE, num, platformName, safeUrl, say, when } from "@/lib/format.ts";
import { TAB_PATH, cardPath } from "@/lib/deep-link.ts";
import { DECISION_TONE, ELIGIBILITY_TONE, FILTERS, deadlineTile, displayTitle, groups, isRated, nextUnrated, opinionSummary, step, tone, type Filter, type Tone } from "@/lib/inbox.ts";
import { cn } from "@/lib/utils.ts";

type Verdict = NonNullable<FeedbackBody["verdict"]>;
type CanBid = NonNullable<FeedbackBody["can_bid"]>;
type CardSet = NonNullable<PanelState["card_set"]>;

// a signal's colour (index.css tokens): text on the surface, and the soft fill of its section
const TEXT: Record<Tone, string> = { ok: "text-ok", warn: "text-warn", bad: "text-bad", muted: "text-muted-foreground" };
const FILL: Record<Tone, string> = { ok: "bg-ok-soft", warn: "bg-warn-soft", bad: "bg-bad-soft", muted: "bg-muted" };
const ICON: Record<Tone, typeof CheckCircle2Icon> = { ok: CheckCircle2Icon, warn: AlertCircleIcon, bad: XCircleIcon, muted: CircleIcon };

// what can be clicked has a visible edge; a chosen rating is filled with the opinion's blue, in light and dark
const CONTROL = "min-h-11 border border-control px-4";
const PRESSED = "data-[pressed]:border-opinion-fill data-[pressed]:bg-opinion-fill data-[pressed]:text-opinion-fill-foreground";
// the filter: one segmented row on a muted track (two by two in a narrow list), the chosen one filled like a rating
const SEGMENT = "min-h-11 min-w-0 flex-auto gap-1 rounded-md px-1.5 text-[0.8125rem] text-muted-foreground hover:bg-card hover:text-foreground lg:min-h-9";

// below lg the list and a tender's details are two views; at lg and above they sit side by side
const WIDE = "(min-width: 1024px)";
const HIGHLIGHT_MS = 2500;

/** „Przetargi”: the latest list as an inbox (compact rows, one tender's details beside them), rated with the mouse or
 * the keyboard; „Wygeneruj rekomendacje” asks for a new set. `card`: the tender the address names (`/panel/przetargi/<id>`),
 * selected; `arrived`: the one the visit opened on (a link from the assistant or a note), scrolled to and highlighted once. */
export function Cards({ state, card = null, arrived = null }: { state: PanelState; card?: string | null; arrived?: string | null }) {
  const set = state.card_set;
  const queryClient = useQueryClient();
  const generate = useMutation({
    mutationFn: postRecommendations,
    onMutate: () => toast.loading("Szukam przetargów dla Twojego profilu. To może potrwać do kilku minut; nie zamykaj strony.", { id: "generate" }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["state"] });
      toast.success("Gotowe: nowa lista na dziś.", { id: "generate" });
    },
    onError: (e) => toast.error("Nie udało się wygenerować rekomendacji.", { id: "generate", description: e.message }),
  });
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="grid gap-1">
          <h2 className="text-xl font-semibold">Przetargi dla Ciebie</h2>
          {set ? (
            <p className="text-sm text-muted-foreground">
              Lista z {when(set.generated_at)} · dane BZP do {when(set.data_as_of)} · analiza AI gotowa: {set.judgements.assessed}, czeka:{" "}
              {set.judgements.awaiting}
            </p>
          ) : (
            <p className="text-sm text-muted-foreground">Nie ma jeszcze listy na dziś.</p>
          )}
        </div>
        <Button
          className="min-h-11 px-4"
          disabled={!state.profile || generate.isPending}
          title={state.profile ? undefined : "Najpierw zapisz profil w rozmowie z asystentem."}
          onClick={() => generate.mutate()}
        >
          <RefreshCwIcon data-icon="inline-start" className={generate.isPending ? "animate-spin" : undefined} />
          {generate.isPending ? "Generuję…" : "Wygeneruj rekomendacje"}
        </Button>
      </div>
      {set ? (
        <Inbox set={set} card={card} arrived={arrived} />
      ) : (
        <Alert>
          <AlertTitle>{state.profile ? "Nie ma jeszcze listy na dziś" : "Najpierw profil"}</AlertTitle>
          <AlertDescription>
            {state.profile
              ? "Kliknij „Wygeneruj rekomendacje” albo poproś o nie asystenta."
              : "Napisz do asystenta „Skonfiguruj mój profil przetargów” (zakładka Połącz asystenta AI). Potem wygeneruj rekomendacje."}
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}

/** Below lg, where a tender's details are their own view: focus and scroll follow them there. */
const phone = (): "detail" | null => (window.matchMedia(WIDE).matches ? null : "detail");

/** A key typed into a field is text, never a shortcut. */
const typing = (t: EventTarget | null) => t instanceof Element && t.closest("input, textarea, select, [contenteditable='true']") !== null;

function Inbox({ set, card, arrived }: { set: CardSet; card: string | null; arrived: string | null }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const known = (id: string | null) => (id !== null && set.cards.some((c) => c.card_id === id) ? id : null);
  const linked = known(arrived);
  const selected = known(card); // the address is the selection: back and forward walk it, a note keeps it
  const missing = card !== null && selected === null;
  const detailOpen = selected !== null; // below lg: a tender in the address is its own view, the list is /przetargi
  const [filter, setFilter] = useState<Filter>("all");
  const [autoNext, setAutoNext] = useState(true);
  const [highlight, setHighlight] = useState(linked);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const rows = useRef(new Map<string, HTMLButtonElement>());
  const detail = useRef<HTMLHeadingElement>(null);
  const comment = useRef<HTMLTextAreaElement>(null);
  const top = useRef<HTMLDivElement>(null);
  const moved = useRef<"row" | "detail" | null>(null); // where focus goes after the selection changed
  const last = useRef<string | null>(null); // the tender the phone's details were on, focused again in the list

  const { todo, done } = groups(set.cards, filter);
  const order = [...todo, ...done];
  const current = order.find((c) => c.card_id === selected) ?? order[0] ?? null;
  const draftOf = (c: PanelCard) => drafts[c.card_id] ?? c.ocena?.reason ?? "";

  // one rating at a time (the server refuses a second call in flight); the list moves at once, a refusal undoes it
  const save = useMutation({
    mutationFn: postFeedback,
    scope: { id: "feedback" },
    onMutate: async (body) => {
      await queryClient.cancelQueries({ queryKey: ["state"] });
      const before = queryClient.getQueryData<PanelState>(["state"]);
      if (before?.card_set) {
        const cards = before.card_set.cards.map((c) =>
          c.card_id !== body.card_id
            ? c
            : {
                ...c,
                ocena: {
                  verdict: body.verdict ?? c.ocena?.verdict ?? null,
                  can_bid: body.can_bid ?? c.ocena?.can_bid ?? null,
                  reason: body.reason ?? c.ocena?.reason ?? "",
                  at: new Date().toISOString(),
                },
              },
        );
        queryClient.setQueryData<PanelState>(["state"], { ...before, card_set: { ...before.card_set, cards } });
      }
      return { before };
    },
    onError: (e, _body, ctx) => {
      if (ctx?.before) queryClient.setQueryData(["state"], ctx.before);
      toast.error("Nie zapisano opinii.", { description: e.message });
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["state"] }),
  });

  // a click is a step in the history; a key or the move after a rating replaces it, so back leaves the list in one step
  const select = (id: string | null, then: "row" | "detail" | null = null, replace = true) => {
    if (!id) return;
    moved.current = then;
    void navigate(cardPath(id), { replace });
  };

  const rate = (card: PanelCard, over: { verdict?: Verdict; can_bid?: CanBid }, from: "row" | "detail" | null) => {
    const o = card.ocena;
    save.mutate({
      card_id: card.card_id,
      ...(o?.verdict ? { verdict: o.verdict } : {}),
      ...(o?.can_bid ? { can_bid: o.can_bid } : {}),
      ...over,
      reason: draftOf(card).trim(),
    });
    const said = opinionSummary({ verdict: over.verdict ?? o?.verdict ?? null, can_bid: over.can_bid ?? o?.can_bid ?? null, reason: "", at: "" });
    if (over.verdict && autoNext) {
      const next = nextUnrated(order, card.card_id);
      toast.success(`Zapisano: ${said}.`, { description: next ? "Przechodzę do następnego przetargu bez opinii." : "To był ostatni przetarg bez Twojej opinii." });
      if (next) select(next, from);
    }
  };

  const saveComment = (card: PanelCard) =>
    save.mutate({
      card_id: card.card_id,
      ...(card.ocena?.verdict ? { verdict: card.ocena.verdict } : {}),
      ...(card.ocena?.can_bid ? { can_bid: card.ocena.can_bid } : {}),
      reason: draftOf(card).trim(),
    });

  const open = (id: string) => select(id, window.matchMedia(WIDE).matches ? null : "detail", false);
  const back = () => {
    if (current) last.current = current.card_id;
    moved.current = "row";
    void navigate(TAB_PATH.karty);
  };

  // the keyboard (shown in the hint): never while typing, never with a modifier, never what a widget already handled
  const onKey = useEffectEvent((e: KeyboardEvent) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || typing(e.target) || !current) return;
    const wide = window.matchMedia(WIDE).matches;
    const key = e.key.toLowerCase();
    if (key === "escape" && !wide && detailOpen) {
      e.preventDefault();
      back();
      return;
    }
    const move = { arrowdown: 1, j: 1, arrowup: -1, k: -1 } as const;
    if (key in move) {
      e.preventDefault();
      const to = step(order, current.card_id, move[key as keyof typeof move]);
      select(to, wide || !detailOpen ? "row" : "detail");
      return;
    }
    if (!wide && !detailOpen) return; // rating needs the tender in view
    const verdict: Record<string, Verdict> = { i: "good", n: "bad" };
    const canBid: Record<string, CanBid> = { "1": "tak", "2": "nie", "3": "nie_wiem" };
    if (verdict[key] || canBid[key]) {
      e.preventDefault();
      rate(current, verdict[key] ? { verdict: verdict[key] } : { can_bid: canBid[key] }, wide ? "row" : "detail");
    } else if (key === "c") {
      e.preventDefault();
      comment.current?.focus();
    }
  });
  useEffect(() => {
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // focus follows the selection only when the person moved it (keys, the phone's back), never on a mouse click
  const currentId = current?.card_id ?? null;
  useEffect(() => {
    const to = moved.current;
    moved.current = null;
    const row = to === "row" ? (detailOpen ? currentId : (last.current ?? currentId)) : null;
    if (row) rows.current.get(row)?.focus();
    if (to === "detail") {
      top.current?.scrollIntoView({ block: "start" });
      detail.current?.focus({ preventScroll: true });
    }
  }, [currentId, detailOpen]);

  // a link from the conversation: its row scrolled to and ringed for a moment, its details focused for a screen reader
  useEffect(() => {
    if (!linked) return;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    rows.current.get(linked)?.scrollIntoView({ block: "nearest", behavior: still ? "auto" : "smooth" });
    top.current?.scrollIntoView({ block: "start", behavior: still ? "auto" : "smooth" });
    detail.current?.focus({ preventScroll: true });
    const t = window.setTimeout(() => setHighlight(null), HIGHLIGHT_MS);
    return () => window.clearTimeout(t);
  }, [linked]);

  const counts = Object.fromEntries(Object.entries(FILTERS).map(([k, f]) => [k, set.cards.filter(f.keep).length]));
  const rated = set.cards.filter(isRated).length;
  const row = (c: PanelCard) => (
    <li key={c.card_id} className="min-w-0">
      {/* one card the panel cannot draw (an older stored format) never blanks the whole list */}
      <ErrorBoundary fallback={<p className="rounded-md border p-3 text-sm text-muted-foreground">{c.title}: nie udało się pokazać tej karty. Poproś asystenta o nowe przetargi.</p>}>
        <Row
          card={c}
          selected={c.card_id === current?.card_id}
          implicit={selected === null}
          highlight={c.card_id === highlight}
          arrived={c.card_id === linked}
          onPick={() => open(c.card_id)}
          ref={(el) => {
            if (el) rows.current.set(c.card_id, el);
            else rows.current.delete(c.card_id);
          }}
        />
      </ErrorBoundary>
    </li>
  );

  return (
    <div className="grid gap-4">
      {missing && (
        <Alert>
          <AlertTitle>Tego przetargu nie ma na obecnej liście</AlertTitle>
          <AlertDescription>Link prowadzi do przetargu z wcześniejszej listy. Zapytaj o niego asystenta albo wybierz przetarg z listy poniżej.</AlertDescription>
        </Alert>
      )}
    <div ref={top} className="grid scroll-mt-4 items-start gap-6 lg:grid-cols-[minmax(22rem,5fr)_minmax(0,7fr)]">
      <section
        aria-label="Lista przetargów"
        className={cn("@container flex min-w-0 flex-col gap-4 rounded-2xl border bg-card p-4 shadow-xs lg:sticky lg:top-4 lg:h-[calc(100svh-2rem)]", detailOpen && "max-lg:hidden")}
      >
        <div className="flex items-center justify-between gap-2 px-1">
          <h3 className="font-semibold">Do przejrzenia</h3>
          <span className="flex items-center gap-1 text-sm text-muted-foreground">
            opinia: {rated} z {set.cards.length}
            <Shortcuts />
          </span>
        </div>
        <ToggleGroup
          value={[filter]}
          onValueChange={(v) => v[0] && setFilter(v[0] as Filter)}
          aria-label="Filtr przetargów"
          spacing={1}
          className="grid w-full grid-cols-2 rounded-lg bg-muted p-1 @[26rem]:flex"
        >
          {Object.entries(FILTERS).map(([k, f]) => (
            <ToggleGroupItem key={k} value={k} className={cn(SEGMENT, PRESSED)}>
              <span className="truncate">{f.label}</span>
              <span className="tabular-nums opacity-75">{counts[k]}</span>
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        {/* the list scrolls inside the sticky column at lg; its rows wrap to the column's width, never wider */}
        <div className="-mx-2 flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain px-2 pb-1">
          {todo.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <h4 className="px-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">Do decyzji · {todo.length}</h4>
              <ul className="flex flex-col gap-1">{todo.map(row)}</ul>
            </div>
          )}
          {done.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <h4 className="px-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">Z Twoją opinią · {done.length}</h4>
              <ul className="flex flex-col gap-1">{done.map(row)}</ul>
            </div>
          )}
          {order.length === 0 && <p className="p-2 text-sm text-muted-foreground">Brak przetargów w tym filtrze.</p>}
        </div>
      </section>
      {current && (
        <div className={cn("min-w-0", !detailOpen && "max-lg:hidden")}>
          <ErrorBoundary
            resetKeys={[current.card_id]}
            fallback={<p className="rounded-md border p-3 text-sm text-muted-foreground">{current.title}: nie udało się pokazać szczegółów tej karty. Poproś asystenta o nowe przetargi.</p>}
          >
            <Detail
              key={current.card_id}
              card={current}
              position={order.indexOf(current) + 1}
              total={order.length}
              highlight={current.card_id === highlight}
              arrived={current.card_id === linked}
              heading={detail}
              comment={comment}
              draft={draftOf(current)}
              onDraft={(v) => setDrafts((d) => ({ ...d, [current.card_id]: v }))}
              saving={save.isPending && save.variables?.card_id === current.card_id}
              onRate={(over) => rate(current, over, phone())}
              onSaveComment={() => saveComment(current)}
              autoNext={autoNext}
              onAutoNext={setAutoNext}
              onPrev={() => select(step(order, current.card_id, -1), phone())}
              onNext={() => select(step(order, current.card_id, 1), phone())}
              onBack={back}
            />
          </ErrorBoundary>
        </div>
      )}
    </div>
    </div>
  );
}

/** The keyboard, behind a small button (lg only, where the keys work beside the list). */
function Shortcuts() {
  const keys: { what: string; k: string[]; or?: string[] }[] = [
    { what: "poprzedni, następny", k: ["↑", "↓"], or: ["K", "J"] },
    { what: "interesuje mnie", k: ["I"] },
    { what: "nie interesuje", k: ["N"] },
    { what: "mogę startować: tak, nie, nie wiem", k: ["1", "2", "3"] },
    { what: "komentarz", k: ["C"] },
  ];
  const kbds = (ks: string[]) => ks.map((x) => <Kbd key={x}>{x}</Kbd>);
  return (
    <Popover>
      <PopoverTrigger
        render={<Button variant="ghost" size="icon-sm" className="max-lg:hidden" aria-label="Skróty klawiszowe" title="Skróty klawiszowe" />}
      >
        <KeyboardIcon />
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80">
        <p className="text-sm font-semibold">Skróty klawiszowe</p>
        <dl className="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-2 text-sm">
          {keys.map(({ what, k, or }) => (
            <div key={what} className="contents">
              <dt className="flex items-center gap-1">
                {kbds(k)}
                {or && <span className="px-0.5 text-xs text-muted-foreground">lub</span>}
                {or && kbds(or)}
              </dt>
              <dd className="text-muted-foreground">{what}</dd>
            </div>
          ))}
        </dl>
        <p className="text-xs text-muted-foreground">Nie działają, gdy piszesz w polu komentarza.</p>
      </PopoverContent>
    </Popover>
  );
}

function Signal({ t, icon: Icon, children }: { t: Tone; icon: typeof CheckCircle2Icon; children: React.ReactNode }) {
  return (
    <span className={cn("inline-flex items-center gap-1", TEXT[t])}>
      <Icon className="size-3.5 shrink-0" aria-hidden />
      {children}
    </span>
  );
}

function DayTile({ left, className }: { left: unknown; className?: string }) {
  const d = deadlineTile(left);
  return (
    <span className={cn("flex w-14 shrink-0 flex-col items-center rounded-md py-1.5 leading-tight", d.urgent ? "bg-urgent-soft text-urgent" : "bg-muted text-foreground", className)}>
      <span className="text-lg font-bold tabular-nums">{d.big}</span>
      <span className="text-center text-[0.7rem] font-semibold">{d.small}</span>
    </span>
  );
}

function Row({ card, selected, implicit, highlight, arrived, onPick, ref }: {
  card: PanelCard;
  selected: boolean;
  /** Selected only because nothing is in the address: shown beside the details (lg), not in the phone's bare list. */
  implicit: boolean;
  highlight: boolean;
  arrived: boolean;
  onPick: () => void;
  ref: React.Ref<HTMLButtonElement>;
}) {
  const req = tone(ELIGIBILITY_TONE, card.kwalifikacja?.werdykt);
  const ai = tone(DECISION_TONE, card.decision.value);
  const opinion = opinionSummary(card.ocena);
  const left = card.metrics.days_left?.value;
  return (
    <button
      ref={ref}
      type="button"
      onClick={onPick}
      aria-current={selected ? "true" : undefined}
      className={cn(
        "flex min-h-11 w-full min-w-0 scroll-my-2 gap-3.5 rounded-xl border border-transparent px-3 py-3 text-left outline-none transition-shadow hover:border-border hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring",
        selected && !implicit && "border-opinion bg-opinion-soft hover:border-opinion hover:bg-opinion-soft",
        selected && implicit && "lg:border-opinion lg:bg-opinion-soft lg:hover:border-opinion lg:hover:bg-opinion-soft",
        highlight && "ring-3 ring-opinion ring-offset-2 ring-offset-card",
      )}
    >
      <DayTile left={left} className="self-start" />
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="line-clamp-3 text-sm leading-snug font-semibold break-words" title={card.title ?? undefined}>
          {card.title ? displayTitle(card.title) : card.bzp_number}
        </span>
        <span className="truncate text-[0.8125rem] text-muted-foreground" title={card.buyer.name ?? undefined}>
          {card.buyer.name ?? "—"}
        </span>
        <span className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 text-xs font-semibold">
          <Signal t={req} icon={ICON[req]}>{say(ELIGIBILITY, card.kwalifikacja?.werdykt ?? "niejasne")}</Signal>
          <span className={cn("inline-flex items-center gap-1", TEXT[ai])}>
            <SparklesIcon className="size-3.5 shrink-0 text-ai" aria-hidden />
            <span className="sr-only">Analiza AI: </span>
            {say(DECISION, card.decision.value)}
          </span>
          {opinion && (
            <span className="inline-flex items-center gap-1 text-opinion">
              <span className="size-2 rounded-full bg-current" aria-hidden />
              <span className="sr-only">Twoja opinia: </span>
              {opinion}
            </span>
          )}
          {typeof card.zrodlo === "string" && <span className="text-muted-foreground">Baza Konkurencyjności</span>}
          {arrived && <span className="text-opinion">z linku</span>}
        </span>
      </span>
    </button>
  );
}

function wadiumText(w: PanelCard["wadium"]): string {
  if (w.required === false) return "nie";
  if (!w.required) return "brak informacji";
  return w.amount ? num(w.amount) : (w.text ?? "wymagane");
}

type DetailProps = {
  card: PanelCard;
  position: number;
  total: number;
  highlight: boolean;
  arrived: boolean;
  heading: React.Ref<HTMLHeadingElement>;
  comment: React.Ref<HTMLTextAreaElement>;
  draft: string;
  onDraft: (v: string) => void;
  saving: boolean;
  onRate: (over: { verdict?: Verdict; can_bid?: CanBid }) => void;
  onSaveComment: () => void;
  autoNext: boolean;
  onAutoNext: (v: boolean) => void;
  onPrev: () => void;
  onNext: () => void;
  onBack: () => void;
};

function Detail(p: DetailProps) {
  const { card } = p;
  const m = card.metrics;
  const left = m.days_left?.value;
  const tile = deadlineTile(left);
  const url = safeUrl(card.platform_url);
  const werdykt = card.kwalifikacja?.werdykt ?? "niejasne";
  const req = tone(ELIGIBILITY_TONE, werdykt);
  const ai = tone(DECISION_TONE, card.decision.value);
  const ReqIcon = ICON[req];
  const bk = typeof card.zrodlo === "string";
  const copy = async () => {
    const link = `${window.location.origin}/panel${cardPath(card.card_id)}`;
    try {
      await navigator.clipboard.writeText(link);
      toast.success("Skopiowano link do tego przetargu.");
    } catch {
      toast.error("Nie udało się skopiować linku.", { description: link });
    }
  };
  return (
    <article
      aria-labelledby="przetarg-tytul"
      className={cn("overflow-hidden rounded-xl border bg-card transition-shadow", p.highlight && "ring-3 ring-opinion ring-offset-2 ring-offset-background")}
    >
      {p.arrived && (
        <p className="bg-opinion-fill px-6 py-1.5 text-sm font-semibold text-opinion-fill-foreground">
          {card.ocena ? "Otwarty z linku" : "Otwarty z linku: ten przetarg czeka na Twoją opinię"}
        </p>
      )}
      <div className="grid gap-6 p-4 sm:px-7 sm:py-6">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" className={cn(CONTROL, "lg:hidden")} onClick={p.onBack}>
            <ArrowLeftIcon data-icon="inline-start" />
            Wróć do listy
          </Button>
          <span className="min-w-0 flex-1 text-sm text-muted-foreground max-lg:order-last max-lg:basis-full">
            Przetarg {p.position} z {p.total} · {bk ? "Baza Konkurencyjności" : "BZP"} {card.bzp_number}
          </span>
          <Button variant="ghost" className="min-h-11 px-3 text-opinion lg:min-h-9" onClick={p.onPrev} disabled={p.position <= 1} aria-keyshortcuts="ArrowUp K">
            <ChevronUpIcon data-icon="inline-start" />
            <span className="max-sm:sr-only">Poprzedni</span>
          </Button>
          <Button variant="ghost" className="min-h-11 px-3 text-opinion lg:min-h-9" onClick={p.onNext} disabled={p.position >= p.total} aria-keyshortcuts="ArrowDown J">
            <ChevronDownIcon data-icon="inline-start" />
            <span className="max-sm:sr-only">Następny</span>
          </Button>
          <Button variant="ghost" className="min-h-11 px-3 text-opinion lg:min-h-9" onClick={() => void copy()} aria-label="Kopiuj link do tego przetargu" title="Kopiuj link do tego przetargu">
            <LinkIcon />
          </Button>
        </div>

        <div className="grid gap-2">
          <h3
            id="przetarg-tytul"
            ref={p.heading}
            tabIndex={-1}
            title={card.title ?? undefined}
            className="text-xl leading-snug font-bold text-pretty break-words outline-none sm:text-[1.375rem]"
          >
            {card.title ? displayTitle(card.title) : card.bzp_number}
          </h3>
          <p className="text-muted-foreground break-words">
            {card.buyer.name ?? "—"}
            {card.buyer.province ? `, woj. ${say(PROVINCE, card.buyer.province)}` : ""}
          </p>
          {bk && (
            <p className="text-sm text-muted-foreground break-words">
              <span className="font-semibold text-foreground">Źródło:</span> {card.zrodlo as string}
            </p>
          )}
          <p className="flex flex-wrap gap-x-4 gap-y-1 text-sm font-semibold">
            <span className={cn("inline-flex items-center gap-1.5", TEXT[ai])}>
              <SparklesIcon className="size-4 text-ai" aria-hidden />
              <span className="text-ai">Analiza AI:</span> {say(DECISION, card.decision.value)}
            </span>
            <Signal t={req} icon={ReqIcon}>{say(ELIGIBILITY, werdykt)}</Signal>
          </p>
        </div>

        <dl className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          <div className={cn("rounded-lg px-4 py-3", tile.urgent ? "bg-urgent-soft text-urgent" : "bg-muted")}>
            <dt className="text-xs font-semibold">Zostało</dt>
            <dd className="text-2xl font-bold tabular-nums">{tile.big === "!" ? "po terminie" : `${tile.big} ${tile.small}`}</dd>
          </div>
          <div className="rounded-lg bg-muted px-4 py-3">
            <dt className="text-xs text-muted-foreground">Termin ofert</dt>
            <dd className="mt-1 font-semibold">{when(card.deadline_utc)}</dd>
          </div>
          <div className="rounded-lg bg-muted px-4 py-3">
            <dt className="text-xs text-muted-foreground">Szacunek zamawiającego</dt>
            <dd className="mt-1 font-semibold break-words">{num(m.estimate)}</dd>
          </div>
          <div className="rounded-lg bg-muted px-4 py-3">
            <dt className="text-xs text-muted-foreground">Wadium</dt>
            <dd className="mt-1 font-semibold break-words">{wadiumText(card.wadium)}</dd>
          </div>
        </dl>

        <Opinion {...p} />

        <div className="grid items-start gap-4 xl:grid-cols-2">
          <section aria-labelledby="sekcja-wymagania" className={cn("grid gap-2.5 rounded-lg p-4 text-sm", FILL[req])}>
            <h4 id="sekcja-wymagania" className={cn("flex items-center gap-2 text-base font-semibold", TEXT[req])}>
              <ReqIcon className="size-4.5 shrink-0" aria-hidden />
              Wymagania: {say(ELIGIBILITY, werdykt)}
            </h4>
            <p>{card.kwalifikacja?.powod || "Ta lista powstała w starszej wersji: poproś asystenta o nowe przetargi."}</p>
            <p className="text-xs font-semibold text-muted-foreground">Warunki udziału ({say(CONDITIONS, card.conditions.status)})</p>
            <blockquote className="rounded-md bg-card p-3 whitespace-pre-wrap break-words">
              {card.kwalifikacja?.warunki || card.conditions.text || "—"}
            </blockquote>
          </section>
          <section aria-labelledby="sekcja-ai" className="grid gap-2.5 rounded-lg bg-ai-soft p-4 text-sm">
            <h4 id="sekcja-ai" className="flex items-center gap-2 text-base font-semibold text-ai">
              <SparklesIcon className="size-4.5 shrink-0" aria-hidden />
              <span>
                Analiza AI: <span className={TEXT[ai]}>{say(DECISION, card.decision.value)}</span>
              </span>
            </h4>
            {card.decision.reasons.length ? (
              <ul className="list-disc space-y-1.5 pl-5">
                {card.decision.reasons.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            ) : (
              <p>
                {card.judgement === "awaiting_agent"
                  ? "Napisz do asystenta „przeanalizuj nowe przetargi”, a analiza pojawi się tutaj."
                  : "Brak uzasadnienia."}
              </p>
            )}
            <p className="text-xs text-muted-foreground">Ocena Twojego asystenta na podstawie ogłoszenia i profilu Twojej firmy.</p>
          </section>
        </div>

        {(card.description || card.risks.length > 0) && (
          <div className="grid gap-4 text-sm">
            {card.description && (
              <section className="grid gap-1.5">
                <h4 className="font-semibold">Opis zamówienia</h4>
                <p className="whitespace-pre-wrap break-words">{card.description}</p>
              </section>
            )}
            {card.risks.length > 0 && (
              <section className="grid gap-1.5">
                <h4 className="font-semibold">Ryzyka</h4>
                <ul className="list-disc space-y-1 pl-5">
                  {card.risks.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        )}

        <p className="flex flex-wrap items-center gap-x-5 gap-y-1 text-sm text-muted-foreground">
          {url ? (
            <a href={url} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center gap-1 font-medium text-opinion underline underline-offset-4">
              Dokumenty i składanie ofert: {platformName(url)} <ExternalLinkIcon className="size-3.5" aria-hidden />
            </a>
          ) : (
            <span>platforma: {card.platform_url ?? "brak linku"}</span>
          )}
          <span>{[card.order_type && say(ORDER_TYPE, card.order_type), say(POOL, card.pool)].filter(Boolean).join(" · ")}</span>
          {card.main_cpv && <span>CPV {card.main_cpv}</span>}
        </p>
      </div>
    </article>
  );
}

/** „Twoja opinia”: the two ratings (a click saves at once, with the comment as typed) and the comment for the assistant. */
function Opinion(p: DetailProps) {
  const { card } = p;
  const verdict = card.ocena?.verdict ?? null;
  const canBid = card.ocena?.can_bid ?? null;
  const has = Boolean(verdict || canBid);
  const dirty = p.draft.trim() !== (card.ocena?.reason ?? "");
  const id = `komentarz-${card.card_id}`;
  const pick = (over: { verdict?: Verdict; can_bid?: CanBid }) => (pressed: boolean) => pressed && p.onRate(over);
  const item = (label: string, key: string, pressed: boolean, over: { verdict?: Verdict; can_bid?: CanBid }) => (
    <Toggle variant="outline" pressed={pressed} onPressedChange={pick(over)} disabled={p.saving} aria-keyshortcuts={key} className={cn(CONTROL, PRESSED, "gap-2 font-semibold")}>
      {label} <Kbd className="bg-transparent text-current ring-1 ring-current/40">{key}</Kbd>
    </Toggle>
  );
  return (
    <section aria-labelledby="sekcja-opinia" className="grid gap-4 rounded-lg border border-opinion bg-opinion-soft p-4 sm:p-5">
      <h4 id="sekcja-opinia" className="text-base font-semibold text-opinion">Twoja opinia</h4>
      <div className="flex flex-wrap gap-x-8 gap-y-4">
        <fieldset className="grid gap-2">
          <legend className="mb-2 text-sm font-semibold">Czy ten przetarg Cię interesuje?</legend>
          <div className="flex flex-wrap gap-2">
            {item("Interesuje mnie", "I", verdict === "good", { verdict: "good" })}
            {item("Nie interesuje", "N", verdict === "bad", { verdict: "bad" })}
          </div>
          <span className="text-xs text-muted-foreground">„Nie interesuje”: ten przetarg nie wróci na kolejne listy.</span>
        </fieldset>
        <fieldset className="grid gap-2">
          <legend className="mb-2 text-sm font-semibold">Czy możesz w nim startować?</legend>
          <div className="flex flex-wrap gap-2">
            {item("Tak", "1", canBid === "tak", { can_bid: "tak" })}
            {item("Nie", "2", canBid === "nie", { can_bid: "nie" })}
            {item("Nie wiem", "3", canBid === "nie_wiem", { can_bid: "nie_wiem" })}
          </div>
          <span className="text-xs text-muted-foreground">Np. czy masz wymagane referencje; z tej odpowiedzi profil się nie uczy.</span>
        </fieldset>
      </div>
      <div className="grid gap-2">
        <Label htmlFor={id} className="font-semibold">
          Komentarz dla asystenta <span className="font-normal text-muted-foreground">(opcjonalnie)</span>
        </Label>
        <Textarea
          id={id}
          ref={p.comment}
          value={p.draft}
          maxLength={1000}
          onChange={(e) => p.onDraft(e.target.value)}
          aria-keyshortcuts="C"
          className="min-h-20 border-control bg-card"
          placeholder="np. za daleko; brak referencji na 200 tys. zł"
        />
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Button className={cn(CONTROL, "border-opinion-fill bg-opinion-fill text-opinion-fill-foreground hover:bg-opinion-fill/90")} disabled={p.saving || !has || !dirty} onClick={p.onSaveComment}>
          Zapisz komentarz
        </Button>
        <span className="text-sm" aria-live="polite">
          {p.saving ? (
            "Zapisywanie…"
          ) : !has ? (
            <span className="text-muted-foreground">Komentarz zapiszesz po wybraniu opinii.</span>
          ) : dirty ? (
            <span className="font-semibold text-warn">Komentarz nie jest jeszcze zapisany.</span>
          ) : (
            <span className="inline-flex items-start gap-1.5">
              <CheckCircle2Icon className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden />
              <span>
                <strong>
                  Zapisano {when(card.ocena?.at)}: {opinionSummary(card.ocena)}.
                </strong>{" "}
                Asystent zobaczy Twoją opinię w następnej rozmowie.
              </span>
            </span>
          )}
        </span>
      </div>
      <Label className="min-h-11 w-fit cursor-pointer gap-3 font-normal">
        <Checkbox checked={p.autoNext} onCheckedChange={(v) => p.onAutoNext(v)} className="size-5 border-control" />
        Po ocenie „interesuje” lub „nie interesuje” przejdź do następnego bez opinii
      </Label>
    </section>
  );
}
