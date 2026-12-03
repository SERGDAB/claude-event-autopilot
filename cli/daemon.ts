// P2 (B1): find or start the Autopilot daemon and call its API. Importable (the MCP server and `autopilot install` use it);
// same logic as ensureServer/api in cli/autopilot.ts, plus a start lock (several Claude sessions each start an MCP
// server at once) and windowsHide (the MCP server has no console). Writes nothing to stdout.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { REPO_ROOT, ensureHome, paths } from '../server/config.js';
import { commandLineOf, homeIdArg, isDaemonOf } from '../server/proc.js'; // P2 C1

export type ServerInfo = { url: string; token: string; pid: number };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function pidAlive(pid: number) {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

export function readInfo(): ServerInfo | null {
  try {
    const j = JSON.parse(fs.readFileSync(paths.serverJson, 'utf8'));
    return j && typeof j.url === 'string' && typeof j.token === 'string' && typeof j.pid === 'number' ? j : null;
  } catch { return null; }
}

export async function healthy(info: ServerInfo): Promise<boolean> {
  if (!pidAlive(info.pid)) return false;
  try {
    const r = await fetch(`${info.url}/api/health`, { signal: AbortSignal.timeout(5000) }); // P2 C1: 2 s -> 5 s (a busy daemon is not a dead one)
    if (!r.ok) return false;
    const j = (await r.json()) as { ok?: boolean; pid?: number };
    return j.ok === true && j.pid === info.pid;
  } catch { return false; }
}

/** mkdir-based lock in the Autopilot home; a lock older than `staleMs` is taken over. */
async function withLock<T>(name: string, staleMs: number, fn: () => Promise<T>): Promise<T> {
  const dir = path.join(paths.home, name);
  const deadline = Date.now() + staleMs + 5000;
  for (;;) {
    try { fs.mkdirSync(dir); break; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(dir).mtimeMs > staleMs) { fs.rmSync(dir, { recursive: true, force: true }); continue; } } catch { continue; }
      if (Date.now() > deadline) break; // give up waiting; start anyway
      await sleep(200);
    }
  }
  try { return await fn(); } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } }
}

// ---------- P2 C1: stop marker, startup errors, daemon identity ----------
/** Written by `autopilot stop`: automatic starts (MCP servers, heartbeats) do not restart the daemon for a while. */
export const STOPPED_FILE = () => path.join(paths.home, 'stopped.json');
export const STOP_HOLD_MS = 15 * 60_000;
const STARTUP_ERROR = () => path.join(paths.logs, 'startup-error.json');
/** Passed on the daemon's command line so stop/kill can tell daemons of different homes apart. */
export const homeArg = () => homeIdArg(paths.home);

export function stoppedRecently(): { at: string; ageMs: number } | null {
  try {
    const j = JSON.parse(fs.readFileSync(STOPPED_FILE(), 'utf8'));
    const ageMs = Date.now() - Date.parse(j.at);
    return Number.isFinite(ageMs) && ageMs >= 0 && ageMs < STOP_HOLD_MS ? { at: j.at, ageMs } : null;
  } catch { return null; }
}

function startupError(): string | null {
  try { const j = JSON.parse(fs.readFileSync(STARTUP_ERROR(), 'utf8')); return `${j.error}${j.fix ? ` Fix: ${j.fix}` : ''}`; } catch { return null; }
}

/** daemon.out keeps the daemon's raw stdout/stderr (crash traces before the logger is up); rotated here, before the
 * new daemon opens it, so its inherited fd never points at a renamed file. */
function rotateDaemonOut() {
  try {
    if (fs.statSync(paths.daemonOut).size < 2 * 1024 * 1024) return;
    for (let i = 2; i >= 1; i--) { try { fs.renameSync(`${paths.daemonOut}.${i}`, `${paths.daemonOut}.${i + 1}`); } catch { /* none */ } }
    fs.renameSync(paths.daemonOut, `${paths.daemonOut}.1`);
  } catch { /* none yet, or held open: keep appending */ }
}

