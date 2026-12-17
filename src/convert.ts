// Tender documents → page text (ADR 0002 § 2.5), run inside the `convert` container (no network, read-only root, tmpfs
// /tmp). Every `<root>/<tender_id>/<set_sha>/in/` without a `pages.jsonl.gz` becomes `files.json` and `pages.jsonl.gz`
// (one JSON line per page, streamed), then `in/` is deleted. Kind by magic bytes, never by name; archives are bounded on
// their listing before anything is unpacked and walked after (`bounded`, D7), with the 7-Zip handler pinned to the
// magic; every external tool runs under `timeout`, its output read up to the text cap.
//
// Failure model: a failed file never fails its set (`failed:<why>` / `limit:<which>` in files.json). Each set runs in
// its own worker process (`node src/convert.ts --set <dir>`), so a document that runs the container out of memory kills
// only its worker: the file it was converting (`.converting`) is recorded in `convert.json` as `failed:killed` and
// skipped by the next attempt. A set whose worker fails `MAX_ATTEMPTS` times is given up (`convert.json` `failed`, `in/`
// kept until the tender is pruned). A set deadline turns the files it did not reach into `limit:deadline`; a run
// deadline leaves the remaining sets for the next run.
import cp from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import timers from "node:timers/promises";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { Command } from "commander";
import { Parser } from "htmlparser2";
import _ from "lodash";
import yauzl from "yauzl";
import { ROOT as REPO } from "./paths.ts";

export const ROOT = path.join(REPO, "data/docs"); // repo-anchored, as fetch.ROOT
export const TIMEOUT_S = 120; // per tool call
export const SET_S = 30 * 60; // per set: files not started by then are limit:deadline
export const RUN_S = 90 * 60; // per run: sets not started by then wait for the next run (docs.RUN_S: the daily unit's share)
export const MAX_ATTEMPTS = 3; // worker deaths per set before it is given up
const MB = 2 ** 20;
/** The caps of one set (tests lower some of them). The tmpfs holds what a set unpacks: MAX_UNPACKED + LibreOffice
 * (~360 MB) + both Node processes stay under compose's mem_limit. */
export const LIMITS = {
  MAX_MEMBERS: 500, // per set, every archive level counted
  MAX_UNPACKED: 250 * MB, // per set
  MAX_ENTRY: 200 * MB,
  MAX_RATIO: 100,
  RATIO_FLOOR: MB, // a tiny archive of text compresses past 100x without being a bomb
  MAX_DEPTH: 3, // archive nesting: a zip in a zip in a zip, no deeper
  MAX_FILE_TEXT: 20 * MB, // UTF-8 bytes of page text per file
  MAX_SET_TEXT: 50 * MB, // per set
  MAX_XML: 64 * MB, // an XML signature's size (an enveloped PDF is base64 inside it)
  MAX_XML_ELEMENTS: 100_000,
  MAX_LISTING: 8 * MB, // `7z l -slt` output; MAX_MEMBERS entries need a fraction of it
};
const HEAD = 64 * 2 ** 10; // bytes read for sniffing
const ARCHIVE_TYPES: [Buffer, string][] = [
  [Buffer.from("PK\x03\x04", "latin1"), "zip"],
  [Buffer.from("7z\xbc\xaf\x27\x1c", "latin1"), "7z"],
  [Buffer.from("Rar!\x1a\x07\x00", "latin1"), "rar"],
  [Buffer.from("Rar!\x1a\x07\x01\x00", "latin1"), "rar5"],
];
const OLE = Buffer.from("d0cf11e0a1b11ae1", "hex");
const CMS_OID = Buffer.from("06092a864886f70d010702", "hex"); // signedData 1.2.840.113549.1.7.2
const XLS_STREAM = Buffer.from("Book\0", "utf16le"); // the OLE directory name of Excel's stream ("Workbook", Excel 5 "Book")
export const MIN_CHARS = 20; // a page with fewer non-space characters has no text layer (OCR deferred)
const OOM_FIRST = 1000; // the worker's oom_score_adj: the kernel's first choice, so an OOM kill never takes the run
export const CURRENT = ".converting"; // the worker's file in progress
export const STATE = "convert.json"; // the parent's attempts and skips

