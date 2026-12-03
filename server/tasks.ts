// TaskManager: FIFO queue, N running slots (P2 F2: default 1 = one task at a time; server/concurrency.ts), and the
// TaskControl given to the operator and gate.
import { randomUUID } from 'node:crypto';
import type { SetupAsk, TaskState } from '../contracts/events.js';
import type {
  ApprovalDecision, ApprovalRequest, ApprovalResult, Bus, Operator, Question, Task, TaskControl, TaskSpec, TaskView,
} from './types.js';
import { logger } from './log.js'; // P2 C1
import { restorePlan, stopNote, type StoredTask, type TaskStore } from './task-store.js'; // P2 C1
import { admission, createLocks, pickStarts, type Admission, type ParallelFields } from './concurrency.js'; // P2 F2
import { outsideTasks, runInTask } from './task-context.js'; // P2 F2
import { testOrdersAskRefusal } from './test-orders.js'; // P2 H1
import { autoRetryVerdict, defaultSiteScope, effectiveTimeoutMs, fmtWhen, isDryTask, MAX_LIMIT_WAIT_MS, type AutonomyFields } from './autonomy.js'; // P2 E2
import { readSettings } from './config.js'; // P2 M6
import { hasPin, NO_PIN_NO_ASK_REASON } from './approval-pin.js'; // P2 M6

const log = logger('tasks'); // P2 C1

const TERMINAL: TaskState[] = ['done', 'failed', 'cancelled'];
const SCOPE_TTL_MS = 10 * 60 * 1000;
const APPROVE_RE = /^(y|yes|approve|approved|ok|ja)$/i;
const DENY_RE = /^(n|no|deny|denied|nei)$/i;
/** P2: default active-time budget per task (TaskSpec.timeoutMs overrides; needs_user time does not count). */
export const DEFAULT_TASK_TIMEOUT_MS = 15 * 60 * 1000;
/**
 * P2 M6 (WAVE-M S3): a purchase approval nobody answers is denied after this long (settings.json
 * `purchaseApprovalMinutes`, 1-60, default 15). While a purchase is open the first PIN may be set over HTTP (the
 * cockpit's first-purchase form), so it must never stay open without end (M2 made it unlimited in clients that cannot ask).
 */
export function purchaseApprovalMs(): number {
  const t = Number(process.env.AUTOPILOT_PURCHASE_APPROVAL_MS); // test runner only (AUTOPILOT_TEST=1)
  if (process.env.AUTOPILOT_TEST === '1' && Number.isFinite(t) && t > 0) return Math.min(t, 60 * 60_000);
  const m = Number(readSettings().purchaseApprovalMinutes);
  return (Number.isFinite(m) && m > 0 ? Math.min(60, Math.max(1, m)) : 15) * 60_000;
}

type Pending =
  | { kind: 'ask'; id: string; taskId: string; setup?: boolean; resolve: (text: string) => void }
  | { kind: 'approval'; id: string; taskId: string; scope?: string[]; purchase?: boolean; userOnly?: boolean /* P2 G1 (S3) */; noAsk?: boolean /* P2 M6 */; firstPin?: boolean /* P2 M6 */; resolve: (r: ApprovalResult) => void };

