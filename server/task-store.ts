// P2 C1: the durable task table. Append-only AUTOPILOT_HOME/tasks.jsonl (one redacted snapshot per change, last one
// wins), compacted atomically (tmp + fsync + rename). Lets the daemon answer `wait` for old ids after a restart, mark
// tasks that were running as interrupted, and resume tasks that were only queued (see restorePlan).
// Never throws: a write that fails (disk full) is dropped and counted.
import fs from 'node:fs';
import path from 'node:path';
import type { Redactor, Task } from './types.js';
import { logger } from './log.js';

const log = logger('task-store');
const TERMINAL = new Set(['done', 'failed', 'cancelled']);

/** What is persisted per task (never questions, approvals, PINs or anything only the live task has). */
export type StoredTask = Omit<Task, 'question'> & {
  note?: string;
  /** The daemon stopped while this task was running or before a queued one could start. */
  interrupted?: boolean;
  /** Not a dry run and it had started: it may have changed something on a site (sent a form, placed an order). */
  mayHaveSideEffects?: boolean;
  /** P2 C1: a purchase approval was requested during this task. */
  purchaseRequested?: boolean;
  /** P2 C1: the stored copy differs from the live task (secrets masked, long text cut): never re-run from it. */
  altered?: boolean;
};

const MAX_FIELD = 64 * 1024;
/** Cut very long strings (the redactor skips strings over 200 KB, so they must never reach it uncut). */
function capStrings<T>(v: T): T {
  if (typeof v === 'string') return (v.length > MAX_FIELD ? v.slice(0, MAX_FIELD) + '…(cut)' : v) as T;
  if (Array.isArray(v)) return v.map(capStrings) as T;
  if (v && typeof v === 'object') { const o: Record<string, unknown> = {}; for (const [k, x] of Object.entries(v)) o[k] = capStrings(x); return o as T; }
  return v;
}

export interface TaskStore {
  load(): StoredTask[];
  put(t: Task | StoredTask): void;
  compact(): void;
  /** Writes that failed (disk full...). */
  failures(): number;
  file: string;
}

export function createTaskStore(file: string, o: { redactor?: Redactor; keepTerminal?: number } = {}): TaskStore {
  const keep = o.keepTerminal ?? 1000;
  let appends = 0;
  let failed = 0;
  const latest = new Map<string, StoredTask>();

  const snapshot = (t: Task | StoredTask): StoredTask => {
    const { question: _q, ...rest } = t as Task;
    void _q;
    const raw = JSON.parse(JSON.stringify(rest)) as StoredTask; // drops functions/undefined
    delete raw.altered;
    const s = capStrings(o.redactor ? o.redactor.redactValue(raw) : raw);
    if ((t as StoredTask).altered || JSON.stringify(s) !== JSON.stringify(raw)) s.altered = true;
    return s;
  };

  const readAll = (): Map<string, StoredTask> => {
    const m = new Map<string, StoredTask>();
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { return m; }
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      try {
        const j = JSON.parse(line);
        if (j && typeof j.id === 'string' && typeof j.state === 'string') m.set(j.id, j);
      } catch { /* torn last line after a crash: ignore */ }
    }
    return m;
  };

  function compactNow() {
    const all = [...latest.values()];
    const live = all.filter((t) => !TERMINAL.has(t.state));
    const done = all.filter((t) => TERMINAL.has(t.state)).sort((a, b) => (a.endedAt ?? a.createdAt) - (b.endedAt ?? b.createdAt)).slice(-keep);
    const rows = [...done, ...live].sort((a, b) => a.createdAt - b.createdAt);
    latest.clear();
    for (const r of rows) latest.set(r.id, r);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const fd = fs.openSync(tmp, 'w', 0o600);
      try {
        fs.writeSync(fd, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
      appends = 0;
    } catch (e) {
      failed++;
      log.warn('compaction failed; keeping the append log', { err: e });
      try { fs.rmSync(tmp, { force: true }); } catch { /* none */ }
    }
  }

  return {
    file,
    load() {
      // A crash can leave a torn last line: end it so the next append starts on its own line.
      try { const st = fs.statSync(file); if (st.size) { const fd = fs.openSync(file, 'r'); const b = Buffer.alloc(1); fs.readSync(fd, b, 0, 1, st.size - 1); fs.closeSync(fd); if (b[0] !== 10) fs.appendFileSync(file, '\n'); } } catch { /* none */ }
      latest.clear();
      for (const [k, v] of readAll()) latest.set(k, v);
      return [...latest.values()];
    },
    put(t) {
      const s = snapshot(t);
      latest.set(s.id, s);
      try {
        fs.appendFileSync(file, JSON.stringify(s) + '\n', { mode: 0o600 });
        if (++appends >= 500) compactNow();
      } catch (e) {
        failed++;
        if (failed === 1 || failed % 100 === 0) log.error('could not save the task table', { err: e, failures: failed });
      }
    },
    compact: compactNow,
    failures: () => failed,
  };
}

