/**
 * Plain text out of Word, PowerPoint, Excel and 한글 files (.docx, .pptx, .xlsx, .hwpx), so employees can read
 * them. These are zip archives of XML; this reads the zip directory, inflates the parts it needs
 * and drops the markup. Formatting, pictures and charts are lost: it is the words and numbers.
 */

const MAX_ENTRY_BYTES = 30 * 1024 * 1024;

export function officeKind(name: string): "docx" | "pptx" | "xlsx" | "hwpx" | null {
  const ext = name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  return ext === "docx" || ext === "pptx" || ext === "xlsx" || ext === "hwpx" ? ext : null;
}

interface Entry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  offset: number;
}

function readDirectory(data: Uint8Array): Entry[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  // The end-of-central-directory record sits at the very end, after an optional comment.
  let eocd = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 22 - 0xffff); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a zip file");
  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  const entries: Entry[] = [];
  const decoder = new TextDecoder();
  for (let i = 0; i < count && p + 46 <= data.length; i++) {
    if (view.getUint32(p, true) !== 0x02014b50) break;
    const nameLength = view.getUint16(p + 28, true);
    entries.push({
      name: decoder.decode(data.subarray(p + 46, p + 46 + nameLength)),
      method: view.getUint16(p + 10, true),
      compressedSize: view.getUint32(p + 20, true),
      size: view.getUint32(p + 24, true),
      offset: view.getUint32(p + 42, true),
    });
    p += 46 + nameLength + view.getUint16(p + 30, true) + view.getUint16(p + 32, true);
  }
  return entries;
}

async function readEntry(data: Uint8Array, entry: Entry): Promise<string> {
  if (entry.size > MAX_ENTRY_BYTES) throw new Error("part too large");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const start = entry.offset + 30 + view.getUint16(entry.offset + 26, true) + view.getUint16(entry.offset + 28, true);
  const raw = data.subarray(start, start + entry.compressedSize);
  if (entry.method === 0) return new TextDecoder().decode(raw);
  if (entry.method !== 8) throw new Error("unsupported compression");
  const stream = new Response(raw as unknown as BodyInit).body!.pipeThrough(new DecompressionStream("deflate-raw") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_ENTRY_BYTES) throw new Error("part too large");
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&");
}

/** Paragraph-like tags become line breaks, cells become tabs, the rest of the markup goes. */
function textOfXml(xml: string, paragraph: RegExp): string {
  return unescapeXml(
    xml
      .replace(/<w:tab\/>/g, "\t")
      .replace(/<(w:br|a:br)\s*\/>/g, "\n")
      .replace(/<\/w:p>\s*<\/w:tc>\s*(?=<w:tc\b)/g, "\t")
      .replace(/<\/w:tr>/g, "\n")
      .replace(paragraph, "\n")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const numbered = (prefix: string) => (a: Entry, b: Entry) => Number(a.name.match(/(\d+)\.xml$/)?.[1] ?? 0) - Number(b.name.match(/(\d+)\.xml$/)?.[1] ?? 0) || a.name.localeCompare(b.name) || prefix.length;

async function xlsxText(data: Uint8Array, entries: Entry[]): Promise<string> {
  const find = (name: string) => entries.find((e) => e.name === name);
  const shared: string[] = [];
  const sst = find("xl/sharedStrings.xml");
  if (sst) {
    for (const si of (await readEntry(data, sst)).match(/<si>[\s\S]*?<\/si>|<si\/>/g) ?? []) {
      shared.push(unescapeXml([...si.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join("")));
    }
  }
  // Sheet names, in workbook order where they can be matched.
  const names: string[] = [];
  const workbook = find("xl/workbook.xml");
  if (workbook) for (const m of (await readEntry(data, workbook)).matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g)) names.push(unescapeXml(m[1]));
  const sheets = entries.filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/.test(e.name)).sort(numbered("sheet"));
  const out: string[] = [];
  for (const [i, sheet] of sheets.entries()) {
    const xml = await readEntry(data, sheet);
    const rows: string[] = [];
    for (const row of xml.match(/<row\b[\s\S]*?<\/row>/g) ?? []) {
      const cells: string[] = [];
      for (const c of row.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = c[1].match(/\br="([A-Z]+)\d+"/)?.[1];
        const type = c[1].match(/\bt="([^"]+)"/)?.[1];
        const body = c[2] ?? "";
        const v = body.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? "";
        const value = type === "s" ? (shared[Number(v)] ?? "") : type === "inlineStr" ? unescapeXml([...body.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join("")) : unescapeXml(v);
        // Keep columns aligned when empty cells are left out of the file.
        if (ref) {
          const col = [...ref].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
          while (cells.length < col) cells.push("");
        }
        cells.push(value.replace(/[\t\n]+/g, " "));
      }
      if (cells.some(Boolean)) rows.push(cells.join("\t"));
    }
    out.push(`[시트: ${names[i] ?? i + 1}]\n${rows.join("\n")}`);
  }
  return out.join("\n\n").trim();
}

/** The readable text of a .docx, .pptx or .xlsx file. Throws when the file is not what it claims. */
export async function officeText(name: string, data: Uint8Array): Promise<string> {
  const kind = officeKind(name);
  if (!kind) throw new Error("not an office file");
  const entries = readDirectory(data);
  if (kind === "docx") {
    const doc = entries.find((e) => e.name === "word/document.xml");
    if (!doc) throw new Error("no document in the file");
    return textOfXml(await readEntry(data, doc), /<\/w:p>/g);
  }
  if (kind === "hwpx") {
    const sections = entries.filter((e) => /^Contents\/section\d+\.xml$/i.test(e.name)).sort(numbered("section"));
    if (!sections.length) throw new Error("no sections in the file");
    let out = "";
    for (const section of sections) {
      // Text lives in <hp:t>; a closing </hp:p> ends a paragraph (tables nest paragraphs in cells).
      for (const m of (await readEntry(data, section)).matchAll(/<hp:t(?:\s[^>]*)?>([\s\S]*?)<\/hp:t>|<\/hp:p>/g)) {
        if (m[1] === undefined) out += "\n";
        else out += unescapeXml(m[1].replace(/<hp:tab\b[^>]*\/>/g, "\t").replace(/<hp:lineBreak\b[^>]*\/>/g, "\n").replace(/<[^>]+>/g, ""));
      }
    }
    return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  }
  if (kind === "pptx") {
    const slides = entries.filter((e) => /^ppt\/slides\/slide\d+\.xml$/.test(e.name)).sort(numbered("slide"));
    const out: string[] = [];
    for (const [i, slide] of slides.entries()) out.push(`[슬라이드 ${i + 1}]\n${textOfXml(await readEntry(data, slide), /<\/a:p>/g)}`);
    return out.join("\n\n").trim();
  }
  return xlsxText(data, entries);
}
