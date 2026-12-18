// ezamawiajacy.pl: the page parser's folder and markup rules (matching on real list rows is platforms.test.ts `pick`).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Unsupported } from "../src/platforms/index.ts";
import * as e from "../src/platforms/ezamawiajacy.ts";

const fileRow = (id: string, name: string, data: string) =>
  `<tr class="fileDataRow" id="${id}"><td class="text long"> ${name} </td>` +
  `<script>$("#x").data({ ${data} });</script></tr>`;

const PAGE =
  "<h2>Dokumenty zamówienia </h2>" +
  fileRow("_-2", "Dane kontaktowe", "downloadUrl: '/pn/c/x/preview'") +
  fileRow("_1", "SWZ.pdf", "downloadPostUrl: '/repository/download/123abc',") +
  "<h2>Dokumenty udostępnione </h2>" +
  fileRow("a1", "Wyniki badań geotechnicznych", "enterFolderUrl: '/pn/c/d/notice/public/7/details?folder=20e9&'") +
  fileRow("a2", "Informacje o wynikach", "enterFolderUrl: '/pn/c/d/notice/public/7/details?folder=0002&'") +
  fileRow("a3", "Publiczna Sesja Otwarcia Ofert - X", "enterFolderUrl: '/pn/c/d/notice/public/7/details?folder=a&'");

test("folders are skipped only by the platform's own names", () => {
  const [docs, folders] = e.parsePage(PAGE, "https://c.ezamawiajacy.pl/pn/c/demand/notice/public/7/details");
  assert.deepEqual(docs.map((d) => d.url), ["https://c.ezamawiajacy.pl/repository/download/123abc?openInBrowser=true"]);
  assert.deepEqual(folders, ["https://c.ezamawiajacy.pl/pn/c/d/notice/public/7/details?folder=20e9"]);
});

test("unexpected markup is an error, not a final reason", () => {
  const notAUnsupported = (x: unknown) => x instanceof Error && !(x instanceof Unsupported);
  assert.throws(() => e.parsePage(PAGE + fileRow("_9", "Nowy plik.pdf", "fileUrl: '/x'"), "https://c.ezamawiajacy.pl/p"), notAUnsupported);
  assert.throws(() => e.parseList("<table><tr class='dataRow' id='1'><td>x</td></tr></table>"), notAUnsupported);
  assert.deepEqual(e.parseList('<div class="no_content_info">Brak wyników</div>'), []);
});
