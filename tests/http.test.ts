// platforms/http.ts Http (ADR 0002 D8, D11, R7, D2 walls): on a scripted transport and a clock that moves only when
// the client sleeps, so every gap is exact. Each test name says the regression it catches.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DOMAINS as REACHABLE, Unsupported } from "../src/platforms/index.ts";
import {
  Deferred, Disallowed, GAP_S, MAX_PAGE, OffDomain, TooLarge, Transient, type Transport,
} from "../src/platforms/http.ts";
import { response, scripted } from "./helpers/platforms.ts";

const DOMAINS = ["logintrade.net", "eb2b.com.pl", "opennexus.com"];
const client = (answer: (u: URL, init: RequestInit) => Response | Promise<Response>, deadline = Infinity) =>
  scripted(async (url, init) => answer(new URL(url), init), DOMAINS, deadline);
/** robots.txt answers 404 (no rules); every other request `then`. */
const noRobots = (then: (u: URL) => Response = () => response(200, "ok")) => (u: URL) =>
  u.pathname === "/robots.txt" ? response(404) : then(u);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "przetargi-http-"));
const isUnsupported = (...reasons: string[]) => (e: unknown) => e instanceof Unsupported && reasons.includes(e.reason);
const urls = (log: [number, string][]) => log.map(([, u]) => u);

test("subdomains share one gap, and a 429's Retry-After pushes the next request back (D8)", async () => {
  const hits: string[] = [];
  const { http, log } = client((u) => {
    if (u.pathname === "/robots.txt") return response(404);
    hits.push(u.pathname);
    return hits.length === 1 ? response(429, "", { "retry-after": "30" }) : response(200);
  });
  await http.get("https://a.logintrade.net/a");
  await http.get("https://b.logintrade.net/b");
  const times = log.map(([t]) => t);
  assert.ok(times.slice(1).every((b, i) => b - times[i] >= GAP_S), String(times));
  const retry = log.filter(([, u]) => u.endsWith("/a")).map(([t]) => t);
  assert.ok(retry[1] - retry[0] >= 30);
});

test("a robots.txt Disallow throws before any request and its Crawl-delay sets the gap (D11)", async () => {
  const { http, log } = client((u) =>
    u.pathname === "/robots.txt"
      ? response(200, "User-agent: *\nCrawl-delay: 900\nDisallow: /DocumentService\n")
      : response(200),
  );
  await assert.rejects(http.get("https://x.logintrade.net/DocumentService,getAttachmentUnlogged,abc.html"), Disallowed);
  assert.deepEqual(urls(log), ["https://x.logintrade.net/robots.txt"]);
  await http.get("https://x.logintrade.net/rejestracja/ustawowe.html");
  assert.ok(log.at(-1)![0] - log[0][0] >= 900);
});

test("a requested download passes a Disallow but keeps the gap (D11 on_demand)", async () => {
  const { http, log } = client((u) =>
    u.pathname === "/robots.txt"
      ? response(200, "User-agent: *\nCrawl-delay: 60\nDisallow: /DocumentService\n")
      : response(200, "%PDF-1.7"),
  );
  const dir = tmp();
  const url = "https://x.logintrade.net/DocumentService,getAttachmentUnlogged,abc.html";
  await assert.rejects(http.download(url, path.join(dir, "a.pdf")), Disallowed);
  await http.download(url, path.join(dir, "a.pdf"), { pastRobots: true });
  await http.download(url, path.join(dir, "b.pdf"), { pastRobots: true });
  assert.equal(fs.readFileSync(path.join(dir, "a.pdf"), "utf8"), "%PDF-1.7");
  const files = log.filter(([, u]) => u.includes("DocumentService")).map(([t]) => t);
  assert.ok(files.length === 2 && files[1] - files[0] >= 60);
});

test("a file with a Polish name in its Content-Disposition downloads", async () => {
  // logintrade sends the raw UTF-8 name ("Ogłoszenie…"); the network hands it over as latin1 text
  const { http } = client(noRobots(() =>
    response(200, "%PDF-1.7", { "content-disposition": 'attachment; filename="Ogłoszenie o zamówieniu.pdf"' }),
  ));
  assert.equal(await http.download("https://x.logintrade.net/a.pdf", path.join(tmp(), "a.pdf")), 8);
});

