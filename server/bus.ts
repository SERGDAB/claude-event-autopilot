// Event bus: redact -> timestamp -> record to runs/<ts>-<task>.jsonl -> broadcast. Owned by P1 (lead).
// One run file per task. Events naming a task (task_*, ask, report) go to that task's file; everything else
// (text, tools, frames, plan...) goes to the task that is currently running.
import fs from 'node:fs';
import path from 'node:path';
import type { UIEvent, RecordedEvent } from '../contracts/events.js';
import type { Bus, Redactor } from './types.js';
import { paths } from './config.js';
import { logger } from './log.js'; // P2 C1
import { contextTask } from './task-context.js'; // P2 F2

function taskIdOf(e: UIEvent): string | undefined {
  switch (e.t) {
    case 'task_new': case 'task_state': case 'task_result': return e.id;
    case 'ask': case 'report': return e.taskId;
    case 'replay': return e.taskId; // P2
    default: return undefined;
  }
}

const FRAME_SAMPLE_MS = 10_000; // P2 B3
const log = logger('bus'); // P2 C1
let writeFailures = 0; // P2 C1

export function createBus(redactor: Redactor): Bus & { currentRunFile(): string | null } {
  const subs = new Set<(e: RecordedEvent) => void>();
  const files = new Map<string, string>();
  let backlog: RecordedEvent[] = [];
  let running: string | null = null;
  const lastFrameWrite = new Map<string, number>(); // P2 B3: run file -> ts of the last frame written
  const endedFiles = new Set<string>(); // P2 B3: run files of ended tasks (no more frames)
  const active = new Set<string>(); // P2 F2: tasks running or waiting for the user (several at once)
  const open = new Set<string>(); // P2 F2: tasks not ended yet (queued ones too): the cockpit must keep seeing them
  const BACKLOG_MAX = 2000;
  /** P2 F2: trim the backlog but keep what a reconnecting cockpit needs: active tasks' task_new/state, open approvals/asks. */
  function trim() {
    if (backlog.length <= BACKLOG_MAX) return; // then trim to 90% so the scan runs once per ~200 events
    const resolved = new Set<string>();
    for (const b of backlog) if (b.t === 'approval_resolved' || b.t === 'ask_resolved') resolved.add(b.id);
    const lastState = new Map<string, number>();
    backlog.forEach((b, i) => { if (b.t === 'task_state') lastState.set(b.id, i); });
    const sticky = (b: RecordedEvent, i: number) =>
      (b.t === 'task_new' && open.has(b.id)) || (b.t === 'task_state' && open.has(b.id) && lastState.get(b.id) === i) ||
      ((b.t === 'approval' || b.t === 'ask') && !resolved.has(b.id));
    const keep = backlog.map((b, i) => sticky(b, i));
    const room = Math.max(0, Math.floor(BACKLOG_MAX * 0.9) - keep.filter(Boolean).length);
    let tail = 0;
    for (let i = backlog.length - 1; i >= 0; i--) if (!keep[i] && tail < room) { keep[i] = true; tail++; }
    backlog = backlog.filter((_b, i) => keep[i]);
  }

  const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

  return {
    emit(raw: UIEvent) {
      const e = { ...redactor.redactValue(raw), ts: Date.now() } as RecordedEvent;
      // P2 F2: name the task: the event's own id, else the async context (never for frames: see task-context.ts)
      if (!e.task && e.t !== 'frame' && taskIdOf(e) === undefined) { const c = contextTask(); if (c) e.task = c; }
      const wasActive = e.t === 'task_state' && active.has(e.id); // P2 F2: needs_user -> running is not a new start
      if (e.t === 'task_state') { if (e.state === 'running' || e.state === 'needs_user') active.add(e.id); else active.delete(e.id); }
      if (e.t === 'task_new') open.add(e.id);
      if (e.t === 'task_state' && ['done', 'failed', 'cancelled'].includes(e.state)) open.delete(e.id);
      if (e.t === 'task_new') {
        try { fs.mkdirSync(paths.runs, { recursive: true }); } catch { /* P2 C1: reported on the first failed write */ }
        files.set(e.id, path.join(paths.runs, `${stamp()}-${e.id}.jsonl`));
      }
      if (e.t === 'task_state' && e.state === 'running' && running !== e.id) {
        running = e.id;
        // a fresh cockpit catches up on the running task: its task_new + everything since
        // P2 F2: only when it is the one active task (others running keep their history); queued tasks keep their task_new
        if (active.size <= 1 && !wasActive) backlog = backlog.filter((b) => b.t === 'task_new' && (b.id === e.id || open.has(b.id)));
      }
      if (e.t === 'frame') backlog = backlog.filter((b) => b.t !== 'frame' || b.task !== e.task); // frames are big: keep the latest (P2 F2: per task)
      backlog.push(e);
      trim(); // P2 F2 (was: the last 2000)

      // P2 F2: the event's task; unnamed events go to "the running task" only while at most one task is active
      const id = taskIdOf(e) ?? e.task ?? (active.size === 1 ? [...active][0] : active.size === 0 ? running : null);
      const file = id ? files.get(id) : undefined;
      // P2 B3: screencast frames come ~3/s; the run file keeps at most one per FRAME_SAMPLE_MS (live view gets all).
      // Frames after the task ended (hands-mode idle window) never go into its run file.
      if (e.t === 'task_state' && ['done', 'failed', 'cancelled'].includes(e.state) && file) { lastFrameWrite.delete(file); endedFiles.add(file); }
      if (e.t === 'task_state' && e.state === 'running' && file) endedFiles.delete(file);
      const sampledOut = e.t === 'frame' && !!file && (endedFiles.has(file) || e.ts - (lastFrameWrite.get(file) ?? 0) < FRAME_SAMPLE_MS);
      if (e.t === 'frame' && file && !sampledOut) lastFrameWrite.set(file, e.ts);
      // P2 C1: a failed write (disk full) must never throw into the operator/gate: drop it, say so once.
      if (file && !sampledOut) {
        try { fs.appendFileSync(file, JSON.stringify(e) + '\n'); } catch (err) {
          if (writeFailures++ === 0) log.error('could not write the run file (disk full?); events still reach the cockpit', { err, file: path.basename(file) });
        }
      }

      for (const fn of subs) {
        try { fn(e); } catch (err) { log.error('subscriber failed', { err }); } // P2 C1
      }
    },
    subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
    backlog: () => backlog.slice(),
    currentRunFile: () => (running ? files.get(running) ?? null : null),
  };
}
