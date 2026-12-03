// Cockpit state = events.reduce(reduce, initialState). Pure: no I/O, no Date.now().
// Every event carries `ts` (recorded fixtures have it; the live hook stamps it on arrival).
import type { UIEvent, ClientMsg, TaskState, StepState, Card, Purchase, AskKind } from '../../contracts/events';

export type { UIEvent, ClientMsg, TaskState, StepState, Card, Purchase, AskKind };
export type Stamped = UIEvent & { ts: number };

export type Task = {
  id: string;
  source: 'claude_code' | 'user';
  kind: 'delegated' | 'scenario';
  goal: string;
  projectDir?: string;
  state: TaskState;
  note?: string;
  startedTs: number;
  /** ts of the first task_state 'running' (undefined = never started). */
  runningTs?: number;
  endedTs?: number;
  result?: { summary: string; data?: unknown; ms: number; domains: string[] };
};

export type ChatItem = // P2 F2: taskId on user/assistant/tool items = the task the event named (several run at once)
  | { kind: 'user'; id: string; text: string; files?: string[]; ts: number; taskId?: string }
  | { kind: 'assistant'; id: string; text: string; done: boolean; ts: number; taskId?: string }
  | { kind: 'tool'; id: string; toolKind: 'browser' | 'file' | 'shell' | 'ui' | 'other'; label: string; domain?: string; ok?: boolean; ms?: number; ts: number; taskId?: string }
  | { kind: 'task'; id: string; taskId: string; ts: number }           // "task started" marker (shows source badge)
  | { kind: 'result'; id: string; taskId: string; ts: number }         // "task finished" marker
  | { kind: 'receipt'; id: string; purchase: Purchase; ts: number };   // auto-approved purchase (autopay within limits)

export type Approval = Extract<UIEvent, { t: 'approval' }> & {
  ts: number; taskId?: string; decision?: 'approved' | 'edited' | 'denied';
};
export type Ask = Extract<UIEvent, { t: 'ask' }> & { ts: number; resolved: boolean };
export type Report = Extract<UIEvent, { t: 'report' }> & { ts: number };
export type CardSet = { id: string; title: string; items: Card[]; ts: number; taskId?: string };
export type Plan = { title: string; steps: { id: string; text: string; state: StepState; note?: string }[]; taskId?: string };
export type Toast = { id: string; level: 'info' | 'warn' | 'error'; text: string; ts: number };
export type PlaybookEntry = { domain: string; isNew: boolean; ts: number };
export type Frame = { jpegBase64: string; domain?: string; ts: number; taskId?: string }; // P2 F2: taskId = the task the frame named

export type State = {
  now: number;                          // ts of the latest event (replay clock)
  status: 'idle' | 'thinking' | 'working' | 'needs_you';
  tasks: Record<string, Task>;
  taskOrder: string[];                  // oldest first
  currentTaskId?: string;               // latest running / needs_user task, else latest task
  chat: ChatItem[];
  plan?: Plan;
  rungs: Record<string, 1 | 2 | 3 | 4>; // per domain
  rungChangedTs: Record<string, number>;
  frame?: Frame;
  cards: CardSet[];                     // newest last
  approvals: Approval[];                // newest last
  asks: Ask[];                          // newest last
  reports: Record<string, Report>;      // by taskId
  playbooks: PlaybookEntry[];           // newest last, one per domain (updated in place)
  toasts: Toast[];                      // newest last
  /** Per domain, durations (ms) of finished tasks that touched it, oldest first. */
  domainRuns: Record<string, number[]>;
  /** P2 B3: tool ids whose evidence says nothing changed (a click with the same URL and page snapshot after). */
  noops: Record<string, true>;
  /** P2 F2: per task (events naming their task): status, latest frame, plan. */
  taskStatus: Record<string, State['status']>;
  frames: Record<string, Frame>;
  plans: Record<string, Plan>;
};

export const initialState: State = {
  now: 0,
  status: 'idle',
  tasks: {},
  taskOrder: [],
  chat: [],
  rungs: {},
  rungChangedTs: {},
  cards: [],
  approvals: [],
  asks: [],
  reports: {},
  playbooks: [],
  toasts: [],
  domainRuns: {},
  noops: {},
  taskStatus: {},
  frames: {},
  plans: {},
};

const ACTIVE: TaskState[] = ['running', 'needs_user'];
export const TERMINAL: TaskState[] = ['done', 'failed', 'cancelled'];

/** Money as the purchase card shows it: "238 kr", "12.50 EUR". Plain, no locale grouping. */
export function money(n: number, currency: string): string {
  const v = Number.isInteger(n) ? String(n) : n.toFixed(2);
  return ['NOK', 'SEK', 'DKK'].includes(currency.toUpperCase()) ? `${v} kr` : `${v} ${currency.toUpperCase()}`;
}

/** "Auto-paid 89 kr at elkjop.no (within your 200 kr limit)" */
export function autoPaidText(p: Purchase): string {
  const lim = p.limits?.perPurchaseMax;
  return `Auto-paid ${money(p.total, p.currency)} at ${p.merchant}${lim != null ? ` (within your ${money(lim, p.currency)} limit)` : ''}`;
}

