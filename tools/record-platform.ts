// Record a replay case for a platform adapter (ADR 0002 § 5): run the adapter on one BZP notice through the real,
// polite `Http`, and write tests/fixtures/platforms/<domain>/<case>/ (tender.json, responses.json, bodies,
// expected.json) in the format tests/helpers/platforms.ts replays. E-mail addresses, phone numbers and cookie values
// are scrubbed; read every body before committing.
//
//     node --env-file=.env tools/record-platform.ts '2026/BZP 00574524' deep
import fs from "node:fs";
import path from "node:path";
import * as db from "../src/db.ts";
import * as docs from "../src/docs.ts";
import { ROOT as REPO } from "../src/paths.ts";
import { adapterFor, DOMAINS, Unsupported } from "../src/platforms/index.ts";
import { Http, network, type Transport } from "../src/platforms/http.ts";

const ROOT = path.join(REPO, "tests/fixtures/platforms");
// on the body's bytes as latin1, so the ASCII classes match bytes as Python's bytes patterns did
const EMAIL = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g;
const PHONE = /(?<![\w/-])(\+48[ -]?)?\(?\d{2,3}\)?[ -]\d{3}[ -]\d{2,3}[ -]?\d{0,3}(?![\w/-])/g;
const KEEP = ["location", "content-type", "retry-after", "content-disposition"];
const DECODED = ["content-encoding", "content-length", "transfer-encoding"]; // fetch decoded the body already

export function scrub(body: Buffer): Buffer {
  return Buffer.from(body.toString("latin1").replace(EMAIL, "adres@example.invalid").replace(PHONE, "000 000 000"), "latin1");
}

/** A header value as the replay stores it: the UTF-8 text of its bytes (fetch gives them as latin1). */
const text = (v: string) => Buffer.from(v, "latin1").toString("utf8");

export interface Recorded {
  url: string;
  status: number;
  headers: Record<string, string>;
  body: string | null;
}

/** A transport that answers from the network and writes every answer into `out` (bodies scrubbed) and `log`. */
export function recording(out: string, log: Recorded[]): Transport {
  return async (url, init) => {
    const r = await network(url, init);
    const body = Buffer.from(await r.arrayBuffer());
    let name: string | null = null;
    if (body.length) {
      name = `${String(log.length).padStart(2, "0")}.${(r.headers.get("content-type") ?? "").includes("json") ? "json" : "html"}`;
      fs.writeFileSync(path.join(out, name), scrub(body));
    }
    const headers = Object.fromEntries(KEEP.filter((k) => r.headers.has(k)).map((k) => [k, text(r.headers.get(k)!)]));
    const cookie = r.headers.get("set-cookie");
    if (cookie) headers["set-cookie"] = text(cookie).replace(/=[^;]*/, "=x");
    log.push({ url, status: r.status, headers, body: name });
    const plain = [...r.headers].filter(([k]) => !DECODED.includes(k.toLowerCase()));
    return new Response([101, 204, 205, 304].includes(r.status) ? null : body, { status: r.status, headers: plain });
  };
}

export async function main(bzpNumber: string, caseName: string): Promise<void> {
  const c = await db.connect();
  let t;
  try {
    // the notice as docs.fetch passes it to the adapter: the tender's current deadline
    const got = await docs.currentTender(c, bzpNumber, Temporal.Now.instant());
    if (!got) throw new Error(`${bzpNumber}: not in the index`);
    if (!got[1].url) throw new Error(`${bzpNumber}: no platform URL in ${JSON.stringify(got[0])}`);
    t = got[1];
  } finally {
    await c.end();
  }
  const adapter = adapterFor(t.url)!;
  // a `link` platform's operator allows no automated request (ADR 0002 D11); Http would refuse its hosts anyway
  if (adapter.MODE === "link") throw new Error(`${bzpNumber}: ${adapter.DOMAINS[0]} is a link platform: never recorded`);
  const out = path.join(ROOT, adapter.DOMAINS[0], caseName);
  fs.mkdirSync(out, { recursive: true });
  const log: Recorded[] = [];
  const http = new Http(DOMAINS, { transport: recording(out, log) });
  let expected: object;
  try {
    const f = await adapter.find(t, http, Temporal.Now.instant());
    expected = { page_url: f.pageUrl, docs: f.docs.map((d) => ({ name: d.name, url: d.url })) };
  } catch (e) {
    if (!(e instanceof Unsupported)) throw e;
    expected = { unsupported: e.reason };
  }
  const write = (file: string, value: unknown) => fs.writeFileSync(path.join(out, file), JSON.stringify(value, null, 1));
  write("tender.json", {
    tender_id: t.tenderId, bzp_number: t.bzpNumber, url: t.url, title: t.title, published_at: t.publishedAt.toString(),
    deadline: t.deadline?.toString() ?? null,
  });
  write("responses.json", log);
  write("expected.json", expected);
  const n = "unsupported" in expected ? expected.unsupported : (expected as { docs: unknown[] }).docs.length;
  process.stdout.write(`${out}: ${log.length} requests, ${n} documents\n`);
}

if (import.meta.main) {
  const [bzpNumber, caseName] = process.argv.slice(2);
  if (!bzpNumber || !caseName) {
    process.stderr.write("usage: node --env-file=.env tools/record-platform.ts '<bzp number>' <case>\n");
    process.exit(2);
  }
  await main(bzpNumber, caseName).catch((e: unknown) => {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
}