const clock = () => performance.now() / 1000; // seconds, monotonic

/** `status` is the file's files.json status (`failed:<why>` or `limit:<which>`). */
export class Failed extends Error {
  override name = "Failed";
  readonly status: string;

  constructor(status: string) {
    super(status);
    this.status = status;
  }
}

export type Kind = "pdf" | "office" | "archive" | "ole" | "rtf" | "xml" | "cms" | "text" | "unknown" | "signature";

/** The kind of a file from its first bytes (`whole`: the file or its path, for a zip's directory; default `data`):
 * pdf, office, archive, ole (doc/xls), rtf, xml, cms, text or unknown. */
export async function sniff(data: Buffer, whole?: Buffer | string): Promise<Kind> {
  if (startsWith(data, "%PDF")) return "pdf";
  if (startsWith(data, "PK\x03\x04")) return (await officeZip(whole ?? data)) ? "office" : "archive";
  if (archiveType(data)) return "archive";
  if (data.subarray(0, OLE.length).equals(OLE)) return "ole";
  if (startsWith(data, "{\\rtf")) return "rtf";
  let i = 0;
  const lead = [0xef, 0xbb, 0xbf, 0x20, 0x09, 0x0d, 0x0a];
  while (i < Math.min(data.length, 512) && lead.includes(data[i])) i++;
  if (i < Math.min(data.length, 512) && data[i] === 0x3c) return "xml";
  // DER SEQUENCE whose first element is the CMS signedData OID (.p7s, .sig, .p7m)
  if (data[0] === 0x30 && data.subarray(0, 32).includes(CMS_OID)) return "cms";
  return text(data, whole !== undefined) !== null ? "text" : "unknown";
}

const startsWith = (data: Buffer, magic: string | Buffer) =>
  data.subarray(0, magic.length).equals(typeof magic === "string" ? Buffer.from(magic, "latin1") : magic);

/** The 7-Zip handler (`-t`) for an archive's magic bytes; every other handler stays unreachable. */
export function archiveType(data: Buffer): string | null {
  return ARCHIVE_TYPES.find(([magic]) => startsWith(data, magic))?.[1] ?? null;
}

interface ZipListing {
  names: string[];
  mimetype: Buffer | null; // the first 200 bytes of an ODF's `mimetype` member
}

/** The member names of a zip (bytes or a path; names as latin1 of their bytes, never validated: only compared) and
 * the head of its `mimetype` member; null when it is no readable zip. */
async function zipListing(src: Buffer | string): Promise<ZipListing | null> {
  let z: yauzl.ZipFile;
  try {
    z = typeof src === "string"
      ? await yauzl.openPromise(src, { decodeStrings: false })
      : await yauzl.fromBufferPromise(src, { decodeStrings: false });
  } catch {
    return null;
  }
  const out: ZipListing = { names: [], mimetype: null };
  try {
    for await (const e of z.eachEntry()) {
      const name = e.fileNameRaw.toString("latin1");
      out.names.push(name);
      if (name === "mimetype" && out.mimetype === null) out.mimetype = await head(await z.openReadStreamPromise(e), 200);
    }
  } catch {
    return null;
  } finally {
    z.close();
  }
  return out;
}

/** Up to `n` bytes of a stream, which is then destroyed. */
async function head(stream: Readable, n: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    parts.push(chunk as Buffer);
    size += (chunk as Buffer).length;
    if (size >= n) break;
  }
  stream.destroy();
  return Buffer.concat(parts).subarray(0, n);
}

async function officeZip(src: Buffer | string): Promise<boolean> {
  const z = await zipListing(src);
  return !!z && (z.names.includes("[Content_Types].xml") || z.names.includes("mimetype")); // OOXML or ODF
}