export type RestoreDecision = { task: StoredTask; action: 'keep' | 'interrupt' | 'resume'; summary?: string };

/** Queued tasks older than this are not run after a restart (the caller has likely retried or moved on). */
export const RESUME_MAX_AGE_MS = 10 * 60 * 1000;
/** P2 E2: a usage-limit wait is kept across a restart while the reset is less than this far away (or this recent). */
const WAITING_LIMIT_MAX_MS = 12 * 3600_000;

const INTERRUPTED_RUNNING = 'Interrupted: the Autopilot daemon stopped while this task was running (restart, crash or `autopilot stop`).';
const SIDE_EFFECTS = ' It may already have changed something on the site (a submitted form or an order). Check the site, your orders and your email before running it again.';
const PURCHASE = ' A purchase was requested during this task: a payment may have been submitted. Check your orders and bank before retrying. Do not retry automatically.';
const SAFE_RERUN = ' It was a dry run, so nothing was submitted; it is safe to run it again.';

/**
 * What to do with each stored task when the daemon starts:
 *  - terminal: keep (read-only; `wait` answers with it);
 *  - running / needs_user: interrupt (failed + interrupted, with a note about possible side effects);
 *  - queued: resume only if young, not hands mode (its MCP session died with the daemon) and not provisioning; else
 *    interrupt with "never started". `stoppedOnPurpose`: `autopilot stop` was used, so nothing resumes.
 */
export function restorePlan(rows: StoredTask[], now = Date.now(), o: { stoppedOnPurpose?: boolean } = {}): RestoreDecision[] {
  return rows.map((t): RestoreDecision => {
    if (TERMINAL.has(t.state)) return { task: t, action: 'keep' };
    if (t.state === 'queued') {
      // Only dry runs (they submit nothing) resume by themselves; anything that may act on a site waits for the user,
      // who may already have retried it. Never from an altered (masked/cut) copy.
      const resumable = !o.stoppedOnPurpose && t.dryRun === true && !t.altered && t.intent !== 'hands' && !t.provision && now - t.createdAt < RESUME_MAX_AGE_MS;
      if (resumable) return { task: t, action: 'resume' };
      // P2 E2: a task waiting for a usage limit (already judged safe to re-run) keeps waiting across a restart
      const w = (t as StoredTask & { waitingLimit?: { resetAt: number } }).waitingLimit;
      if (w && !o.stoppedOnPurpose && !t.altered && !t.purchaseRequested && t.intent !== 'hands' && !t.provision && Math.abs(w.resetAt - now) < WAITING_LIMIT_MAX_MS)
        return { task: t, action: 'resume' };
      return { task: t, action: 'interrupt', summary: `Interrupted: the Autopilot daemon stopped before this task started${o.stoppedOnPurpose ? ' (`autopilot stop`)' : ''}. Nothing was done; start it again if you still want it.` };
    }
    const summary = INTERRUPTED_RUNNING + (t.purchaseRequested ? PURCHASE : t.dryRun ? SAFE_RERUN : SIDE_EFFECTS);
    return { task: t, action: 'interrupt', summary };
  });
}

/** Summary for a task that was running when the daemon was stopped on purpose. */
export function stopNote(reason: string, t: { dryRun?: boolean; purchaseRequested?: boolean }): string {
  return `${reason} while this task was running, so it was cancelled.` + (t.purchaseRequested ? PURCHASE : t.dryRun ? SAFE_RERUN : SIDE_EFFECTS);
}