function pickCurrent(tasks: Record<string, Task>, order: string[]): string | undefined {
  for (let i = order.length - 1; i >= 0; i--) if (ACTIVE.includes(tasks[order[i]].state)) return order[i];
  return order[order.length - 1];
}

/** P2 F2: the header status over every task: needs_you if any task needs the user, else working/thinking if any runs. */
function aggregateStatus(ts: Record<string, State['status']>, tasks: Record<string, Task>): State['status'] {
  const live = Object.entries(ts).filter(([id]) => ACTIVE.includes(tasks[id]?.state ?? 'done')).map(([, v]) => v);
  if (live.includes('needs_you')) return 'needs_you';
  if (live.includes('working')) return 'working';
  if (live.includes('thinking')) return 'thinking';
  return 'idle';
}

export function reduce(s: State, e: Stamped): State {
  const ts = e.ts;
  const base: State = { ...s, now: Math.max(s.now, ts) };
  const cur = e.task ?? s.currentTaskId; // P2 F2: the event's own task first

  switch (e.t) {
    case 'task_new': {
      const task: Task = { id: e.id, source: e.source === 'user' ? 'user' : 'claude_code', /* P2: mcp/eval show as agent tasks */ kind: e.kind, goal: e.goal, projectDir: e.projectDir, state: 'queued', startedTs: ts };
      const tasks = { ...s.tasks, [e.id]: task };
      const taskOrder = s.taskOrder.includes(e.id) ? s.taskOrder : [...s.taskOrder, e.id];
      return { ...base, tasks, taskOrder, currentTaskId: pickCurrent(tasks, taskOrder) ?? e.id,
        chat: [...s.chat, { kind: 'task', id: `task:${e.id}`, taskId: e.id, ts }] };
    }
    case 'task_state': {
      const t = s.tasks[e.id];
      if (!t) return base;
      const ended = TERMINAL.includes(e.state);
      const runningTs = t.runningTs ?? (e.state === 'running' || e.state === 'needs_user' ? ts : undefined);
      const tasks = { ...s.tasks, [e.id]: { ...t, state: e.state, note: e.note, runningTs, endedTs: ended ? (t.endedTs ?? ts) : t.endedTs } };
      return { ...base, tasks, currentTaskId: pickCurrent(tasks, s.taskOrder) };
    }
    case 'task_result': {
      const t = s.tasks[e.id];
      const tasks = t ? { ...s.tasks, [e.id]: { ...t, result: { summary: e.summary, data: e.data, ms: e.ms, domains: e.domains } } } : s.tasks;
      const domainRuns = { ...s.domainRuns };
      for (const d of e.domains) domainRuns[d] = [...(domainRuns[d] ?? []), e.ms];
      return { ...base, tasks, domainRuns, chat: [...s.chat, { kind: 'result', id: `result:${e.id}`, taskId: e.id, ts }] };
    }
    case 'ask':
      return { ...base, asks: [...s.asks.filter((a) => a.id !== e.id), { ...e, ts, resolved: false }] };
    case 'ask_resolved':
      return { ...base, asks: s.asks.map((a) => (a.id === e.id ? { ...a, resolved: true } : a)) };
    case 'user_msg':
      return { ...base, chat: [...s.chat, { kind: 'user', id: e.msgId, text: e.text, files: e.files, ts, ...(e.task ? { taskId: e.task } : {}) }] };
    case 'text_delta': {
      const i = s.chat.findIndex((c) => c.kind === 'assistant' && c.id === e.msgId);
      if (i < 0) return { ...base, chat: [...s.chat, { kind: 'assistant', id: e.msgId, text: e.text, done: false, ts, ...(e.task ? { taskId: e.task } : {}) }] };
      const chat = s.chat.slice();
      const m = chat[i] as Extract<ChatItem, { kind: 'assistant' }>;
      chat[i] = { ...m, text: m.text + e.text };
      return { ...base, chat };
    }
    case 'text_done':
      return { ...base, chat: s.chat.map((c) => (c.kind === 'assistant' && c.id === e.msgId ? { ...c, done: true } : c)) };
    case 'tool_start':
      return { ...base, chat: [...s.chat, { kind: 'tool', id: e.id, toolKind: e.kind, label: e.label, domain: e.domain, ts, ...(e.task ? { taskId: e.task } : {}) }] };
    case 'tool_end':
      return { ...base, chat: s.chat.map((c) => (c.kind === 'tool' && c.id === e.id ? { ...c, ok: e.ok, ms: e.ms } : c)) };
    case 'frame': {
      const frame = { jpegBase64: e.jpegBase64, domain: e.domain, ts, ...(e.task ? { taskId: e.task } : {}) };
      return { ...base, frame, ...(e.task ? { frames: { ...s.frames, [e.task]: frame } } : {}) }; // P2 F2: per task too
    }
    case 'plan': {
      const plan = { title: e.title, steps: e.steps.map((x) => ({ ...x })), taskId: cur };
      return { ...base, plan, ...(cur ? { plans: { ...s.plans, [cur]: plan } } : {}) };
    }
    case 'step': {
      // P2 F2: the step's own task's plan
      const target = e.task ? s.plans[e.task] : s.plan;
      if (!target) return base;
      const next = { ...target, steps: target.steps.map((x) => (x.id === e.id ? { ...x, state: e.state, note: e.note ?? x.note } : x)) };
      const plans = next.taskId ? { ...s.plans, [next.taskId]: next } : s.plans;
      return { ...base, plans, plan: !s.plan || s.plan.taskId === next.taskId ? next : s.plan };
    }
    case 'rung':
      return { ...base, rungs: { ...s.rungs, [e.domain]: e.rung }, rungChangedTs: { ...s.rungChangedTs, [e.domain]: ts } };
    case 'cards':
      return { ...base, cards: [...s.cards.filter((c) => c.id !== e.id), { id: e.id, title: e.title, items: e.items, ts, taskId: cur }] };
    case 'approval': {
      const auto = !!e.purchase?.autoApproved;
      const approvals = [...s.approvals.filter((a) => a.id !== e.id), { ...e, ts, taskId: cur, ...(auto ? { decision: 'approved' as const } : {}) }];
      if (!auto || !e.purchase) return { ...base, approvals };
      // Autopay within limits: no overlay, a receipt row in the transcript and a toast.
      return {
        ...base, approvals,
        chat: [...s.chat.filter((c) => c.id !== `receipt:${e.id}`), { kind: 'receipt', id: `receipt:${e.id}`, purchase: e.purchase, ts }],
        toasts: [...s.toasts, { id: `toast:${ts}:${s.toasts.length}`, level: 'info', text: autoPaidText(e.purchase), ts }],
      };
    }
    case 'approval_resolved':
      return { ...base, approvals: s.approvals.map((a) => (a.id === e.id ? { ...a, decision: e.decision } : a)) };
    case 'playbook':
      return { ...base, playbooks: [...s.playbooks.filter((p) => p.domain !== e.domain), { domain: e.domain, isNew: e.isNew, ts }] };
    case 'status': {
      if (!e.task) return { ...base, status: e.state };
      // P2 F2: per-task status; the header shows the aggregate over the active tasks
      const taskStatus = { ...s.taskStatus, [e.task]: e.state };
      return { ...base, taskStatus, status: aggregateStatus(taskStatus, s.tasks) };
    }
    case 'toast':
      return { ...base, toasts: [...s.toasts, { id: `toast:${ts}:${s.toasts.length}`, level: e.level, text: e.text, ts }] };
    case 'report':
      return { ...base, reports: { ...s.reports, [e.taskId]: { ...e, ts } } };
    case 'evidence': // P2 B3
      return e.noop ? { ...base, noops: { ...s.noops, [e.id]: true } } : base;
    default:
      return base;
  }
}