/** The text of a plain-text file (UTF-8, else CP1250 without control bytes), else null. `partial`: `data` is a file's
 * head, so a UTF-8 sequence cut at its end still counts as UTF-8. */
export function text(data: Buffer, partial = false): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data, { stream: partial });
  } catch {
    // not UTF-8
  }
  if (data.some((b) => b <= 0x08 || b === 0x0b || (b >= 0x0e && b <= 0x1f))) return null;
  return new TextDecoder("windows-1250", { ignoreBOM: true }).decode(data);
}

/** A name as files.json, logs and the extraction prompt see it: no control characters. */
export function label(name: string): string {
  return name.replace(/\p{Cc}/gu, ""); // U+0000–001F, U+007F–009F
}

const STRICT_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** The document inside an enveloping XML signature (base64 text of a ds:Object), null for an XML signature without
 * one (detached); throws when it is not an XML signature at all. `src`: bytes or a path. htmlparser2 in XML mode
 * expands no DTD entity, so an entity bomb stays text; the element count is bounded. */
export async function xadesPayload(src: Buffer | string): Promise<Buffer | null> {
  const stack: { local: string; text: string; childSeen: boolean; object: number }[] = [];
  const objects: string[] = []; // the whitespace-free own text (before a first child) of each ds:Object, in order
  let elements = 0;
  let signature = false;
  const local = (tag: string) => tag.slice(tag.lastIndexOf(":") + 1);
  const parser = new Parser(
    {
      onopentag(name) {
        if (++elements > LIMITS.MAX_XML_ELEMENTS) throw new Error("too many elements");
        if (stack.length) stack[stack.length - 1].childSeen = true;
        const l = local(name);
        if (l === "Signature") signature = true;
        stack.push({ local: l, text: "", childSeen: false, object: l === "Object" ? objects.push("") - 1 : -1 });
      },
      ontext(t) {
        const top = stack[stack.length - 1];
        if (top && !top.childSeen) top.text += t;
      },
      onclosetag() {
        const el = stack.pop();
        if (el && el.object >= 0) objects[el.object] = el.text.replace(/\s+/g, "");
      },
    },
    { xmlMode: true },
  );
  if (typeof src === "string") {
    const decoder = new StringDecoder("utf8");
    for await (const chunk of createReadStream(src, { highWaterMark: MB })) parser.write(decoder.write(chunk as Buffer));
    parser.write(decoder.end());
  } else {
    parser.write(src.toString("utf8"));
  }
  parser.end();
  if (!elements) throw new Error("not xml");
  if (!signature) throw new Error("no signature");
  for (const t of objects) {
    if (t && STRICT_BASE64.test(t)) return Buffer.from(t, "base64");
  }
  return null;
}

type Fields = Record<string, string>;

/** `7z l -slt` output → [archive header fields, entry fields], each the `key = value` lines of a block. The header can
 * be forged through the archive comment: `bounded` reads nothing from it. */
export function parseListing(listing: string): [Fields, Fields[]] {
  const sep = listing.indexOf("\n----------\n");
  const [head, body] = sep < 0 ? [listing, ""] : [listing.slice(0, sep), listing.slice(sep + 12)];
  const fields = (block: string): Fields =>
    Object.fromEntries(
      block
        .split(/\r?\n/)
        .filter((line) => line.includes(" = "))
        .map((line) => [line.slice(0, line.indexOf(" = ")), line.slice(line.indexOf(" = ") + 3)]),
    );
  const header = fields(head.slice(head.lastIndexOf("\n--\n") + (head.lastIndexOf("\n--\n") < 0 ? 0 : 4)));
  return [header, body.split(/\n\s*\n/).filter((b) => b.includes(" = ")).map(fields)];
}

/** The first limit the archive listed by `7z l -slt` breaks, else null. `physical` is the archive file's size from
 * stat (never the listing's), `depth` its nesting level (1 = a document of the set); `members` and `unpacked` are what
 * earlier archives of the same set already unpacked. */