test("a download never leaves its tender's platform, also past robots.txt (D11)", async () => {
  // a logintrade file redirecting to platformazakupowa (a `list` platform) is refused
  const { http, log } = client(noRobots(() => response(302, "", { location: "https://platformazakupowa.pl/file/get_new/abc" })));
  await assert.rejects(
    http.download("https://x.logintrade.net/DocumentService,a.html", path.join(tmp(), "a"), {
      pastRobots: true,
      within: ["logintrade.net"],
    }),
    OffDomain,
  );
  assert.ok(!urls(log).some((u) => u.includes("platformazakupowa")));
});

test("a foreign host, a redirect to one, and plain http are refused (R7)", async () => {
  const { http, log } = client(noRobots(() => response(302, "", { location: "https://169.254.169.254/" })));
  await assert.rejects(http.get("https://a.eb2b.com.pl/x"), OffDomain);
  await assert.rejects(http.get("https://eb2b.com.pl.evil.example/x"), OffDomain);
  assert.ok(!urls(log).some((u) => u.includes("169.254") || u.includes("evil")));
  const plain = client(noRobots()); // a plain-http URL on our domain, which would be answered 200
  await assert.rejects(plain.http.get("http://a.eb2b.com.pl/x"), OffDomain);
  assert.ok(!urls(plain.log).some((u) => u.startsWith("http:")));
});

test("a link platform's hosts are never reached, robots.txt included (D11 link, operator's refusal 2026-12-18)", async () => {
  const { http, log } = scripted(async () => response(200, "ok"), REACHABLE);
  for (const u of ["https://platformazakupowa.pl/robots.txt", "https://platformazakupowa.pl/transakcja/1",
    "https://accounts.opennexus.com/x"]) {
    await assert.rejects(http.get(u), OffDomain);
    await assert.rejects(http.gapOf(u), OffDomain);
  }
  // a redirect from an allowed platform to it is refused before the hop
  const hop = scripted(async (url) => (new URL(url).pathname === "/robots.txt" ? response(404)
    : response(302, "", { location: "https://platformazakupowa.pl/file/get_new/abc" })), REACHABLE);
  await assert.rejects(hop.http.get("https://x.logintrade.net/a"), OffDomain);
  assert.deepEqual(log, []);
  assert.ok(!urls(hop.log).some((u) => u.includes("platformazakupowa")));
});

test("every hop goes out with redirect: manual (R7: no hop the client follows unchecked)", async () => {
  const modes: (string | undefined)[] = [];
  const { http } = client((u, init) => {
    modes.push(init.redirect);
    return noRobots()(u);
  });
  await http.get("https://a.eb2b.com.pl/x");
  assert.deepEqual(modes, ["manual", "manual"]);
});

test("the session cookie is kept across redirect hops", async () => {
  // the anonymous SSO bounce sets a session cookie the next hop must carry
  const { http } = client((u, init) => {
    if (u.pathname === "/robots.txt") return response(404);
    if (u.pathname === "/start") {
      return response(302, "", { location: "https://accounts.opennexus.com/back", "set-cookie": "S=1; Path=/; Domain=eb2b.com.pl" });
    }
    if (u.pathname === "/back") return response(302, "", { location: "https://a.eb2b.com.pl/end" });
    return response(200, new Headers(init.headers).get("cookie") ?? "");
  });
  assert.equal((await http.get("https://a.eb2b.com.pl/start")).text, "S=1");
});

const WALLS: [string, () => Response][] = [
  ["401", () => response(401)],
  ["g-recaptcha", () => response(200, '<div class="g-recaptcha"></div>', { "content-type": "text/html" })],
  ["h-captcha", () => response(200, '<div class="h-captcha" data-sitekey="k"></div>', { "content-type": "text/html" })],
  ["cf-turnstile", () => response(200, '<div class="cf-turnstile"></div>', { "content-type": "text/html; charset=utf-8" })],
];
for (const [name, wall] of WALLS) {
  test(`a ${name} wall is Unsupported, never worked around (D2)`, async () => {
    const { http } = client(noRobots(wall));
    await assert.rejects(http.get("https://a.eb2b.com.pl/x"), isUnsupported("login", "captcha"));
  });
}

test("a redirect to a login page is login", async () => {
  const { http } = client(noRobots((u) => (u.pathname === "/x" ? response(302, "", { location: "/app/login/" }) : response(200))));
  await assert.rejects(http.get("https://a.eb2b.com.pl/x"), isUnsupported("login"));
});

test("the run's deadline defers without a request", async () => {
  const { http, log } = client(noRobots(), 1.0); // robots.txt at 0 s, the page's slot at 2 s: past the deadline
  await assert.rejects(http.get("https://a.eb2b.com.pl/x"), Deferred);
  assert.deepEqual(urls(log), ["https://a.eb2b.com.pl/robots.txt"]);
});