/** P2 F2: tasks running or waiting for the user, oldest first. */
export const activeTaskIds = (s: State) => s.taskOrder.filter((id) => ACTIVE.includes(s.tasks[id]?.state));

/**
 * P2 F2: the state as one task's view: its frame, plan, status and transcript (plus items that name no task).
 * Approvals and questions stay global: every task's must be answerable from any view.
 */
export function focusView(s: State, picked: string | undefined): State {
  // nothing picked: with several active tasks, the newest active one (as the header shows); with one, everything
  const focus = picked ?? (activeTaskIds(s).length >= 2 ? s.currentTaskId : undefined);
  if (!focus || !s.tasks[focus]) {
    // one task at a time: the whole transcript as before, but the live view and plan are the current task's (after a
    // parallel phase the latest frame/plan may belong to a task that already ended)
    const cur = s.currentTaskId;
    if (!cur) return s;
    const frame = s.frames[cur] ?? (s.frame && !s.frame.taskId ? s.frame : s.frame?.taskId === cur ? s.frame : undefined);
    const plan = s.plans[cur] ?? (s.plan && (!s.plan.taskId || s.plan.taskId === cur) ? s.plan : undefined);
    return frame === s.frame && plan === s.plan ? s : { ...s, frame, plan };
  }
  return {
    ...s,
    currentTaskId: focus,
    frame: s.frames[focus] ?? (s.frame && !s.frame.taskId ? s.frame : undefined), // unnamed frames (no task stamped) still show
    plan: s.plans[focus] ?? (s.plan?.taskId === focus ? s.plan : undefined),
    status: s.taskStatus[focus] ?? s.status,
    chat: s.chat.filter((c) => (c.kind === 'task' || c.kind === 'result' ? c.taskId === focus : c.kind === 'receipt' || !c.taskId || c.taskId === focus)),
    cards: s.cards.filter((c) => !c.taskId || c.taskId === focus),
  };
}

/** Approvals still waiting for a decision. */
export const pendingApprovals = (s: State) => s.approvals.filter((a) => !a.decision);
/** Hand-off / question cards still waiting. */
export const openAsks = (s: State) => s.asks.filter((a) => !a.resolved);
/** Approval that a human actually decided (not autopay). */
export const humanDecided = (a: Approval) => !!a.decision && !a.purchase?.autoApproved;
