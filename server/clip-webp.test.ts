// P2 F1: the animated WebP muxer (structure only: chunk order, sizes, padding, flags, durations).
// Plain script: npx tsx server/clip-webp.test.ts
import { animatedWebp, parseWebp } from './clip-webp.js';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 300) : ''}`);
  if (!cond) failures++;
};

function still(chunks: [string, Buffer][], vp8x = false): Buffer {
  const parts: Buffer[] = [];
  if (vp8x) chunks = [['VP8X', Buffer.alloc(10)], ...chunks];
  for (const [cc, data] of chunks) {
    const h = Buffer.alloc(8); h.write(cc, 0, 'ascii'); h.writeUInt32LE(data.length, 4);
    parts.push(h, data, ...(data.length & 1 ? [Buffer.alloc(1)] : []));
  }
  const body = Buffer.concat([Buffer.from('WEBP'), ...parts]);
  const r = Buffer.alloc(8); r.write('RIFF', 0, 'ascii'); r.writeUInt32LE(body.length, 4);
  return Buffer.concat([r, body]);
}

const a = still([['VP8 ', Buffer.from([1, 2, 3])]]); // odd size: padded
const b = still([['ALPH', Buffer.from([9, 9])], ['VP8 ', Buffer.from([4, 5, 6, 7])]], true);
const out = animatedWebp([{ webp: a, ms: 250 }, { webp: b, ms: 1500 }], 800, 560);
const chunks = parseWebp(out);
check('RIFF size matches', out.readUInt32LE(4) === out.length - 8);
check('chunk order VP8X, ANIM, ANMF, ANMF', chunks.map((c) => c.fourcc).join(',') === 'VP8X,ANIM,ANMF,ANMF', chunks.map((c) => c.fourcc));
const x = chunks[0].data;
check('VP8X: animation + alpha flags', x[0] === (0x02 | 0x10), x[0]);
check('VP8X: canvas 800x560', x.readUIntLE(4, 3) === 799 && x.readUIntLE(7, 3) === 559);
check('ANIM: loop forever', chunks[1].data.readUInt16LE(4) === 0);
const f1 = chunks[2].data, f2 = chunks[3].data;
check('ANMF durations', f1.readUIntLE(12, 3) === 250 && f2.readUIntLE(12, 3) === 1500);
check('ANMF size fields', f1.readUIntLE(6, 3) === 799 && f1.readUIntLE(9, 3) === 559);
check('frame 1 carries VP8 (padded)', f1.toString('ascii', 16, 20) === 'VP8 ' && f1.readUInt32LE(20) === 3 && f1.length === 16 + 8 + 4);
check('frame 2 carries ALPH then VP8, no VP8X', f2.toString('ascii', 16, 20) === 'ALPH' && f2.toString('ascii', 26, 30) === 'VP8 ');
const opaque = parseWebp(animatedWebp([{ webp: a, ms: 100 }], 2, 2))[0].data[0];
check('opaque frames: no alpha flag', opaque === 0x02, opaque);
let threw = false;
try { animatedWebp([{ webp: Buffer.from('nope'), ms: 1 }], 1, 1); } catch { threw = true; }
check('rejects non-WebP input', threw);

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
