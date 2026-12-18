import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import type { PanelState } from "@/lib/api.ts";
import { when } from "@/lib/format.ts";

/** „Rynek”: the stored markdown as React elements. react-markdown never renders raw HTML (no rehype-raw: the
 * lint config refuses it), so text from BZP inside the report stays text. */
export function Report({ report }: { report: PanelState["report"] }) {
  if (!report) {
    return (
      <Alert>
        <AlertTitle>Nie ma jeszcze danych o rynku</AlertTitle>
        <AlertDescription>Przegląd rynku w Twojej branży powstaje w nocy po zapisaniu profilu. Zajrzyj tu jutro.</AlertDescription>
      </Alert>
    );
  }
  return (
    <div className="grid min-w-0 gap-3">
      <p className="text-sm text-muted-foreground">
        Stan z {when(report.at)}, dla profilu w wersji {report.profile_version}.
      </p>
      <article className="prose prose-sm max-w-none min-w-0 break-words dark:prose-invert prose-table:block prose-table:overflow-x-auto">
        <Markdown
          remarkPlugins={[remarkGfm]}
          skipHtml
          components={{
            a: ({ href, children }) => (
              <a href={href} target="_blank" rel="noopener noreferrer" className="text-primary underline underline-offset-4">
                {children}
              </a>
            ),
          }}
        >
          {report.md}
        </Markdown>
      </article>
    </div>
  );
}
