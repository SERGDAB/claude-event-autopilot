// P2 (B1): daemon extension points that need the objects index.ts creates.
//   - task runners: a builder module can run a task itself instead of the operator (hands mode). The TaskManager keeps
//     its one-task-at-a-time queue, approvals, asks, timeout and events; only "who does the work" changes.
//   - routes: builder HTTP endpoints, mounted after the bearer-token check and before the /api 404.
//   - runtime: bus, redactor and the TaskManager, for builder modules imported from server/plugins.ts.
import type express from 'express';
import type { Bus, Operator, Redactor, Task, TaskControl } from './types.js';
import type { TaskManager } from './tasks.js';
import { logError } from './log.js'; // P2 C1: structured log

export interface TaskRunner {
  /** True if this runner runs `task` (checked when the TaskManager starts it). */
  claims(task: Task): boolean;
  /** Runs the task until it ends (finish/fail/cancel), like Operator.runTask. */
  run(ctl: TaskControl): Promise<void>;
  /** Cancel/timeout of the task this runner is running. */
  interrupt(): Promise<void>;
  /** Cockpit chat while this runner's task is the current task. */
  sendUserText?(text: string, files?: string[]): void;
}

export interface Runtime { bus: Bus; redactor: Redactor; tm: TaskManager }

const runners: TaskRunner[] = [];
const active = new Map<string, TaskRunner>(); // P2 F2: task id -> the runner running it (was one `active`)
let runtime: Runtime | null = null;
const routeFns: ((app: express.Express) => void)[] = [];
const runtimeWaiters: ((r: Runtime) => void)[] = [];

export function registerRunner(r: TaskRunner): () => void {
  runners.push(r);
  return () => { const i = runners.indexOf(r); if (i >= 0) runners.splice(i, 1); };
}

/** The operator as the TaskManager and index.ts see it: claimed tasks go to their runner, the rest to the operator. */
export function withTaskRunners(operator: Operator): Operator {
  return {
    async runTask(ctl) {
      const r = runners.find((x) => { try { return x.claims(ctl.task); } catch { return false; } });
      if (!r) return operator.runTask(ctl);
      const id = ctl.task.id;
      active.set(id, r);
      try { await r.run(ctl); } finally { if (active.get(id) === r) active.delete(id); }
    },
    sendUserText(text, files, taskId) {
      // P2 F2: the named task's runner; without a name, the only runner task (as before)
      const r = taskId ? active.get(taskId) : active.size === 1 ? [...active.values()][0] : undefined;
      if (r?.sendUserText) { r.sendUserText(text, files); return; }
      if (taskId && active.has(taskId)) return; // a runner without chat
      operator.sendUserText(text, files, taskId);
    },
    async interrupt(taskId) {
      if (taskId) {
        const r = active.get(taskId);
        if (r) { await r.interrupt(); return; }
        await operator.interrupt(taskId);
        return;
      }
      await Promise.all([...[...active.values()].map((r) => r.interrupt()), operator.interrupt()]);
    },
    setCareful: (on) => operator.setCareful(on),
    close: () => operator.close(),
  };
}

export function setRuntime(r: Runtime) {
  runtime = r;
  for (const w of runtimeWaiters.splice(0)) w(r);
}
/** The runtime, or null before index.ts set it (tests build their own). */
export const getRuntime = () => runtime;
/** Resolves once index.ts has called setRuntime. */
export function onRuntime(fn: (r: Runtime) => void) { if (runtime) fn(runtime); else runtimeWaiters.push(fn); }

export function registerRoutes(fn: (app: express.Express) => void) { routeFns.push(fn); }
/** index.ts: after the bearer check, before the /api 404. */
export function mountRoutes(app: express.Express) {
  for (const fn of routeFns) {
    try { fn(app); } catch (e) { logError('runtime', 'mounting routes failed', e); }
  }
}