export interface TaskManager {
  create(spec: TaskSpec): Task;
  get(id: string): Task | undefined;
  list(): Task[];
  view(id: string): TaskView | undefined;
  /** Long-poll: resolves on a state or question change, or after `seconds`. Immediate if already settled. */
  wait(id: string, seconds: number): Promise<TaskView | undefined>;
  /** pinOk: the caller verified the user's approval PIN. Purchase approvals need it (server/approval-pin.ts). */
  answer(id: string, text: string, pinOk?: boolean): boolean | 'cockpit_only' | 'pin_required' | 'user_required'; // P2 G1: + user_required
  /** P2 G1 (S3): the task's pending approval is a risky (med/high) non-purchase step: only the user approves it. */
  pendingUserOnly?(taskId: string): boolean;
  /** P2: is this approval id a pending purchase approval? */
  isPurchaseApproval(approvalId: string): boolean;
  /** P2 K1: the task a pending approval belongs to (the PIN opens the wallet for that task only). */
  approvalTask?(approvalId: string): string | undefined;
  /** P2: the pending approval of a task, if any. */
  pendingPurchase(taskId: string): boolean;
  /** P2 M6: `reason` = why Autopilot itself decided (told to the task), never a user's text. */
  resolveApproval(approvalId: string, decision: ApprovalDecision, finalText?: string, reason?: string): boolean;
  /**
   * P2 M6 (WAVE-M S3): the MCP client that raised this purchase cannot show the user the approval page (no elicitation,
   * or it answered instantly). Such a purchase never opens the first-PIN-over-HTTP window. False if no such purchase.
   */
  markPurchaseNoAsk?(approvalId: string): boolean;
  /** P2 M6: the task's pending purchase was marked by markPurchaseNoAsk. */
  pendingPurchaseNoAsk?(taskId: string): boolean;
  /**
   * P2 M6 (review): the MCP client that started this task cannot ask the user (known before any purchase): every
   * purchase of the task is no-ask from the start, and denied at once while no PIN is set.
   */
  markTaskNoAsk?(taskId: string): boolean;
  /** P2 M6 (review): a first PIN was just set over HTTP: remember it on every purchase pending now. */
  noteFirstPinSet?(): void;
  /** P2 M6 (review): the first PIN was set over HTTP while this approval was pending. */
  firstPinSetDuring?(approvalId: string): boolean;
  resolveAsk(askId: string, text: string): boolean;
  /** [checkout] True if `askId` is a pending ask of kind "setup" (resolved by POST /api/wallet/setup or the cockpit). */
  isPendingSetup(askId: string): boolean;
  cancel(id: string): Promise<boolean>;
  /** The newest running task's control (one-slot callers). P2 F2: see running()/control(). */
  current(): TaskControl | null;
  /** P2 F2: every running task's control, oldest first. */
  running(): TaskControl[];
  /** P2 F2: the control of a running task. */
  control(id: string): TaskControl | null;
  /** P2 F2: slots in force and the site locks held (for /api/tasks/parallel and the cockpit). */
  parallelStats(): { slots: number; running: { id: string; lane: string; isolated: boolean }[]; locks: Record<string, unknown> };
  /** P2 C1: load the durable task table after a restart (interrupt what ran, resume young queued tasks). */
  restore(o?: { stoppedOnPurpose?: boolean }): { kept: number; interrupted: number; resumed: number };
  /** P2 C1: daemon shutdown: cancel the running task and every queued one, with `reason` as the note. */
  stopAll(reason: string): Promise<void>;
  /** P2 C1: an internal error hit the daemon: fail and stop the running task (like a timeout). */
  abortCurrent(reason: string): Promise<void>;
}

const short = () => randomUUID().replace(/-/g, '').slice(0, 10);

