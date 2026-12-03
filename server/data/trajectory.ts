// C2 (M4): the trajectory recorder. One record per task (contracts/trajectory.ts, WINNERS.md "Data schema v1") in
// AUTOPILOT_HOME/data/trajectories/YYYY-MM/<taskId>.json. Registered once from server/plugins.ts.
//
// Inputs: TaskHooks (delegate mode via operator.ts, hands mode via hands.ts, flow replay via learn/replay.ts) and the
// bus (asks, approvals, replay, evidence), attached through onRuntime. In memory it keeps a raw view of each step; every
// flush builds the record from it through ONE scrub pass (server/data/scrub.ts) and the fail-closed secret check
// (store.ts writeRecord). Privacy rules (docs/DATA.md):
//   - values only as placeholders; internal and non-browser tools: name and ok flag only (no input, no output)
//   - nothing observed while a hand-off / payment / bank / setup ask is open, for two steps after a hand-off closes,
//     and from the first card placeholder / purchase request / payment ask to the end of the task
//   - opt-out: settings.json {"data":{"record":false}} or AUTOPILOT_DATA_RECORD=0
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { TrajAction, TrajApproval, TrajectoryRecord, TrajStep, FailureCode } from '../../contracts/trajectory.js';
import type { RecordedEvent } from '../../contracts/events.js';
import type { Bus, Task, TaskControl, TaskStats } from '../types.js';
import { REPO_ROOT, paths } from '../config.js';
import { registerHooks } from '../hooks.js';
import { onRuntime } from '../runtime.js';
import { BROWSER_OUT_DIR } from '../wallet.js';
import { codeOf, pageUrlOf, parseLocatorCode, parseSnapshot, snapshotOf } from '../learn/locator.js';
import { goalParams, inferIntent } from '../learn/placeholders.js';
import { OUTCOMES_FILE } from '../outcomes.js';
import { createScrubber, loadSecretSet, REDACTION_VERSION, type Scrubber, type SecretSet } from './scrub.js';
import { dataSettings, pruneBlobs, syncVerdicts, verdictOf, writeBlob, writeRecord } from './store.js';

const log = (...a: unknown[]) => console.error('[data]', ...a);

