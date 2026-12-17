// tests/test_convert.py, ported (the part that needs no converter): the archive bounds and the kind sniffing are pure,
// `run` over inputs that need no external tool runs anywhere. The conversions through LibreOffice, pdftotext and 7z
// are tests/convert/ (`npm run test:convert`, in the convert image). Each test name says the regression it catches.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock, test, type TestContext } from "node:test";
import * as convert from "../src/convert.ts";
import { LIMITS } from "../src/convert.ts";
import { listing, MB, outputs, pending, xades, zipped, docx } from "./helpers/convert.ts";

mock.method(convert.io, "log", () => {}); // run's JSON line

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "convert-test-"));

function lower(t: TestContext, key: keyof typeof LIMITS, value: number) {
  const was = LIMITS[key];
  LIMITS[key] = value;
  t.after(() => {
    LIMITS[key] = was;
  });
}

// convert.bounded (D7)

test("bounded accepts an ordinary archive", () => {
  assert.equal(convert.bounded(listing([{ Path: "SWZ", Folder: "+", Attributes: "D" }, ["SWZ/Zał 1.pdf", 5 * MB]]), 4 * MB), null);
});

test("bounded members counted per set", () => {
  assert.equal(convert.bounded(listing(Array.from({ length: 501 }, (_, i) => [`${i}.pdf`, 10] as [string, number])), 1000), "members");
  assert.equal(convert.bounded(listing([["a.pdf", 10], ["b.pdf", 10]]), 1000, 1, 499), "members"); // earlier ones count
  assert.equal(convert.bounded(listing([["a.pdf", 10]]), 1000, 1, 499), null);
});

test("bounded unpacked size per set and entry size", () => {
  assert.equal(convert.bounded(listing([["a.pdf", 199 * MB], ["b.pdf", 52 * MB]]), 251 * MB), "unpacked");
  assert.equal(convert.bounded(listing([["a.pdf", 10 * MB]]), 10 * MB, 1, 0, 245 * MB), "unpacked");
  assert.equal(convert.bounded(listing([["a.pdf", 10 * MB]]), 10 * MB, 1, 0, 240 * MB), null);
  assert.equal(convert.bounded(listing([["a.pdf", 201 * MB]]), 201 * MB), "entry");
  assert.equal(convert.bounded(listing([{ Path: "a.pdf", Folder: "-", Size: "" }]), 1000), "size"); // unknown: unbounded
});

test("bounded ratio over 100 above one megabyte", () => {
  assert.equal(convert.bounded(listing([["zeros.txt", 20 * MB]]), 20_503), "ratio");
  assert.equal(convert.bounded(listing([["a.xml", 900_000]]), 2_000), null); // small text compresses well
});

test("bounded ratio ignores a physical size forged in the comment", () => {
  const forged = listing([["zeros.txt", 20 * MB]], "Comment = \n{\nx\nPhysical Size = 999999999\n}\n");
  assert.equal(convert.parseListing(forged)[0]["Physical Size"], "999999999"); // what 7-Zip prints for such a zip
  assert.equal(convert.bounded(forged, 20_503), "ratio");
});

test("bounded depth", () => {
  assert.equal(convert.bounded(listing([["a.pdf", 10]]), 1000, 3), null);
  assert.equal(convert.bounded(listing([["a.pdf", 10]]), 1000, 4), "depth");
});

for (const p of ["../etc/passwd", "a/../../b", "/etc/passwd", "a\\..\\..\\b", "C:\\x.pdf", ""]) {
  test(`bounded refuses traversal: ${JSON.stringify(p)}`, () => {
    assert.equal(convert.bounded(listing([[p, 10]]), 1000), "path");
  });
}

test("bounded refuses links", () => {
  const link = (e: Record<string, string>) => convert.bounded(listing([{ Path: "l", Folder: "-", Size: "1", ...e }]), 1000);
  assert.equal(link({ Attributes: " lrwxr-xr-x" }), "link");
  assert.equal(link({ "Symbolic Link": "/etc/passwd" }), "link");
  assert.equal(link({ Attributes: "A -rw-r--r--" }), null); // an MS-DOS-host link looks like this: the walk after 7z x stops it
});

