// tests/test_convert.py's `-m convert` part, ported: the conversions through LibreOffice, pdftotext and 7z, run only
// in the convert image (`npm run test:convert`; `npm test` leaves this folder out). One document set holds every case.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { before, mock, test } from "node:test";
import * as convert from "../../src/convert.ts";
import type { FileRow } from "../../src/convert.ts";
import { docx, MB, outputs, pdf, pending, tarNamedLikeAZip, xades, zipped, zipWith } from "../helpers/convert.ts";

mock.method(convert.io, "log", () => {});

const NORM = { name: "norm.txt", data: "Opis przedmiotu zamowienia obok linku", system: 3, attr: 0o100644 * 2 ** 16 };
const LINK = 0o120777 * 2 ** 16;

let counts: Record<string, number>;
let files: Record<string, FileRow>;
let pages: Map<string, string>;
let base: string;
let root: string;

before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "convert-image-"));
  root = path.join(base, "docs");
  const s = pending(root, "ocds-1", "abc", {
    "1-Zał 2.docx": await docx("Formularz ofertowy wykonawcy"),
    "2-SWZ.pdf": pdf("Rozdzial I warunki udzialu w postepowaniu", "Rozdzial II wadium 5000 PLN zabezpieczenie"),
    "3-dokumentacja.zip": await zipped({
      "inner.zip": await zipped({ "Przedmiar/przedmiar.pdf": pdf("Przedmiar robot koszenie trawnikow 12000 m2") }),
    }),
    "4-bomb.zip": await zipped({ "zeros.txt": Buffer.alloc(20 * MB) }),
    "5-SWZ.pdf.xades": xades(pdf("Podpisany dokument z trescia specyfikacji")),
    // an MS-DOS-host symlink: no `l` in the listing's Attributes, so only 7z's -snl- and the walk stop it
    "6-doslink.zip": await zipWith([
      { name: "passwd", data: "/etc/passwd", system: 0, attr: LINK + 0x20 },
      { name: "docs", data: "../../../../app/data/docs", system: 0, attr: LINK + 0x20 },
      NORM,
    ]),
    "7-unixlink.zip": await zipWith([{ name: "passwd", data: "/etc/passwd", system: 3, attr: LINK }, NORM]),
    "8-traversal.zip": await zipWith([
      { name: "../../escaped.txt", data: "Opis przedmiotu zamowienia", system: 3, attr: 0o100644 * 2 ** 16 },
    ]),
    "9-comment.zip": await zipWith(
      [{ name: "zeros.txt", data: Buffer.alloc(20 * MB), system: 3, attr: 0o100644 * 2 ** 16 }],
      "x\nPhysical Size = 999999999\n",
    ),
    "a-poly.tar": await tarNamedLikeAZip(),
  });
  counts = await convert.run(root);
  const [f, p] = outputs(s);
  files = f;
  pages = new Map(p.map((x) => [`${x.file}#${x.page}`, x.text]));
});

const page = (file: string, n: number) => pages.get(`${file}#${n}`) ?? "";

/** Every path under `dir`, not following links. */
const walk = (dir: string) => fs.readdirSync(dir, { recursive: true, withFileTypes: true });

test("docx converted through LibreOffice", () => {
  assert.equal(files["1-Zał 2.docx"].kind, "office");
  assert.equal(files["1-Zał 2.docx"].status, "ok");
  assert.match(page("1-Zał 2.docx", 1), /Formularz ofertowy wykonawcy/);
});

test("pdf pages split on form feed", () => {
  assert.equal(files["2-SWZ.pdf"].pages, 2);
  assert.equal(files["2-SWZ.pdf"].no_text_pages, 0);
  assert.match(page("2-SWZ.pdf", 1), /warunki udzialu/);
  assert.match(page("2-SWZ.pdf", 2), /wadium 5000/);
});

test("nested zip members named by their path", () => {
  const member = "3-dokumentacja.zip/inner.zip/Przedmiar/przedmiar.pdf";
  assert.equal(files[member].status, "ok");
  assert.match(page(member, 1), /koszenie trawnikow/);
  assert.equal(files["3-dokumentacja.zip"].kind, "archive");
  assert.equal(files["3-dokumentacja.zip/inner.zip"].kind, "archive");
});

test("zip bomb fails only that archive", () => {
  assert.equal(files["4-bomb.zip"].status, "limit:ratio");
  assert.ok(!Object.keys(files).some((f) => f.startsWith("4-bomb.zip/")));
  assert.equal(counts.sets, 1);
  assert.equal(counts.sets_failed, 0);
});

test("xades-wrapped pdf converted under its name", () => {
  assert.equal(files["5-SWZ.pdf.xades"].kind, "pdf");
  assert.equal(files["5-SWZ.pdf.xades"].status, "ok");
  assert.match(page("5-SWZ.pdf.xades", 1), /Podpisany dokument/);
});

test("real 7z creates no link whatever host wrote it", () => {
  assert.equal(files["6-doslink.zip"].status, "ok");
  assert.deepEqual(Object.keys(files).filter((f) => f.startsWith("6-doslink.zip/")), ["6-doslink.zip/norm.txt"]);
  assert.equal(files["7-unixlink.zip"].status, "limit:link");
  assert.ok(!walk(root).some((d) => d.isSymbolicLink()));
});

test("real 7z listing traversal and forged comment", () => {
  assert.equal(files["8-traversal.zip"].status, "limit:path");
  // 7z unpacks under os.tmpdir()/convert-*/x: two levels up is os.tmpdir() itself
  assert.ok(!walk(base).some((d) => d.name === "escaped.txt") && !fs.existsSync(path.join(os.tmpdir(), "escaped.txt")));
  assert.equal(files["9-comment.zip"].status, "limit:ratio"); // the comment's Physical Size is not read
});

test("7z handler pinned to the sniffed magic", () => {
  assert.equal(files["a-poly.tar"].kind, "archive");
  assert.equal(files["a-poly.tar"].status, "failed:7z");
  assert.ok(!Object.keys(files).some((f) => f.startsWith("a-poly.tar/")));
});
