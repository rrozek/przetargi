// Platform adapters' test harness: the recorded replay cases of tests/fixtures/platforms/<domain>/<case>/ —
// tender.json (a Tender), responses.json (every request the adapter sent, in order, with its answer: robots.txt
// included), the bodies, expected.json (a Found, {"unsupported": reason}, or {"leaves_for": url}) — and an Http on a
// clock that only moves when it sleeps.
import { AssertionError } from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { KNOWN_DOMAINS, type Tender } from "../../src/platforms/index.ts";
import { Http, type Transport } from "../../src/platforms/http.ts";
import { ROOT } from "../../src/paths.ts";

export const CASES = path.join(ROOT, "tests/fixtures/platforms");

export function loadTender(dir: string): Tender {
  const t = JSON.parse(fs.readFileSync(path.join(dir, "tender.json"), "utf8"));
  return {
    tenderId: t.tender_id,
    bzpNumber: t.bzp_number,
    url: t.url,
    title: t.title,
    publishedAt: Temporal.Instant.from(t.published_at),
    deadline: t.deadline ? Temporal.Instant.from(t.deadline) : null,
  };
}

/** A fetch Response as the network gives it: header values as latin1 strings of their bytes. */
export function response(status: number, body: Buffer | string = "", headers: Record<string, string> = {}): Response {
  const latin1 = Object.entries(headers).map(([k, v]) => [k, Buffer.from(v, "utf8").toString("latin1")] as [string, string]);
  return new Response([101, 204, 205, 304].includes(status) ? null : Buffer.from(body), { status, headers: latin1 });
}

interface Recorded {
  url: string;
  status: number;
  headers?: Record<string, string>;
  body?: string | null;
}

/** A transport answering only the recorded requests, each once, in the recorded order per URL. */
export class Replay {
  readonly dir: string;
  readonly left: Recorded[];
  readonly bodies: Record<string, Buffer>; // body file name -> bytes served instead of the file

  constructor(dir: string, bodies: Record<string, Buffer> = {}) {
    this.dir = dir;
    this.left = JSON.parse(fs.readFileSync(path.join(dir, "responses.json"), "utf8"));
    this.bodies = bodies;
  }

  readonly transport: Transport = async (url) => {
    const i = this.left.findIndex((x) => x.url === url);
    if (i < 0) throw new AssertionError({ message: `unrecorded request ${url} in ${path.basename(this.dir)}` });
    const [x] = this.left.splice(i, 1);
    const body = x.body ? (this.bodies[x.body] ?? fs.readFileSync(path.join(this.dir, x.body))) : "";
    return response(x.status, body, x.headers ?? {});
  };
}

/** An Http on `transport` whose clock moves only when it sleeps; `log` holds (time, url) of every request. */
// a replay is offline: it reaches every known platform, a `link` one's recorded case included (ADR 0002 D11)
export function scripted(transport: Transport, domains: readonly string[] = KNOWN_DOMAINS, deadline = Infinity,
  opts: { searches?: readonly string[] } = {}) {
  const clock = { now: 0 };
  const log: [number, string][] = [];
  const http = new Http(domains, {
    ...opts,
    deadline,
    transport: (url, init) => {
      log.push([clock.now, url]);
      return transport(url, init);
    },
    clock: () => clock.now,
    sleep: async (s) => {
      clock.now += s;
    },
  });
  return { http, log, clock };
}

/** An Http over the case's recorded answers. */
export function replayHttp(dir: string, bodies: Record<string, Buffer> = {}) {
  const replay = new Replay(dir, bodies);
  return { http: scripted(replay.transport).http, replay };
}

export function allCases(): string[] {
  return fs
    .readdirSync(CASES)
    .flatMap((d) => fs.readdirSync(path.join(CASES, d)).map((c) => path.join(CASES, d, c)))
    .filter((c) => fs.existsSync(path.join(c, "expected.json")))
    .sort();
}
