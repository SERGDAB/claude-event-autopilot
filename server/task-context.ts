// P2 F2: which task an async call chain belongs to (AsyncLocalStorage). The task manager runs every task inside
// `runInTask(id, ...)`; the bus uses it only as a fallback to stamp `task` on events an emitter did not stamp itself
// (operator instances, the task manager, evidence and purchase stamp explicitly). Never used for frames: a shared
// resource created inside a task (a browser, a CDP session) would carry that task's id forever.
import { AsyncLocalStorage } from 'node:async_hooks';

const als = new AsyncLocalStorage<string>();

export const runInTask = <T>(taskId: string, fn: () => T): T => als.run(taskId, fn);
/** The task of the current async chain, if any. */
export const contextTask = (): string | undefined => als.getStore();
/** Run `fn` outside any task context (shared resources: browser host, session pool, pooled operator instances). */
export const outsideTasks = <T>(fn: () => T): T => als.exit(fn);