// convert.sniff: magic bytes, never the name

const b = (s: string) => Buffer.from(s, "latin1");

test("sniff by magic bytes", async () => {
  const cases: [Buffer, string][] = [
    [b("%PDF-1.7\n"), "pdf"],
    [await docx("x"), "office"],
    [await zipped({ mimetype: "application/vnd.oasis.opendocument.text" }), "office"],
    [await zipped({ "SWZ.pdf": "%PDF" }), "archive"],
    [b("7z\xbc\xaf\x27\x1c\x00\x04"), "archive"],
    [b("Rar!\x1a\x07\x01\x00"), "archive"],
    [b("\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1\x00"), "ole"],
    [b("{\\rtf1\\ansi"), "rtf"],
    [b("\xef\xbb\xbf<?xml version='1.0'?><a/>"), "xml"],
    [b("\x30\x82\x01\x00\x06\x09\x2a\x86\x48\x86\xf7\x0d\x01\x07\x02\xa0"), "cms"],
    [Buffer.from("Zażółć gęślą jaźń"), "text"],
    [cp1250("Zażółć gęślą jaźń"), "text"],
    [b("\x89PNG\r\n\x1a\n\x00\x00"), "unknown"],
  ];
  for (const [data, kind] of cases) assert.equal(await convert.sniff(data), kind, data.subarray(0, 20).toString("latin1"));
});

/** CP1250 bytes of Polish text (the letters this test uses). */
function cp1250(s: string): Buffer {
  const map: Record<string, number> = { ż: 0xbf, ó: 0xf3, ł: 0xb3, ć: 0xe6, ę: 0xea, ś: 0x9c, ą: 0xb9, ź: 0x9f, ń: 0xf1 };
  return Buffer.from([...s].map((c) => map[c] ?? c.charCodeAt(0)));
}

test("archive handler pinned to the magic", () => {
  const cases: [string, string | null][] = [
    ["PK\x03\x04", "zip"], ["7z\xbc\xaf\x27\x1c\x00", "7z"], ["Rar!\x1a\x07\x00", "rar"], ["Rar!\x1a\x07\x01\x00", "rar5"],
    ["ustar", null],
  ];
  for (const [data, atype] of cases) assert.equal(convert.archiveType(b(data)), atype);
});

test("sniff on a head cut inside a utf8 character", async () => {
  assert.equal(await convert.sniff(Buffer.from("zażółć").subarray(0, -1), Buffer.alloc(0)), "text");
});

test("xades enveloping payload, detached none, plain xml refused", async () => {
  assert.deepEqual(await convert.xadesPayload(xades(Buffer.from("%PDF-1.4 signed"))), Buffer.from("%PDF-1.4 signed")); // not the properties' digest
  assert.equal(await convert.xadesPayload(xades()), null);
  await assert.rejects(convert.xadesPayload(Buffer.from("<?xml version='1.0'?><faktura>1</faktura>")));
});

test("xades element count is bounded", async (t) => {
  lower(t, "MAX_XML_ELEMENTS", 3);
  await assert.rejects(convert.xadesPayload(xades(Buffer.from("x"))), /too many elements/);
});

// convert.run without external tools

test("run writes pages and files then deletes in", async () => {
  const root = tmpDir();
  const s = pending(root, "ocds-1", "abc", {
    "1-opis.txt": "Opis przedmiotu zamówienia: koszenie", "2-SWZ.pdf.xades": xades(), "3-x.png": b("\x89PNG\r\n\x1a\n"),
  });
  const counts = await convert.run(root);
  const [files, pages] = outputs(s);
  assert.ok(!fs.existsSync(path.join(s, "in")) && !fs.readdirSync(s).some((f) => f.endsWith(".tmp")));
  assert.deepEqual(pages, [{ file: "1-opis.txt", page: 1, text: "Opis przedmiotu zamówienia: koszenie" }]);
  assert.deepEqual(
    Object.fromEntries(Object.entries(files).map(([k, v]) => [k, [v.kind, v.status, v.pages]])),
    { "1-opis.txt": ["text", "ok", 1], "2-SWZ.pdf.xades": ["signature", "signature", 0], "3-x.png": ["unknown", "unknown", 0] },
  );
  assert.deepEqual(counts, { sets: 1, sets_failed: 0, "text:ok": 1, "signature:signature": 1, "unknown:unknown": 1 });
});