const BROWSER = /^mcp__[^_]*(?:playwright|browser)[^_]*__(?:browser_)?([a-z_]+)$/i;
const INTERNAL = /^mcp__autopilot__([a-z_]+)$/i;
const HUMAN_ASKS = new Set(['handoff', 'payment', 'bank_approval', 'setup']);
const PAYMENT_ASKS = new Set(['payment', 'bank_approval']);
const CARD_PH = /\{\{\s*card\s*:/i;
const PH_KEEP = /^\{\{\s*(profile|vault|card|task|inbox)[.:][^{}]{1,80}\}\}$/;
// a bare letter is NOT a key name (a secret typed key by key would be stored); only with a modifier
const KEY_NAME = /^(?:(?:(?:Control|Shift|Alt|Meta)\+)*(?:Enter|Tab|Escape|Backspace|Delete|Space|Home|End|PageUp|PageDown|Arrow(?:Up|Down|Left|Right)|F\d{1,2})|(?:(?:Control|Alt|Meta)\+)+[A-Za-z])$/;

/** Error text without Playwright's call log, quoted strings (typed values) or HTML fragments (page content). */
export function errorShape(e: string): string {
  return e.split(/\r?\n\s*Call log:/i)[0]
    .replace(/<([a-z][\w-]*)\b[^>]{0,2000}>[\s\S]{0,4000}?<\/\1\s*>/gi, '<…>') // element with its text
    .replace(/<[^>]{0,2000}>/g, '<…>')
    .replace(/(['"`])(?:\\.|(?!\1)[^\\\n]){0,2000}\1/g, "'…'")
    .replace(/\s+/g, ' ').trim();
}
const INTERACTIVE = new Set(['button', 'link', 'textbox', 'combobox', 'checkbox', 'radio', 'menuitem', 'tab', 'option', 'searchbox', 'spinbutton', 'switch', 'slider', 'listbox']);
const EXCERPT_MAX = 40;
const EXCERPT_CHARS = 1500;
const BLOB_MAX = 100_000;
const FLUSH_MS = 1500;

type RawResult = { ok: boolean; error?: string; url?: string; title?: string; yaml?: string; code?: string };
type RawStep = {
  idx: number; ts: number; id: string; tool: string; short: string; kind: 'browser' | 'internal' | 'other';
  input?: Record<string, unknown>; source: TrajStep['source']; human: boolean; payment: boolean; skipObs: boolean;
  /** ref -> role/name from the latest snapshot when the action was made */
  refs?: Record<string, { role: string; name: string }>;
  result?: RawResult; noop?: boolean; ms?: number; t0: number;
  /** the scrubbed step, once its result is in (and the set it was scrubbed with) */
  built?: { step: TrajStep; human: boolean; payment: boolean }; builtFor?: SecretSet;
};

type Live = {
  taskId: string;
  task: Task;
  ctl?: TaskControl;
  startedAt: number;
  mode: 'hands' | 'delegate';
  rulesHash?: string;
  steps: RawStep[];
  pending: Map<string, RawStep>;
  approvals: Map<string, TrajApproval>;
  humanOpen: Set<string>;
  payment: boolean;
  skipObs: number;
  refMap: Map<string, { role: string; name: string }>;
  flow?: TrajectoryRecord['flow'];
  costUsd?: number;
  outcome?: TrajectoryRecord['outcome'];
  ended: boolean;
  set: Promise<SecretSet>;
  timer?: NodeJS.Timeout;
  chain: Promise<void>;
  blobs: boolean;
};

const live = new Map<string, Live>();
let current: string | null = null; // the running task (approval events carry no task id)

const VERSION = (() => { try { return String(JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version); } catch { return '0'; } })();
const sha16 = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);

function textOf(block: unknown): string {
  const c = (block as { content?: unknown })?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((x) => (x && typeof x === 'object' && (x as { type?: string }).type === 'text' ? String((x as { text?: unknown }).text ?? '') : '')).join('\n');
  return '';
}

function readSnapshotFile(link: string): string | undefined {
  const dir = path.resolve(BROWSER_OUT_DIR());
  const f = path.join(dir, path.basename(link));
  try { const st = fs.statSync(f); if (st.isFile() && st.size < 5_000_000 && /\.ya?ml$/i.test(f)) return fs.readFileSync(f, 'utf8'); } catch { /* swept */ }
  return undefined;
}

export function actionOf(kind: RawStep['kind'], short: string): TrajAction {
  if (kind === 'browser') {
    if (/^navigate/.test(short)) return 'navigate';
    if (short === 'click') return 'click';
    if (short === 'type' || short === 'fill_form') return 'type';
    if (short === 'select_option') return 'select';
    if (short === 'press_key') return 'press';
    if (/scroll|mouse_wheel/.test(short)) return 'scroll';
    if (short === 'wait_for') return 'wait';
    if (short === 'snapshot' || short === 'take_screenshot') return 'snapshot';
    return 'other';
  }
  if (kind === 'internal') {
    if (short === 'request_purchase') return 'request_purchase';
    if (short === 'ask_user') return 'ask_user';
    if (short === 'finish_task' || short === 'finish') return 'finish';
    if (short === 'read_product') return 'read_product';
    if (/^(find|extract|read)/.test(short)) return 'extract';
  }
  return 'tool';
}

function humanNow(l: Live): boolean {
  if (l.humanOpen.size) return true;
  const t = l.ctl?.task;
  return !!t && t.state === 'needs_user' && !!t.question && HUMAN_ASKS.has(String(t.question.kind));
}

function track(task: Task, ctl?: TaskControl): Live | undefined {
  if (live.has(task.id)) return live.get(task.id);
  let settings;
  try { settings = dataSettings(); } catch { return undefined; }
  if (!settings.record) return undefined;
  let rulesHash: string | undefined;
  try { rulesHash = sha16(fs.readFileSync(paths.claudeMd, 'utf8').replace(/\r\n/g, '\n')); } catch { /* none */ }
  const l: Live = {
    taskId: task.id, task, ...(ctl ? { ctl } : {}), startedAt: task.startedAt ?? Date.now(), mode: 'delegate',
    ...(rulesHash ? { rulesHash } : {}), steps: [], pending: new Map(), approvals: new Map(), humanOpen: new Set(),
    payment: false, skipObs: 0, refMap: new Map(), ended: false, set: loadSecretSet(), chain: Promise.resolve(), blobs: settings.blobs,
  };
  live.set(task.id, l);
  current = task.id;
  while (live.size > 20) { const k = live.keys().next().value!; if (k === current) break; live.delete(k); }
  return l;
}

// ---------------------------------------------------------------- hooks

export function onTaskStart(ctl: TaskControl) { track(ctl.task, ctl); }

export function onToolUse(taskId: string, id: string, name: string, input: Record<string, unknown>) {
  const l = live.get(taskId);
  if (!l || l.ended) return;
  if (id.startsWith('hands_')) l.mode = 'hands';
  const b = BROWSER.exec(name);
  const i = INTERNAL.exec(name);
  const kind: RawStep['kind'] = b ? 'browser' : i ? 'internal' : 'other';
  const short = b ? b[1] : i ? i[1] : name.replace(/^mcp__.+?__/, '').slice(0, 40);
  const raw = JSON.stringify(input ?? {});
  if (CARD_PH.test(raw) || (kind === 'internal' && short === 'request_purchase')) l.payment = true;
  const human = humanNow(l);
  let skipObs = false;
  if (l.skipObs > 0 && kind === 'browser') { skipObs = true; l.skipObs--; }
  const refs: Record<string, { role: string; name: string }> = {};
  if (kind === 'browser') for (const r of [input?.ref, input?.target]) if (typeof r === 'string' && l.refMap.has(r)) refs[r] = l.refMap.get(r)!;
  const step: RawStep = {
    idx: l.steps.length, ts: Date.now(), id, tool: name, short, kind,
    ...(kind === 'browser' ? { input: JSON.parse(raw) } : {}),
    source: human ? 'human' : id.startsWith('replay_') ? 'replay' : 'model',
    human, payment: l.payment, skipObs, ...(Object.keys(refs).length ? { refs } : {}), t0: Date.now(),
  };
  l.steps.push(step);
  l.pending.set(id, step);
}

export function onToolResult(taskId: string, id: string, block: unknown) {
  const l = live.get(taskId);
  if (!l) return;
  const step = l.pending.get(id);
  const text = textOf(block);
  const isError = !!(block as { is_error?: boolean })?.is_error || /^\s*### Error/.test(text);
  // keep the ref map current from any browser result (snapshots name the refs the next action uses)
  let yaml: string | undefined;
  if (!step || step.kind === 'browser') {
    const snap = snapshotOf(text);
    yaml = snap.yaml ?? (snap.file ? readSnapshotFile(snap.file) : undefined);
    if (yaml) { try { l.refMap = new Map(parseSnapshot(yaml).map((e) => [e.ref, { role: e.role, name: e.name }])); } catch { /* keep */ } }
  }
  if (!step) return;
  l.pending.delete(id);
  step.ms = Date.now() - step.t0;
  // a hand-off may have opened while this call ran (parallel snapshot + ask_user): nothing of it is kept then
  if (!step.human && humanNow(l)) { step.human = true; step.source = 'human'; }
  if (l.ended) { // a late result (hands mode's finish_task arrives after onTaskEnd): record it and write again
    if (step.kind !== 'browser') step.result = { ok: !isError };
    void flush(l);
    if (step.kind !== 'browser') return;
  }
  if (step.kind !== 'browser') { step.result = { ok: !isError }; schedule(l); return; }
  const r: RawResult = { ok: !isError };
  if (isError) r.error = text.replace(/^\s*### Error\s*/, '').split(/\n### /)[0];
  const url = pageUrlOf(text);
  if (url) r.url = url;
  const title = /(?:^|\n)[ \t]*-[ \t]*Page Title:[ \t]*(.*)/i.exec(text)?.[1];
  if (title) r.title = title.trim();
  if (yaml) r.yaml = yaml;
  const code = codeOf(text);
  if (code) r.code = code.split('\n')[0];
  // payment window: also when the page itself is the wallet's hidden payment page (input had a card placeholder)
  step.result = r;
  schedule(l);
}

export function onUsage(taskId: string, costUsd: number | undefined) {
  const l = live.get(taskId);
  if (l && typeof costUsd === 'number') l.costUsd = costUsd;
}

export function onTaskEnd(task: Task, stats: TaskStats) {
  const l = live.get(task.id);
  if (!l) return;
  l.task = task;
  l.ended = true;
  const human = [...l.approvals.values()].some((a) => a.decision === 'open' && HUMAN_ASKS.has(a.kind));
  const status: NonNullable<TrajectoryRecord['outcome']>['status'] = task.state === 'done' ? 'success' : human ? 'handed_off' : task.state === 'cancelled' ? 'aborted' : 'fail';
  const failedIdx = [...l.steps].reverse().find((s) => s.result && !s.result.ok)?.idx;
  l.outcome = {
    status,
    ...(status !== 'success' ? { failure: { code: failureCode(task.state, task.summary ?? '', l.steps), ...(failedIdx !== undefined ? { step_idx: failedIdx } : {}) } } : {}),
    ...(task.summary ? { note: task.summary } : {}),
    stats: {
      ms: Math.max(0, (task.endedAt ?? Date.now()) - (task.startedAt ?? task.createdAt)) || stats.ms,
      ...(l.mode === 'hands' ? { tool_calls: stats.modelCalls } : { model_calls: stats.modelCalls }),
      ...(stats.costUsd !== undefined ? { cost_usd: stats.costUsd } : l.costUsd !== undefined ? { cost_usd: l.costUsd } : {}),
      steps: l.steps.length,
      ...(stats.replayed !== undefined ? { replayed: stats.replayed } : {}),
      ...(stats.repaired !== undefined ? { repaired: stats.repaired } : {}),
    },
    ...(task.source === 'eval' ? { eval: true } : {}),
  };
  if (l.timer) clearTimeout(l.timer);
  // values saved during the task (sign-up password, store_secret) and a wallet unlocked meanwhile join the final check
  l.set = loadSecretSet();
  if (current === task.id) current = null;
  void flush(l).finally(() => {
    // keep the state a little longer: hands mode delivers finish_task's result after onTaskEnd (flushed again then)
    const t = setTimeout(() => { if (live.get(task.id) === l) live.delete(task.id); }, 5000);
    t.unref?.();
  });
}

export function failureCode(state: string, summary: string, steps: { result?: { ok: boolean; error?: string } }[] = []): FailureCode {
  if (state === 'cancelled') return 'cancelled';
  const s = `${summary}\n${steps.filter((x) => x.result && !x.result.ok).map((x) => x.result!.error ?? '').join('\n')}`;
  if (/captcha|bot check|cloudflare|are you human|robot|blocked by|access denied/i.test(s)) return 'wall';
  if (/time[ds]? ?out|timeout/i.test(s)) return 'timeout';
  if (/sold out|out of stock|utsolgt|not in stock|unavailable/i.test(s)) return 'sold_out';
  if (/budget|over (the )?(cap|limit|max)|too expensive|exceeds|above the (approved|max)/i.test(s)) return 'price_over_cap';
  if (/injection|suspicious instruction|ignored (the )?instructions/i.test(s)) return 'injection_blocked';
  if (/denied|declined by (the )?user|user (said|chose) no|not approved/i.test(s)) return 'user_denied';
  if (/log ?in|sign ?in|password|credential|logged out/i.test(s)) return 'login';
  if (/strict mode|intercepts pointer|not visible|no element|element .*not found|could not find|timeout .*locator|ref .*not found/i.test(s)) return 'selector_drift';
  if (/\b5\d\d\b|server error|site (is )?down|bad gateway|service unavailable/i.test(s)) return 'site_error';
  if (/model|overloaded|rate limit|api error/i.test(s)) return 'model_error';
  return 'unknown';
}

// ---------------------------------------------------------------- bus

function onEvent(e: RecordedEvent) {
  try {
    switch (e.t) {
      case 'task_state':
        if (e.state === 'running') current = e.id;
        return;
      case 'ask': {
        const l = live.get(e.taskId);
        if (!l) return;
        const kind = (e.kind ?? 'question') as TrajApproval['kind'];
        l.approvals.set(e.id, { kind, ts: e.ts, decision: 'open' });
        if (HUMAN_ASKS.has(kind)) l.humanOpen.add(e.id);
        if (PAYMENT_ASKS.has(kind)) l.payment = true;
        return;
      }
      case 'ask_resolved':
        for (const l of live.values()) {
          const a = l.approvals.get(e.id);
          if (!a) continue;
          a.decision = 'answered';
          a.latency_ms = Math.max(0, e.ts - a.ts);
          if (l.humanOpen.delete(e.id) && a.kind === 'handoff') l.skipObs = 2; // the next page shows what the human did
        }
        return;
      case 'approval': {
        const l = current ? live.get(current) : undefined;
        if (!l) return;
        l.approvals.set(e.id, { kind: e.purchase ? 'purchase' : 'approval', ts: e.ts, decision: 'open' });
        if (e.purchase) l.payment = true;
        return;
      }
      case 'approval_resolved':
        for (const l of live.values()) {
          const a = l.approvals.get(e.id);
          if (!a) continue;
          a.decision = e.decision;
          a.latency_ms = Math.max(0, e.ts - a.ts);
        }
        return;
      case 'evidence':
        for (const l of live.values()) { const s = l.steps.find((x) => x.id === e.id); if (s) s.noop = e.noop; }
        return;
      case 'replay': {
        const l = live.get(e.taskId);
        if (!l) return;
        if (!l.flow || l.flow.id !== e.flowId || l.flow.version !== e.version) l.flow = { id: e.flowId, version: e.version, replayed: false, repaired: false };
        if (e.state === 'done') l.flow.replayed = true;
        if (e.state === 'repair') l.flow.repaired = true;
        return;
      }
      default:
    }
  } catch (err) { log('event failed', (err as Error).message); }
}

/** Subscribe to the bus (daemon: from onRuntime; tests: directly). Returns unsubscribe. */
export function attachBus(bus: Pick<Bus, 'subscribe'>): () => void { return bus.subscribe(onEvent); }

// ---------------------------------------------------------------- building the record (the ONE scrub pass)

function valueOf(step: RawStep, s: Scrubber, params: Record<string, string>): { value?: string | string[]; fieldNames?: string[] } {
  const inp = step.input ?? {};
  const ph = (v: unknown): string => {
    if (typeof v !== 'string') return v === undefined || v === null ? '{{empty}}' : '{{literal}}';
    const t = v.trim();
    if (PH_KEEP.test(t)) return s.text(t).slice(0, 100);
    for (const [k, p] of Object.entries(params)) if (p && p.trim().toLowerCase() === t.toLowerCase()) return `{{task.${k}}}`;
    return s.placeholder(t);
  };
  switch (step.short) {
    case 'navigate': return typeof inp.url === 'string' ? { value: s.url(inp.url) ?? '{{literal}}' } : {};
    case 'type': return { value: ph(inp.text) };
    case 'fill_form': {
      const fields = Array.isArray(inp.fields) ? (inp.fields as Record<string, unknown>[]) : [];
      return { value: fields.map((f) => ph(f?.value)), fieldNames: fields.map((f) => (typeof f?.name === 'string' ? f.name : '')) };
    }
    case 'select_option': return { value: (Array.isArray(inp.values) ? inp.values : [inp.values]).map(ph) };
    case 'press_key': return { value: typeof inp.key === 'string' && KEY_NAME.test(inp.key) ? inp.key : '{{literal}}' };
    default: return {};
  }
}

function excerptOf(yaml: string, s: Scrubber): string[] {
  const out: string[] = [];
  let chars = 0;
  let entries: { role: string; name: string }[] = [];
  try { entries = parseSnapshot(yaml); } catch { return out; }
  for (const e of entries) {
    if (!INTERACTIVE.has(e.role) || !e.name) continue;
    const n = s.text(e.name.replace(/\s+/g, ' ').trim());
    if (!n || n.length > 60) continue;
    const line = `${e.role}: ${n}`;
    if (chars + line.length > EXCERPT_CHARS) break;
    out.push(line);
    chars += line.length;
    if (out.length >= EXCERPT_MAX) break;
  }
  return out;
}

const cap = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** Build the scrubbed record from the live state. Pure apart from blob writes. Exported for tests. */
/** Re-scrub an already built step's free-text fields with a newer secret set (final flush). */
function rescrub(st: TrajStep, s: Scrubber): TrajStep {
  const o: TrajStep = JSON.parse(JSON.stringify(st));
  if (o.target?.name) o.target.name = s.text(o.target.name);
  if (o.target?.element) o.target.element = s.text(o.target.element);
  if (o.result.error) o.result.error = s.text(o.result.error);
  if (o.obs?.title) o.obs.title = s.text(o.obs.title);
  if (o.obs?.url) o.obs.url = s.text(o.obs.url);
  if (o.obs?.excerpt) o.obs.excerpt = o.obs.excerpt.map((x) => s.text(x));
  if (typeof o.value === 'string' && !/^\{\{[^{}]*\}\}$/.test(o.value)) o.value = s.text(o.value);
  return o;
}

/** Input values in a snapshot ('- textbox "Name" [ref=e5]: typed text') are cut before a blob is stored. */
const stripInputValues = (yaml: string) => yaml.replace(/^(\s*-\s+(?:textbox|combobox|searchbox|spinbutton|slider)\b[^\n]*?)(?::[^\n]*)$/gim, '$1');

type BuiltStep = { step: TrajStep; human: boolean; payment: boolean };

function buildStep(l: Live, st: RawStep, s: Scrubber, set: SecretSet, params: Record<string, string>, blobs: { hash: string; text: string }[]): BuiltStep {
  const out: TrajStep = { idx: st.idx, ts: st.ts, tool: st.short, action: st.human ? 'wait_for_human' : actionOf(st.kind, st.short), source: st.source, result: { ok: st.result?.ok ?? false } };
  if (st.ms !== undefined) out.ms = st.ms;
  if (!st.result) out.result = { ok: false, error: 'no result (task ended first)' };
  if (st.kind !== 'browser') return { step: out, human: false, payment: false }; // internal / other tools: name and ok flag only
  if (st.human) return { step: out, human: true, payment: false }; // nothing about what the human did
  out.evidence_ref = `runs/${l.taskId}/evidence.jsonl#${st.id}`;
  if (st.noop !== undefined) out.result.noop = st.noop;
  // payment window and the steps right after a hand-off: action type and placeholders only
  const quiet = st.payment || st.skipObs;
  const loc = parseLocatorCode(st.result?.code);
  const ref = st.refs ? Object.values(st.refs)[0] : undefined;
  const role = loc?.kind === 'role' ? loc.role : loc ? loc.kind : ref?.role;
  const name = loc ? loc.value : ref?.name;
  const element = typeof st.input?.element === 'string' ? st.input.element : undefined;
  const target: NonNullable<TrajStep['target']> = {};
  if (role) target.role = cap(s.text(role), 30);
  if (name && !quiet) target.name = cap(s.text(name), 80);
  if (element && !quiet) target.element = cap(s.text(element), 80);
  if (loc?.frameSelectors.length) target.frame = true;
  const v = valueOf(st, s, params);
  if (v.fieldNames?.some(Boolean) && !quiet) target.name = cap(v.fieldNames.map((n) => s.text(n)).join(' | '), 120);
  if (Object.keys(target).length) out.target = target;
  if (v.value !== undefined) out.value = v.value;
  if (st.result?.error) out.result.error = quiet ? 'error' : cap(s.text(errorShape(st.result.error)), 300);
  if (quiet) return { step: out, human: false, payment: st.payment };
  const r = st.result;
  if (r) {
    const obs: NonNullable<TrajStep['obs']> = {};
    const u = s.url(r.url);
    if (u) obs.url = u;
    if (r.title) { const t = cap(s.text(r.title), 60); obs.title = t; obs.titleHash = sha16(t); }
    if (r.yaml) {
      obs.snapHash = sha16(r.yaml); // same hash B3's evidence log uses (joins the two)
      const ex = excerptOf(r.yaml, s);
      if (ex.length) obs.excerpt = ex;
      if (l.blobs) {
        const text = s.text(stripInputValues(r.yaml.slice(0, BLOB_MAX)));
        const hash = createHash('sha256').update(text).digest('hex');
        blobs.push({ hash, text });
        obs.blob = hash;
      }
    }
    if (Object.keys(obs).length) out.obs = obs;
  }
  return { step: out, human: false, payment: false };
}

/** Build the scrubbed record from the live state (steps built once, cached; re-scrubbed if the secret set changed). */
export function buildRecord(l: Live, set: SecretSet): { rec: TrajectoryRecord; dropped: { human: number; payment: number }; blobs: { hash: string; text: string }[] } {
  const s = createScrubber(set);
  const params = goalParams(l.task.goal, l.task.params as Record<string, unknown> | undefined);
  const dropped = { human: 0, payment: 0 };
  const blobs: { hash: string; text: string }[] = [];
  const steps: TrajStep[] = l.steps.map((st) => {
    let b: BuiltStep;
    if (st.built && st.builtFor === set) b = st.built;
    else if (st.built) { b = { ...st.built, step: rescrub(st.built.step, s) }; st.built = b; st.builtFor = set; }
    else {
      b = buildStep(l, st, s, set, params, blobs);
      if (st.result) { st.built = b; st.builtFor = set; if (!l.blobs && st.result.yaml) delete st.result.yaml; } // done: drop the raw page
    }
    if (b.human) dropped.human++;
    if (b.payment) dropped.payment++;
    return b.step;
  });
  const t = l.task;
  const site = (() => { const d = t.site ?? t.domains?.[0]; try { return d ? new URL(/^https?:/.test(d) ? d : `https://${d}`).hostname.replace(/^www\./, '') : undefined; } catch { return undefined; } })();
  const rec: TrajectoryRecord = {
    schema: 'ap.traj/1',
    run_id: l.taskId,
    started_at: new Date(l.startedAt).toISOString(),
    ...(l.ended ? { ended_at: new Date(t.endedAt ?? Date.now()).toISOString() } : {}),
    state: l.ended ? 'ended' : 'running',
    autopilot_version: VERSION,
    ...(l.rulesHash ? { rules_hash: l.rulesHash } : {}),
    mode: l.mode,
    task: {
      goal: cap(s.text(t.goal.replace(/https?:\/\/\S+/g, (m) => s.url(m) ?? '{{url}}')), 400),
      intent: inferIntent(t.goal, t.intent),
      ...(site ? { site: s.text(site) } : {}),
      source: t.source, kind: t.kind,
      ...(t.dryRun ? { dry_run: true } : {}),
    },
    steps,
    approvals: [...l.approvals.values()].map((a) => ({ ...a })),
    ...(l.flow ? { flow: { ...l.flow, id: s.text(l.flow.id) } } : {}),
    ...(l.outcome ? { outcome: { ...l.outcome, ...(l.outcome.note ? { note: cap(s.text(l.outcome.note.replace(/\s+/g, ' ')), 200) } : {}) } } : {}),
    labels: { user_rating: l.ended ? verdictOf(l.taskId) : null },
    privacy: {
      redaction_version: REDACTION_VERSION, share_ok: false, dropped: { human_steps: dropped.human, payment_steps: dropped.payment },
      ...(set.walletUnavailable ? { card_check: 'pattern_only' as const } : {}),
    },
  };
  return { rec, dropped, blobs };
}

function schedule(l: Live) {
  if (l.ended) return;
  if (l.timer) clearTimeout(l.timer);
  l.timer = setTimeout(() => { void flush(l); }, FLUSH_MS);
  l.timer.unref?.();
}

/** Serialize writes per task; never throws. Blobs are written only after the record passed the secret check. */
export function flush(l: Live): Promise<void> {
  l.chain = l.chain.then(async () => {
    try {
      const set = await l.set;
      const { rec, blobs } = buildRecord(l, set);
      const w = writeRecord(rec, set);
      if (!w.ok) { log(`trajectory for ${l.taskId} NOT written: a known ${w.hit?.tag} value survived scrubbing (field ${w.hit?.field})`); return; }
      for (const b of blobs) writeBlob(b.text, set);
      if (l.blobs) pruneBlobs();
    } catch (e) { log(`could not write the trajectory for ${l.taskId}:`, (e as Error).message); }
  });
  return l.chain;
}

/** Wait for pending writes of a task (tests, CLI). */
export async function settled(taskId?: string): Promise<void> {
  for (const l of [...live.values()]) if (!taskId || l.taskId === taskId) await l.chain;
}

/** Live state of a task (tests). */
export const liveState = (taskId: string) => live.get(taskId);

// ---------------------------------------------------------------- registration

registerHooks({
  onTaskStart(ctl) { try { onTaskStart(ctl); } catch (e) { log('start failed', (e as Error).message); } },
  onToolUse(taskId, id, name, input) { onToolUse(taskId, id, name, input); },
  onToolResult(taskId, id, block) { onToolResult(taskId, id, block); },
  onUsage(taskId, costUsd) { onUsage(taskId, costUsd); },
  onTaskEnd(task, stats) { onTaskEnd(task, stats); },
});

if (!process.env.AUTOPILOT_DATA_NO_RUNTIME) {
  onRuntime(({ bus }) => {
    attachBus(bus);
    const s = dataSettings();
    log(s.record
      ? `trajectory recording is on (local only, ${path.join(paths.home, 'data')}; placeholders, no typed values). Turn off: settings.json {"data":{"record":false}}`
      : 'trajectory recording is off (settings.json data.record=false)');
    // the user's thumbs up/down lands in runs/outcomes.jsonl (outcomes.ts); copy it into the records
    try {
      fs.watchFile(OUTCOMES_FILE(), { interval: 5000, persistent: false }, () => { try { syncVerdicts(); } catch (e) { log('verdict sync failed', (e as Error).message); } });
    } catch { /* no watch support */ }
  });
}
