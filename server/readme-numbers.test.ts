// P2 F1: the README numbers block matches the committed artefacts in docs/media, and the committed clip stays small.
// Proves consistency, not freshness (re-measuring is a release step). Plain script.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 400) : ''}`);
  if (!cond) failures++;
};

const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'readme-numbers.mjs'), '--check'], { encoding: 'utf8' });
check('README numbers match docs/media (node scripts/readme-numbers.mjs to fix)', r.status === 0, r.stderr || r.stdout);
const clip = path.join(root, 'docs', 'media', 'autopilot-try.webp');
check('committed clip exists and is under 3 MB', fs.existsSync(clip) && fs.statSync(clip).size < 3 * 1024 * 1024);
const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8').split(/\r?\n/);
check('install line within the first 15 README lines', readme.slice(0, 15).some((l) => l.includes('/plugin install autopilot@autopilot')));
check('README shows the clip', readme.some((l) => l.includes('docs/media/autopilot-try.webp')));
const artefacts = ['autopilot-try.json', 'numbers/eval.json', 'numbers/cold-start.json'].map((f) => fs.readFileSync(path.join(root, 'docs', 'media', f), 'utf8')).join('\n');
check('artefacts carry no home paths or emails', !/[A-Z]:\\\\Users\\\\|\/Users\/|\/home\/|@[a-z0-9-]+\.[a-z]{2,}/i.test(artefacts));

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
