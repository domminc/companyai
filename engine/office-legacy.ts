/**
 * Plain text out of the older binary formats: 한글 (.hwp), Word 97-2003 (.doc), Excel 97-2003
 * (.xls) and PowerPoint 97-2003 (.ppt). All four are "compound files" (a small file system in
 * one file, read here with the cfb library) holding streams of binary records. Only the words
 * and numbers come out; formatting, pictures and charts are lost.
 */
import { createDecipheriv } from "node:crypto";
import * as CFB from "cfb";

const utf16 = new TextDecoder("utf-16le");
const cp1252 = new TextDecoder("windows-1252");

function open(data: Uint8Array): CFB.CFB$Container {
  return CFB.read(data, { type: "array" });
}

function stream(file: CFB.CFB$Container, ...names: string[]): Uint8Array | null {
  for (const name of names) {
    const entry = CFB.find(file, name);
    if (entry?.content && entry.type === 2) return new Uint8Array(entry.content as ArrayLike<number>);
  }
  return null;
}

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const out = new Response(data as unknown as BodyInit).body!.pipeThrough(new DecompressionStream("deflate-raw") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
  return new Uint8Array(await new Response(out as unknown as BodyInit).arrayBuffer());
}

const tidy = (text: string) =>
  text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

// ------------------------------------------------------------------- 한글 (.hwp)

const HWPTAG_PARA_TEXT = 67;

/** One paragraph's text: UTF-16 with control codes, some of which take 8 code units. */
function hwpParagraph(b: Uint8Array): string {
  const v = view(b);
  let out = "";
  for (let i = 0; i + 1 < b.length; ) {
    const ch = v.getUint16(i, true);
    if (ch >= 32) {
      out += String.fromCharCode(ch);
      i += 2;
    } else if (ch === 0 || ch === 10 || ch === 13 || ch >= 24) {
      if (ch === 10) out += "\n";
      else if (ch === 30 || ch === 31) out += " ";
      else if (ch === 24) out += "-";
      i += 2;
    } else {
      // Inline and extended controls (tables, pictures, fields, tabs...) are 8 code units long.
      if (ch === 9) out += "\t";
      i += 16;
    }
  }
  return out;
}

/**
 * A "distribution" document (배포용 문서, read-only copies that offices hand out) keeps its body in
 * ViewText, AES-encrypted with a key that is stored, scrambled, in the section's first record.
 */
function hwpDistributed(section: Uint8Array): Uint8Array {
  const v = view(section);
  const head = v.getUint32(0, true);
  if ((head & 0x3ff) !== 28 || head >>> 20 !== 256) throw new Error("unexpected distribution header");
  const data = section.slice(4, 260);
  // The scramble is the Microsoft C runtime's rand(), seeded with the first four bytes.
  let seed = view(data).getUint32(0, true);
  const rand = () => {
    seed = (Math.imul(seed, 214013) + 2531011) >>> 0;
    return (seed >>> 16) & 0x7fff;
  };
  const first = seed;
  for (let i = 0, n = 0, key = 0; i < 256; i++, n--) {
    if (n === 0) {
      key = rand() & 0xff;
      n = (rand() & 0xf) + 1;
    }
    if (i >= 4) data[i] ^= key;
  }
  const offset = 4 + (first & 0xf);
  const decipher = createDecipheriv("aes-128-ecb", data.subarray(offset, offset + 16), null);
  decipher.setAutoPadding(false);
  const body = section.subarray(260, 260 + ((section.length - 260) & ~15));
  return new Uint8Array(Buffer.concat([decipher.update(body), decipher.final()]));
}

async function hwpText(file: CFB.CFB$Container): Promise<string> {
  const header = stream(file, "/FileHeader");
  if (!header || !cp1252.decode(header.subarray(0, 17)).startsWith("HWP Document File")) throw new Error("not a hwp file");
  const flags = view(header).getUint32(36, true);
  if (flags & 0x2) throw new Error("password protected");
  const distributed = (flags & 0x4) !== 0;
  const compressed = (flags & 0x1) !== 0;
  const paragraphs: string[] = [];
  let sections = 0;
  for (let n = 0; ; n++, sections++) {
    let raw = stream(file, `/${distributed ? "ViewText" : "BodyText"}/Section${n}`);
    if (!raw) break;
    if (distributed) raw = hwpDistributed(raw);
    const body = compressed ? await inflateRaw(raw) : raw;
    const v = view(body);
    for (let p = 0; p + 4 <= body.length; ) {
      const head = v.getUint32(p, true);
      const tag = head & 0x3ff;
      let size = head >>> 20;
      p += 4;
      if (size === 0xfff) {
        size = v.getUint32(p, true);
        p += 4;
      }
      if (tag === HWPTAG_PARA_TEXT) paragraphs.push(hwpParagraph(body.subarray(p, p + size)));
      p += size;
    }
  }
  if (!sections) throw new Error("no body text");
  return tidy(paragraphs.join("\n"));
}

