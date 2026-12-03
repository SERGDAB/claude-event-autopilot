// P2 L2: launch clips. Plain script: npx tsx server/l2.test.ts
// The GIF encoder (no ffmpeg) round-trips through an independent decoder: changed-rectangle frames, held frames merged,
// more than 256 colours, the loop extension. No browser, no daemon (the clip recordings themselves are live).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeGif, encodeGif } from './clip-gif.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 600) : ''}`);
  if (!cond) failures++;
};

const W = 64, H = 40;
const frame = (fn: (x: number, y: number) => [number, number, number]) => {
  const a = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const [r, g, b] = fn(x, y); a.set([r, g, b, 255], (y * W + x) * 4); }
  return a;
};
const f1 = frame((x, y) => (x < 32 ? [20, 30, 40] : [240, 240, 240]));
const f2 = frame((x, y) => (x >= 10 && x < 20 && y >= 5 && y < 15 ? [255, 0, 0] : x < 32 ? [20, 30, 40] : [240, 240, 240]));
const f3 = f2.slice(); // no change: merged into f2's delay
const f4 = frame((x, y) => [(x * 4) & 255, (y * 6) & 255, ((x + y) * 3) & 255]); // ~2500 colours: nearest-colour path
const gif = encodeGif([{ rgba: f1, ms: 500 }, { rgba: f2, ms: 300 }, { rgba: f3, ms: 200 }, { rgba: f4, ms: 1000 }], W, H);
const d = decodeGif(gif);
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
const close = (a: Uint8Array, b: Uint8Array, tol: number) => a.every((v, i) => i % 4 === 3 || Math.abs(v - b[i]) <= tol);
check('GIF header, size and loop extension', gif.subarray(0, 6).toString('latin1') === 'GIF89a' && d.w === W && d.h === H && d.loop);
check('held frame merged: 3 frames', d.frames.length === 3, d.frames.length);
check('frame 1 exact (2 colours)', same(d.frames[0].rgba, f1));
check('frame 2 exact (only the changed rectangle stored)', same(d.frames[1].rgba, f2));
check('frame 2 keeps the held time (300 + 200 ms)', d.frames[1].ms === 500, d.frames.map((f) => f.ms));
check('frame 3: ~2500 colours in a 256-colour palette, each channel within 40', close(d.frames[2].rgba, f4, 40));
check('delays in GIF units', d.frames[0].ms === 500 && d.frames[2].ms === 1000);

// the second frame stores only its changed rectangle (10x10 at 10,5)
{
  let found = false;
  for (let i = 13; i < gif.length - 9; i++) if (gif[i] === 0x2c && gif.readUInt16LE(i + 1) === 10 && gif.readUInt16LE(i + 3) === 5 && gif.readUInt16LE(i + 5) === 10 && gif.readUInt16LE(i + 7) === 10) { found = true; break; }
  check('changed rectangle 10x10 at (10,5)', found);
}

// a long LZW run (code size grows to 12 bits and clears)
{
  const big = 300, bh = 200;
  const a = new Uint8Array(big * bh * 4);
  let s = 1;
  for (let i = 0; i < big * bh; i++) { s = (s * 1103515245 + 12345) >>> 0; const v = (s >>> 16) & 0x3f; a.set([v * 4, 255 - v * 4, (v * 7) & 255, 255], i * 4); }
  const g = encodeGif([{ rgba: a, ms: 100 }], big, bh);
  const dd = decodeGif(g);
  check('noise, 60000 pixels (dictionary resets): every pixel within 8 (one wrong code would scramble the rest)', close(dd.frames[0].rgba, a, 8));
}

// the clip command is wired and documented
{
  const src = fs.readFileSync(path.join(root, 'cli', 'commands', 'clip.ts'), 'utf8');
  check('clip --story is registered', /--story <name>/.test(src) && /makeStoryClip/.test(src));
  const story = fs.readFileSync(path.join(root, 'cli', 'commands', 'clip-story.ts'), 'utf8');
  check('story clips use a throwaway eval home, never the user home', /autopilot-eval-clip-/.test(story) && !/homedir\(\)/.test(story));
  check('benchmark numbers on the end card match docs/BENCHMARK.md', (() => {
    const b = fs.readFileSync(path.join(root, 'docs', 'BENCHMARK.md'), 'utf8');
    return /\| Bugs found, of 19 \| 15\.5 \(16 and 15\) \| 16 \| 13 \|/.test(b) && /\| Cost per run \| \$0\.13 \| \$1\.48 \| \$0\.31 \|/.test(b)
      && story.includes("'15.5 of 19', '$0.13'") && story.includes("'13 of 19', '$0.31'");
  })());
}

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