test("5xx is Transient after the attempts, a 4xx is returned at once", async () => {
  const { http, log } = client(noRobots((u) => (u.pathname === "/down" ? response(503) : response(403))));
  assert.equal((await http.get("https://a.eb2b.com.pl/refused")).status, 403);
  await assert.rejects(http.get("https://a.eb2b.com.pl/down"), Transient);
  assert.equal(urls(log).filter((u) => u.endsWith("/down")).length, 4);
  assert.equal(urls(log).filter((u) => u.endsWith("/refused")).length, 1);
});

test("a download streams to its file and leaves no .tmp", async () => {
  const dir = tmp();
  const { http } = client(noRobots(() => response(200, "%PDF-1.7 x")));
  assert.equal(await http.download("https://a.eb2b.com.pl/f", path.join(dir, "f.pdf")), 10);
  assert.equal(fs.readFileSync(path.join(dir, "f.pdf"), "utf8"), "%PDF-1.7 x");
  assert.deepEqual(fs.readdirSync(dir), ["f.pdf"]);
});

// robots.txt semantics come from robots-parser; these pin the ones the platforms' files rely on
const PZ_ROBOTS = "User-agent: *\nCrawl-delay: 900\nAllow: /\nDisallow: /file/get_new/*\n\nUser-agent: AhrefsBot\nDisallow: /\n";

/** Whether `path` on a host with `robots` is fetched, and the gap it gets. */
async function robotsSay(robots: string, paths: string[]) {
  const { http, log } = scripted(async (url) => (url.endsWith("/robots.txt") ? response(200, robots) : response(200)), ["a.pl"]);
  const allowed: boolean[] = [];
  for (const p of paths) {
    allowed.push(await http.get("https://a.pl" + p).then(() => true, (e) => (e instanceof Disallowed ? false : Promise.reject(e))));
  }
  return { allowed, gap: await http.gapOf("https://a.pl/"), log };
}

test("robots.txt: the longest match wins over an earlier Allow: /, wildcards match", async () => {
  const { allowed, gap } = await robotsSay(PZ_ROBOTS, [
    "/file/get_new/abc.pdf", "/transakcja/1408541", "/DocumentService,getAttachmentUnlogged,x.html",
  ]);
  assert.deepEqual(allowed, [false, true, true]);
  assert.equal(gap, 900);
});

test("robots.txt: our own group, the $ end anchor, and an empty Disallow", async () => {
  const own = await robotsSay("User-agent: przetargi\nDisallow: /*.pdf$\n\nUser-agent: *\nDisallow: /\n", ["/a.pdf", "/a.pdf?x=1", "/b"]);
  assert.deepEqual([...own.allowed, own.gap], [false, true, true, GAP_S]);
  assert.deepEqual((await robotsSay("User-agent: *\nDisallow:\n", ["/anything"])).allowed, [true]);
});

test("an invisible reCAPTCHA is not a wall", async () => {
  const page = '<div class="g-recaptcha" data-size="invisible" data-sitekey="k"></div><table id="allAttachmentsTable">';
  const { http } = client(noRobots(() => response(200, page, { "content-type": "text/html" })));
  assert.ok((await http.get("https://a.eb2b.com.pl/x")).text.includes("allAttachmentsTable"));
});

test("a body fetch already decoded is not decoded again, and its encoding headers are dropped", async () => {
  // eb2b compresses every answer; fetch hands the body over decoded with Content-Encoding still set
  const { http } = client(() => response(200, '{"data": []}', { "content-encoding": "gzip", "content-length": "33" }));
  const r = await http.get("https://a.eb2b.com.pl/x");
  assert.deepEqual(r.json(), { data: [] });
  assert.equal(r.headers.get("content-encoding"), null);
});

test("a download retried after a cut body is byte-identical (D3)", async () => {
  // a retried download starts the file again; the bytes of a broken attempt never end up in the document
  const tries: string[] = [];
  const broken = () =>
    new Response(new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode("PARTIAL-"));
        c.error(new TypeError("terminated")); // what fetch raises when the socket closes mid-body
      },
    }));
  const { http } = client(noRobots((u) => {
    tries.push(u.pathname);
    return tries.length === 1 ? broken() : response(200, "%PDF-FULL");
  }));
  const dest = path.join(tmp(), "f.pdf");
  assert.equal(await http.download("https://a.eb2b.com.pl/f", dest), 9);
  assert.equal(fs.readFileSync(dest, "utf8"), "%PDF-FULL");
  assert.equal(tries.length, 2);
});