/**
 * Find or start the daemon. `explicit`: a user command (the CLI) asked for it, so an `autopilot stop` marker does not
 * block it. Automatic starts (the MCP server, heartbeats) respect the marker for STOP_HOLD_MS.
 */
export async function ensureServer(o: { explicit?: boolean } = {}): Promise<ServerInfo> {
  const cur = readInfo();
  if (cur && (await healthy(cur))) return cur;
  const stopped = !o.explicit ? stoppedRecently() : null;
  if (stopped) throw new Error(`Autopilot was stopped with \`autopilot stop\` ${Math.round(stopped.ageMs / 60_000)} min ago, so it is not restarting by itself (for ${STOP_HOLD_MS / 60_000} min). To use it now, run \`autopilot start\` in a terminal.`);
  ensureHome();
  return withLock('.server-start.lock', 30_000, async () => {
    const again = readInfo();
    if (again && (await healthy(again))) return again; // another session started it while we waited
    try { if (again && !pidAlive(again.pid)) fs.unlinkSync(paths.serverJson); } catch { /* ignore */ } // P2 C1: only a dead daemon's file
    try { fs.mkdirSync(paths.logs, { recursive: true }); } catch { /* reported below */ }
    rotateDaemonOut(); // P2 C1
    try { fs.rmSync(STARTUP_ERROR(), { force: true }); } catch { /* none */ }
    const logFd = fs.openSync(paths.daemonOut, 'a'); // P2 C1: structured log is logs/server.log (server/log.ts)
    // P2 C1: cwd = the home (not the plugin cache dir, which Windows then could not delete on update/uninstall);
    // tsx is resolved from the repo explicitly since cwd no longer is the repo.
    let loader: string | null = null;
    try { loader = import.meta.resolve('tsx'); } catch { /* not resolvable from here */ }
    const child = spawn(process.execPath, ['--import', loader ?? 'tsx', path.join(REPO_ROOT, 'server', 'index.ts'), homeArg()], {
      cwd: loader ? paths.home : REPO_ROOT, detached: true, stdio: ['ignore', logFd, logFd], env: process.env, windowsHide: true,
    });
    let exited: number | null = null;
    child.once('exit', (code) => { exited = code ?? -1; });
    child.unref();
    fs.closeSync(logFd);
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      await sleep(250);
      const info = readInfo();
      if (info && (await healthy(info))) return info;
      if (exited !== null && exited !== 3) { // 3 = another daemon owns the home: keep polling for it
        await sleep(200);
        throw new Error(`the Autopilot server stopped while starting (exit ${exited}): ${startupError() ?? `see ${paths.daemonOut} and ${paths.log}`}`);
      }
    }
    throw new Error(`the Autopilot server did not start within 25 s: ${startupError() ?? `see ${paths.log} and ${paths.daemonOut}`}`);
  });
}

/** True only if `cmd` is an Autopilot daemon for THIS home (never another user's or another home's daemon). */
export const isOurDaemon = (cmd: string | null) => isDaemonOf(cmd, paths.home);
export { commandLineOf };

export type StopResult = { ok: boolean; stopped: 'graceful' | 'killed' | 'not_running' | 'stale_cleaned' | 'failed'; pid?: number; note?: string };

/**
 * Stop the daemon of this home: graceful POST /api/shutdown, wait up to `waitMs` for the pid to exit; with `force`,
 * kill it only if its command line proves it is this home's daemon. Writes the stop marker either way.
 */
