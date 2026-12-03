// P2: `npm test` runs every server/*.test.ts through tsx, one after another, and exits non-zero if any fails.
// P2 C1: per-file timeout (AUTOPILOT_TEST_TIMEOUT_S, default 300 s; the file is killed and counted as failed), a file
// is done when its process exits (a leftover grandchild holding the output pipe cannot hang the run), AUTOPILOT_TEST=1
// for every file (destructive helpers refuse the real ~/.autopilot), and SKIP lines are counted in the summary so a
// mostly-skipped run is visible.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tsxCli = createRequire(import.meta.url).resolve('tsx/cli');
const only = process.argv.slice(2);
const files = fs.readdirSync(path.join(root, 'server'))
  .filter((f) => f.endsWith('.test.ts') && (!only.length || only.some((o) => f.includes(o))))
  .sort();
const timeoutMs = (Number(process.env.AUTOPILOT_TEST_TIMEOUT_S) || 300) * 1000;

function killTree(pid) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  else { try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } }
}

function runFile(f) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [tsxCli, path.join('server', f)], {
      cwd: root, env: { ...process.env, AUTOPILOT_TEST: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32', windowsHide: true,
    });
    let skips = 0;
    let carry = '';
    child.stdout.on('data', (d) => {
      process.stdout.write(d);
      const s = carry + d.toString();
      const lines = s.split('\n');
      carry = lines.pop() ?? '';
      skips += lines.filter((l) => /^\s*SKIP\b/.test(l)).length;
    });
    child.stderr.on('data', (d) => process.stderr.write(d));
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; console.log(`\n!!! ${f}: timed out after ${timeoutMs / 1000} s; killing it`); killTree(child.pid); }, timeoutMs);
    let done = false;
    const finish = (code, signal) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (/^\s*SKIP\b/.test(carry)) skips++;
      // stop reading: a leftover grandchild may still hold the pipes
      child.stdout.destroy(); child.stderr.destroy();
      resolve({ ok: code === 0 && !timedOut, status: timedOut ? 'timeout' : code ?? signal, skips });
    };
    // 'close' waits for the output to drain; if a grandchild keeps the pipes open, give up 2 s after 'exit'.
    child.on('close', finish);
    child.on('exit', (code, signal) => setTimeout(() => finish(code, signal), 2000).unref());
  });
}

const failed = [];
let skipped = 0;
for (const f of files) {
  const t = Date.now();
  console.log(`\n=== ${f}`);
  const r = await runFile(f);
  skipped += r.skips;
  console.log(`=== ${f}: ${r.ok ? 'ok' : `FAILED (exit ${r.status})`} in ${((Date.now() - t) / 1000).toFixed(1)} s${r.skips ? `, ${r.skips} skipped` : ''}`);
  if (!r.ok) failed.push(f);
}
console.log(`\n${files.length - failed.length}/${files.length} test files passed${skipped ? ` (${skipped} checks skipped)` : ''}${failed.length ? `; failed: ${failed.join(', ')}` : ''}`);
process.exit(failed.length ? 1 : 0);