test("a programming error in the transport is not retried as a network failure", async () => {
  let calls = 0;
  const { http } = client(noRobots(() => {
    calls++;
    throw new RangeError("bug");
  }));
  await assert.rejects(http.get("https://a.eb2b.com.pl/x"), RangeError);
  assert.equal(calls, 1);
});

test("a long Retry-After defers instead of retrying, and the domain stays quiet without a sleep", async () => {
  const { http, log } = client(noRobots((u) => (u.pathname === "/x" ? response(429, "", { "retry-after": "900" }) : response(200))));
  await assert.rejects(http.get("https://a.eb2b.com.pl/x"), Deferred);
  assert.equal(urls(log).filter((u) => u.endsWith("/x")).length, 1);
  await assert.rejects(http.get("https://b.eb2b.com.pl/y"), Deferred); // at once: other platforms' tenders go on
  assert.equal(urls(log).filter((u) => u.endsWith("/y")).length, 0);
  assert.ok(log.at(-1)![0] < 900);
});

test("robots.txt behind a redirect is honoured (D11, RFC 9309 2.3.1.2)", async () => {
  const { http, log } = client((u) => {
    if (u.hostname === "a.eb2b.com.pl" && u.pathname === "/robots.txt") {
      return response(301, "", { location: "https://www.eb2b.com.pl/robots.txt" });
    }
    if (u.pathname === "/robots.txt") return response(200, "User-agent: *\nDisallow: /private\n");
    return response(200);
  });
  await assert.rejects(http.get("https://a.eb2b.com.pl/private/x"), Disallowed);
  assert.ok(!urls(log).some((u) => u.includes("/private")));
});

test("a robots.txt answering 5xx is Transient and nothing is crawled (D11)", async () => {
  const { http, log } = client((u) => (u.pathname === "/robots.txt" ? response(503) : response(200)));
  await assert.rejects(http.get("https://a.eb2b.com.pl/x"), Transient);
  assert.ok(urls(log).every((u) => u.endsWith("/robots.txt")));
});

test("a download's error status is not a file", async () => {
  const dir = tmp();
  const { http } = client(noRobots(() => response(404, "brak pliku")));
  await assert.rejects(http.download("https://a.eb2b.com.pl/f", path.join(dir, "f.pdf")), isUnsupported("not_found"));
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("a body over its cap is TooLarge", async () => {
  const { http } = client(noRobots(() => response(200, Buffer.alloc(MAX_PAGE + 1, "x"))));
  await assert.rejects(http.get("https://a.eb2b.com.pl/page"), TooLarge);
});

test("search posts only to a declared address and never follows a redirect (ADR 0007: a form cannot leave the source)", async () => {
  const seen: [string | undefined, unknown, string][] = [];
  const search = "https://a.eb2b.com.pl/search";
  const transport: Transport = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === "/robots.txt") return response(404);
    seen.push([init.method, init.body, url]);
    return u.search ? response(302, "", { location: "https://b.eb2b.com.pl/other" }) : response(200, "wyniki");
  };
  const none = scripted(transport, DOMAINS);
  await assert.rejects(none.http.search(search, new URLSearchParams()), OffDomain);
  assert.equal(none.http.requests, 0);
  const { http } = scripted(transport, DOMAINS, Infinity, { searches: [search] });
  const form = new URLSearchParams({ strona: "1" });
  assert.equal((await http.search(search, form)).text, "wyniki");
  await assert.rejects(http.search(search + "/inny", form), OffDomain);
  await assert.rejects(http.search(search + "?x=1", form), OffDomain);
  assert.deepEqual(seen, [["POST", form, search], ["POST", form, search + "?x=1"]]);
});

test("every request but a declared search is a GET (architecture decision 7: the platform boundary only reads)", async () => {
  const methods: (string | undefined)[] = [];
  const transport: Transport = async (url, init) => {
    methods.push(init.method);
    return noRobots()(new URL(url));
  };
  await scripted(transport, DOMAINS).http.get("https://a.eb2b.com.pl/x");
  assert.deepEqual(methods, ["GET", "GET"]);
});

test("a robots.txt Disallow stops a search before its form is sent", async () => {
  const search = "https://a.eb2b.com.pl/search";
  const { http, log } = scripted(async () => response(200, "User-agent: *\nDisallow: /search\n"), DOMAINS, Infinity, { searches: [search] });
  await assert.rejects(http.search(search, new URLSearchParams()), Disallowed);
  assert.equal(log.length, 1); // robots.txt only
});
