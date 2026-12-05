// Builds a small .hwp (compressed body, a tab, an inline table control, a line break) for the tests.
import * as CFB from "cfb";
import { deflateRawSync } from "node:zlib";
import { writeFileSync } from "node:fs";
const u16 = (codes: number[]) => { const b = Buffer.alloc(codes.length * 2); codes.forEach((c, i) => b.writeUInt16LE(c, i * 2)); return b; };
const chars = (s: string) => [...s].map((c) => c.charCodeAt(0));
const rec = (tag: number, level: number, body: Buffer) => { const big = body.length >= 0xfff; const h = Buffer.alloc(big ? 8 : 4); h.writeUInt32LE((tag | (level << 10) | ((big ? 0xfff : body.length) << 20)) >>> 0, 0); if (big) h.writeUInt32LE(body.length, 4); return Buffer.concat([h, body]); };
const ctrl = (code: number) => [code, 0, 0, 0, 0, 0, 0, code];
const paras = [
  [...chars("회의록"), 13],
  [...chars("일시"), ...ctrl(9), ...chars("12월 5일"), 10, ...chars("장소: 본사"), 13],
  [...ctrl(11), 13],
  [...chars("결정 사항 " + "가".repeat(2100)), 13],
];
const body = Buffer.concat(paras.flatMap((p) => [rec(66, 0, Buffer.alloc(22)), rec(67, 1, u16(p)), rec(68, 1, Buffer.alloc(8))]));
const header = Buffer.alloc(256); header.write("HWP Document File", 0, "latin1"); header.writeUInt32LE(0x05000300, 32); header.writeUInt32LE(1, 36);
const file = CFB.utils.cfb_new();
CFB.utils.cfb_add(file, "/FileHeader", header);
CFB.utils.cfb_add(file, "/BodyText/Section0", deflateRawSync(body));
writeFileSync("sample.hwp", CFB.write(file, { type: "buffer" }) as Buffer);