export function bounded(listing: string, physical: number, depth = 1, members = 0, unpacked = 0): string | null {
  if (depth > LIMITS.MAX_DEPTH) return "depth";
  const [, entries] = parseListing(listing);
  const files = entries.filter((e) => e.Folder !== "+");
  if (members + files.length > LIMITS.MAX_MEMBERS) return "members";
  let total = 0;
  for (const e of entries) {
    const p = (e.Path ?? "").replaceAll("\\", "/");
    if (!p || p.startsWith("/") || /^[A-Za-z]:/.test(p) || p.split("/").includes("..")) return "path";
    if (e["Symbolic Link"] || e["Hard Link"] || /(^|\s)l[rwx-]{9}/.test(e.Attributes ?? "")) return "link";
    if (e.Folder === "+") continue;
    if (!/^\d+$/.test(e.Size ?? "")) return "size";
    const size = Number(e.Size);
    if (size > LIMITS.MAX_ENTRY) return "entry";
    total += size;
  }
  if (unpacked + total > LIMITS.MAX_UNPACKED) return "unpacked";
  if (total > LIMITS.RATIO_FLOOR && total > LIMITS.MAX_RATIO * Math.max(physical, 1)) return "ratio";
  return null;
}

/** `p`'s value, or null when it takes more than `s` seconds. */
async function race<T>(p: Promise<T>, s: number): Promise<T | null> {
  const ac = new AbortController();
  try {
    return await Promise.race([p, timers.setTimeout(s * 1000, null, { signal: ac.signal })]);
  } finally {
    ac.abort();
  }
}

/** Kills a detached child's whole process group. */
function killGroup(p: cp.ChildProcess): void {
  try {
    process.kill(-p.pid!, "SIGKILL");
  } catch {
    // already gone
  }
}

/** Run an external tool under `timeout` in its own process group, its HOME in this file's tmp dir; returns stdout,
 * read up to `limit` bytes (more is Failed(`over`)). A timeout, a kill (an OOM kill too) or a non-zero exit is
 * Failed. */
async function tool(argv: string[], tmp: string, limit = LIMITS.MAX_FILE_TEXT, over = "limit:text"): Promise<Buffer> {
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmp, LANG: "C.UTF-8" };
  const t0 = clock();
  const p = cp.spawn("timeout", ["-k", "5", String(TIMEOUT_S), ...argv], {
    cwd: tmp,
    env,
    stdio: ["ignore", "pipe", "ignore"],
    detached: true, // its own session: a kill reaches every process the tool started
  });
  const exit = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
    p.once("exit", (code, signal) => resolve([code, signal]));
    p.once("error", () => resolve([127, null])); // the tool cannot start: a non-zero exit
  });
  const parts: Buffer[] = [];
  let size = 0;
  let status: string | null = null;
  const read = (async () => {
    for await (const chunk of p.stdout!) {
      parts.push(chunk as Buffer);
      size += (chunk as Buffer).length;
      if (size > limit) {
        status = over;
        return;
      }
    }
  })();
  // e.g. a grandchild outside timeout's reach holds the pipe: the read ends at the deadline all the same
  if ((await race(read.then(() => "read" as const), TIMEOUT_S + 15)) === null) status ??= "failed:timeout";
  if (status) killGroup(p);
  p.stdout!.destroy();
  let rc = await race(exit, Math.max(1, t0 + TIMEOUT_S + 15 - clock()));
  if (rc === null) {
    killGroup(p);
    rc = await exit;
    status ??= "failed:timeout";
  }
  if (status) throw new Failed(status);
  const [code, signal] = rc;
  if (code === 124 || (code === 137 && clock() - t0 >= TIMEOUT_S)) throw new Failed("failed:timeout");
  if (code === 137 || signal !== null) throw new Failed("failed:killed");
  if (code !== 0) throw new Failed(`failed:${path.basename(argv[0])}`);
  return Buffer.concat(parts);
}

