// The documents of calls a company may apply to (ADR 0007 § 6): downloaded from the source's own host, converted by the
// no-network converter (convert.ts, unchanged), and loaded as text into Postgres, because the app server mounts no disk.
// They never enter schema `doc`, whose every row a paid extraction reads.
import fs from "node:fs/promises";
import path from "node:path";
import * as convert from "../convert.ts";
import type * as db from "../db.ts";
import * as docs from "../docs.ts";
import { scrub } from "../platforms/html.ts";
import { Deferred, type Http } from "../platforms/http.ts";
import * as calls from "./calls.ts";
import { sha, type Source } from "./core.ts";

/** A call's directory under data/docs: no prefix docs.prune knows, no path character of a source's id. */
export const dirOf = (key: string) => `grant-${sha(key).slice(0, 24)}`;

/** First the text of the sets converted since the last run, then the files not downloaded yet. Run it before and after the
 * converter. */
export async function run(c: db.Queryable, sources: readonly Source[], httpOf: (s: Source) => Pick<Http, "download">, now: Temporal.Instant,
  root = docs.ROOT): Promise<Record<string, number>> {
  const n = { read: 0, no_text: 0, waiting: 0, fetched: 0, failed: 0, deferred: 0 };
  for (const { key, set_sha } of await calls.unread(c)) {
    const setDir = path.join(root, dirOf(key), set_sha);
    const pages = await docs.pages(root, dirOf(key), set_sha);
    const gone = !(await fs.stat(setDir).catch(() => null));
    if (pages === null && !gone && !(await convert.state(setDir)).failed) {
      n.waiting++;
      continue;
    }
    for (const d of (await calls.documents(c, key)).filter((x) => x.set_sha === set_sha)) {
      // a file is in the set under its place in the list (docs.download): 00-<name>, an archive's members under it
      const own = (pages ?? []).filter((p) => p.file.startsWith(`${place(d.no)}-`) && p.text.trim())
        .map((p) => ({ ...p, text: scrub(p.text) }));
      const status = gone ? "listed" : own.length ? "read" : "no_text";
      await calls.setDocument(c, key, d.no, { status, pages: own.length ? own : undefined });
      if (status !== "listed") n[status]++;
    }
    const others = (await calls.documents(c, key)).some((d) => d.status === "fetched"); // another set of the call waits for its text
    await fs.rm(others ? setDir : path.join(root, dirOf(key)), { recursive: true, force: true });
  }
  const https: Record<string, Pick<Http, "download">> = {};
  const deferred = new Set<string>();
  for (const { key, source } of await calls.undownloaded(c, now)) {
    const s = sources.find((x) => x.id === source);
    if (!s || deferred.has(source)) continue;
    const wanted = (await calls.documents(c, key)).filter((d) => d.status === "listed" || d.status === "failed"); // a read one keeps its text
    const http = (https[source] ??= httpOf(s));
    let rows, setSha;
    try {
      [rows, setSha] = await docs.download(http, dirOf(key), wanted, root, { pastRobots: false, within: s.DOMAINS, place: (i) => place(wanted[i].no) });
    } catch (e) {
      if (!(e instanceof Deferred)) throw e;
      deferred.add(source);
      n.deferred++; // the host asks for a long wait: its files come with the next run, the other sources go on
      continue;
    }
    for (const [i, r] of rows.entries()) {
      await calls.setDocument(c, key, wanted[i].no, { status: r.fetched ? "fetched" : "failed", set_sha: r.fetched ? setSha : null,
        fetched_at: now.toString() });
      n[r.fetched ? "fetched" : "failed"]++;
    }
  }
  return n;
}

const place = (no: number) => String(no).padStart(2, "0");