export function createTaskManager({ bus, operator, setupAsk, store, holdTickMs = 30_000, slots = () => 1 }: {
  bus: Bus; operator: Operator;
  /** P2 F2: running slots in force now (server/concurrency.ts effectiveSlots); default 1 = one task at a time. */
  slots?: () => number;
  /** P2 E2: how often a usage-limit hold re-checks the clock (survives laptop sleep better than one long timer). */
  holdTickMs?: number;
  /** P2 C1: durable task table (server/task-store.ts). */
  store?: TaskStore;
  /** [checkout] What the one-time setup form needs (ask kind "setup"). */
  setupAsk?: () => Promise<SetupAsk>;
}): TaskManager {
  const tasks = new Map<string, Task>();
  const queue: string[] = [];
  const pending = new Map<string, Pending>(); // by ask/approval id
  const noAskTasks = new Set<string>(); // P2 M6: tasks whose MCP client cannot ask the user
  const waiters = new Map<string, Set<() => void>>();
  // P2 F2: every running task (was one `running`), its admission, and the site locks
  type Ctl = TaskControl & { abort: AbortController; budget: Budget };
  const running = new Map<string, Ctl>();
  const admitted = new Map<string, Admission>();
  const locks = createLocks();
  const newest = (): Ctl | null => [...running.values()].at(-1) ?? null;
  // task id on events emitted for a task (P2 F2): the cockpit and the run files route by it
  const emitFor = (taskId: string, e: Parameters<Bus['emit']>[0]) => bus.emit({ ...e, task: taskId } as Parameters<Bus['emit']>[0]);
  /** P2 F2: the global status: idle only when nothing runs; needs_you while any task waits for the user. */
  const globalStatus = () => {
    if (!running.size) return 'idle' as const;
    return [...running.values()].some((c) => c.task.state === 'needs_user') ? 'needs_you' as const : 'working' as const;
  };
  // P2 E2: usage-limit hold. The limit is per account, so operator tasks wait until it resets (hands tasks do not: their
  // brain is the user's own Claude session).
  let holdUntil = 0;
  let limitUntil = 0; // P2 E2: the part of the hold that is a usage limit (a transient retry holds only briefly)
  let holdTimer: NodeJS.Timeout | null = null;
  const holding = () => holdUntil > Date.now();
  const armHold = () => {
    if (holdTimer) return;
    holdTimer = outsideTasks(() => setInterval(() => { // P2 F2: not in the async context of the task that hit the limit
      if (holding()) return;
      if (holdTimer) clearInterval(holdTimer);
      holdTimer = null;
      log.info('usage-limit hold over; resuming the queue');
      if (queue.length) bus.emit({ t: 'toast', level: 'info', text: 'The usage limit has reset: Autopilot resumes the waiting task(s).' });
      void pump();
    }, holdTickMs));
    holdTimer.unref?.();
  };

  const notify = (id: string) => {
    const set = waiters.get(id);
    if (!set) return;
    waiters.delete(id);
    for (const fn of set) fn();
  };

  const view = (id: string): TaskView | undefined => {
    const t = tasks.get(id);
    if (!t) return undefined;
    const v: TaskView = { id: t.id, state: t.state };
    if (t.summary !== undefined) v.summary = t.summary;
    if (t.data !== undefined) v.data = t.data;
    if (t.question) v.question = t.question;
    const x = t as Task & Partial<StoredTask>; // P2 C1
    if (x.interrupted) v.interrupted = true;
    if (x.mayHaveSideEffects) v.mayHaveSideEffects = true;
    if (x.purchaseRequested) v.purchaseRequested = true;
    // P2 E2: waiting for a usage limit (its own, or queued behind the hold), or failed at one
    const y = t as Task & AutonomyFields;
    if (y.waitingLimit) v.waitingLimit = { resetAt: new Date(y.waitingLimit.resetAt).toISOString(), reason: y.waitingLimit.reason };
    else if (t.state === 'queued' && limitUntil > Date.now() && t.intent !== 'hands') v.waitingLimit = { resetAt: new Date(limitUntil).toISOString(), reason: 'queued behind a usage limit' };
    if (y.limitHit && t.state === 'failed') v.limitHit = { resetAt: new Date(y.limitHit.resetAt).toISOString() };
    return v;
  };

  const setState = (t: Task, state: TaskState, note?: string) => {
    if (TERMINAL.includes(t.state)) return; // terminal is final
    t.state = state;
    if (TERMINAL.includes(state)) t.endedAt = Date.now();
    if (note) (t as Task & { note?: string }).note = note; // P2 C1
    store?.put(t); // P2 C1
    bus.emit(note ? { t: 'task_state', id: t.id, state, note } : { t: 'task_state', id: t.id, state });
    notify(t.id);
  };

  const pendingFor = (taskId: string) => [...pending.values()].find((p) => p.taskId === taskId);

  function makeControl(t: Task): TaskControl & { abort: AbortController; budget: Budget } {
    const abort = new AbortController();
    const grants: { scope: string; until: number }[] = [];
    for (const s of t.allowSites ?? []) grants.push({ scope: `site:${s}`, until: Number.POSITIVE_INFINITY }); // P2: goal-scoped permission
    const live = () => !TERMINAL.includes(t.state);
    // P2 E2: the first state change is remembered (persisted) and blocks automatic re-runs
    const noteAction = (why: string) => {
      const y = t as Task & AutonomyFields;
      if (y.stateChanged || !live()) return;
      y.stateChanged = String(why).slice(0, 160);
      store?.put(t);
    };
    const budget = makeBudget(t.timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS, () => void timeOut(t.id)); // P2

    const enterNeedsUser = (q: Question) => {
      budget.pause(); // P2: waiting for the user does not count
      t.question = q;
      if (t.state !== 'needs_user') setState(t, 'needs_user');
      else notify(t.id);
      emitFor(t.id, { t: 'status', state: 'needs_you' }); // P2 F2: stamped
    };
    const leaveNeedsUser = () => {
      t.question = undefined;
      if (!live()) return;
      budget.resume(); // P2
      if (t.state === 'needs_user') setState(t, 'running');
      else notify(t.id);
      emitFor(t.id, { t: 'status', state: 'working' }); // P2 F2: this task's own status (the cockpit aggregates)
    };

    return {
      task: t,
      abort,
      budget,
      signal: abort.signal,
      noteAction,
      notePurchase: () => { (t as Task & Partial<StoredTask>).purchaseRequested = true; store?.put(t); }, // P2 G1 (S5)
      // P2 E2 (A1/A9): usage limit or transient SDK error: back to the queue (once, if eligible), else the caller fails it
      requeue(o) {
        const y = t as Task & AutonomyFields;
        if (!live() || abort.signal.aborted) return { ok: false, why: 'the task already ended' };
        const now = Date.now();
        if (o.kind === 'limit' && o.retryAt - now <= MAX_LIMIT_WAIT_MS) { holdUntil = Math.max(holdUntil, o.retryAt); limitUntil = Math.max(limitUntil, o.retryAt); armHold(); }
        const v = autoRetryVerdict(t as Task & AutonomyFields, o.kind);
        if (!v.ok || (o.kind === 'limit' && o.retryAt - now > MAX_LIMIT_WAIT_MS)) {
          if (o.kind === 'limit') { y.limitHit = { resetAt: o.retryAt }; store?.put(t); }
          return v.ok ? { ok: false, why: `the limit resets ${fmtWhen(o.retryAt, now)}, more than 12 h from now` } : v;
        }
        y.autoRetries = (y.autoRetries ?? 0) + 1;
        budget.stop();
        t.question = undefined;
        for (const p of [...pending.values()]) if (p.taskId === t.id) dropPending(p);
        let note: string;
        if (o.kind === 'limit') {
          y.waitingLimit = { resetAt: o.retryAt, reason: o.reason.slice(0, 200) };
          note = `waiting_limit: usage limit reached; resumes by itself at ${fmtWhen(o.retryAt, now)}`;
        } else {
          holdUntil = Math.max(holdUntil, o.retryAt); armHold();
          note = `retrying once after a connection error (${o.reason.slice(0, 80)})`;
        }
        setState(t, 'queued', note);
        queue.unshift(t.id);
        delete (t as Task & ParallelFields).lane; delete (t as Task & ParallelFields).isolated; // P2 F2: admitted again
        bus.emit({ t: 'toast', level: 'warn', text: o.kind === 'limit' ? `Usage limit reached. ${t.id} waits and resumes by itself at ${fmtWhen(o.retryAt, now)}.` : `Connection error; ${t.id} runs again in a moment.` });
        log.warn('task requeued', { task: t.id, kind: o.kind, retryAt: new Date(o.retryAt).toISOString() });
        return { ok: true };
      },
      setState: (state, note) => setState(t, state, note),
      async ask(q) {
        if (!live()) return '(task is no longer running)';
        const id = `ask_${short()}`;
        const kind = q.kind ?? 'question';
        const toNo = testOrdersAskRefusal(t, kind); // P2 H1: no setup form / card hand-off / bank approval in test orders
        if (toNo) return toNo;
        // P2 E2 (A4): dry runs never show the setup form (they never pay); the server answers at once.
        if (kind === 'setup' && isDryTask(t))
          return 'No setup form in a dry run (nothing is paid). Do not ask for name, mobile or card. On a local test site use the fake test identity from the task prompt; on a real shop stop before the personal-data fields and finish with "checkout reached, personal fields not filled", the cart and the total.';
        let setup: SetupAsk | undefined;
        if (kind === 'setup') {
          try { setup = await setupAsk?.(); } catch { setup = undefined; }
          if (!live()) return '(task is no longer running)';
        }
        return new Promise<string>((resolve) => {
          pending.set(id, {
            kind: 'ask', id, taskId: t.id, ...(kind === 'setup' ? { setup: true } : {}),
            resolve: (text) => {
              pending.delete(id);
              if (kind === 'handoff' || kind === 'payment' || kind === 'bank_approval') noteAction(`the user acted (${kind})`); // P2 E2: a re-run would ask again
              emitFor(t.id, { t: 'ask_resolved', id }); // P2 F2
              leaveNeedsUser();
              resolve(text);
            },
          });
          emitFor(t.id, { t: 'ask', id, taskId: t.id, question: q.question, kind, ...(q.options ? { options: q.options } : {}), ...(setup ? { setup } : {}) });
          enterNeedsUser({ id, text: q.question, kind, ...(q.options ? { options: q.options } : {}) });
        });
      },
      approve(req: ApprovalRequest) {
        if (!live()) return Promise.resolve({ decision: 'denied' as const });
        const id = `appr_${short()}`;
        if (req.purchase) { (t as Task & Partial<StoredTask>).purchaseRequested = true; store?.put(t); } // P2 C1: recovery note
        // P2 M6 (WAVE-M S3): a client that cannot ask the user and no PIN yet: denied before it is ever pending
        const noAsk = !!req.purchase && noAskTasks.has(t.id);
        if (noAsk && !hasPin()) {
          emitFor(t.id, { t: 'toast', level: 'warn', text: 'Purchase denied: set an approval PIN first (autopilot pin set, in your own terminal).' });
          return Promise.resolve({ decision: 'denied' as const, reason: NO_PIN_NO_ASK_REASON });
        }
        return new Promise<ApprovalResult>((resolve) => {
          // P2 M6 (WAVE-M S3): an unanswered purchase is denied after the time limit, and the task is told why
          let expiry: NodeJS.Timeout | null = null;
          if (req.purchase) {
            const ms = purchaseApprovalMs();
            expiry = outsideTasks(() => setTimeout(() => {
              const min = Math.max(1, Math.round(ms / 60_000));
              if (resolveApproval(id, 'denied', undefined, `nobody approved it within ${min} min, so Autopilot denied it (the limit is purchaseApprovalMinutes in settings.json).`))
                emitFor(t.id, { t: 'toast', level: 'warn', text: `Purchase approval expired after ${min} min: denied.` });
            }, ms));
            expiry.unref?.();
          }
          pending.set(id, {
            kind: 'approval', id, taskId: t.id, scope: req.scope, purchase: !!req.purchase, // [checkout]
            ...(!req.purchase && req.risk !== 'low' ? { userOnly: true } : {}), // P2 G1 (S3)
            ...(noAsk ? { noAsk: true } : {}), // P2 M6
            resolve: (r) => {
              if (expiry) { clearTimeout(expiry); expiry = null; } // P2 M6
              pending.delete(id);
              emitFor(t.id, { t: 'approval_resolved', id, decision: r.decision }); // P2 F2
              // P2 E2: an approved med/high step changed (or may change) something: no automatic re-run after it
              if (r.decision !== 'denied' && !req.purchase && req.risk !== 'low') noteAction(`approved: ${req.action}`);
              if (r.decision !== 'denied' && req.scope?.length) {
                const until = Date.now() + SCOPE_TTL_MS;
                for (const s of req.scope) grants.push({ scope: s, until });
              }
              leaveNeedsUser();
              resolve(r);
            },
          });
          emitFor(t.id, { // P2 F2: the approval names its task
            t: 'approval', id, action: req.action, risk: req.risk, details: req.details,
            ...(req.draft !== undefined ? { draft: req.draft } : {}),
            ...(req.frame !== undefined ? { frame: req.frame } : {}),
            ...(req.scope !== undefined ? { scope: req.scope } : {}),
            ...(req.purchase !== undefined ? { purchase: req.purchase } : {}), // [checkout] purchase card
          });
          enterNeedsUser({ id, kind: 'approval', text: `${req.action}: ${req.details}`.slice(0, 500), options: ['approve', 'deny'] });
        });
      },
      scopes() {
        const now = Date.now();
        return [...new Set(grants.filter((g) => g.until > now).map((g) => g.scope))];
      },
      finish(summary, data, stats) {
        if (!live()) return;
        t.summary = summary;
        if (data !== undefined) t.data = data;
        t.question = undefined;
        bus.emit({
          t: 'task_result', id: t.id, summary, ...(data !== undefined ? { data } : {}),
          ms: Date.now() - (t.startedAt ?? t.createdAt), domains: t.domains,
          ...(stats ? { stats } : {}), // P2
        });
        setState(t, 'done');
      },
      fail(reason) {
        if (!live()) return;
        t.summary = reason;
        t.question = undefined;
        setState(t, 'failed', reason);
        emitFor(t.id, { t: 'toast', level: 'error', text: reason }); // P2 F2
      },
      addDomain(domain) {
        if (domain && !t.domains.includes(domain)) t.domains.push(domain);
      },
    };
  }

  // P2 F2: admit as many queued tasks as slots, lanes and site locks allow (server/concurrency.ts)
  function pump() {
    for (let i = queue.length - 1; i >= 0; i--) if (tasks.get(queue[i])?.state !== 'queued') queue.splice(i, 1);
    if (!queue.length) return;
    // P2 E2: during a usage-limit hold only hands tasks (not run by the operator's account) may start
    // a requeued task is back in the queue while its first attempt is still winding down: not before that ends
    let candidates = queue.filter((q) => !running.has(q)).map((q) => tasks.get(q)!) as (Task & ParallelFields)[];
    if (holding()) { armHold(); candidates = candidates.filter((x) => x.intent === 'hands'); if (!candidates.length) return; }
    const n = Math.max(1, slots());
    const starts = pickStarts(candidates, [...admitted.values()], n, locks);
    for (const t of starts) {
      queue.splice(queue.indexOf(t.id), 1);
      const a = admission(t);
      locks.take(t, a.locks);
      t.lane = a.lane;
      t.isolated = a.lane === 'shared' && n > 1; // its own browser context (server/operator-pool.ts)
      admitted.set(t.id, { ...a, isolated: t.isolated });
      void start(t);
    }
  }

  async function start(t: Task) {
    const ctl = makeControl(t);
    running.set(t.id, ctl); // P2 F2
    t.startedAt = Date.now();
    const y = t as Task & AutonomyFields; // P2 E2
    const resumed = y.autoRetries ? (y.waitingLimit ? 'resumed after the usage limit reset (second attempt)' : 'running again after a connection error (second attempt)') : undefined;
    delete y.waitingLimit;
    setState(t, 'running', resumed);
    emitFor(t.id, { t: 'status', state: 'working' }); // P2 F2
    ctl.budget.resume(); // P2: per-task timeout starts
    try {
      await runInTask(t.id, () => operator.runTask(ctl)); // P2 F2: async context = this task (bus fallback stamp)
      if (!TERMINAL.includes(t.state) && t.state !== 'queued') ctl.fail('The operator stopped without finishing the task.'); // P2 E2: queued = requeued
    } catch (err) {
      if (!TERMINAL.includes(t.state)) ctl.fail(`Operator error: ${(err as Error)?.message ?? err}`);
    } finally {
      ctl.budget.stop(); // P2
      // release anything still blocked on this task
      for (const p of [...pending.values()]) if (p.taskId === t.id) dropPending(p);
      running.delete(t.id); admitted.delete(t.id); locks.release(t.id); // P2 F2
      emitFor(t.id, { t: 'status', state: 'idle' }); // P2 F2: this task's own status; the cockpit shows idle only when no task is active
      setImmediate(() => void pump());
    }
  }

  const dropPending = (p: Pending) => {
    if (p.kind === 'ask') p.resolve('(task cancelled)');
    else p.resolve({ decision: 'denied' });
  };

  /** P2: the running task used up its active-time budget: fail it ("timed out") and stop the operator like a cancel. */
  async function timeOut(id: string) {
    const ctl = running.get(id); // P2 F2
    if (!ctl || TERMINAL.includes(ctl.task.state)) return;
    ctl.fail('timed out');
    ctl.abort.abort();
    for (const p of [...pending.values()]) if (p.taskId === id) dropPending(p);
    try { await operator.interrupt(id); } catch (err) { log.error('interrupt failed', { err }); } // P2 C1
  }

  const resolveApproval = (approvalId: string, decision: ApprovalDecision, finalText?: string, reason?: string) => {
    const p = pending.get(approvalId);
    if (!p || p.kind !== 'approval') return false;
    p.resolve({ decision, ...(finalText !== undefined ? { finalText } : {}), ...(reason !== undefined ? { reason } : {}) }); // P2 M6: + reason
    return true;
  };

  const resolveAsk = (askId: string, text: string) => {
    const p = pending.get(askId);
    if (!p || p.kind !== 'ask') return false;
    p.resolve(text);
    return true;
  };

  return {
    create(spec0) {
      // P2 E2: a test the user started gets its site as scope (A2); timeouts below 60 s are raised (A9)
      const spec = defaultSiteScope(spec0);
      const tmo = effectiveTimeoutMs(spec.timeoutMs);
      if (tmo.raised) { log.warn('task timeout raised to the minimum', { asked: spec.timeoutMs, ms: tmo.ms }); spec.timeoutMs = tmo.ms; }
      const t: Task = { ...spec, id: `t_${short()}`, state: 'queued', createdAt: Date.now(), domains: [] };
      tasks.set(t.id, t);
      store?.put(t); // P2 C1
      bus.emit({
        t: 'task_new', id: t.id, source: t.source, kind: t.kind, goal: t.goal,
        ...(t.projectDir ? { projectDir: t.projectDir } : {}),
      });
      bus.emit(limitUntil > Date.now() && t.intent !== 'hands'
        ? { t: 'task_state', id: t.id, state: 'queued', note: `waiting_limit: queued until the usage limit resets at ${fmtWhen(limitUntil)}` } // P2 E2
        : { t: 'task_state', id: t.id, state: 'queued' });
      queue.push(t.id);
      setImmediate(() => void pump());
      return t;
    },
    get: (id) => tasks.get(id),
    list: () => [...tasks.values()],
    view,
    wait(id, seconds) {
      const t = tasks.get(id);
      if (!t) return Promise.resolve(undefined);
      if (seconds <= 0 || TERMINAL.includes(t.state) || t.state === 'needs_user' || view(id)?.waitingLimit) return Promise.resolve(view(id)); // P2 E2: + usage-limit wait
      return new Promise((resolve) => {
        const set = waiters.get(id) ?? new Set();
        waiters.set(id, set);
        const done = () => { clearTimeout(timer); set.delete(done); resolve(view(id)); };
        const timer = setTimeout(done, Math.min(seconds, 300) * 1000);
        set.add(done);
      });
    },
    answer(id, text, pinOk = false) {
      const p = pendingFor(id);
      if (!p) return false;
      // [checkout] the setup form (name, mobile, card, limits) is filled in the cockpit only
      if (p.kind === 'ask' && p.setup) return 'cockpit_only';
      if (p.kind === 'ask') return resolveAsk(p.id, text);
      const s = text.trim();
      // P2: anyone may deny a purchase; approving needs the user's PIN (a coding agent has a TTY too, so a terminal
      // proves nothing).
      if (p.purchase && !pinOk && !DENY_RE.test(s)) return 'pin_required';
      // P2 G1 (S3): a risky step (delete, script, real-Chrome limit) is approved by the user in the cockpit or the MCP
      // prompt, not by the agent that asked (autopilot_answer / `autopilot answer`); deny is fine, the PIN also proves the user.
      if (p.userOnly && !pinOk && !DENY_RE.test(s)) return 'user_required';
      if (APPROVE_RE.test(s)) return resolveApproval(p.id, 'approved');
      if (DENY_RE.test(s)) return resolveApproval(p.id, 'denied');
      return resolveApproval(p.id, 'edited', text);
    },
    resolveApproval,
    resolveAsk,
    isPurchaseApproval(approvalId) { const p = pending.get(approvalId); return !!p && p.kind === 'approval' && !!p.purchase; },
    approvalTask(approvalId) { return pending.get(approvalId)?.taskId; }, // P2 K1
    pendingPurchase(taskId) { const p = pendingFor(taskId); return !!p && p.kind === 'approval' && !!p.purchase; },
    pendingUserOnly(taskId) { const p = pendingFor(taskId); return !!p && p.kind === 'approval' && !!p.userOnly; }, // P2 G1 (S3)
    markPurchaseNoAsk(approvalId) { const p = pending.get(approvalId); if (!p || p.kind !== 'approval' || !p.purchase) return false; p.noAsk = true; return true; }, // P2 M6
    pendingPurchaseNoAsk(taskId) { const p = pendingFor(taskId); return !!p && p.kind === 'approval' && !!p.purchase && !!p.noAsk; }, // P2 M6
    markTaskNoAsk(taskId) { // P2 M6 (review)
      if (!tasks.has(taskId)) return false;
      noAskTasks.add(taskId);
      for (const p of pending.values()) if (p.taskId === taskId && p.kind === 'approval' && p.purchase) p.noAsk = true;
      return true;
    },
    noteFirstPinSet() { for (const p of pending.values()) if (p.kind === 'approval' && p.purchase) p.firstPin = true; }, // P2 M6 (review)
    firstPinSetDuring(approvalId) { const p = pending.get(approvalId); return !!p && p.kind === 'approval' && !!p.firstPin; }, // P2 M6 (review)
    isPendingSetup(askId) { const p = pending.get(askId); return !!p && p.kind === 'ask' && p.setup === true; },
    async cancel(id) {
      const t = tasks.get(id);
      if (!t || TERMINAL.includes(t.state)) return false;
      const ctl = running.get(id); // P2 F2
      if (ctl) {
        ctl.budget.stop(); // P2
        ctl.abort.abort();
        t.question = undefined;
        setState(t, 'cancelled');
        for (const p of [...pending.values()]) if (p.taskId === id) dropPending(p);
        try { await operator.interrupt(id); } catch (err) { log.error('interrupt failed', { err }); } // P2 C1; P2 F2: this task only
      } else {
        const i = queue.indexOf(id);
        if (i >= 0) queue.splice(i, 1);
        setState(t, 'cancelled');
      }
      return true;
    },
    current: () => newest(), // P2 F2: the newest running task
    running: () => [...running.values()],
    control: (id) => running.get(id) ?? null,
    parallelStats: () => ({
      slots: Math.max(1, slots()),
      running: [...running.values()].map((c) => ({ id: c.task.id, lane: admitted.get(c.task.id)?.lane ?? 'exclusive', isolated: !!(c.task as Task & ParallelFields).isolated })),
      locks: locks.snapshot(),
    }),
    // ---------- P2 C1: durability ----------
    restore(o = {}) {
      const n = { kept: 0, interrupted: 0, resumed: 0 };
      if (!store) return n;
      const rows = store.load().filter((r) => !tasks.has(r.id));
      for (const d of restorePlan(rows, Date.now(), o)) {
        const t = { ...d.task, domains: d.task.domains ?? [] } as Task & Partial<StoredTask>;
        if (d.action === 'keep') { tasks.set(t.id, t); n.kept++; continue; }
        if (d.action === 'interrupt') {
          t.state = 'failed'; t.summary = d.summary; t.interrupted = true; t.endedAt = Date.now();
          if (t.startedAt && !t.dryRun) t.mayHaveSideEffects = true;
          t.note = d.summary;
          tasks.set(t.id, t); store.put(t); n.interrupted++;
          log.warn('task interrupted by a daemon restart', { task: t.id, was: d.task.state });
          continue;
        }
        t.state = 'queued';
        const w = (t as Task & AutonomyFields).waitingLimit; // P2 E2: still waiting for a usage limit
        if (w && w.resetAt > Date.now()) { holdUntil = Math.max(holdUntil, w.resetAt); limitUntil = Math.max(limitUntil, w.resetAt); armHold(); }
        tasks.set(t.id, t); store.put(t); queue.push(t.id); n.resumed++;
        bus.emit({ t: 'task_new', id: t.id, source: t.source, kind: t.kind, goal: t.goal, ...(t.projectDir ? { projectDir: t.projectDir } : {}) });
        bus.emit({ t: 'task_state', id: t.id, state: 'queued' });
        log.info('queued task resumed after a restart', { task: t.id });
      }
      store.compact();
      if (n.resumed) setImmediate(() => void pump());
      if (n.interrupted || n.resumed) bus.emit({ t: 'toast', level: 'warn', text: `Autopilot restarted: ${n.interrupted} task(s) interrupted, ${n.resumed} queued task(s) resumed.` });
      return n;
    },
    async stopAll(reason) {
      for (const id of [...queue]) {
        const t = tasks.get(id);
        if (t && !TERMINAL.includes(t.state)) {
          // P2 E2: a requeued task did run before (it changed nothing on a site, or it would not have been requeued)
          t.summary = (t as Task & AutonomyFields).autoRetries
            ? `${reason} while this task waited to run again (an earlier attempt stopped at a usage limit or a connection error before changing anything). Start it again if you still want it.`
            : `${reason} before this task started. Nothing was done; start it again if you still want it.`;
          setState(t, 'cancelled', t.summary);
        }
      }
      queue.length = 0;
      // P2 F2: every running task, in parallel (one shutdown budget)
      await Promise.all([...running.values()].filter((c) => !TERMINAL.includes(c.task.state)).map(async (ctl) => {
        const t = ctl.task as Task & Partial<StoredTask>;
        t.interrupted = true;
        if (!t.dryRun) t.mayHaveSideEffects = true;
        t.summary = stopNote(reason, t);
        await this.cancel(t.id);
        store?.put(t);
      }));
    },
    async abortCurrent(reason) {
      // P2 F2: an internal error hit the daemon: every running task
      await Promise.all([...running.values()].filter((c) => !TERMINAL.includes(c.task.state)).map(async (ctl) => {
        const at = ctl.task as Task & Partial<StoredTask>;
        at.interrupted = true;
        if (!at.dryRun) at.mayHaveSideEffects = true;
        ctl.budget.stop();
        ctl.fail(reason);
        ctl.abort.abort();
        for (const p of [...pending.values()]) if (p.taskId === ctl.task.id) dropPending(p);
        try { await operator.interrupt(ctl.task.id); } catch (err) { log.error('interrupt failed', { err }); }
      }));
    },
  };
}

// ---------- P2: active-time budget (pauses while the task waits for the user) ----------
export interface Budget { resume(): void; pause(): void; stop(): void; remaining(): number }

export function makeBudget(ms: number, onExpire: () => void): Budget {
  let remaining = ms;
  let since: number | null = null;
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  const clear = () => { if (timer) { clearTimeout(timer); timer = null; } };
  return {
    resume() {
      if (stopped || since !== null) return;
      since = Date.now();
      timer = setTimeout(() => { timer = null; since = null; remaining = 0; if (!stopped) { stopped = true; onExpire(); } }, Math.max(0, remaining));
      timer.unref?.();
    },
    pause() {
      if (since === null) return;
      remaining -= Date.now() - since;
      since = null;
      clear();
    },
    stop() { stopped = true; clear(); since = null; },
    remaining: () => (since === null ? remaining : remaining - (Date.now() - since)),
  };
}
