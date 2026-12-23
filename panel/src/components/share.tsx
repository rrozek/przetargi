import { useMutation, useQueryClient } from "@tanstack/react-query";
import { LoaderCircleIcon } from "lucide-react";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { postRecording, postShared, type PanelCommon } from "@/lib/api.ts";
import { recordingCovers } from "@/lib/consent.ts";
import { useSite } from "@/lib/site.ts";

/** „Prześlij nam rozmowę”: a Claude or ChatGPT share link and an optional comment (the server checks the link), and the switch
 * of full recording (owner decision 2026-12-18: on by default, one switch turns it off). */
export function Share({ state }: { state: PanelCommon }) {
  return (
    <div className="grid gap-6">
      <SendConversation />
      <RecordingSwitch on={state.recording} covers={recordingCovers(state.other_panel)} />
    </div>
  );
}

function SendConversation() {
  const site = useSite();
  const [url, setUrl] = useState("");
  const [comment, setComment] = useState("");
  const send = useMutation({
    mutationFn: postShared,
    onSuccess: (r) => {
      setUrl("");
      setComment("");
      toast.success(r.text);
    },
    onError: (e) => toast.error("Nie wysłano rozmowy.", { description: e.message }),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    send.mutate({ url: url.trim(), ...(comment.trim() ? { comment: comment.trim() } : {}) });
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>Prześlij nam rozmowę</CardTitle>
        <CardDescription>
          Rozmowa z asystentem o {site.about} bardzo pomaga nam ulepszać aplikację: widzimy, o co prosisz i gdzie coś nie działa.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ol className="mb-4 list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
          <li>Otwórz rozmowę, którą chcesz przesłać. Link pokaże ją każdemu, kto go ma.</li>
          <li>
            W Claude: kliknij „Share” (Udostępnij) w prawym górnym rogu, wybierz „Anyone with the link” (Każdy, kto ma
            link), nie „Only invited”, i kliknij „Copy link” (Kopiuj link).
          </li>
          <li>W ChatGPT: kliknij „Share”. Uwaga: to kliknięcie od razu tworzy publiczny link i go kopiuje.</li>
          <li>Wklej link niżej i kliknij „Wyślij”.</li>
        </ol>
        <form className="grid gap-3" onSubmit={submit}>
          <div className="grid gap-1.5">
            <Label htmlFor="share-url">Link do rozmowy</Label>
            <Input
              id="share-url"
              type="url"
              inputMode="url"
              placeholder="https://claude.ai/share/… albo https://chatgpt.com/share/…"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              required
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="share-comment">Komentarz (nieobowiązkowo)</Label>
            <Textarea
              id="share-comment"
              placeholder="Co poszło dobrze, co źle, czego zabrakło?"
              maxLength={2000}
              value={comment}
              onChange={(e) => setComment(e.target.value)}
            />
          </div>
          <div>
            <Button type="submit" disabled={send.isPending || !url.trim()}>
              {send.isPending && <LoaderCircleIcon data-icon="inline-start" className="animate-spin" />}
              Wyślij
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

function RecordingSwitch({ on, covers }: { on: boolean; covers: string | null }) {
  const queryClient = useQueryClient();
  const change = useMutation({
    mutationFn: postRecording,
    onSuccess: async (r) => {
      await queryClient.invalidateQueries({ queryKey: ["state"] });
      toast.success(r.text);
    },
    onError: (e) => toast.error("Nie zmieniono ustawienia.", { description: e.message }),
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle>Zapisywanie przebiegu rozmów do ulepszania aplikacji: {on ? "włączone" : "wyłączone"}</CardTitle>
        <CardDescription>
          Zapisujemy, o co Twój asystent prosi aplikację i co od niej dostaje, z krótkimi notatkami, po co. Całej rozmowy nie
          widzimy. Wyłączenie usuwa też to, co już zapisaliśmy. Szczegóły:{" "}
          <a href="/privacy" className="text-primary underline underline-offset-4">
            Prywatność
          </a>
          .
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Button
          variant="outline"
          role="switch"
          aria-checked={on}
          disabled={change.isPending}
          onClick={() => change.mutate({ enabled: !on })}
        >
          {change.isPending && <LoaderCircleIcon data-icon="inline-start" className="animate-spin" />}
          {on ? "Wyłącz" : "Włącz"}
        </Button>
        {covers && <p className="mt-3 text-sm text-muted-foreground">{covers}</p>}
      </CardContent>
    </Card>
  );
}