// ------------------------------------------------------------------ Word (.doc)

function docText(file: CFB.CFB$Container): string {
  const doc = stream(file, "/WordDocument");
  if (!doc) throw new Error("not a doc file");
  const v = view(doc);
  if (v.getUint16(0, true) !== 0xa5ec) throw new Error("unsupported Word version");
  const flags = v.getUint16(0x0a, true);
  if (flags & 0x0100) throw new Error("encrypted");
  const table = stream(file, flags & 0x0200 ? "/1Table" : "/0Table");
  if (!table) throw new Error("no table stream");
  const fcClx = v.getUint32(0x01a2, true);
  const lcbClx = v.getUint32(0x01a6, true);
  const t = view(table);
  // The Clx is a list of property blocks (type 1) and then the piece table (type 2).
  let p = fcClx;
  const end = fcClx + lcbClx;
  while (p < end && table[p] === 1) p += 3 + t.getUint16(p + 1, true);
  if (p >= end || table[p] !== 2) throw new Error("no piece table");
  const size = t.getUint32(p + 1, true);
  p += 5;
  const pieces = (size - 4) / 12;
  let out = "";
  for (let i = 0; i < pieces; i++) {
    const chars = t.getUint32(p + (i + 1) * 4, true) - t.getUint32(p + i * 4, true);
    const fc = t.getUint32(p + (pieces + 1) * 4 + i * 8 + 2, true);
    if (fc & 0x40000000) {
      const at = (fc & 0x3fffffff) >>> 1;
      out += cp1252.decode(doc.subarray(at, at + chars));
    } else {
      out += utf16.decode(doc.subarray(fc, fc + chars * 2));
    }
  }
  // Fields keep their result and drop their instruction ("HYPERLINK ..."); cell marks become tabs.
  return tidy(
    out
      .replace(/\x13[^\x14\x15]*\x14/g, "")
      .replace(/\x13[^\x14\x15]*\x15/g, "")
      .replace(/\x07/g, "\t")
      .replace(/[\x0b\x0c]/g, "\n")
      .replace(/[\x00-\x08\x0e-\x1f]/g, ""),
  );
}

// ----------------------------------------------------------------- Excel (.xls)

/** A record's bytes together with its CONTINUE records, remembering where each part starts. */
class Chunks {
  private part = 0;
  private at = 0;
  constructor(private parts: Uint8Array[]) {}
  private settle() {
    while (this.part < this.parts.length && this.at >= this.parts[this.part].length) {
      this.part++;
      this.at = 0;
    }
  }
  get done() {
    this.settle();
    return this.part >= this.parts.length;
  }
  byte(): number {
    this.settle();
    return this.parts[this.part][this.at++];
  }
  u16() {
    return this.byte() | (this.byte() << 8);
  }
  u32() {
    return (this.u16() | (this.u16() << 16)) >>> 0;
  }
  skip(n: number) {
    while (n > 0 && !this.done) {
      const take = Math.min(n, this.parts[this.part].length - this.at);
      this.at += take;
      n -= take;
    }
  }
  /** Characters of a string; when it crosses into a CONTINUE record, that record restates the width. */
  chars(count: number, wide: boolean): string {
    let out = "";
    while (count > 0 && this.part < this.parts.length) {
      const left = this.parts[this.part].length - this.at;
      if (left === 0) {
        this.part++;
        this.at = 0;
        if (this.part >= this.parts.length) break;
        wide = (this.parts[this.part][this.at++] & 1) === 1;
        continue;
      }
      const take = Math.max(1, Math.min(count, wide ? left >> 1 : left));
      const bytes = this.parts[this.part].subarray(this.at, this.at + take * (wide ? 2 : 1));
      out += wide ? utf16.decode(bytes) : cp1252.decode(bytes);
      this.at += bytes.length;
      count -= take;
    }
    return out;
  }
}

function xlsString(c: Chunks, lengthBytes: 1 | 2): string {
  const count = lengthBytes === 1 ? c.byte() : c.u16();
  const flags = c.byte();
  const runs = flags & 0x08 ? c.u16() : 0;
  const ext = flags & 0x04 ? c.u32() : 0;
  const text = c.chars(count, (flags & 1) === 1);
  c.skip(runs * 4 + ext);
  return text;
}

