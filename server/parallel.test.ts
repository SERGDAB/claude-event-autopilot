// P2 F2: npx tsx server/parallel.test.ts — several tasks at once: admission lanes, site locks, slot limits, the
// operator pool's routing, approvals and questions answered by id with no cross-talk, events naming their task,
// cancel/timeout of one task only, money refused in a parallel task, bus routing/backlog. No browser, no model.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ap-f2-')));
process.env.AUTOPILOT_HOME = path.join(tmp, 'home');
fs.mkdirSync(process.env.AUTOPILOT_HOME, { recursive: true });

const C = await import('./concurrency.js');
const { createTaskManager } = await import('./tasks.js');
const { createOperatorPool } = await import('./operator-pool.js');
const { createBus } = await import('./bus.js');
const { createRedactor } = await import('./redact.js');
const { requestPurchase } = await import('./purchase.js');
const { contextTask } = await import('./task-context.js');
type Task = import('./types.js').Task;
type TaskControl = import('./types.js').TaskControl;
type OperatorInstance = import('./operator.js').OperatorInstance;
type RecordedEvent = import('../contracts/events.js').RecordedEvent;

let fails = 0;
const check = (name: string, ok: boolean, extra?: unknown) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${!ok && extra !== undefined ? ' ' + JSON.stringify(extra) : ''}`);
  if (!ok) fails++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const T = (o: Partial<Task> & { group?: string }): Task => ({ id: o.id ?? 't', goal: 'g', source: 'claude_code', kind: 'delegated', state: 'queued', createdAt: 0, domains: [], ...o }) as Task;

// ---------- admission ----------
{
  check('lane: a real (non-dry) task is exclusive', C.admission(T({})).lane === 'exclusive');
  check('lane: dry run is shared, no locks', C.admission(T({ dryRun: true })).lane === 'shared' && C.admission(T({ dryRun: true })).locks.length === 0);
  check('lane: dry scenario is shared', C.admission(T({ kind: 'scenario' })).lane === 'shared');
  check('lane: scenario with dryRun false is exclusive', C.admission(T({ kind: 'scenario', dryRun: false })).lane === 'exclusive');
  check('lane: scoped dry test holds the site lock', JSON.stringify(C.admission(T({ kind: 'scenario', allowSites: ['Shop.localhost'] })).locks) === '["site:shop.localhost"]');
  check('lane: provision is exclusive even if dry', C.admission(T({ dryRun: true, provision: { service: 's', needs: [], mode: 'test' } })).lane === 'exclusive');
  check('lane: hands is exclusive', C.admission(T({ intent: 'hands', dryRun: true })).lane === 'exclusive');
  check('lane: verify-replay is exclusive (profile)', C.admission(T({ intent: 'verify-replay', kind: 'scenario' })).lane === 'exclusive');
  check('slots: default 1', C.effectiveSlots({ parallel: 1, isolate: true }) === 1);
  check('slots: parallel 3 without isolation = 1', C.effectiveSlots({ parallel: 3, isolate: false, browser: 'playwright' }) === 1);
  check('slots: parallel 3 with isolation = 3', C.effectiveSlots({ parallel: 3, isolate: true, browser: 'playwright' }) === 3);
  check('slots: capped by sessions.max', C.effectiveSlots({ parallel: 4, isolate: true, sessionsMax: 2, browser: 'playwright' }) === 2);
  check('slots: real Chrome = 1', C.effectiveSlots({ parallel: 3, isolate: true, browser: 'playwright', realChrome: true }) === 1);
  check('slots: Claude in Chrome = 1', C.effectiveSlots({ parallel: 3, isolate: true, browser: 'chrome' }) === 1);
}

// ---------- pickStarts ----------
{
  const L = C.createLocks();
  const q = [T({ id: 'a', dryRun: true }), T({ id: 'b', dryRun: true }), T({ id: 'c', dryRun: true }), T({ id: 'd', dryRun: true })];
  check('pick: 3 slots start 3 shared', C.pickStarts(q, [], 3, L).map((t) => t.id).join() === 'a,b,c');
  check('pick: exclusive first starts alone', C.pickStarts([T({ id: 'x' }), ...q], [], 3, L).map((t) => t.id).join() === 'x');
  check('pick: nothing passes a waiting exclusive', C.pickStarts([q[0], T({ id: 'x' }), q[1]], [{ lane: 'shared', locks: [], why: '' }], 3, L).map((t) => t.id).join() === 'a');
  check('pick: nothing starts next to an exclusive', C.pickStarts(q, [{ lane: 'exclusive', locks: [], why: '' }], 3, L).length === 0);
  const s1 = T({ id: 's1', kind: 'scenario', allowSites: ['shop.localhost'] });
  const s2 = T({ id: 's2', kind: 'scenario', allowSites: ['shop.localhost'] });
  check('pick: two runs on one site never start together', C.pickStarts([s1, s2, q[0]], [], 3, L).map((t) => t.id).join() === 's1,a');
  const g1 = T({ id: 'g1', kind: 'scenario', allowSites: ['shop.localhost'], group: 'run1' } as Partial<Task>);
  const g2 = T({ id: 'g2', kind: 'scenario', allowSites: ['shop.localhost'], group: 'run1' } as Partial<Task>);
  check('pick: same group shares the site lock', C.pickStarts([g1, g2], [], 3, L).map((t) => t.id).join() === 'g1,g2');
  L.take(s1, ['site:shop.localhost']);
  check('pick: held lock blocks another group, later shared task passes', C.pickStarts([s2, q[0]], [{ lane: 'shared', locks: [], why: '' }], 3, L).map((t) => t.id).join() === 'a');
  L.release('s1');
  check('pick: released lock frees the site', C.pickStarts([s2], [], 3, L).map((t) => t.id).join() === 's2');
}

// ---------- stress: TaskManager + pool + bus, 3 slots, 9 tasks ----------
const bus = createBus(createRedactor());
const events: RecordedEvent[] = [];
bus.subscribe((e) => events.push(e));

let concurrent = 0, maxConcurrent = 0, exclusiveOverlap = false;
const live = new Map<string, string>(); // task id -> lane
const siteOverlap: string[] = [];
const answersSeen = new Map<string, string[]>();
const ctxSeen = new Map<string, string | undefined>();
const interrupted: string[] = [];
const slowTasks = new Set<string>();
const instancesMade: number[] = [];

function makeFake(index: number): OperatorInstance {
  instancesMade.push(index);
  let cur: TaskControl | null = null;
  return {
    async runTask(ctl) {
      cur = ctl;
      const t = ctl.task as Task & { lane?: string; isolated?: boolean; group?: string };
      concurrent++; maxConcurrent = Math.max(maxConcurrent, concurrent);
      if (t.lane === 'exclusive' && concurrent > 1) exclusiveOverlap = true;
      for (const [id, lane] of live) if (lane === 'exclusive' || t.lane === 'exclusive') exclusiveOverlap = exclusiveOverlap || id !== t.id;
      for (const s of t.allowSites ?? []) for (const [id] of live) {
        const o = tasksById.get(id) as (Task & { group?: string }) | undefined;
        if (o?.allowSites?.includes(s) && (o.group ?? o.id) !== (t.group ?? t.id)) siteOverlap.push(`${id}+${t.id}`);
      }
      live.set(t.id, t.lane ?? '?');
      ctxSeen.set(t.id, contextTask());
      try {
        bus.emit({ t: 'tool_start', id: `tool_${t.id}`, kind: 'browser', label: `step of ${t.id}` }); // unstamped: the async context names it
        const got: string[] = [];
        const r = await ctl.approve({ action: `act ${t.id}`, risk: 'med', details: t.id });
        got.push(`approval:${r.decision}`);
        if (ctl.signal.aborted) return;
        const a = await ctl.ask({ question: `q for ${t.id}` });
        got.push(`ask:${a}`);
        answersSeen.set(t.id, got);
        if (slowTasks.has(t.id)) await new Promise<void>((res) => { ctl.signal.addEventListener('abort', () => res(), { once: true }); setTimeout(res, 5000); });
        if (ctl.signal.aborted) return;
        await sleep(5 + Math.random() * 20);
        ctl.finish(`done ${t.id}`, { id: t.id });
      } finally {
        live.delete(t.id);
        concurrent--;
        cur = null;
      }
    },
    sendUserText() {},
    async interrupt(id) { interrupted.push(`${index}:${id ?? cur?.task.id}`); },
    setCareful() {},
    async close() {},
    taskId: () => cur?.task.id,
    retiring: () => false,
    suppressFrame: () => false,
    isolated: () => !!(cur?.task as { isolated?: boolean } | undefined)?.isolated,
  };
}

const SLOTS = 3;
const pool = createOperatorPool({ max: () => SLOTS, make: makeFake });
const tm = createTaskManager({ bus, operator: pool, slots: () => SLOTS });
const tasksById = new Map<string, Task>();
const specs = [
  { goal: 'find a', source: 'claude_code' as const, kind: 'delegated' as const, dryRun: true },
  { goal: 'find b', source: 'claude_code' as const, kind: 'delegated' as const, dryRun: true },
  { goal: 'test shop 1', source: 'claude_code' as const, kind: 'scenario' as const, allowSites: ['shop.localhost'] },
  { goal: 'test shop 2', source: 'claude_code' as const, kind: 'scenario' as const, allowSites: ['shop.localhost'] },
  { goal: 'buy', source: 'user' as const, kind: 'delegated' as const },
  { goal: 'find c', source: 'claude_code' as const, kind: 'delegated' as const, dryRun: true },
  { goal: 'suite f1', source: 'claude_code' as const, kind: 'scenario' as const, allowSites: ['other.localhost'], group: 'run9' },
  { goal: 'suite f2', source: 'claude_code' as const, kind: 'scenario' as const, allowSites: ['other.localhost'], group: 'run9' },
  { goal: 'find d (cancelled)', source: 'claude_code' as const, kind: 'delegated' as const, dryRun: true },
];
for (const s of specs) { const t = tm.create(s as never); tasksById.set(t.id, t); }
const ids = [...tasksById.keys()];
const cancelId = ids[8];
slowTasks.add(cancelId);

// answer every open question by its id, in random order, checking it belongs to the task we answer
const answeredWrong: string[] = [];
const deadline = Date.now() + 20_000;
let cancelled = false;
while (Date.now() < deadline) {
  const open = ids.map((id) => tm.view(id)!).filter((v) => v.state === 'needs_user' && v.question);
  open.sort(() => Math.random() - 0.5);
  for (const v of open) {
    const q = v.question!;
    if (q.kind === 'approval') {
      // the approval event names this task
      const ev = events.find((e) => e.t === 'approval' && e.id === q.id);
      if (!ev || ev.task !== v.id) answeredWrong.push(`approval ${q.id} event task ${ev?.task} != ${v.id}`);
      tm.resolveApproval(q.id, 'approved');
    } else {
      if (q.text !== `q for ${v.id}`) answeredWrong.push(`ask ${q.id} on ${v.id}: ${q.text}`);
      tm.resolveAsk(q.id, `answer for ${v.id}`);
    }
  }
  if (!cancelled && tm.get(cancelId)?.state === 'running' && answersSeen.has(cancelId)) { cancelled = true; await tm.cancel(cancelId); }
  if (ids.every((id) => ['done', 'failed', 'cancelled'].includes(tm.get(id)!.state))) break;
  await sleep(5);
}
check('stress: all tasks ended', ids.every((id) => ['done', 'failed', 'cancelled'].includes(tm.get(id)!.state)), ids.map((id) => tm.get(id)!.state));
check('stress: never more than 3 at once', maxConcurrent <= SLOTS, maxConcurrent);
check('stress: tasks did run in parallel', maxConcurrent >= 2, maxConcurrent);
check('stress: the exclusive task ran alone', !exclusiveOverlap);
check('stress: two runs on one site never overlapped', siteOverlap.length === 0, siteOverlap);
check('stress: every question/approval answered on its own task', answeredWrong.length === 0, answeredWrong);
check('stress: each task got its own answer', [...answersSeen].every(([id, got]) => got.join('|') === `approval:approved|ask:answer for ${id}`), [...answersSeen]);
check('stress: results not crossed', ids.filter((id) => id !== cancelId).every((id) => (tm.get(id)!.data as { id?: string })?.id === id));
check('stress: cancel stopped only that task', tm.get(cancelId)!.state === 'cancelled' && interrupted.length === 1 && interrupted[0].endsWith(`:${cancelId}`), interrupted);
check('stress: async context = the task (runInTask)', [...ctxSeen].every(([id, c]) => c === id), [...ctxSeen]);
check('stress: unstamped events got their task from the context', ids.every((id) => events.find((e) => e.t === 'tool_start' && e.id === `tool_${id}`)?.task === id));
check('stress: ask_resolved/approval_resolved name their task', events.filter((e) => e.t === 'ask_resolved' || e.t === 'approval_resolved').every((e) => !!e.task && ids.includes(e.task)));
check('stress: pool made at most 3 instances', instancesMade.length <= SLOTS, instancesMade);
const shared = ids.filter((id) => (tm.get(id) as Task & { lane?: string }).lane === 'shared');
check('stress: shared tasks marked isolated (slots > 1)', shared.length === 8 && shared.every((id) => (tm.get(id) as Task & { isolated?: boolean }).isolated === true));
check('stress: global idle only after the last task', (() => { const st = events.filter((e) => e.t === 'status'); return st.at(-1)?.state === 'idle'; })());
check('stress: no locks left', Object.keys(tm.parallelStats().locks).length === 0, tm.parallelStats());

// ---------- money: a parallel shared task cannot request a purchase ----------
{
  const ctl = { task: { ...T({ id: 'tp', dryRun: true }), lane: 'shared', isolated: true }, approve: async () => { throw new Error('no approval may be raised'); } } as unknown as TaskControl;
  const r = await requestPurchase({ merchant: 'shop.localhost', items: [{ name: 'x', qty: 1, price: 10 }], total: 10, currency: 'NOK', payment: 'card' } as never,
    { bus, getCtl: () => ctl, latestFrame: () => undefined, getDomain: () => 'shop.localhost' });
  check('money: request_purchase refused in a parallel task', !r.ok && /cannot pay/.test(r.text), r);
}

// ---------- timeout of one task does not touch the others ----------
{
  const bus2 = createBus(createRedactor());
  const stops: string[] = [];
  const op2 = createOperatorPool({ max: () => 2, make: (i) => {
    let cur: TaskControl | null = null;
    return {
      async runTask(ctl) { cur = ctl; await new Promise<void>((r) => { ctl.signal.addEventListener('abort', () => r(), { once: true }); if (ctl.task.goal === 'quick') setTimeout(() => { ctl.finish('ok'); r(); }, 1500); }); cur = null; },
      sendUserText() {}, async interrupt(id) { stops.push(`${i}:${id}`); }, setCareful() {}, async close() {},
      taskId: () => cur?.task.id, retiring: () => false, suppressFrame: () => false, isolated: () => false,
    };
  } });
  const tm2 = createTaskManager({ bus: bus2, operator: op2, slots: () => 2 });
  const slow = tm2.create({ goal: 'slow', source: 'claude_code', kind: 'delegated', dryRun: true, timeoutMs: 60_000 });
  (slow as Task).timeoutMs = 300; // below the API floor on purpose (direct)
  const quick = tm2.create({ goal: 'quick', source: 'claude_code', kind: 'delegated', dryRun: true });
  await sleep(2000);
  check('timeout: the slow task timed out', tm2.get(slow.id)!.state === 'failed' && tm2.get(slow.id)!.summary === 'timed out', tm2.get(slow.id));
  check('timeout: the other task finished normally', tm2.get(quick.id)!.state === 'done');
  check('timeout: only the slow task was interrupted', stops.length === 1 && stops[0].endsWith(`:${slow.id}`), stops);
}

// ---------- bus: unnamed events while two tasks run go to no run file; backlog keeps both tasks ----------
{
  const b = createBus(createRedactor());
  b.emit({ t: 'task_new', id: 'ta', source: 'user', kind: 'delegated', goal: 'a' });
  b.emit({ t: 'task_new', id: 'tb', source: 'user', kind: 'delegated', goal: 'b' });
  b.emit({ t: 'task_state', id: 'ta', state: 'running' });
  b.emit({ t: 'task_state', id: 'tb', state: 'running' });
  b.emit({ t: 'approval', id: 'appr_1', action: 'x', risk: 'med', details: 'd', task: 'ta' });
  for (let i = 0; i < 2100; i++) b.emit({ t: 'text_delta', msgId: 'm', text: 'x', task: 'tb' });
  const bl = b.backlog();
  check('backlog: both active tasks keep task_new', bl.some((e) => e.t === 'task_new' && e.id === 'ta') && bl.some((e) => e.t === 'task_new' && e.id === 'tb'));
  check('backlog: the open approval survives trimming', bl.some((e) => e.t === 'approval' && e.id === 'appr_1'));
  check('backlog: bounded', bl.length <= 2000, bl.length);
  const runs = fs.readdirSync(path.join(process.env.AUTOPILOT_HOME!, 'runs')).filter((f) => f.endsWith('-ta.jsonl'));
  const lines = runs.length ? fs.readFileSync(path.join(process.env.AUTOPILOT_HOME!, 'runs', runs[0]), 'utf8') : '';
  check('run file: task a has its approval, not task b text', /appr_1/.test(lines) && !/text_delta/.test(lines));
}

// ---------- suite: read-only flows side by side, barrier flows alone ----------
{
  const { runSuite, parallelSafeFlow } = await import('./suites/runner.js');
  const home = process.env.AUTOPILOT_HOME!;
  fs.mkdirSync(path.join(home, 'suites'), { recursive: true });
  fs.writeFileSync(path.join(home, 'suites', 'par.test.json'), JSON.stringify({
    version: 1, site: 'par.test', startUrl: 'https://par.test/', account: 'reuse', testDataPrefix: 'TEST –', humanOnly: [], fixtures: [],
    flows: [
      { id: 'browse-a', title: 'A', goal: 'a', checks: [{ kind: 'url', pattern: '/a' }] },
      { id: 'browse-b', title: 'B', goal: 'b', checks: [{ kind: 'url', pattern: '/b' }] },
      { id: 'browse-c', title: 'C', goal: 'c', checks: [{ kind: 'url', pattern: '/c' }] },
      { id: 'edit', title: 'Edit', goal: 'edit', allowSite: true, checks: [{ kind: 'url', pattern: '/edit' }] },
      { id: 'browse-d', title: 'D', goal: 'd', needs: ['edit'], checks: [{ kind: 'url', pattern: '/d' }] },
    ],
  }));
  let n = 0, live2 = 0, max2 = 0;
  const overlapWithEdit: string[] = [];
  const runningIntents = new Set<string>();
  const order: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  const doneAt = new Map<string, number>();
  const intentOf = new Map<string, string>();
  const fake = {
    async create(body: Record<string, unknown>) {
      bodies.push(body);
      const id = `t_par${++n}`;
      const flow = String(body.intent).replace(/^suite-/, '');
      intentOf.set(id, flow);
      order.push(`start:${flow}`);
      for (const r of runningIntents) if (r === 'edit' || flow === 'edit') overlapWithEdit.push(`${r}+${flow}`);
      runningIntents.add(flow);
      live2++; max2 = Math.max(max2, live2);
      fs.mkdirSync(path.join(home, 'runs', id), { recursive: true });
      fs.writeFileSync(path.join(home, 'runs', `2026-12-02T00-00-00-000Z-${id}.jsonl`), JSON.stringify({ t: 'report', taskId: id, verdict: 'pass', steps: [{ text: flow, result: 'pass' }], ts: 1 }) + '\n');
      fs.writeFileSync(path.join(home, 'runs', id, 'evidence.jsonl'), JSON.stringify({ urlAfter: `https://par.test/${flow.replace('browse-', '')}`, tool: 'browser_navigate' }) + '\n');
      doneAt.set(id, Date.now() + 400);
      return id;
    },
    async get(id: string) {
      if (Date.now() < doneAt.get(id)!) return { id, state: 'running' };
      if (runningIntents.delete(intentOf.get(id)!)) { live2--; order.push(`end:${intentOf.get(id)}`); }
      return { id, state: 'done', summary: 'ok', data: { created: [] } };
    },
    async answer() {}, async cancel() {},
    async slots() { return 3; },
  };
  const t0 = Date.now();
  const run = await runSuite('par.test', { client: fake as never, log: () => {}, pollSeconds: 0, outcomeWaitMs: 0, retry: false, budget: 'full' }); // P2 H3: F2 parallel is the full budget
  const ms = Date.now() - t0;
  const ro = { createsAccount: false, createsData: false, allowSite: false, requires: [], checks: [] };
  check('suite: parallelSafeFlow marks only read-only flows', parallelSafeFlow(ro as never) && !parallelSafeFlow({ ...ro, allowSite: true } as never) &&
    !parallelSafeFlow({ ...ro, checks: [{ kind: 'inbox' }] } as never) && !parallelSafeFlow({ ...ro, requires: ['account'] } as never) && !parallelSafeFlow({ ...ro, cleanup: { when: 'always', goal: 'x' } } as never));
  check('suite: read-only flows ran side by side', max2 >= 3, { max2, order });
  check('suite: the scoped (barrier) flow ran alone', overlapWithEdit.length === 0, overlapWithEdit);
  check('suite: a flow that needs edit started after edit ended', order.indexOf('start:browse-d') > order.indexOf('end:edit'), order);
  check('suite: rows in suite order, all pass', run.flows.map((f) => f.id).join() === 'browse-a,browse-b,browse-c,edit,browse-d' && run.flows.every((f) => f.status === 'pass'), run.flows.map((f) => [f.id, f.status, f.note]));
  check('suite: flows carry the run group', bodies.every((b) => typeof b.group === 'string' && /^suite-par\.test-/.test(String(b.group))));
  max2 = 0;
  const s0 = Date.now();
  const serial = await runSuite('par.test', { client: fake as never, log: () => {}, pollSeconds: 0, outcomeWaitMs: 0, retry: false, parallel: 1, budget: 'full' }); // P2 H3
  const serialMs = Date.now() - s0;
  check('suite: parallel 1 = one at a time', serial.flows.length === 5 && max2 === 1, max2);
  check('suite: parallel wall time < 0.8 x serial', ms < 0.8 * serialMs, { ms, serialMs });
  console.log(`  (suite fake: parallel ${ms} ms, serial ${serialMs} ms)`);
}

