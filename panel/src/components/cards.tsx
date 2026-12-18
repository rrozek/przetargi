import { ErrorBoundary } from "react-error-boundary";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ChevronDownIcon, ExternalLinkIcon, RefreshCwIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils.ts";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { postFeedback, postRecommendations, type FeedbackBody, type PanelCard, type PanelState } from "@/lib/api.ts";
import { CAN_BID, CONDITIONS, DECISION, ELIGIBILITY, ORDER_TYPE, POOL, PROVINCE, VERDICT, days, num, platformName, safeUrl, say, when } from "@/lib/format.ts";

type Verdict = NonNullable<FeedbackBody["verdict"]>;
type CanBid = NonNullable<FeedbackBody["can_bid"]>;

const ELIGIBILITY_VARIANT: Record<string, "default" | "secondary" | "destructive" | "outline"> = {
  brak_warunku: "default",
  spelniasz: "default",
  niejasne: "outline",
  brakuje: "destructive",
};
const DECISION_VARIANT: Record<string, "default" | "secondary" | "destructive" | "outline"> = {
  go: "default",
  rozwaz: "secondary",
  do_oceny: "outline",
  no_go: "destructive",
};

// a chosen rating reads at a glance, in light and dark
const PRESSED = "data-[pressed]:border-primary data-[pressed]:bg-primary data-[pressed]:text-primary-foreground";

const FILTERS = {
  all: { label: "Wszystkie", keep: () => true },
  todo: { label: "Bez Twojej opinii", keep: (c: PanelCard) => !c.ocena },
  good: { label: "Interesujące", keep: (c: PanelCard) => c.ocena?.verdict === "good" },
  can: { label: "Mogę startować", keep: (c: PanelCard) => c.ocena?.can_bid === "tak" },
} as const;
type Filter = keyof typeof FILTERS;

/** „Przetargi”: the latest list as clickable cards, each rated twice; „Wygeneruj rekomendacje” asks for a new set.
 * `focus`: the card a link from the conversation names, opened, scrolled to and highlighted once. */