export async function stopServer(o: { force?: boolean; waitMs?: number } = {}): Promise<StopResult> {
  try { fs.mkdirSync(paths.home, { recursive: true }); fs.writeFileSync(STOPPED_FILE(), JSON.stringify({ at: new Date().toISOString(), pid: process.pid }) + '\n'); } catch { /* best effort */ }
  let info = readInfo();
  if (!info) {
    // A daemon that hangs before it listens has only its lock: --force may still stop it (identity checked below).
    let lockPid = 0;
    try { lockPid = Number(JSON.parse(fs.readFileSync(path.join(paths.home, 'daemon.lock'), 'utf8')).pid) || 0; } catch { /* none */ }
    if (!lockPid || !pidAlive(lockPid)) return { ok: true, stopped: 'not_running' };
    if (!o.force) return { ok: false, stopped: 'failed', pid: lockPid, note: 'a daemon is starting or hung before it listens; run `autopilot stop --force`' };
    info = { url: 'http://127.0.0.1:1', token: '', pid: lockPid };
  }
  if (!pidAlive(info.pid)) {
    try { fs.unlinkSync(paths.serverJson); } catch { /* gone */ }
    return { ok: true, stopped: 'stale_cleaned', pid: info.pid, note: 'server.json pointed at a process that no longer runs; removed it' };
  }
  let asked = false;
  try { await api(info, 'POST', '/api/shutdown', undefined, { timeoutMs: 5000 }); asked = true; } catch { /* hung, or not ours */ }
  const deadline = Date.now() + (o.waitMs ?? 15_000);
  while (asked && Date.now() < deadline) {
    if (!pidAlive(info.pid)) return { ok: true, stopped: 'graceful', pid: info.pid };
    await sleep(250);
  }
  if (!o.force) return { ok: false, stopped: 'failed', pid: info.pid, note: asked ? 'the daemon did not exit in time; run `autopilot stop --force`' : 'the daemon did not answer; run `autopilot stop --force`' };
  const cmd = await commandLineOf(info.pid);
  if (!isOurDaemon(cmd)) return { ok: false, stopped: 'failed', pid: info.pid, note: `pid ${info.pid} is not provably this home's Autopilot daemon (${cmd ? 'other command line' : 'unknown process'}); not killing it. Stop it yourself if it is.` };
  if (process.platform === 'win32') {
    const { spawnSync } = await import('node:child_process');
    spawnSync('taskkill', ['/PID', String(info.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } else { try { process.kill(info.pid, 'SIGKILL'); } catch { /* gone */ } }
  await sleep(500);
  // Backstop: browsers on OUR profile whose parent (the daemon) is gone. Never other profiles.
  try { const { killOrphanedProfileBrowsers } = await import('../server/browser-host.js'); await killOrphanedProfileBrowsers(paths.browserProfile); } catch { /* best effort */ }
  try { if (readInfo()?.pid === info.pid) fs.unlinkSync(paths.serverJson); } catch { /* gone */ }
  try { const l = path.join(paths.home, 'daemon.lock'); if (JSON.parse(fs.readFileSync(l, 'utf8')).pid === info.pid) fs.rmSync(l, { force: true }); } catch { /* gone */ }
  return { ok: !pidAlive(info.pid), stopped: 'killed', pid: info.pid };
}

export class ApiError extends Error { constructor(message: string, readonly status: number, readonly body: unknown) { super(message); } }

export async function api<T>(info: ServerInfo, method: string, p: string, body?: unknown, opts: { timeoutMs?: number; headers?: Record<string, string>; signal?: AbortSignal } = {}): Promise<T> {
  const signals = [AbortSignal.timeout(opts.timeoutMs ?? 30_000), ...(opts.signal ? [opts.signal] : [])];
  const r = await fetch(`${info.url}${p}`, {
    method,
    headers: { authorization: `Bearer ${info.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(opts.headers ?? {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.any(signals),
  });
  const text = await r.text();
  let j: any;
  try { j = JSON.parse(text); } catch { j = { error: text || r.statusText }; }
  if (!r.ok) throw new ApiError(j?.error ? String(j.error) : `HTTP ${r.status}`, r.status, j);
  return j as T;
}