// ---------- find merge ----------
{
  const { mergeFind } = await import('./find.js');
  const m = mergeFind([
    { site: 'a.localhost', task_id: 't1', state: 'done', data: { offers: [{ title: 'Pack', price: 99, shipping: 49, currency: 'NOK', in_stock: true }] } },
    { site: 'b.localhost', task_id: 't2', state: 'done', data: { offers: [{ title: 'Pack', price: 89, shipping: 79, total: 168, currency: 'NOK', in_stock: true }, { title: 'Box', price: 50, shipping: 0, currency: 'NOK', in_stock: false }] } },
    { site: 'c.localhost', task_id: 't3', state: 'needs_user', question: { id: 'ask_1', text: 'bot check' } },
  ], { max: 160 });
  check('find: totals computed, sorted in-stock first by total', m.offers.map((o) => `${o.shop}:${o.total}`).join() === 'a.localhost:148,b.localhost:168,b.localhost:50', m.offers);
  check('find: best = cheapest in stock within budget', m.best?.shop === 'a.localhost' && m.best.total === 148, m.best);
  check('find: over budget marked', m.offers.find((o) => o.total === 168)?.over_budget === true);
  check('find: unfinished shop listed with its question, why says so', m.incomplete.length === 1 && m.incomplete[0].task_id === 't3' && /not checked: c\.localhost/.test(m.why), m);
}

