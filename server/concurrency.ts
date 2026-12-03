// P2 F2: how many tasks may run at once, and which may run together.
//
// Slots: settings.json `tasks.parallel` (env AUTOPILOT_TASKS_PARALLEL), default 1 = one task at a time as before. More
// than one slot only with isolated browser sessions on (each parallel task gets its own context), the Playwright
// browser (not the Claude in Chrome extension) and no real-Chrome attachment; capped by `sessions.max` and 4.
//
// Lanes:
//   exclusive  may pay or change state outside its own site scope (not a dry task, provision, hands, verify-replay,
//              chat). Needs every slot: starts only when nothing runs; nothing starts while it runs. This is the
//              global money lock: only an exclusive task can ever reach a purchase (shared tasks are refused
//              request_purchase and payment hand-offs in code: server/purchase.ts, server/internal-tools.ts).
//   shared     dry runs, find, dry scenario tests, read-only suite/verify flows. Run next to each other. A shared task
//              with a site scope (allowSites: it may sign up / publish there) holds the site lock `site:<host>`;
//              re-entrant for tasks of the same `group` (one suite run), so two runs on one site never overlap.
import type { Task } from './types.js';
import { isDryTask } from './autonomy.js';
import { readSettings, BROWSER } from './config.js';

export type Lane = 'exclusive' | 'shared';
export interface Admission { lane: Lane; locks: string[]; why: string; /** set for running tasks: own isolated context */ isolated?: boolean }

/** Task fields F2 adds (persisted with the task). */
export interface ParallelFields {
  /** Tasks of one group (a suite run, a find fan-out) share their site locks. */
  group?: string;
  /** Set at admission. */
  lane?: Lane;
  /** Set at admission when the task runs in its own isolated browser context. */
  isolated?: boolean;
}

const EXCLUSIVE_INTENTS = new Set(['hands', 'verify-replay']);

export function admission(t: Task & ParallelFields): Admission {
  const ex = (why: string): Admission => ({ lane: 'exclusive', locks: [], why });
  if (t.provision) return ex('provisioning writes secrets into a project');
  if (t.intent && EXCLUSIVE_INTENTS.has(t.intent)) return ex(`${t.intent} uses the shared browser profile`);
  if (!isDryTask(t)) return ex('not a dry run: it may pay or change things');
  const locks = [...new Set((t.allowSites ?? []).map((s) => `site:${s.toLowerCase()}`))];
  return { lane: 'shared', locks, why: locks.length ? `dry run, may change state on ${locks.map((l) => l.slice(5)).join(', ')}` : 'dry run, read-only' };
}

export function configuredParallel(): number {
  const raw = process.env.AUTOPILOT_TASKS_PARALLEL ?? readSettings().tasks?.parallel;
  const n = Number(raw ?? 1);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, 4) : 1;
}

/** Slots in force now. `env` is injectable for tests. */
export function effectiveSlots(env: { parallel?: number; isolate?: boolean; sessionsMax?: number; browser?: string; realChrome?: boolean } = {}): number {
  const parallel = env.parallel ?? configuredParallel();
  if (parallel <= 1) return 1;
  if ((env.browser ?? BROWSER) !== 'playwright') return 1;
  if (env.realChrome) return 1;
  if (!env.isolate) return 1;
  return Math.max(1, Math.min(parallel, env.sessionsMax ?? 4, 4));
}

/** Lock table: `site:<host>` locks held by running tasks, re-entrant within a group. */
export function createLocks() {
  const held = new Map<string, { group: string; holders: Set<string> }>();
  const groupOf = (t: Task & ParallelFields) => t.group ?? `task:${t.id}`;
  return {
    /** The first lock `t` cannot take now, or null. */
    blocked(t: Task & ParallelFields, locks: string[]): string | null {
      const g = groupOf(t);
      for (const l of locks) { const h = held.get(l); if (h && h.holders.size && h.group !== g) return l; }
      return null;
    },
    take(t: Task & ParallelFields, locks: string[]) {
      const g = groupOf(t);
      for (const l of locks) {
        const h = held.get(l) ?? { group: g, holders: new Set<string>() };
        if (!h.holders.size) h.group = g;
        h.holders.add(t.id);
        held.set(l, h);
      }
    },
    release(taskId: string) {
      for (const [l, h] of held) { h.holders.delete(taskId); if (!h.holders.size) held.delete(l); }
    },
    snapshot: () => Object.fromEntries([...held].map(([l, h]) => [l, { group: h.group, holders: [...h.holders] }])),
  };
}
export type Locks = ReturnType<typeof createLocks>;

/**
 * Pick the queued tasks to start now, in FIFO order. `running` = admissions of running tasks. Rules: an exclusive
 * task starts only when nothing runs and blocks everything after it; a shared task starts when a slot is free and its
 * site locks are free; a shared task blocked only by a lock may be passed by later shared tasks.
 */
export function pickStarts<T extends Task & ParallelFields>(queue: T[], running: Admission[], slots: number, locks: Locks, admit: (t: T) => Admission = admission): T[] {
  const out: T[] = [];
  let busy = running.length;
  // a running task on the shared profile (exclusive, or a dry task admitted while there was one slot) runs alone
  let exclusiveRunning = running.some((a) => a.lane === 'exclusive' || a.isolated === false);
  const taken: { t: T; locks: string[] }[] = [];
  const blockedByPicked = (t: T, ls: string[]) => taken.some((x) => (x.t.group ?? `task:${x.t.id}`) !== (t.group ?? `task:${t.id}`) && x.locks.some((l) => ls.includes(l)));
  for (const t of queue) {
    if (exclusiveRunning || busy >= slots) break;
    const a = admit(t);
    if (a.lane === 'exclusive') {
      if (busy === 0) { out.push(t); exclusiveRunning = true; busy = slots; }
      break; // nothing passes a waiting exclusive task
    }
    if (locks.blocked(t, a.locks) || blockedByPicked(t, a.locks)) continue; // may be passed
    out.push(t);
    taken.push({ t, locks: a.locks });
    busy++;
  }
  return out;
}