test("run skips converted sets and downloads in progress", async () => {
  const root = tmpDir();
  const done = pending(root, "ocds-1", "a", { "1-a.txt": "x" });
  fs.writeFileSync(path.join(done, "pages.jsonl.gz"), "");
  const partial = pending(root, "ocds-2", ".tmp-123", { "1-b.txt": "x" }); // docs.download before its rename
  const ok = pending(root, "ocds-3", "c", { "1-c.txt": "short" });
  assert.deepEqual(await convert.run(root), { sets: 1, sets_failed: 0, "text:ok": 1 });
  assert.ok(fs.existsSync(path.join(done, "in")) && fs.existsSync(path.join(partial, "in")));
  assert.ok(!fs.existsSync(path.join(ok, "in")));
  assert.equal(outputs(ok)[0]["1-c.txt"].no_text_pages, 1); // under 20 non-space characters
  assert.ok(!fs.existsSync(path.join(ok, convert.STATE)) && !fs.existsSync(path.join(ok, convert.CURRENT)));
});

test("text over the file cap is limit:text and the next set converts", async () => {
  const root = tmpDir();
  const big = pending(root, "ocds-1", "a", {
    "1-big.txt": Buffer.from("Zażółć ".repeat(LIMITS.MAX_FILE_TEXT / 10)),
    "2-nul.txt": Buffer.alloc(LIMITS.MAX_FILE_TEXT + 1),
    "3-ok.txt": "Opis przedmiotu zamowienia",
  });
  const nxt = pending(root, "ocds-2", "b", { "1-c.txt": "Opis przedmiotu zamowienia" });
  const counts = await convert.run(root);
  const [files, pages] = outputs(big);
  assert.equal(files["1-big.txt"].status, "limit:text");
  assert.equal(files["2-nul.txt"].status, "limit:text");
  assert.deepEqual(pages.map((p) => p.file), ["3-ok.txt"]);
  assert.equal(counts.sets, 2);
  assert.equal(counts["text:limit:text"], 2);
  assert.equal(outputs(nxt)[0]["1-c.txt"].status, "ok");
});

test("text over the set cap is limit:text", async (t) => {
  lower(t, "MAX_SET_TEXT", 100);
  const s = pending(tmpDir(), "ocds-1", "a", { "1-a.txt": "a".repeat(60), "2-b.txt": "b".repeat(60), "3-c.txt": "c".repeat(40) });
  const files = await convert.convertSet(s);
  assert.deepEqual(["1-a.txt", "2-b.txt", "3-c.txt"].map((f) => files[f].status), ["ok", "limit:text", "ok"]);
  assert.deepEqual(outputs(s)[1].map((p) => p.file), ["1-a.txt", "3-c.txt"]);
});

test("control characters stripped from labels", async () => {
  const root = tmpDir();
  const s = pending(root, "ocds-1", "a", { "1-b\x1b[31mred.txt": "Opis przedmiotu zamowienia" });
  await convert.run(root);
  assert.deepEqual(Object.keys(outputs(s)[0]), ["1-b[31mred.txt"]);
});

const KILLER = (module: string) => `import * as convert from ${JSON.stringify(module)};
const real = convert.DocSet.prototype.convert;
convert.DocSet.prototype.convert = function (name, file, depth) { // a document that runs the worker out of memory
  if (name === "1-oom.txt") process.kill(process.pid, "SIGKILL");
  return real.call(this, name, file, depth);
};
await convert.main();
`;

