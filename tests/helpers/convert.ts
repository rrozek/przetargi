// Inputs of the converter tests, all built here (tests/convert.test.ts on the host, tests/convert/ in the image): a
// `7z l -slt` listing, zips (also with the host system and attributes other tools write), a minimal PDF, a docx, an XML
// signature, a tar whose name starts with the zip magic, and a pending document set with its outputs read back.
import fs from "node:fs";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { gunzipSync } from "node:zlib";
import tar from "tar-stream";
import yazl from "yazl";
import type { FileRow } from "../../src/convert.ts";

export const MB = 2 ** 20;

type Entry = [string, number] | Record<string, string>;

/** A `7z l -slt` listing: entries are [path, size] or objects of fields; `header` goes where 7-Zip prints a zip's
 * comment. */
export function listing(entries: Entry[], header = ""): string {
  const blocks = entries.map((e) => {
    const fields = Array.isArray(e) ? { Path: e[0], Folder: "-", Size: String(e[1]), Attributes: " -rw-r--r--" } : e;
    return Object.entries(fields).map(([k, v]) => `${k} = ${v}`).join("\n");
  });
  return (
    "7-Zip 25.01\n\nListing archive: a.zip\n\n--\nPath = a.zip\nType = zip\n" +
    `Physical Size = 1000\n${header}\n----------\n` + blocks.join("\n\n") + "\n\n"
  );
}

export interface ZipEntry {
  name: string;
  data: Buffer | string;
  system?: number; // the host system of "version made by" (0 MS-DOS, 3 Unix)
  attr?: number; // the external attributes
}

/** A deflated zip of `entries`, with each entry's host system and external attributes written as given (yazl writes
 * Unix and refuses a name with `..`, so those bytes are set after). */
export async function zipWith(entries: ZipEntry[], comment = ""): Promise<Buffer> {
  const z = new yazl.ZipFile();
  const safe = (name: string) => name.replaceAll("..", "__"); // same length: swapped back below
  for (const e of entries) z.addBuffer(Buffer.from(e.data), safe(e.name), { compress: true });
  // yazl takes the comment's bytes as a Buffer (its typings say string, which it encodes as CP437 without "\n")
  z.end({ comment: Buffer.from(comment) as unknown as string, forceZip64Format: false });
  const out = await buffer(z.outputStream as NodeJS.ReadableStream & AsyncIterable<Buffer>);
  for (const e of entries) {
    if (safe(e.name) === e.name) continue;
    const [from, to] = [Buffer.from(safe(e.name)), Buffer.from(e.name)];
    for (let i = out.indexOf(from); i >= 0; i = out.indexOf(from, i + 1)) to.copy(out, i);
  }
  // the central directory: its offset is in the end record; each header is 46 bytes + name, extra field and comment
  const end = out.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let at = out.readUInt32LE(end + 16);
  for (const e of entries) {
    if (e.system !== undefined) out[at + 5] = e.system;
    if (e.attr !== undefined) out.writeUInt32LE(e.attr >>> 0, at + 38);
    at += 46 + out.readUInt16LE(at + 28) + out.readUInt16LE(at + 30) + out.readUInt16LE(at + 32);
  }
  return out;
}

export const zipped = (members: Record<string, Buffer | string>) =>
  zipWith(Object.entries(members).map(([name, data]) => ({ name, data })));

/** A minimal valid PDF, one Helvetica text line per page. */
export function pdf(...pages: string[]): Buffer {
  const objs: Buffer[] = [
    Buffer.from("<< /Type /Catalog /Pages 2 0 R >>"),
    Buffer.from(`<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + 2 * i} 0 R`).join(" ")}] /Count ${pages.length} >>`),
    Buffer.from("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"),
  ];
  pages.forEach((text, i) => {
    const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
    objs.push(Buffer.from(
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> " +
        `/Contents ${5 + 2 * i} 0 R >>`,
    ));
    objs.push(Buffer.from(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`));
  });
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((body, n) => {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${n + 1} 0 obj\n${body.toString("latin1")}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

const OOXML = "http://schemas.openxmlformats.org";

export function docx(text: string): Promise<Buffer> {
  return zipped({
    "[Content_Types].xml": `<?xml version="1.0"?><Types xmlns="${OOXML}/package/2006/content-types"><Default ` +
      'Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default ' +
      'Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ' +
      'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    "_rels/.rels": `<?xml version="1.0"?><Relationships xmlns="${OOXML}/package/2006/relationships"><Relationship ` +
      `Id="r1" Type="${OOXML}/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
      "</Relationships>",
    "word/document.xml": `<?xml version="1.0"?><w:document xmlns:w="${OOXML}/wordprocessingml/2006/main"><w:body>` +
      `<w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
  });
}

const DS = "http://www.w3.org/2000/09/xmldsig#";

/** An XML signature: enveloping (the payload base64 in a ds:Object, beside the XAdES properties) or detached. */
export function xades(payload?: Buffer): Buffer {
  const obj = payload ? `<ds:Object Id="o1">${payload.toString("base64")}</ds:Object>` : "";
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?><ds:Signature xmlns:ds="${DS}"><ds:SignedInfo/>` +
      `<ds:SignatureValue>AAAA</ds:SignatureValue>${obj}<ds:Object><QualifyingProperties><DigestValue>AAAA` +
      "</DigestValue></QualifyingProperties></ds:Object></ds:Signature>",
  );
}

/** A tar whose first member's name starts with the zip magic: it sniffs as an archive, 7-Zip must not open it. */
export async function tarNamedLikeAZip(): Promise<Buffer> {
  const pack = tar.pack();
  pack.entry({ name: "PK\x03\x04a.txt" }, Buffer.from("Opis przedmiotu zamowienia w tarze"));
  pack.finalize();
  return buffer(pack);
}

/** A document set waiting for the converter: `<root>/<tender>/<sha>/in/<files>`; returns the set's directory. */
export function pending(root: string, tender: string, sha: string, files: Record<string, Buffer | string>): string {
  const d = path.join(root, tender, sha, "in");
  fs.mkdirSync(d, { recursive: true });
  for (const [name, data] of Object.entries(files)) fs.writeFileSync(path.join(d, name), data);
  return path.dirname(d);
}

export interface Page {
  file: string;
  page: number;
  text: string;
}

/** files.json and the page lines of a converted set. */
export function outputs(setDir: string): [Record<string, FileRow>, Page[]] {
  const lines = gunzipSync(fs.readFileSync(path.join(setDir, "pages.jsonl.gz"))).toString("utf8").split("\n");
  return [
    JSON.parse(fs.readFileSync(path.join(setDir, "files.json"), "utf8")),
    lines.filter(Boolean).map((l) => JSON.parse(l)),
  ];
}
