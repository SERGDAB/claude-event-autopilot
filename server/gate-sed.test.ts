// Plain script: npx tsx server/gate-sed.test.ts — read-only sed slices and cd into Autopilot folders (P2).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ap-sed-')));
fs.mkdirSync(path.join(home, '.playwright-mcp'));
const { createGate } = await import('./gate.js');
const bus = { emit() {}, on() { return () => {}; } };
const gate = createGate(() => ({ home, ctl: null, careful: false, bus: bus as never }));
let fails = 0;
const t = (n: string, ok: boolean, extra?: unknown) => { console.log(ok ? 'PASS' : 'FAIL', n, ok ? '' : extra ?? ''); if (!ok) fails++; };
const dir = path.join(home, '.playwright-mcp').replace(/\\/g, '/');
const run = async (command: string) => (await gate('Bash', { command }, { signal: new AbortController().signal } as never))?.behavior;

const slice = `cd "${dir}" && sed -n '/main \\[ref/,/contentinfo/p' page-1.yml | head -120`;
t('sed slice of a snapshot runs without approval', (await run(slice)) === 'allow', slice);
t('line-range sed runs', (await run(`sed -n '10,40p' ${dir}/page-1.yml`)) === 'allow');
t('sed -i is not read-only', (await run(`sed -i 's/a/b/' ${dir}/page-1.yml`)) !== 'allow');
t('sed with a w command is not read-only', (await run(`sed -n '1,2w /tmp/x' ${dir}/page-1.yml`)) !== 'allow');
const outside = process.platform === 'win32' ? 'C:/Windows' : '/etc'; // per OS: "C:/Windows" is a relative name on macOS
t('cd outside Autopilot folders is not auto-allowed', (await run(`cd ${outside} && ls`)) !== 'allow');
process.exit(fails ? 1 : 0);