export function Cards({ state, focus = null }: { state: PanelState; focus?: string | null }) {
  const set = state.card_set;
  const [filter, setFilter] = useState<Filter>("all");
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
  const cards = set ? set.cards.filter(FILTERS[filter].keep) : [];
  const rated = set ? set.cards.filter((c) => c.ocena).length : 0;
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="grid gap-1">
          <h2 className="text-xl font-semibold">Przetargi dla Ciebie</h2>
          {set ? (
            <p className="text-sm text-muted-foreground">
              Lista z {when(set.generated_at)} · dane BZP do {when(set.data_as_of)} · przetargów na liście: {set.cards.length}, z
              Twoją opinią: {rated} · analiza AI gotowa: {set.judgements.assessed}, czeka: {set.judgements.awaiting}
            </p>
          ) : (
            <p className="text-sm text-muted-foreground">Nie ma jeszcze listy na dziś.</p>
          )}
        </div>
        <Button
          disabled={!state.profile || generate.isPending}
          title={state.profile ? undefined : "Najpierw zapisz profil w rozmowie z Claude."}
          onClick={() => generate.mutate()}
        >
          <RefreshCwIcon data-icon="inline-start" className={generate.isPending ? "animate-spin" : undefined} />
          {generate.isPending ? "Generuję…" : "Wygeneruj rekomendacje"}
        </Button>
      </div>
      {!set && (
        <Alert>
          <AlertTitle>{state.profile ? "Nie ma jeszcze listy na dziś" : "Najpierw profil"}</AlertTitle>
          <AlertDescription>
            {state.profile
              ? "Kliknij „Wygeneruj rekomendacje” albo poproś o nie Claude."
              : "Napisz do Claude „Skonfiguruj mój profil przetargów” (zakładka Połącz Claude). Potem wygeneruj rekomendacje."}
          </AlertDescription>
        </Alert>
      )}
      {set && (
        <>
          <ToggleGroup
            variant="outline"
            size="sm"
            value={[filter]}
            onValueChange={(v) => v[0] && setFilter(v[0] as Filter)}
            aria-label="Filtr przetargów"
            className="flex-wrap"
          >
            {Object.entries(FILTERS).map(([k, f]) => (
              <ToggleGroupItem key={k} value={k}>
                {f.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          {cards.length === 0 && <p className="text-sm text-muted-foreground">Brak przetargów w tym filtrze.</p>}
          <ul className="grid gap-3">
            {cards.map((c) => (
              <li key={c.card_id}>
                {/* one card the panel cannot draw (an older stored format) never blanks the whole list */}
                <ErrorBoundary fallback={<p className="rounded-md border p-3 text-sm text-muted-foreground">{c.title}: nie udało się pokazać tej karty. Poproś Claude o nowe przetargi.</p>}>
                  <TenderCard card={c} focused={c.card_id === focus} />
                </ErrorBoundary>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

const HIGHLIGHT_MS = 2500;

function TenderCard({ card, focused = false }: { card: PanelCard; focused?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [highlight, setHighlight] = useState(focused);
  useEffect(() => {
    if (!focused || !ref.current) return;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    ref.current.scrollIntoView({ block: "start", behavior: still ? "auto" : "smooth" });
    ref.current.focus({ preventScroll: true }); // a screen reader lands on the card the link named
    const t = window.setTimeout(() => setHighlight(false), HIGHLIGHT_MS);
    return () => window.clearTimeout(t);
  }, [focused]);
  const m = card.metrics;
  const left = m.days_left?.value;
  const url = safeUrl(card.platform_url);
  const wadium = card.wadium.required
    ? card.wadium.amount
      ? `${num(card.wadium.amount)} (${card.wadium.amount.src})`
      : (card.wadium.text ?? "wymagane")
    : card.wadium.required === false
      ? "nie"
      : "brak informacji";
  return (
    <Collapsible defaultOpen={focused}>
      <Card
        ref={ref}
        tabIndex={focused ? -1 : undefined}
        className={cn(card.ocena?.verdict === "bad" && "opacity-70", "scroll-mt-4 outline-none transition-shadow",
          highlight && "ring-2 ring-primary ring-offset-2 ring-offset-background")}
      >
        <CollapsibleTrigger
          render={<CardHeader className="cursor-pointer gap-2 text-left" />}
          nativeButton={false}
          aria-label={`Szczegóły: ${card.title ?? card.bzp_number}`}
        >
          <div className="flex items-start justify-between gap-3">
            <h3 className="min-w-0 font-semibold leading-snug break-words">{card.title ?? card.bzp_number}</h3>
            <ChevronDownIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform in-data-[panel-open]:rotate-180" aria-hidden />
          </div>
          <p className="text-sm text-muted-foreground break-words">{card.buyer.name ?? "—"}{card.buyer.province ? `, woj. ${say(PROVINCE, card.buyer.province)}` : ""}</p>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-4">
            <div>
              <dt className="text-xs text-muted-foreground">Termin ofert</dt>
              <dd>{when(card.deadline_utc)}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Zostało</dt>
              <dd>{typeof left === "number" ? days(left) : "—"}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Szacunek zamawiającego</dt>
              <dd>{num(m.estimate)}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Wadium</dt>
              <dd className="break-words">{card.wadium.required ? (card.wadium.amount ? num(card.wadium.amount) : "wymagane") : card.wadium.required === false ? "nie" : "—"}</dd>
            </div>
          </dl>
          <div className="flex flex-wrap gap-1.5">
            <Badge variant={ELIGIBILITY_VARIANT[card.kwalifikacja.werdykt] ?? "outline"}>{say(ELIGIBILITY, card.kwalifikacja.werdykt)}</Badge>
            <Badge variant={DECISION_VARIANT[card.decision.value] ?? "outline"}>{say(DECISION, card.decision.value)}</Badge>
            <Badge variant="outline">{say(POOL, card.pool)}</Badge>
            {card.order_type && <Badge variant="outline">{say(ORDER_TYPE, card.order_type)}</Badge>}
            {card.ocena?.verdict && <Badge variant="secondary">{say(VERDICT, card.ocena.verdict)}</Badge>}
            {card.ocena?.can_bid && <Badge variant="secondary">{say(CAN_BID, card.ocena.can_bid)}</Badge>}
          </div>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <CardContent className="grid gap-4">
            <Separator />
            <Section title={`Wymagania: ${say(ELIGIBILITY, card.kwalifikacja.werdykt)}`}>
              <p>{card.kwalifikacja.powod}</p>
              <p className="text-muted-foreground">
                Warunki udziału ({say(CONDITIONS, card.conditions.status)}):
              </p>
              <p className="rounded-md border bg-muted/50 p-3 whitespace-pre-wrap break-words">
                {card.kwalifikacja.warunki || card.conditions.text || "—"}
              </p>
            </Section>
            <Section title={card.decision.value === "do_oceny" ? "Analiza AI" : `Analiza AI: ${say(DECISION, card.decision.value)}`}>
              {card.decision.reasons.length ? (
                <ul className="list-disc space-y-1 pl-5">
                  {card.decision.reasons.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              ) : (
                <p className="text-muted-foreground">
                  {card.judgement === "awaiting_agent" ? "Czeka na analizę AI (poproś Claude o analizę przetargów)." : "—"}
                </p>
              )}
            </Section>
            <Section title="Wadium">
              <p className="break-words">{wadium}</p>
            </Section>
            {card.description && (
              <Section title="Opis zamówienia">
                <p className="whitespace-pre-wrap break-words">{card.description}</p>
              </Section>
            )}
            {card.risks.length > 0 && (
              <Section title="Ryzyka">
                <ul className="list-disc space-y-1 pl-5">
                  {card.risks.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              </Section>
            )}
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
              {url ? (
                <a href={url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium text-primary underline underline-offset-4">
                  Dokumenty i składanie ofert: {platformName(url)} <ExternalLinkIcon className="size-3.5" aria-hidden />
                </a>
              ) : (
                <span>platforma: {card.platform_url ?? "brak linku"}</span>
              )}
              <span>{card.bzp_number}</span>
              {typeof card.zrodlo === "string" && <span>{card.zrodlo}</span>}
              {card.main_cpv && <span>CPV {card.main_cpv}</span>}
              <span>{card.judgement === "agent" ? "Analiza AI gotowa" : "Czeka na analizę AI"}</span>
            </div>
            <Separator />
            <RatingForm card={card} />
          </CardContent>
        </CollapsibleContent>
      </Card>
    </Collapsible>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="grid gap-1.5 text-sm">
      <h4 className="font-medium">{title}</h4>
      {children}
    </section>
  );
}

/** The two ratings of a card and the comment. A click on a rating saves it at once (with the comment as typed);
 * „Zapisz komentarz” saves the comment with the ratings chosen. The server keeps the other rating of the card. */
function RatingForm({ card }: { card: PanelCard }) {
  const queryClient = useQueryClient();
  const [reason, setReason] = useState(card.ocena?.reason ?? "");
  const save = useMutation({
    mutationFn: postFeedback,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["state"] });
      toast.success("Zapisano opinię.");
    },
    onError: (e) => toast.error("Nie zapisano opinii.", { description: e.message }),
  });
  const verdict = card.ocena?.verdict ?? null;
  const canBid = card.ocena?.can_bid ?? null;
  const send = (over: { verdict?: Verdict; can_bid?: CanBid }) =>
    save.mutate({
      card_id: card.card_id,
      ...(verdict ? { verdict } : {}),
      ...(canBid ? { can_bid: canBid } : {}),
      ...over,
      reason: reason.trim(),
    });
  const id = `reason-${card.card_id}`;
  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        send({});
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <fieldset className="grid gap-2">
          <legend className="mb-2 text-sm font-medium">Czy ten przetarg Cię interesuje?</legend>
          <ToggleGroup
            variant="outline"
            value={verdict ? [verdict] : []}
            onValueChange={(v) => v[0] && send({ verdict: v[0] as Verdict })}
            disabled={save.isPending}
            className="flex-wrap"
          >
            <ToggleGroupItem value="good" className={PRESSED}>{VERDICT.good}</ToggleGroupItem>
            <ToggleGroupItem value="bad" className={PRESSED}>{VERDICT.bad}</ToggleGroupItem>
          </ToggleGroup>
          <p className="text-xs text-muted-foreground">„Nie interesuje”: ten przetarg nie wróci na kolejne listy.</p>
        </fieldset>
        <fieldset className="grid gap-2">
          <legend className="mb-2 text-sm font-medium">Czy możesz w nim startować?</legend>
          <ToggleGroup
            variant="outline"
            value={canBid ? [canBid] : []}
            onValueChange={(v) => v[0] && send({ can_bid: v[0] as CanBid })}
            disabled={save.isPending}
            className="flex-wrap"
          >
            <ToggleGroupItem value="tak" className={PRESSED}>{CAN_BID.tak}</ToggleGroupItem>
            <ToggleGroupItem value="nie" className={PRESSED}>{CAN_BID.nie}</ToggleGroupItem>
            <ToggleGroupItem value="nie_wiem" className={PRESSED}>{CAN_BID.nie_wiem}</ToggleGroupItem>
          </ToggleGroup>
          <p className="text-xs text-muted-foreground">Np. czy masz wymagane referencje; z tej odpowiedzi profil się nie uczy.</p>
        </fieldset>
      </div>
      <div className="grid gap-2">
        <Label htmlFor={id}>Komentarz (opcjonalnie)</Label>
        <Textarea
          id={id}
          value={reason}
          maxLength={1000}
          onChange={(e) => setReason(e.target.value)}
          placeholder="np. to dostawa sprzętu, nie wdrożenie; za daleko; brak referencji na 200 tys. zł"
        />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" variant="secondary" disabled={save.isPending || (!verdict && !canBid) || reason.trim() === (card.ocena?.reason ?? "")}>
          Zapisz komentarz
        </Button>
        <span className="text-sm text-muted-foreground" aria-live="polite">
          {save.isPending
            ? "Zapisywanie…"
            : card.ocena
              ? `Zapisano ${when(card.ocena.at)}: ${[card.ocena.verdict && VERDICT[card.ocena.verdict], card.ocena.can_bid && CAN_BID[card.ocena.can_bid]].filter(Boolean).join(" · ")}`
              : !verdict && !canBid
                ? "Komentarz zapiszesz po wybraniu opinii."
                : null}
        </span>
      </div>
    </form>
  );
}
