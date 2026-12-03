// P2 C1: daemon boot, imported FIRST by server/index.ts (ES modules evaluate in import order, so this runs before
// any module that reads state). It:
//  1. routes logs to AUTOPILOT_HOME/logs/server.log (JSON lines, rotated) and captures console.* (stdout stays clean);
//  2. takes the single-instance lock (one daemon per home), noting when the previous daemon died without a clean exit;
//  3. runs home migrations (server/migrate.ts);
//  4. installs unhandledRejection / uncaughtException handlers and always logs why the process exits.
// A failed start writes logs/startup-error.json, which the CLI/MCP spawner reads and shows.
import fs from 'node:fs';
import path from 'node:path';
import { paths, readSettings } from './config.js';
import { captureConsole, initLogFile, logger, type Level } from './log.js';
import { migrateHome } from './migrate.js';
import { randomBytes } from 'node:crypto';
import { commandLineOf, isDaemonOf, pidAlive } from './proc.js';

const log = logger('daemon');
const LOCK = path.join(paths.home, 'daemon.lock');
export const STARTUP_ERROR = path.join(paths.logs, 'startup-error.json');

fs.mkdirSync(paths.logs, { recursive: true });
const ls = readSettings().logs ?? {};
initLogFile(paths.log, {
  ...(Number(ls.maxBytes) > 0 ? { maxBytes: Number(ls.maxBytes) } : {}),
  ...(Number(ls.files) > 0 ? { files: Number(ls.files) } : {}),
  ...(['debug', 'info', 'warn', 'error'].includes(ls.level) ? { level: ls.level as Level } : {}),
});
captureConsole();
try { fs.rmSync(STARTUP_ERROR, { force: true }); } catch { /* none */ }

let exitReason = 'event loop drained';
export function setExitReason(r: string) { exitReason = r; }

function startupFail(error: string, fix: string, code = 4): never {
  log.error('daemon cannot start', { error, fix });
  try { fs.writeFileSync(STARTUP_ERROR, JSON.stringify({ error, fix, at: new Date().toISOString(), pid: process.pid }, null, 2)); } catch { /* disk */ }
  exitReason = `startup failed: ${error}`;
  process.exit(code);
}

async function otherDaemonHealthy(pid: number): Promise<boolean> {
  try {
    const j = JSON.parse(fs.readFileSync(paths.serverJson, 'utf8'));
    if (j.pid !== pid) return false;
    const r = await fetch(`${j.url}/api/health`, { signal: AbortSignal.timeout(3000) });
    const h = (await r.json()) as { pid?: number };
    return h.pid === pid;
  } catch { return false; }
}

type LockInfo = { pid?: number; startedAt?: string; nonce?: string };
const myNonce = randomBytes(8).toString('hex');
const readLock = (f = LOCK): LockInfo | null => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const holdsLock = () => readLock()?.nonce === myNonce;

/**
 * One daemon per home. The lock is stale only when its pid is dead, or alive but provably NOT this home's daemon
 * (pid reuse after a reboot). A live daemon of this home that does not answer is never taken over: the user runs
 * `autopilot stop --force` (two daemons on one home would share tasks.jsonl and the browser profile).
 */
