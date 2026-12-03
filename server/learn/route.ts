// P2 I3: model routing (WAVE3 idea 5). The strong ("judge") model does everything that needs
// judgement; a cheap ("routine") model only runs tasks whose whole job is to replay a known flow through flow_run:
//   - a cached suite re-run (the suite hook named the flow and set params.stepCache) on a local test host, or
//   - strict replay (heal: false) of an approved flow on a local test host.
// A failed (non-strict) replay escalates the session to the judge model before anyone heals or works by hand.
// Config: AUTOPILOT_MODEL_ROUTINE / settings.json models.routine ("off" = no routing; default "haiku", but off when
// AUTOPILOT_MODEL pins a model and no routine model is set), AUTOPILOT_MODEL_JUDGE / models.judge (default
// AUTOPILOT_MODEL, else the SDK default).
import type { Task } from '../types.js';
import { MODEL, domainOf, readSettings } from '../config.js';
import { isLocalTestHost } from './fixture-store.js';
import { flowForTask, strictTask } from './tools.js';

export type ModelRole = 'routine' | 'judge';
export type Route = { model?: string; role: ModelRole; why: string };

const clean = (s: unknown): string | undefined => (typeof s === 'string' && /^[A-Za-z0-9._:\-[\]/@]{1,80}$/.test(s.trim()) ? s.trim() : undefined);

export function judgeModel(): string | undefined {
  return clean(process.env.AUTOPILOT_MODEL_JUDGE) ?? clean(readSettings().models?.judge) ?? MODEL;
}
export function routineModel(): string | undefined {
  const set = clean(process.env.AUTOPILOT_MODEL_ROUTINE) ?? clean(readSettings().models?.routine);
  if (set) return set.toLowerCase() === 'off' ? undefined : set;
  return process.env.AUTOPILOT_MODEL ? undefined : 'haiku'; // a pinned model is respected unless routing is set
}

const localTask = (t: Task) => {
  const hosts = [domainOf(t.site?.includes('://') ? t.site : t.site ? `http://${t.site}` : undefined), ...t.domains].filter(Boolean) as string[];
  return hosts.length > 0 && hosts.every((h) => isLocalTestHost(h));
};

/** Which model a task's session starts on. Pure apart from reading settings and the flow store. */
export function routeModel(task: Task): Route {
  const judge = judgeModel();
  const routine = routineModel();
  const toJudge = (why: string): Route => ({ ...(judge ? { model: judge } : {}), role: 'judge', why });
  if (!routine) return toJudge('routing off');
  if (task.intent === 'hands' || task.source === 'mcp') return toJudge('hands mode: the caller is the brain');
  // the flow the task would really replay (origin checks, approved-only when strict), not just any flow with that id
  const named = flowForTask(task, undefined, strictTask(task));
  const cached = (task.params as { stepCache?: unknown } | undefined)?.stepCache === true;
  if (cached && named && task.flowId === named.id && localTask(task)) return { model: routine, role: 'routine', why: `cached re-run of ${named.id}` };
  if (strictTask(task) && named && localTask(task)) return { model: routine, role: 'routine', why: 'strict replay (no healing)' };
  // P2 J1 (WAVE3 #5): a slice of a ledger walk the caller asked to run cheap (--routine), on a local test host only: the
  // statements and probes are fixed in code, the statement split stays on the judge model
  if (task.diet === 'lean' && (task.params as { leanRoutine?: unknown } | undefined)?.leanRoutine === true && localTask(task)) return { model: routine, role: 'routine', why: 'ledger slice (--routine)' };
  return toJudge('needs judgement');
}

// ---- escalation: the operator registers how to switch a running task's session to the judge model
const escalators = new Map<string, (why: string) => Promise<void>>();
export function onEscalate(taskId: string, fn: (why: string) => Promise<void>) { escalators.set(taskId, fn); while (escalators.size > 20) escalators.delete(escalators.keys().next().value!); }
export function dropEscalate(taskId: string) { escalators.delete(taskId); }
/** Switch the task's session to the judge model (once; a no-op for a task that started on it). */
export async function escalate(taskId: string, why: string): Promise<void> {
  const fn = escalators.get(taskId);
  if (!fn) return;
  escalators.delete(taskId);
  try { await fn(why); } catch { /* the session may be gone */ }
}
