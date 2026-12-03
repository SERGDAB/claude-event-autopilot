// P2 (Phase 0): builder extension points. A builder module calls registerHooks({...}) at import time and is imported
// once from server/plugins.ts. The operator calls these at tool use, tool result, result/usage, task start/end and when
// building the task prompt; internal-tools.ts adds internalTools(). A throwing hook is logged and never breaks a task.
import type { TaskHooks } from './types.js';
import { logError } from './log.js'; // P2 C1: structured log

const registry: TaskHooks[] = [];

/** Register a set of hooks. Returns an unregister function (tests). */
export function registerHooks(h: TaskHooks): () => void {
  registry.push(h);
  return () => { const i = registry.indexOf(h); if (i >= 0) registry.splice(i, 1); };
}

/** All registered hooks, in registration order. */
export function hooks(): readonly TaskHooks[] {
  return registry;
}

type Fn = (...a: any[]) => unknown;
/** Call `name` on every registered hook that has it; errors are caught and logged. */
export function callHooks<K extends keyof TaskHooks>(name: K, ...args: Parameters<Extract<NonNullable<TaskHooks[K]>, Fn>>): void {
  for (const h of registry) {
    const f = h[name] as Fn | undefined;
    if (!f) continue;
    try { f.apply(h, args); } catch (e) { logError('hooks', `${String(name)} failed`, e); }
  }
}

/** P2 E3: the first finishVeto reason of any hook (strict replay), or null. A throwing hook does not veto. */
export function finishVeto(taskId: string): string | null {
  for (const h of registry) {
    if (!h.finishVeto) continue;
    try { const r = h.finishVeto(taskId); if (r) return r; } catch (e) { logError('hooks', 'finishVeto failed', e); }
  }
  return null;
}

/** Collect array results of `name` (promptLines, internalTools); errors are caught and logged. */
export function collectHooks<T>(name: 'promptLines' | 'internalTools', arg: unknown): T[] {
  const out: T[] = [];
  for (const h of registry) {
    const f = h[name] as ((a: any) => T[]) | undefined;
    if (!f) continue;
    try { out.push(...(f.call(h, arg) ?? [])); } catch (e) { logError('hooks', `${name} failed`, e); }
  }
  return out;
}
