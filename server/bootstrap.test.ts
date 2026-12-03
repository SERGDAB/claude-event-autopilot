// P2 (D1): cold start pieces without a network: the plugin bootstrap helpers (plugin/bin/bootstrap-lib.mjs), the
// SessionStart hook's output, and the "saved by replay" line (server/savings.ts). Plain script: npx tsx server/bootstrap.test.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url'; // P2 N1

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra) : ''}`);
  if (!cond) failures++;
};

// @ts-ignore plain JS module
const lib = await import('../plugin/bin/bootstrap-lib.mjs');
const lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'));

// ----- data dir: the test override only inside the OS temp dir -----
const tmpData = path.join(os.tmpdir(), 'ap-boot-test-data');
check('AUTOPILOT_PLUGIN_DATA in the temp dir wins', lib.dataDir({ AUTOPILOT_PLUGIN_DATA: tmpData, CLAUDE_PLUGIN_DATA: '/x/y' }) === path.join(fs.realpathSync.native(os.tmpdir()), 'ap-boot-test-data'));
check('AUTOPILOT_PLUGIN_DATA outside the temp dir is ignored', lib.dataDir({ AUTOPILOT_PLUGIN_DATA: path.join(os.homedir(), 'evil'), CLAUDE_PLUGIN_DATA: path.join(os.homedir(), 'cpd') }) === path.join(os.homedir(), 'cpd'));
check('relative AUTOPILOT_PLUGIN_DATA is ignored', lib.dataDir({ AUTOPILOT_PLUGIN_DATA: 'rel', AUTOPILOT_HOME: path.join(os.homedir(), 'h') }) === path.join(os.homedir(), 'h', 'plugin-data'));
check('the temp dir itself is not accepted', lib.dataDir({ AUTOPILOT_PLUGIN_DATA: os.tmpdir(), CLAUDE_PLUGIN_DATA: path.join(os.homedir(), 'cpd') }) === path.join(os.homedir(), 'cpd'));

// ----- slim lockfile: no Agent SDK platform binaries, everything else kept -----
const slim = lib.slimLock(lock);
const binKeys = Object.keys(slim.packages).filter((k) => /claude-agent-sdk-(darwin|linux|win32)/.test(k));
check('slim lock drops every SDK platform binary', binKeys.length === 0, binKeys);
check('slim lock keeps the SDK itself and esbuild binaries', !!slim.packages['node_modules/@anthropic-ai/claude-agent-sdk'] && Object.keys(slim.packages).some((k) => k.startsWith('node_modules/@esbuild/')));
check('slim lock drops them from the SDK optionalDependencies', !Object.keys(slim.packages['node_modules/@anthropic-ai/claude-agent-sdk'].optionalDependencies ?? {}).some((d) => /claude-agent-sdk-/.test(d)));
check('the original lock is untouched', Object.keys(lock.packages).some((k) => /claude-agent-sdk-win32-x64/.test(k)));
// P2 N1: the runtime packages are devDependencies now: the install set is runtimeInstall's closure (dev flags cleared)
const exp = lib.expectedPackages(lib.runtimeInstall(lock, JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'))).lock, 'win32', 'x64');
check('expected packages: platform filter', exp.includes('node_modules/@esbuild/win32-x64') && !exp.includes('node_modules/@esbuild/linux-x64') && !exp.some((k: string) => k.includes('/fsevents')), exp.length);
check('operator binary spec from the lock', lib.operatorBinarySpec(lock, 'win32', 'x64')?.spec === `@anthropic-ai/claude-agent-sdk-win32-x64@${lock.packages['node_modules/@anthropic-ai/claude-agent-sdk-win32-x64'].version}`);

// ----- ETA and progress text -----
check('ETA before progress uses the default', lib.eta({ elapsedSec: 10, done: 0, total: 120 }) === lib.DEFAULT_INSTALL_SEC - 10);
check('ETA uses the last install time', lib.eta({ elapsedSec: 10, done: 5, total: 120, lastSec: 40 }) === 30);
check('ETA from the rate once a quarter is done', lib.eta({ elapsedSec: 20, done: 60, total: 120 }) === 25);
check('ETA never below a few seconds', lib.eta({ elapsedSec: 500, done: 1, total: 120, lastSec: 40 }) >= 5);
const now = Date.now();
const line = lib.describe({ phase: 'installing', startedAt: now - 12_000, done: 40, total: 120 }, now);
check('progress line has count, elapsed and ETA', /40\/120 packages, 12 s so far, about \d+ s left/.test(line), line);
check('failed line carries the fix', /Fix: /.test(lib.describe({ phase: 'failed', error: 'npm ci failed: ENOTFOUND registry.npmjs.org' })));
check('isLive: fresh installing status', lib.isLive({ phase: 'installing', at: now - 5000 }, now) && !lib.isLive({ phase: 'installing', at: now - 120_000 }, now) && !lib.isLive({ phase: 'ready', at: now }, now));

// ----- one fix line per failure class -----
check('fix: network', /internet connection or proxy/.test(lib.fixLine('npm error code ETIMEDOUT')));
check('fix: no npm', /Install Node\.js 20/.test(lib.fixLine('could not run npm (spawn npm.cmd ENOENT)')));
check('fix: disk', /disk is full/.test(lib.fixLine('ENOSPC: no space left on device')));
check('fix: permissions', /permissions/.test(lib.fixLine('EPERM: operation not permitted, rename')));
check('fix: fallback is one line', !/\n/.test(lib.fixLine('something odd')));

// ----- SessionStart hook: JSON with a user-visible systemMessage while installing, silent when ready -----
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-boot-test-'));
const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-boot-root-'));
fs.cpSync('plugin', path.join(fakeRoot, 'plugin'), { recursive: true });
// a live status so the hook does not start a real install
fs.writeFileSync(path.join(data, 'install-status.json'), JSON.stringify({ phase: 'installing', startedAt: Date.now() - 5000, done: 30, total: 120, at: Date.now(), pid: process.pid }));
const env = { ...process.env, AUTOPILOT_PLUGIN_DATA: data };
const out = execFileSync(process.execPath, [path.join(fakeRoot, 'plugin', 'hooks', 'session-start.mjs')], { env }).toString();
let j: any = null;
try { j = JSON.parse(out); } catch { /* checked below */ }
check('hook prints JSON with a systemMessage for the user', /Autopilot: installing its runtime \(first run\): 30\/120 packages/.test(j?.systemMessage ?? ''), out);
check('hook gives Claude context', j?.hookSpecificOutput?.hookEventName === 'SessionStart' && /autopilot_setup_status/.test(j.hookSpecificOutput.additionalContext));
fs.writeFileSync(path.join(data, 'install-status.json'), JSON.stringify({ phase: 'failed', error: 'npm ci failed (exit 1): ETIMEDOUT', fix: lib.fixLine('ETIMEDOUT'), at: Date.now() }));
const out2 = execFileSync(process.execPath, [path.join(fakeRoot, 'plugin', 'hooks', 'session-start.mjs')], { env }).toString();
check('after a failure the hook shows the fix line', /internet connection or proxy/.test(JSON.parse(out2).systemMessage), out2);
fs.rmSync(path.join(data, 'install-status.json'));
const out4 = execFileSync(process.execPath, [path.join(fakeRoot, 'plugin', 'hooks', 'session-start.mjs')], { env }).toString();
check('with no status yet the hook still says it is installing', /installing its runtime \(first run/.test(JSON.parse(out4).systemMessage), out4);
check('the hook starts no install itself', !fs.existsSync(path.join(data, 'deps')) && !fs.existsSync(path.join(data, 'install.log')));
// P2 L1: once ready, the first session gets one welcome line, later sessions nothing
const out5 = execFileSync(process.execPath, [path.join('plugin', 'hooks', 'session-start.mjs')], { env }).toString();
check('first ready session: one welcome line naming /autopilot:try and /autopilot:help', /ready.*\/autopilot:try.*\/autopilot:help/.test(JSON.parse(out5 || '{}').systemMessage ?? ''), out5);
const out3 = execFileSync(process.execPath, [path.join('plugin', 'hooks', 'session-start.mjs')], { env }).toString();
check('hook is silent when the runtime is installed and the welcome was shown (this checkout)', out3.trim() === '', out3);
for (const d of [data, fakeRoot]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* locked */ } }

// ----- saved by replay -----
const { savingsLine } = await import('./savings.js');
const s = savingsLine({ ms: 48_000, calls: 31, taskId: 't1' }, { ms: 14_000, calls: 2 }, 'shop/buy-mug v1');
check('savings line', s?.line.startsWith('saved by replay: 34 s, 29 calls') === true, s);
check('no line when nothing was saved', savingsLine({ ms: 10_000, calls: 2, taskId: 't1' }, { ms: 12_000, calls: 3 }, 'f') === null);
const partial = savingsLine({ ms: 10_000, calls: 2, taskId: 't1' }, { ms: 4_000, calls: 3 }, 'f');
check('only positive parts are printed', /saved by replay: 6 s \(/.test(partial?.line ?? '') && partial!.savedCalls === 0, partial);

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