/** The side effects tests replace (`mock.method(io, …)`): the external tools and the run's log line. */
export const io = {
  tool,
  log: (line: string): void => {
    process.stdout.write(line + "\n");
  },
};

async function pdfPages(file: string, tmp: string, limit: number): Promise<string[]> {
  const out = (await io.tool(["pdftotext", "-layout", "-enc", "UTF-8", file, "-"], tmp, limit)).toString("utf8");
  const pages = out.split("\f");
  // pdftotext ends every page with a form feed
  return pages.length && !pages[pages.length - 1].trim() ? pages.slice(0, -1) : pages;
}

/** Office → PDF through LibreOffice with a fresh profile per file (document macros never run headless), then the PDF
 * path. The input is linked under a fixed name: the extension starts LibreOffice's type detection, and the output name
 * follows the input's. */
async function officePages(file: string, ext: string, tmp: string, limit: number): Promise<string[]> {
  const src = path.join(tmp, `document.${ext}`);
  await fs.symlink(path.resolve(file), src);
  const outdir = path.join(tmp, "out");
  await io.tool(
    ["soffice", "--headless", "--norestore", "--nologo", "--nolockcheck", "--nodefault",
      `-env:UserInstallation=file://${tmp}/profile`, "--convert-to", "pdf", "--outdir", outdir, src],
    tmp,
  );
  const pdf = path.join(outdir, "document.pdf");
  if (!(await exists(pdf))) throw new Failed("failed:soffice");
  return pdfPages(pdf, tmp, limit);
}

const exists = (p: string) => fs.lstat(p).then(() => true, () => false);

/** The extension LibreOffice's type detection starts from. */
async function officeExt(kind: Kind, file: string): Promise<string> {
  if (kind === "rtf") return "rtf";
  if (kind === "ole") return (await contains(file, XLS_STREAM)) ? "xls" : "doc";
  const z = await zipListing(file);
  if (!z) throw new Error("BadZipFile");
  if (z.names.includes("mimetype")) {
    const mime = z.mimetype ?? Buffer.alloc(0); // ODF
    return mime.includes("spreadsheet") ? "ods" : mime.includes("presentation") ? "odp" : "odt";
  }
  if (z.names.some((n) => n.startsWith("xl/"))) return "xlsx";
  return z.names.some((n) => n.startsWith("ppt/")) ? "pptx" : "docx";
}

async function contains(file: string, needle: Buffer): Promise<boolean> {
  let tail: Buffer = Buffer.alloc(0);
  for await (const chunk of createReadStream(file, { highWaterMark: MB })) {
    if (Buffer.concat([tail, chunk as Buffer]).includes(needle)) return true;
    tail = (chunk as Buffer).subarray(-needle.length);
  }
  return false;
}

