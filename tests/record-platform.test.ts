// tools/record-platform.ts: what it records replays (tests/helpers/platforms.ts reads the same case format), with
// e-mail addresses, phone numbers and cookie values scrubbed. The network is a stubbed global fetch.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Http } from "../src/platforms/http.ts";
import { DOMAINS } from "../src/platforms/index.ts";
import { recording, scrub, type Recorded } from "../tools/record-platform.ts";
import { Replay } from "./helpers/platforms.ts";

test("scrub removes e-mail addresses and phone numbers, keeps the rest", () => {
  const body = Buffer.from("Kontakt: jan.kowalski@urzad.example.pl, tel. +48 12 345 67 89; nr 2026/BZP 00574524", "utf8");
  assert.equal(scrub(body).toString("utf8"), "Kontakt: adres@example.invalid, tel. 000 000 000; nr 2026/BZP 00574524");
  assert.equal(scrub(Buffer.from("Zażółć 2026-11-20", "utf8")).toString("utf8"), "Zażółć 2026-11-20");
});

test("a recorded case replays: same answers, cookie values scrubbed", async (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "record-"));
  const page = "https://x.logintrade.net/zapytania/1";
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/robots.txt")) return new Response("User-agent: *\nAllow: /\n", { status: 200 });
    return new Response("<html>Załącznik</html>", {
      status: 200, headers: { "content-type": "text/html; charset=utf-8", "set-cookie": "sid=secret; Path=/" },
    });
  });
  const log: Recorded[] = [];
  const live = new Http(DOMAINS, { transport: recording(out, log), sleep: async () => {} });
  const first = await live.get(page);
  fs.writeFileSync(path.join(out, "responses.json"), JSON.stringify(log, null, 1));
  assert.deepEqual(log.map((r) => r.url), ["https://x.logintrade.net/robots.txt", page]);
  assert.equal(log[1].headers["set-cookie"], "sid=x; Path=/");
  const replay = new Replay(out);
  const again = await new Http(DOMAINS, { transport: replay.transport, sleep: async () => {} }).get(page);
  assert.equal(again.text, first.text);
  assert.equal(again.text, "<html>Załącznik</html>");
  assert.deepEqual(replay.left, []);
});
