// P2 C1: live daemon smoke on a throwaway home (no browser, no network, no model): start, structured log, home
// version, single instance, crash recovery from the task table, graceful `autopilot stop`, stop hold for automatic
// starts, stale server.json cleanup.
// Plain script: npx tsx server/daemon.test.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-daemon-'));
process.env.AUTOPILOT_HOME = HOME;
process.env.AUTOPILOT_NO_OPEN = '1';
process.env.AUTOPILOT_PORT = '0'; // never collide with a real daemon on 7777
process.env.AUTOPILOT_WALLET_KEYSTORE = 'file';
const ROOT = path.resolve(import.meta.dirname, '..');
const D = await import('../cli/daemon.js');

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 600) : ''}`);
  if (!cond) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };
const cli = (...args: string[]) => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'autopilot.mjs'), ...args], { cwd: ROOT, encoding: 'utf8', env: process.env, timeout: 90_000 });
  try { return JSON.parse(r.stdout.trim().split('\n').pop() ?? '{}'); } catch { return { raw: r.stdout, err: r.stderr }; }
};

const pids: number[] = [];
try {
  // A task table as a crashed daemon leaves it: one running, one done.
  const now = Date.now();
  fs.writeFileSync(path.join(HOME, 'tasks.jsonl'), [
    { id: 't_crash00001', goal: 'buy a thing', source: 'claude_code', kind: 'delegated', state: 'running', createdAt: now - 60_000, startedAt: now - 59_000, domains: [] },
    { id: 't_fine000001', goal: 'read a page', source: 'claude_code', kind: 'delegated', state: 'done', createdAt: now - 90_000, endedAt: now - 80_000, summary: 'title is X', domains: [] },
  ].map((x) => JSON.stringify(x)).join('\n') + '\n');
  fs.writeFileSync(path.join(HOME, 'daemon.lock'), JSON.stringify({ pid: 999_999, startedAt: 'yesterday' })); // dead owner

  const started = cli('start');
  check('autopilot start: daemon up', started.ok === true && typeof started.pid === 'number', started);
  const pid = started.pid as number;
  if (pid) pids.push(pid);
  const info = D.readInfo()!;

  const w = cli('wait', 't_crash00001', '--wait', '1');
  check('wait on a task that was running at the crash: failed + interrupted', w.state === 'failed' && /Interrupted/.test(w.summary ?? ''), w);
  const view = await D.api<{ interrupted?: boolean; mayHaveSideEffects?: boolean }>(info, 'GET', '/api/tasks/t_crash00001');
  check('API view flags interrupted and possible side effects', view.interrupted === true && view.mayHaveSideEffects === true, view);
  const fine = cli('wait', 't_fine000001', '--wait', '1');
  check('wait on a task finished before the restart answers from the table', fine.state === 'done' && fine.summary === 'title is X', fine);
  const unknown = cli('wait', 't_nope000000', '--wait', '1');
  check('unknown id: clear error', /no such task \(it may be older/.test(unknown.error ?? ''), unknown);

  const logLines = fs.readFileSync(path.join(HOME, 'logs', 'server.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  check('server.log is JSON lines with component and level', logLines.length > 3 && logLines.every((j) => j.ts && j.level && j.component));
  check('previous unclean exit is logged', logLines.some((j) => /without a clean shutdown/.test(j.msg)));
  check('the cockpit token never appears in the log', !fs.readFileSync(path.join(HOME, 'logs', 'server.log'), 'utf8').includes(info.token));
  check('home is stamped with a version', JSON.parse(fs.readFileSync(path.join(HOME, 'version.json'), 'utf8')).homeVersion >= 2);
  const logs = cli('logs', '--tail', '5', '--level', 'warn');
  check('autopilot logs --level warn', Array.isArray(logs.lines) && logs.lines.every((j: { level: string }) => j.level === 'warn' || j.level === 'error'), logs);

  // single instance: a second daemon on the same home exits 3 and leaves the first alone
  const second = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'server', 'index.ts')], { cwd: ROOT, env: process.env, stdio: 'ignore', windowsHide: true });
  const code = await new Promise<number | null>((r) => { const t = setTimeout(() => { second.kill(); r(null); }, 40_000); second.on('exit', (c) => { clearTimeout(t); r(c); }); });
  check('a second daemon on the same home refuses to start (exit 3)', code === 3, code);
  check('the first daemon still serves', await D.healthy(info));

  // graceful stop
  const stopped = cli('stop');
  check('autopilot stop: graceful, process gone', stopped.ok === true && stopped.stopped === 'graceful' && !alive(pid), stopped);
  check('stop removes server.json and the daemon lock', !fs.existsSync(path.join(HOME, 'server.json')) && !fs.existsSync(path.join(HOME, 'daemon.lock')));
  const exitLine = fs.readFileSync(path.join(HOME, 'logs', 'server.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((j) => j.msg === 'daemon exit');
  check('the exit reason is logged', /shutdown \(autopilot stop\)/.test(exitLine?.reason ?? ''), exitLine);
  let auto = '';
  try { await D.ensureServer(); } catch (e) { auto = (e as Error).message; }
  check('automatic start (MCP) is held after `autopilot stop`', /autopilot start/.test(auto), auto);

  // stale server.json from a dead pid
  fs.writeFileSync(path.join(HOME, 'server.json'), JSON.stringify({ url: 'http://127.0.0.1:1', token: 'x', pid: 999_998 }));
  const stale = cli('stop');
  check('stop cleans a stale server.json', stale.stopped === 'stale_cleaned' && !fs.existsSync(path.join(HOME, 'server.json')), stale);
  const doc = cli('doctor');
  check('doctor: every failing check has a fix line', Object.values(doc.checks ?? {}).every((c: any) => c.ok || typeof c.fix === 'string'), doc.checks);
} finally {
  for (const p of pids) if (alive(p)) { try { process.kill(p); } catch { /* gone */ } }
  await sleep(300);
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch { /* held */ }
}

console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