async function readText(file: string, limit: number): Promise<string[]> {
  const fh = await fs.open(file, "r");
  let data: Buffer;
  try {
    const buf = Buffer.alloc(Math.min(limit + 1, (await fh.stat()).size));
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    data = buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
  if (data.length > limit) throw new Failed("limit:text");
  const t = text(data);
  if (t === null) throw new Failed("unknown");
  return [t];
}

async function readHead(file: string): Promise<Buffer> {
  const fh = await fs.open(file, "r");
  try {
    const buf = Buffer.alloc(HEAD);
    const { bytesRead } = await fh.read(buf, 0, HEAD, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

export interface FileRow {
  kind: Kind;
  status: string;
  pages: number;
  no_text_pages: number;
  seconds: number;
}

/** A sink of page lines: the gzip stream of `pages.jsonl.gz`, or a test's array. */
export interface Lines {
  write(line: string): Promise<void>;
}

/** One document set being converted: its archive budget (`bounded`'s members and unpacked), text budget, files.json
 * rows, and the gzip stream its pages go to as each file finishes. */
export class DocSet {
  members = 0;
  unpacked = 0;
  text = 0;
  readonly files: Record<string, FileRow> = {};
  readonly out: Lines;

  constructor(out: Lines) {
    this.out = out;
  }

  async convert(name: string, file: string, depth = 1): Promise<void> {
    const t0 = clock();
    let kind: Kind = "unknown";
    let status = "ok";
    let pages: string[] = [];
    const limit = Math.min(LIMITS.MAX_FILE_TEXT, LIMITS.MAX_SET_TEXT - this.text);
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "convert-"));
    try {
      const head = await readHead(file);
      kind = await sniff(head, file);
      if (kind === "xml") {
        let payload: Buffer | null | undefined;
        try {
          if ((await fs.stat(file)).size > LIMITS.MAX_XML) throw new Error("too large for a signature");
          payload = await xadesPayload(file);
        } catch (e) {
          if (e instanceof Failed) throw e;
          kind = "text";
          pages = await readText(file, limit);
        }
        if (payload === null) {
          kind = "signature";
          status = "signature";
        } else if (payload !== undefined) {
          if (depth > LIMITS.MAX_DEPTH) {
            status = "limit:depth";
          } else {
            // the signed document, under the signature's name
            await fs.writeFile(path.join(tmp, "payload"), payload);
            payload = undefined;
            return await this.convert(name, path.join(tmp, "payload"), depth + 1);
          }
        }
      } else if (kind === "cms") {
        kind = "signature";
        status = "signature";
      } else if (kind === "pdf") {
        pages = await pdfPages(file, tmp, limit);
      } else if (kind === "office" || kind === "ole" || kind === "rtf") {
        pages = await officePages(file, await officeExt(kind, file), tmp, limit);
        kind = "office";
      } else if (kind === "archive") {
        await this.archive(name, file, archiveType(head)!, depth, tmp);
      } else if (kind === "text") {
        pages = await readText(file, limit);
      } else {
        status = "unknown";
      }
      if (_.sumBy(pages, (p) => Buffer.byteLength(p)) > limit) throw new Failed("limit:text"); // CP1250 decoded grows
    } catch (e) {
      // a parser's surprise on hostile input fails this file only
      status = e instanceof Failed ? e.status : `failed:${e instanceof Error ? e.name : "Error"}`;
      pages = [];
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
    this.files[name] = {
      kind,
      status,
      pages: pages.length,
      no_text_pages: pages.filter((p) => _.size(p.replace(/\s+/gu, "")) < MIN_CHARS).length,
      seconds: _.round(clock() - t0, 2),
    };
    for (const [i, p] of pages.entries()) {
      await this.out.write(JSON.stringify({ file: name, page: i + 1, text: p }) + "\n");
      this.text += Buffer.byteLength(p);
    }
  }

  /** List, bound, then unpack with 7z (handler pinned to the magic, links never created); every regular file
   * unpacked is a document of the set, named `<label>/<path in the archive>`. */
  async archive(name: string, file: string, atype: string, depth: number, tmp: string): Promise<void> {
    const t = `-t${atype}`;
    const nopass = "-p"; // an empty password, never a prompt
    const listing = (await io.tool(["7z", "l", "-slt", t, nopass, file], tmp, LIMITS.MAX_LISTING, "limit:members"))
      .toString("utf8");
    const limit = bounded(listing, (await fs.stat(file)).size, depth, this.members, this.unpacked);
    if (limit) throw new Failed(`limit:${limit}`);
    const files = parseListing(listing)[1].filter((e) => e.Folder !== "+");
    this.members += files.length;
    this.unpacked += _.sumBy(files, (e) => Number(e.Size));
    const out = path.join(tmp, "x");
    await io.tool(["7z", "x", "-y", "-bd", "-snl-", t, nopass, `-o${out}`, file], tmp);
    // the guarantee D7 states: nothing but directories and regular files
    const members: string[][] = [];
    for (const d of await fs.readdir(out, { recursive: true, withFileTypes: true }).catch(() => [])) {
      if (!d.isDirectory() && !d.isFile()) throw new Failed("limit:link");
      if (d.isFile()) members.push(path.relative(out, path.join(d.parentPath, d.name)).split(path.sep));
    }
    for (const parts of members.sort(compareParts)) {
      const member = path.join(out, ...parts);
      await this.convert(label(`${name}/${parts.join("/")}`), member, depth + 1);
      await fs.rm(member, { force: true }); // the tmpfs holds what is left of one archive, not every copy of it
    }
  }
}

/** Path order by component, as Python sorts paths ("a/b" before "a-c"). */
function compareParts(a: string[], b: string[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length - b.length;
}

const writeDurable = (file: string, data: string) => fs.writeFile(file, data, { flush: true }); // fsync before close

async function fsyncDir(dir: string): Promise<void> {
  const fh = await fs.open(dir, "r");
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/** The worker: convert `setDir/in/*` into `files.json` and `pages.jsonl.gz` (the done mark, renamed last, both
 * fsynced), then delete `in/`. `skip`: label → status of files an earlier attempt died on; `deadline`: a clock()
 * value. Returns the rows. */
export async function convertSet(
  setDir: string,
  skip: Record<string, string> = {},
  deadline = clock() + SET_S,
): Promise<Record<string, FileRow>> {
  const tmp = path.join(setDir, "pages.jsonl.gz.tmp");
  const gz = zlib.createGzip();
  const written = pipeline(gz, createWriteStream(tmp, { flush: true })); // flush: fsync before its close
  const s = new DocSet({
    write: async (line) => {
      if (!gz.write(line)) await once(gz, "drain");
    },
  });
  const inDir = path.join(setDir, "in");
  try {
    for (const entry of (await fs.readdir(inDir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (!entry.isFile()) continue; // a directory or a link is no document
      const name = label(entry.name);
      if (name in skip || clock() > deadline) {
        s.files[name] = { kind: "unknown", status: skip[name] ?? "limit:deadline", pages: 0, no_text_pages: 0, seconds: 0 };
        continue;
      }
      await fs.writeFile(path.join(setDir, CURRENT), name);
      await s.convert(name, path.join(inDir, entry.name));
    }
  } finally {
    gz.end();
    await written;
  }
  await writeDurable(path.join(setDir, "files.json.tmp"), JSON.stringify(s.files, null, 1));
  await fs.rename(path.join(setDir, "files.json.tmp"), path.join(setDir, "files.json"));
  await fs.rename(tmp, path.join(setDir, "pages.jsonl.gz"));
  await fsyncDir(setDir);
  await fs.rm(path.join(setDir, "in"), { recursive: true, force: true });
  await fs.rm(path.join(setDir, CURRENT), { force: true });
  return s.files;
}

export interface State {
  attempts?: number;
  skip?: Record<string, string>;
  failed?: string;
}

export async function state(setDir: string): Promise<State> {
  try {
    return JSON.parse(await fs.readFile(path.join(setDir, STATE), "utf8"));
  } catch {
    return {};
  }
}

async function saveState(setDir: string, st: State): Promise<void> {
  await writeDurable(path.join(setDir, `${STATE}.tmp`), JSON.stringify(st));
  await fs.rename(path.join(setDir, `${STATE}.tmp`), path.join(setDir, STATE));
}

/** Convert one set in worker processes: a worker killed (OOM) or past its deadline while on a file gets that file
 * recorded as failed and the set retried without it; any other worker failure waits for the next run. Returns the
 * files.json rows, null when the set is not done (given up after MAX_ATTEMPTS). */
export async function isolated(setDir: string, worker: string[], runEnd: number): Promise<Record<string, FileRow> | null> {
  const st = await state(setDir);
  while (!st.failed) {
    st.attempts = (st.attempts ?? 0) + 1;
    await saveState(setDir, st);
    await fs.rm(path.join(setDir, CURRENT), { force: true });
    const budget = Math.max(1, Math.min(SET_S, runEnd - clock()));
    const p = cp.spawn(worker[0], [...worker.slice(1), "--set", setDir, "--deadline", String(budget)], {
      stdio: ["ignore", "inherit", "inherit"],
      detached: true,
    });
    const exit = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
      p.once("exit", (code, signal) => resolve([code, signal]));
      p.once("error", () => resolve([127, null]));
    });
    const rc = await race(exit, budget + TIMEOUT_S + 60);
    if (rc === null) {
      killGroup(p);
      await exit;
    }
    if (rc !== null && rc[0] === 0) {
      await fs.rm(path.join(setDir, STATE), { force: true });
      return JSON.parse(await fs.readFile(path.join(setDir, "files.json"), "utf8"));
    }
    const why =
      rc === null ? "failed:deadline" : rc[1] === "SIGKILL" || rc[0] === 137 ? "failed:killed" : "failed:crash";
    const current = await fs.readFile(path.join(setDir, CURRENT), "utf8").catch(() => null);
    const shown = rc === null ? "None" : rc[1] ? `-${rc[1]}` : String(rc[0]);
    console.error(
      `docs-convert: ${path.basename(path.dirname(setDir))}/${path.basename(setDir)}: worker ${why} (exit ${shown}) ` +
        `on ${JSON.stringify(current)}`,
    );
    if (st.attempts >= MAX_ATTEMPTS) {
      st.failed = why;
    } else if (why !== "failed:crash" && current) {
      st.skip = { ...st.skip, [current]: why };
      await saveState(setDir, st);
      continue;
    }
    await saveState(setDir, st);
    return null;
  }
  return null;
}

/** The default worker: this module run by the same node. */
export const WORKER = [process.execPath, fileURLToPath(import.meta.url)];

/** Convert every pending set under `root`, each in its own worker process; counts per `kind:status`, sets converted,
 * failed (this run), given up (earlier) and deferred (past the run deadline), also logged as one JSON line. */
export async function run(root = ROOT, worker = WORKER, runS = RUN_S): Promise<Record<string, number>> {
  const end = clock() + runS;
  const counts: Record<string, number> = { sets: 0, sets_failed: 0 };
  const add = (k: string) => (counts[k] = (counts[k] ?? 0) + 1);
  const dirs = async (d: string) =>
    (await fs.readdir(d, { withFileTypes: true }).catch(() => [])).map((e) => e.name).sort();
  for (const tender of await dirs(root)) {
    for (const set of await dirs(path.join(root, tender))) {
      const setDir = path.join(root, tender, set);
      // .tmp-<pid>: a download in progress (docs.download)
      if (set.startsWith(".") || !(await isDir(path.join(setDir, "in"))) || (await exists(path.join(setDir, "pages.jsonl.gz")))) {
        continue;
      }
      if ((await state(setDir)).failed) {
        add("sets_given_up");
        continue;
      }
      if (clock() >= end) {
        add("sets_deferred");
        continue;
      }
      const files = await isolated(setDir, worker, end);
      if (files === null) {
        counts.sets_failed++;
        continue;
      }
      counts.sets++;
      for (const f of Object.values(files)) add(`${f.kind}:${f.status}`);
    }
  }
  io.log(JSON.stringify(Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1)))));
  return counts;
}

const isDir = (p: string) => fs.lstat(p).then((s) => s.isDirectory(), () => false);

/** The worker entry: `node src/convert.ts --set <dir> [--deadline <s>]`. */
export async function main(argv = process.argv): Promise<void> {
  const opts = new Command("convert")
    .requiredOption("--set <dir>", "the document set to convert")
    .option("--deadline <s>", "seconds this worker may take", (v) => Number(v), SET_S)
    .parse(argv)
    .opts<{ set: string; deadline: number }>();
  // under memory pressure the kernel kills this worker, never the run
  await fs.writeFile("/proc/self/oom_score_adj", String(OOM_FIRST)).catch(() => {});
  await convertSet(opts.set, (await state(opts.set)).skip, clock() + opts.deadline);
}

if (import.meta.main) await main();