const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);

function isDateFormat(format: string): boolean {
  const bare = format.replace(/"[^"]*"/g, "").replace(/\[[^\]]*\]/g, "").replace(/\\./g, "");
  return /[ymdhs]/i.test(bare) && !/general/i.test(bare);
}

function excelDate(serial: number, date1904: boolean): string {
  const ms = Math.round((serial - (date1904 ? -1462 : 0) - 25569) * 86_400_000);
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return String(serial);
  const iso = d.toISOString();
  if (serial < 1) return iso.slice(11, 16);
  return Number.isInteger(serial) ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}

function formatNumber(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Number(n.toPrecision(15)));
}

function rk(value: number): number {
  let n: number;
  if (value & 2) n = value >> 2;
  else {
    const b = new DataView(new ArrayBuffer(8));
    b.setUint32(4, value & 0xfffffffc, true);
    n = b.getFloat64(0, true);
  }
  return value & 1 ? n / 100 : n;
}

function xlsText(file: CFB.CFB$Container): string {
  const book = stream(file, "/Workbook", "/Book");
  if (!book) throw new Error("not an xls file");
  const v = view(book);
  // Pass 1: split into records, gluing CONTINUE records to the record they continue.
  const records: { id: number; parts: Uint8Array[] }[] = [];
  for (let p = 0; p + 4 <= book.length; ) {
    const id = v.getUint16(p, true);
    const len = v.getUint16(p + 2, true);
    const body = book.subarray(p + 4, p + 4 + len);
    if (id === 0x3c && records.length) records[records.length - 1].parts.push(body);
    else records.push({ id, parts: [body] });
    p += 4 + len;
  }
  if (records.some((r) => r.id === 0x2f)) throw new Error("encrypted");

  const shared: string[] = [];
  const names: string[] = [];
  const formats = new Map<number, string>();
  const xfs: number[] = [];
  let date1904 = false;
  const sheets: Map<number, Map<number, string>>[] = [];
  let depth = 0;
  let sheet: Map<number, Map<number, string>> | null = null;
  let pendingString: { row: number; col: number } | null = null;

  const put = (row: number, col: number, value: string) => {
    if (!sheet || value === "") return;
    let r = sheet.get(row);
    if (!r) sheet.set(row, (r = new Map()));
    r.set(col, value.replace(/[\t\n\r]+/g, " "));
  };
  const number = (n: number, xf: number) => {
    const fmt = xfs[xf];
    const date = fmt !== undefined && (BUILTIN_DATE_FORMATS.has(fmt) || (formats.has(fmt) && isDateFormat(formats.get(fmt)!)));
    return date && n > 0 ? excelDate(n, date1904) : formatNumber(n);
  };

  for (const rec of records) {
    const b = rec.parts[0];
    const d = view(b);
    switch (rec.id) {
      case 0x0809: // BOF: the first is the workbook itself, each later top-level one is a sheet
        if (depth === 0 && (records.indexOf(rec) > 0 || sheets.length)) {
          sheet = new Map();
          sheets.push(sheet);
        }
        depth++;
        break;
      case 0x000a: // EOF
        depth = Math.max(0, depth - 1);
        if (depth === 0) sheet = null;
        break;
      case 0x0022:
        date1904 = d.getUint16(0, true) === 1;
        break;
      case 0x0085: {
        const c = new Chunks([b.subarray(6)]);
        names.push(xlsString(c, 1));
        break;
      }
      case 0x041e: {
        const c = new Chunks([b.subarray(2)]);
        formats.set(d.getUint16(0, true), xlsString(c, 2));
        break;
      }
      case 0x00e0:
        xfs.push(d.getUint16(2, true));
        break;
      case 0x00fc: {
        const c = new Chunks(rec.parts);
        c.skip(4);
        const unique = c.u32();
        for (let i = 0; i < unique && !c.done; i++) shared.push(xlsString(c, 2));
        break;
      }
      case 0x00fd:
        put(d.getUint16(0, true), d.getUint16(2, true), shared[d.getUint32(6, true)] ?? "");
        break;
      case 0x0204:
        put(d.getUint16(0, true), d.getUint16(2, true), xlsString(new Chunks([b.subarray(6)]), 2));
        break;
      case 0x0203:
        put(d.getUint16(0, true), d.getUint16(2, true), number(d.getFloat64(6, true), d.getUint16(4, true)));
        break;
      case 0x027e:
        put(d.getUint16(0, true), d.getUint16(2, true), number(rk(d.getUint32(6, true)), d.getUint16(4, true)));
        break;
      case 0x00bd: {
        const row = d.getUint16(0, true);
        let col = d.getUint16(2, true);
        for (let p = 4; p + 6 <= b.length - 2; p += 6, col++) put(row, col, number(rk(d.getUint32(p + 2, true)), d.getUint16(p, true)));
        break;
      }
      case 0x0006: {
        const row = d.getUint16(0, true);
        const col = d.getUint16(2, true);
        if (d.getUint16(12, true) === 0xffff) {
          const kind = b[6];
          if (kind === 0) pendingString = { row, col };
          else if (kind === 1) put(row, col, b[8] ? "TRUE" : "FALSE");
        } else put(row, col, number(d.getFloat64(6, true), d.getUint16(4, true)));
        break;
      }
      case 0x0207:
        if (pendingString) put(pendingString.row, pendingString.col, xlsString(new Chunks(rec.parts), 2));
        pendingString = null;
        break;
      case 0x0205:
        put(d.getUint16(0, true), d.getUint16(2, true), b[7] === 0 ? (b[6] ? "TRUE" : "FALSE") : "");
        break;
    }
  }

  const out: string[] = [];
  sheets.forEach((rows, i) => {
    const lines = [...rows.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, cells]) => {
        const width = Math.max(...cells.keys()) + 1;
        return Array.from({ length: width }, (_, c) => cells.get(c) ?? "").join("\t");
      });
    if (lines.length || names[i]) out.push(`[시트: ${names[i] ?? i + 1}]\n${lines.join("\n")}`);
  });
  return out.join("\n\n").trim();
}

