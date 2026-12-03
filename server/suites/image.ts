// C3: test fixtures made in code. A suite that needs a photo (e.g. a listing image) gets an ORIGINAL placeholder image
// drawn here: a card-shaped PNG with a border, stripes and a block-letter label ("TEST"). Never downloaded, never copied.
import fs from 'node:fs';
import path from 'node:path';
import { deflateSync } from 'node:zlib';

// 5x7 block font, enough for short labels.
const FONT: Record<string, string[]> = {
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  C: ['01111', '10000', '10000', '10000', '10000', '10000', '01111'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
};

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** An RGB PNG, `w`×`h`, card-shaped, with `label` in block letters. Deterministic for the same inputs. */
export function testCardPng(label = 'TEST', w = 420, h = 588): Buffer {
  const text = label.toUpperCase().replace(/[^A-Z ]/g, '').slice(0, 8) || 'TEST';
  const px = Buffer.alloc(w * h * 3);
  const set = (x: number, y: number, r: number, g: number, b: number) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const i = (y * w + x) * 3; px[i] = r; px[i + 1] = g; px[i + 2] = b;
  };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const border = x < 18 || y < 18 || x >= w - 18 || y >= h - 18;
    const inner = x >= 36 && y >= 36 && x < w - 36 && y < h - 36;
    if (border) set(x, y, 232, 190, 40);                                   // yellow frame
    else if (!inner) set(x, y, 250, 246, 230);                             // cream mat
    else if (((x + y) >> 4) % 2) set(x, y, 70, 120, 200); else set(x, y, 90, 140, 215); // blue stripes
  }
  // label, centred, white with a dark shadow
  const scale = Math.max(4, Math.floor((w - 100) / (text.length * 6)));
  const tw = text.length * 6 * scale - scale;
  const x0 = Math.floor((w - tw) / 2), y0 = Math.floor((h - 7 * scale) / 2);
  const draw = (dx: number, dy: number, r: number, g: number, b: number) => {
    [...text].forEach((ch, ci) => (FONT[ch] ?? FONT[' ']).forEach((row, ry) => [...row].forEach((bit, rx) => {
      if (bit !== '1') return;
      for (let sy = 0; sy < scale; sy++) for (let sx = 0; sx < scale; sx++) set(x0 + dx + (ci * 6 + rx) * scale + sx, y0 + dy + ry * scale + sy, r, g, b);
    })));
  };
  draw(4, 4, 20, 30, 60);
  draw(0, 0, 255, 255, 255);
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; px.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3); }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

/** Write the fixture image (once; same bytes every time) and return its absolute path. */
export function writeTestCard(dir: string, name: string, label: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  const png = testCardPng(label);
  try { if (fs.readFileSync(file).equals(png)) return file; } catch { /* not there yet */ }
  fs.writeFileSync(file, png);
  return file;
}