async function takeLock() {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const fd = fs.openSync(LOCK, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), nonce: myNonce }));
      fs.closeSync(fd);
      if (holdsLock()) return;
      continue;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') startupFail(`cannot create ${LOCK}: ${(e as Error).message}`, `Check that ${paths.home} is writable and the disk is not full.`);
    }
    const prev = readLock() ?? {};
    const pid = Number(prev.pid) || 0;
    const age = Date.now() - (Date.parse(prev.startedAt ?? '') || 0);
    if (pid && pidAlive(pid)) {
      if (await otherDaemonHealthy(pid)) startupFail(`another Autopilot daemon (pid ${pid}) is already running for ${paths.home}`, 'Nothing to do: the CLI and MCP server use the running daemon. `autopilot stop` stops it.', 3);
      const cmd = await commandLineOf(pid);
      // Ours: this home's id, or an Autopilot server without an id (foreground `npm run server`). Same-user processes
      // are always readable, so an unreadable command line means some other user's process (pid reuse).
      const autopilot = !!cmd && /server[\\/](index|main)\.ts/.test(cmd);
      if (isDaemonOf(cmd, paths.home) || (autopilot && !/--autopilot-home-id=/.test(cmd!))) {
        // This home's daemon: if it is still starting (young lock), give it time; otherwise it is hung.
        for (let i = 0; i < 20 && age < 60_000 && pidAlive(pid); i++) {
          await new Promise((r) => setTimeout(r, 1000));
          if (await otherDaemonHealthy(pid)) startupFail(`another Autopilot daemon (pid ${pid}) is already running for ${paths.home}`, 'Nothing to do: the CLI and MCP server use the running daemon.', 3);
        }
        if (pidAlive(pid)) startupFail(`the Autopilot daemon for ${paths.home} (pid ${pid}) is running but not answering`, 'Run `autopilot stop --force`, then try again.', 5);
      } else {
        log.warn('daemon lock names a live process that is not this home\'s daemon (pid reused); treating it as stale', { pid });
      }
    } else if (pid) {
      log.warn('the previous daemon ended without a clean shutdown (killed, crashed or power loss); see logs/daemon.out', { pid, startedAt: prev.startedAt });
    }
    // Claim the stale lock atomically: only one starter's rename succeeds. If what we renamed is not the lock we
    // judged stale (another starter replaced it meanwhile), put it back (link fails if a newer lock exists).
    const claimed = `${LOCK}.stale.${process.pid}.${myNonce}`;
    try { fs.renameSync(LOCK, claimed); } catch { continue; }
    const got = readLock(claimed);
    if (got && (got.nonce ?? '') !== (prev.nonce ?? '') ) { try { fs.linkSync(claimed, LOCK); } catch { /* a newer lock exists */ } }
    try { fs.rmSync(claimed, { force: true }); } catch { /* ignore */ }
  }
  startupFail(`could not take ${LOCK}`, `Run \`autopilot stop --force\`, then try again. If it persists, delete ${LOCK}.`);
}

function releaseLock() {
  try { if (holdsLock()) fs.rmSync(LOCK, { force: true }); } catch { /* gone */ }
}

await takeLock();

// The lock must stay ours: if another process replaced it, this daemon stops (main.ts sets the handler).
let onLockLost: (() => void) | null = null;
export function setLockLostHandler(fn: () => void) { onLockLost = fn; }
const lockTimer = setInterval(() => {
  if (holdsLock()) return;
  log.error('daemon.lock no longer names this daemon (another daemon took over the home); stopping', { lock: readLock() });
  clearInterval(lockTimer);
  if (onLockLost) onLockLost(); else { exitReason = 'lock lost'; process.exit(6); }
}, 30_000);
lockTimer.unref();

const mig = migrateHome(paths.home, { by: `autopilot pid ${process.pid}` });
if (!mig.ok) { releaseLock(); startupFail(mig.error, mig.fix); }
if (mig.ran.length || mig.fresh || mig.newerHome) log.info('home version', { ...mig });

// ---------- crash handling ----------
let onCrash: ((reason: string) => void) | null = null;
/** index.ts: what to do with the running task when an uncaught error hits (fail it, reset the guard). */
export function setCrashHandler(fn: (reason: string) => void) { onCrash = fn; }

const recent: number[] = [];
process.on('unhandledRejection', (reason) => {
  log.error('unhandled promise rejection (daemon keeps running)', { err: reason instanceof Error ? reason : new Error(String(reason)) });
});
process.on('uncaughtException', (err, origin) => {
  log.error('uncaught exception', { err, origin });
  const now = Date.now();
  recent.push(now);
  while (recent.length && now - recent[0] > 60_000) recent.shift();
  // An unknown error may leave the running task (maybe a purchase) in a bad state: stop that task, keep serving.
  try { onCrash?.(`Autopilot hit an internal error and stopped this task: ${err?.message ?? err}. Check the site before retrying.`); } catch { /* ignore */ }
  if (recent.length >= 10 || /ERR_INTERNAL_ASSERTION|heap out of memory/i.test(String(err?.message ?? ''))) {
    exitReason = `too many uncaught errors (last: ${err?.message ?? err})`;
    releaseLock();
    process.exit(1); // the next CLI/MCP call starts a fresh daemon; recovery marks the task interrupted
  }
});
process.on('exit', (code) => {
  releaseLock();
  log.info('daemon exit', { code, reason: exitReason });
});
// Windows console close (SIGHUP) and Ctrl+Break (SIGBREAK) are handled in index.ts with SIGINT/SIGTERM.
export { releaseLock };