// ------------------------------------------------------------ PowerPoint (.ppt)

function pptText(file: CFB.CFB$Container): string {
  const doc = stream(file, "/PowerPoint Document");
  if (!doc) throw new Error("not a ppt file");
  if (CFB.find(file, "/EncryptedSummary")) throw new Error("encrypted");
  const v = view(doc);
  const outline: string[][] = []; // text the outline lists per slide
  const slides: string[][] = []; // text found inside each slide itself
  const clean = (s: string) => s.replace(/[\r\x0b]/g, "\n").replace(/[\x00-\x08\x0e-\x1f]/g, "").trim();

  const walk = (start: number, end: number, target: string[] | null, inOutline: boolean) => {
    for (let p = start; p + 8 <= end; ) {
      const verInst = v.getUint16(p, true);
      const type = v.getUint16(p + 2, true);
      const len = v.getUint32(p + 4, true);
      const body = p + 8;
      const next = Math.min(end, body + len);
      if (type === 0x0fa0 || type === 0x0fa8) {
        const text = clean(type === 0x0fa0 ? utf16.decode(doc.subarray(body, next)) : cp1252.decode(doc.subarray(body, next)));
        const into = inOutline ? outline.at(-1) : target;
        if (text && into) into.push(text);
      } else if (inOutline && type === 0x03f3) {
        outline.push([]);
      } else if ((verInst & 0xf) === 0xf) {
        if (type === 0x0ff0) {
          // SlideListWithText: instance 0 lists the slides; 1 is the master, 2 the notes.
          if (verInst >> 4 === 0) walk(body, next, null, true);
        } else if (type === 0x03ee) {
          const mine: string[] = [];
          slides.push(mine);
          walk(body, next, mine, false);
        } else if (type !== 0x03f8 && type !== 0x03f0 && type !== 0x040f) {
          // Not a master, a notes page or a handout: look inside.
          walk(body, next, target, inOutline);
        }
      }
      p = body + len;
    }
  };
  walk(0, doc.length, null, false);

  const count = Math.max(outline.length, slides.length);
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const texts = [...new Set([...(outline[i] ?? []), ...(slides[i] ?? [])])];
    out.push(`[슬라이드 ${i + 1}]\n${texts.join("\n")}`);
  }
  return tidy(out.join("\n\n"));
}

// ---------------------------------------------------------------------- entry

export function legacyKind(name: string): "hwp" | "doc" | "xls" | "ppt" | null {
  const ext = name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  return ext === "hwp" || ext === "doc" || ext === "xls" || ext === "ppt" ? ext : null;
}

/** The readable text of a .hwp, .doc, .xls or .ppt file. Throws when it is damaged or locked. */
export async function legacyText(name: string, data: Uint8Array): Promise<string> {
  const kind = legacyKind(name);
  if (!kind) throw new Error("not a legacy office file");
  const file = open(data);
  if (kind === "hwp") return hwpText(file);
  if (kind === "doc") return docText(file);
  if (kind === "xls") return xlsText(file);
  return pptText(file);
}