test("a killed worker fails its file and the run goes on", async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, "killer.mjs"), KILLER(new URL("../src/convert.ts", import.meta.url).href));
  const root = path.join(dir, "docs");
  const s = pending(root, "ocds-1", "a", { "1-oom.txt": "x", "2-ok.txt": "Opis przedmiotu zamowienia" });
  const nxt = pending(root, "ocds-2", "b", { "1-c.txt": "Opis przedmiotu zamowienia" });
  const counts = await convert.run(root, [process.execPath, path.join(dir, "killer.mjs")]);
  assert.deepEqual(counts, { sets: 2, sets_failed: 0, "unknown:failed:killed": 1, "text:ok": 2 });
  const [files, pages] = outputs(s);
  assert.equal(files["1-oom.txt"].status, "failed:killed");
  assert.deepEqual(pages.map((p) => p.file), ["2-ok.txt"]);
  assert.ok(!fs.existsSync(path.join(s, "in")) && !fs.existsSync(path.join(nxt, "in")));
});

test("a set whose worker keeps failing is given up", async () => {
  const root = tmpDir();
  const s = pending(root, "ocds-1", "a", { "1-a.txt": "x" });
  const crash = [process.execPath, "-e", "process.exit(3)"];
  for (let i = 0; i < convert.MAX_ATTEMPTS; i++) {
    assert.deepEqual(await convert.run(root, crash), { sets: 0, sets_failed: 1 });
  }
  assert.deepEqual(await convert.state(s), { attempts: convert.MAX_ATTEMPTS, failed: "failed:crash" });
  assert.deepEqual(await convert.run(root), { sets: 0, sets_failed: 0, sets_given_up: 1 });
  assert.ok(fs.existsSync(path.join(s, "in")) && !fs.existsSync(path.join(s, "pages.jsonl.gz")));
});

test("run deadline defers the remaining sets", async () => {
  const root = tmpDir();
  pending(root, "ocds-1", "a", { "1-a.txt": "x" });
  assert.deepEqual(await convert.run(root, convert.WORKER, 0), { sets: 0, sets_failed: 0, sets_deferred: 1 });
});

/** convert.io.tool as 7-Zip would answer for archives each holding files of `sizes` bytes (no 7z needed). */
function fake7z(t: TestContext, sizes: number[]) {
  t.mock.method(convert.io, "tool", async (argv: string[]) => {
    if (argv[0] === "7z" && argv[1] === "l") return Buffer.from(listing(sizes.map((n, i) => [`${i}.txt`, n])));
    const out = argv.find((a) => a.startsWith("-o"))!.slice(2);
    fs.mkdirSync(out);
    sizes.forEach((n, i) => fs.writeFileSync(path.join(out, `${i}.txt`), "x".repeat(n)));
    return Buffer.alloc(0);
  });
}

for (const [bound, value, limit] of [["MAX_MEMBERS", 3, "limit:members"], ["MAX_UNPACKED", 300, "limit:unpacked"]] as const) {
  test(`archive bounds count every archive of the set: ${bound}`, async (t) => {
    // D7: two archives of 2 files and 200 bytes each pass one at a time, but not together
    fake7z(t, [100, 100]);
    lower(t, bound, value);
    const s = pending(tmpDir(), "ocds-1", "a", { "1-a.zip": await zipped({ a: "1" }), "2-b.zip": await zipped({ b: "2" }) });
    const files = await convert.convertSet(s);
    assert.deepEqual([files["1-a.zip"].status, files["2-b.zip"].status], ["ok", limit]);
  });
}

test("tool output over its limit fails the file", async () => {
  await assert.rejects(
    convert.io.tool([process.execPath, "-e", "process.stdout.write('x'.repeat(5000))"], tmpDir(), 1000),
    (e: unknown) => e instanceof convert.Failed && e.status === "limit:text",
  );
});

test("tool exit status: non-zero names the tool, a missing tool fails", async () => {
  await assert.rejects(
    convert.io.tool([process.execPath, "-e", "process.exit(2)"], tmpDir()),
    (e: unknown) => e instanceof convert.Failed && e.status === `failed:${path.basename(process.execPath)}`,
  );
  await assert.rejects(convert.io.tool(["no-such-tool-here"], tmpDir()), convert.Failed);
});

test("set deadline leaves the rest limit:deadline", async () => {
  const s = pending(tmpDir(), "ocds-1", "a", { "1-a.txt": "Opis przedmiotu zamowienia" });
  const files = await convert.convertSet(s, {}, -1);
  assert.equal(files["1-a.txt"].status, "limit:deadline");
});