// ---------- review fixes: real session pool keys, money lane, price parsing ----------
{
  const S = await import('./sessions.js');
  const fakeCtx = () => { const ls: (() => void)[] = []; return { pages: () => [], on: (_e: string, f: () => void) => ls.push(f), close: async () => { ls.forEach((f) => f()); }, addCookies: async () => {} }; };
  const fakeBrowser = { newContext: async () => fakeCtx(), on: () => {}, close: async () => {} };
  S.setSessionPool(S.createSessionPool({ max: 2, launch: async () => fakeBrowser as never }));
  const k1 = await S.beginTaskSession('t_abc123def0', []);
  check('session: per-attempt key accepted by the pool', /^t_abc123def0\.a\d+$/.test(k1) && !!S.sessionContextFor('t_abc123def0'), k1);
  check('session: an isolated task never falls back (isIsolated)', S.isIsolated('t_abc123def0'));
  await S.endTaskSession('t_abc123def0', k1);
  check('session: released, still isolated after its end (late calls fail, no profile)', !S.sessionContextFor('t_abc123def0') && S.isIsolated('t_abc123def0'));
  const k2 = await S.beginTaskSession('t_abc123def0', []);
  check('session: a second attempt gets a new key', k2 !== k1);
  await S.endTaskSession('t_abc123def0');
  S.forgetIsolated('t_abc123def0');
  check('session: forgetIsolated (a later attempt on the profile)', !S.isIsolated('t_abc123def0'));
  S.setSessionPool(null);

  const L = C.createLocks();
  const q = [T({ id: 'n1', dryRun: true })];
  check('lane: a running shared task on the profile (admitted at 1 slot) runs alone', C.pickStarts(q, [{ lane: 'shared', locks: [], why: '', isolated: false }], 3, L).length === 0);
  check('lane: isolated running shared tasks let others start', C.pickStarts(q, [{ lane: 'shared', locks: [], why: '', isolated: true }], 3, L).length === 1);

  const { num } = await import('./find.js');
  check('find: prices with separators', num('1 299,00 kr') === 1299 && num('1,299.00') === 1299 && num('1.299,00') === 1299 && num('149,50') === 149.5 && num('1,299') === 1299 && num('kr 89') === 89 && num('gratis') === undefined,
    ['1 299,00 kr', '1,299.00', '1.299,00', '149,50', '1,299'].map(num));
}

console.log(fails ? `\n${fails} FAILED` : '\nALL PASS');
process.exit(fails ? 1 : 0);
