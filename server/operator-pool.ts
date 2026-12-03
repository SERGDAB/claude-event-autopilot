// P2 F2: one operator (Agent SDK session, BrowserGuard, gate, frame stream) per running task.
//
// The TaskManager may run several tasks at once (server/concurrency.ts). Each gets its own `createOperator` instance:
// own SDK session (fresh per task, as before), own guard (wallet hidden mode, purchase scopes), own gate whose ctl is
// that task, own frame stream. Instances are reused when free (at most `max()` exist). The task -> instance binding is
// made synchronously at the start of runTask, so a cancel during the start window reaches the right instance.
// Routing: interrupt(taskId) and sendUserText(..., taskId) go to that task's instance.
import type { Operator, TaskControl } from './types.js';
import type { OperatorInstance } from './operator.js';
import { outsideTasks } from './task-context.js';

export interface OperatorPool extends Operator {
  /** Instances created so far (tests). */
  size(): number;
  /** Task id -> instance index (tests, the cockpit). */
  bindings(): Record<string, number>;
  /** OR of every instance's wallet hidden mode (the shared screencast's frame gate). */
  suppressFrame(): boolean;
  /** The running task that uses the shared browser profile (not isolated), for screencast frames. */
  profileTask(): string | undefined;
}

export function createOperatorPool(o: { make: (index: number) => OperatorInstance; max: () => number }): OperatorPool {
  const instances: OperatorInstance[] = [];
  const busy = new Map<OperatorInstance, string>(); // instance -> task id (set before the first await)
  const byTask = new Map<string, OperatorInstance>();
  let careful: boolean | null = null;

  const pick = (): OperatorInstance => {
    const free = instances.filter((i) => !busy.has(i));
    const ready = free.find((i) => !i.retiring());
    if (ready) return ready;
    if (instances.length < Math.max(1, o.max())) {
      // created outside the task's async context: the instance (and what it starts) is shared, not this task's
      const inst = outsideTasks(() => o.make(instances.length));
      if (careful !== null) inst.setCareful(careful);
      instances.push(inst);
      return inst;
    }
    if (free.length) return free[0]; // still winding down: its runTask waits for that first
    throw new Error('no free operator (more running tasks than slots)');
  };

  return {
    async runTask(ctl: TaskControl) {
      const inst = pick();
      busy.set(inst, ctl.task.id);
      byTask.set(ctl.task.id, inst);
      try {
        // A task on the shared profile waits until earlier profile sessions have wound down (their wrap-up turn may
        // still drive the profile); a requeued task waits for its first attempt's end hooks (they key by task id).
        const isolated = !!(ctl.task as { isolated?: boolean }).isolated;
        const waits = instances.filter((i) => i !== inst && i.retiring()).filter((i) => {
          const lt = i.lastTask?.();
          return !!lt && (lt.id === ctl.task.id || (!isolated && !lt.isolated));
        }).map((i) => i.windDown?.());
        if (waits.length) await Promise.all(waits);
        await inst.runTask(ctl);
      } finally {
        if (busy.get(inst) === ctl.task.id) busy.delete(inst);
        if (byTask.get(ctl.task.id) === inst) byTask.delete(ctl.task.id);
      }
    },
    sendUserText(text, files, taskId) {
      const target = taskId ? byTask.get(taskId) : byTask.size === 1 ? [...byTask.values()][0] : undefined;
      if (target) { target.sendUserText(text, files); return; }
      if (taskId || byTask.size > 1) return; // that task ended, or several run and none was named: the caller decides
      // no task (plain chat): a free instance (created if needed)
      const inst = instances.find((i) => !busy.has(i)) ?? pick();
      inst.sendUserText(text, files);
    },
    async interrupt(taskId) {
      if (taskId) { await byTask.get(taskId)?.interrupt(taskId); return; }
      await Promise.all([...byTask.entries()].map(([id, i]) => i.interrupt(id)));
    },
    setCareful(on) { careful = on; for (const i of instances) i.setCareful(on); },
    async close() { await Promise.all(instances.map((i) => i.close())); },
    size: () => instances.length,
    bindings: () => Object.fromEntries([...byTask].map(([id, i]) => [id, instances.indexOf(i)])),
    suppressFrame: () => instances.some((i) => { try { return i.suppressFrame(); } catch { return true; } }),
    profileTask: () => [...byTask.entries()].find(([, i]) => !i.isolated() && i.taskId())?.[0],
  };
}
