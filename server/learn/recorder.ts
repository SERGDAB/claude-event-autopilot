// P2 B2: the recorder. Through TaskHooks it keeps, per task and in memory only, one RecordedAction per browser action:
// the model's RAW input (placeholders as written), the locator Playwright MCP reports ("Ran Playwright code", call
// arguments dropped), the frame chain, URL before/after, ok, ms, and the role+name pairs visible before/after (from
// the snapshots) for postconditions. Synthetic replay steps (ids "replay_…") are not recorded.
import fs from 'node:fs';
import path from 'node:path';
import type { FrameRef } from '../../contracts/flow.js';
import type { ActionTrace } from '../types.js';
import { BROWSER_OUT_DIR } from '../wallet.js';
import { getBrowserHost, browserHostLaunched } from '../browser-host.js';
import { isIsolated, sessionContextFor } from '../sessions.js'; // P2 F2
import { codeOf, frameHints, pageUrlOf, parseLocatorCode, parseSnapshot, snapshotOf, type Pair, type RefEntry } from './locator.js';

export const BROWSER_TOOL = /^mcp__[^_]*playwright[^_]*__browser_([a-z_]+)$/;
/** Tools whose results we turn into flow steps (others are reads, or rejected at compile time). */
const READ_TOOLS = new Set(['snapshot', 'take_screenshot', 'wait_for', 'tabs', 'console_messages', 'network_requests', 'network_request', 'find', 'resize', 'hover', 'emulate_media', 'close']);
export const REPLAY_ID = /^replay_/;

export type RecordedAction = ActionTrace & {
  seq: number;
  /** Short tool name: navigate, click, type, fill_form, select_option, press_key, ... */
  short: string;
  /** Frames after the top page (iframe chain), origin filled from the live page when it could be read. */
  frames?: FrameRef[];
  /** Role/name of the refs in the input (target, fields[].target), from the latest snapshot. */
  refs?: Record<string, Pair>;
  /** Top-page role/name pairs visible before and after the action (iframe elements excluded). */
  before?: Pair[];
  after?: Pair[];
  /** P2 M3: when the action started (ms; compared with the clean start, never stored). */
  at?: number;
};

export interface TaskRecording {
  taskId: string;
  actions: RecordedAction[];
  /** Approved purchase seen when the model called finish_task (purchase state is gone by onTaskEnd). */
  purchaseApproved: boolean;
  finishCalled: boolean;
  /** flow_run was used in this task (its end-of-task compile is skipped). */
  usedFlow: boolean;
  seq: number;
  pending: Map<string, RecordedAction & { t0: number; frameTree?: Promise<FrameNode[] | undefined> }>;
  refMap: Map<string, Pair>;
  lastPairs?: Pair[];
  lastUrl?: string;
  /** Frame-origin lookups still running (compile awaits them). */
  work: Promise<void>[];
  /** P2 M3: actions recorded before the operator first reported a failed step (a failing run learns only up to there). */
  failSeq?: number;
}

const tasks = new Map<string, TaskRecording>();

export function recording(taskId: string): TaskRecording {
  let r = tasks.get(taskId);
  if (!r) {
    r = { taskId, actions: [], purchaseApproved: false, finishCalled: false, usedFlow: false, seq: 0, pending: new Map(), refMap: new Map(), work: [] };
    tasks.set(taskId, r);
    while (tasks.size > 20) tasks.delete(tasks.keys().next().value!);
  }
  return r;
}
export const dropRecording = (taskId: string) => { tasks.delete(taskId); };

/** Successful model actions recorded after sequence number `seq` (for flow_repair). */
export function actionsSince(taskId: string, seq: number): RecordedAction[] {
  return (tasks.get(taskId)?.actions ?? []).filter((a) => a.seq > seq && a.ok);
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v ?? {}));
const topPairs = (entries: RefEntry[]): Pair[] => { const pre = (r: string) => /^(f\d+)?/.exec(r)![0]; const top = pre(entries[0]?.ref ?? ''); return entries.filter((e) => e.name && pre(e.ref) === top).map(({ role, name, url, land }) => ({ role, name, ...(url !== undefined ? { url } : {}), ...(land ? { land } : {}) })); }; // P2 M4: top page = the snapshot root's frame prefix (reused browsers prefix top refs too, "f5e1"); P2 M3: + a link's url and landmark (memory only)

function textOf(block: unknown): string {
  const c = (block as { content?: unknown })?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((x) => (x && typeof x === 'object' && (x as { type?: string }).type === 'text' ? String((x as { text?: unknown }).text ?? '') : '')).join('\n');
  return '';
}

function readSnapshotFile(link: string): string | undefined {
  // Only Playwright MCP's own output dir (the link is relative to the server's cwd).
  const dir = path.resolve(BROWSER_OUT_DIR());
  const direct = path.resolve(process.cwd(), link);
  const f = path.dirname(direct) === dir ? direct : path.join(dir, path.basename(link));
  try {
    const st = fs.statSync(f);
    if (st.isFile() && st.size < 5_000_000 && /\.ya?ml$/i.test(f)) return fs.readFileSync(f, 'utf8');
  } catch { /* gone (swept) */ }
  return undefined;
}

function refsOf(input: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (typeof input.target === 'string') out.push(input.target);
  if (typeof input.ref === 'string') out.push(input.ref);
  if (Array.isArray(input.fields)) for (const f of input.fields as Record<string, unknown>[]) if (typeof f?.target === 'string') out.push(f.target);
  return out;
}

type FrameNode = { title?: string; name?: string; origin: string; children: FrameNode[] };

/**
 * Snapshot the page's iframe tree (title, name, origin) BEFORE an action inside an iframe runs, so a payment frame that
 * navigates to 3-D Secure during the action is still recorded with the origin the model acted on.
 */
async function captureFrames(pageUrl: string | undefined, taskId?: string): Promise<FrameNode[] | undefined> {
  // P2 F2: an isolated task's frames are in its own context (never the shared profile's page)
  const iso = sessionContextFor(taskId);
  if (!iso && isIsolated(taskId)) return undefined;
  if (!iso && !browserHostLaunched()) return undefined;
  try {
    const ctx = iso ?? await getBrowserHost().context();
    const pages = ctx.pages().filter((p) => !p.isClosed());
    const page = pages.find((p) => p.url() === pageUrl) ?? pages[pages.length - 1];
    if (!page) return undefined;
    const walk = async (f: import('playwright-core').Frame): Promise<FrameNode[]> => Promise.all(f.childFrames().map(async (cf) => {
      const el = await cf.frameElement().catch(() => null);
      const title = (await el?.getAttribute('title').catch(() => null)) ?? undefined;
      const name = (await el?.getAttribute('name').catch(() => null)) ?? undefined;
      let origin = '';
      try { origin = new URL(cf.url()).origin; } catch { /* about:blank */ }
      return { ...(title ? { title } : {}), ...(name ? { name } : {}), origin, children: await walk(cf) };
    }));
    return await walk(page.mainFrame());
  } catch { return undefined; }
}

/** Resolve iframe selectors against a captured tree; one unambiguous http(s) frame per level, else undefined. */
export function resolveFrames(selectors: string[], tree: FrameNode[] | undefined): FrameRef[] | undefined {
  if (!tree) return undefined;
  const out: FrameRef[] = [];
  let level = tree;
  for (const sel of selectors) {
    const h = frameHints(sel);
    if (!h.title && !h.name) return undefined; // CSS-only frame selectors (#payFrame) can't be matched safely
    const hits = level.filter((n) => (!h.title || n.title === h.title) && (!h.name || n.name === h.name));
    if (hits.length !== 1 || !/^https?:/.test(hits[0].origin)) return undefined;
    out.push({ origin: hits[0].origin, ...h });
    level = hits[0].children;
  }
  return out;
}

export function onToolUse(taskId: string, id: string, name: string, input: Record<string, unknown>) {
  if (REPLAY_ID.test(id)) return;
  const r = recording(taskId);
  if (name === 'mcp__autopilot__finish_task') { r.finishCalled = true; return; }
  if (name === 'mcp__autopilot__report_step') { if (r.failSeq === undefined && input?.result === 'fail') r.failSeq = r.seq; return; } // P2 M3
  const m = BROWSER_TOOL.exec(name);
  if (!m || m[1] === 'snapshot') return;
  if (READ_TOOLS.has(m[1])) return;
  const refs: Record<string, Pair> = {};
  const inputRefs = refsOf(input);
  for (const ref of inputRefs) { const p = r.refMap.get(ref); if (p) refs[ref] = p; }
  r.pending.set(id, {
    taskId, toolUseId: id, tool: name, short: m[1], modelInput: clone(input), ok: false, ms: 0, seq: 0, t0: Date.now(),
    ...(r.lastUrl ? { urlBefore: r.lastUrl } : {}), ...(r.lastPairs ? { before: r.lastPairs } : {}),
    ...(Object.keys(refs).length ? { refs } : {}),
    // iframe refs (f1e5): capture the frame tree now, before the action can move the frame
    ...(inputRefs.some((x) => /^f\d+e/.test(x)) ? { frameTree: captureFrames(r.lastUrl, r.taskId) } : {}),
  });
}

export function onToolResult(taskId: string, id: string, block: unknown) {
  if (REPLAY_ID.test(id)) return;
  const r = tasks.get(taskId);
  if (!r) return;
  const text = textOf(block);
  const url = pageUrlOf(text);
  const snap = snapshotOf(text);
  const yaml = snap.yaml ?? (snap.file ? readSnapshotFile(snap.file) : undefined);
  const entries = yaml ? parseSnapshot(yaml) : undefined;
  if (entries) {
    r.refMap = new Map(entries.map((e) => [e.ref, { role: e.role, name: e.name, ...(e.land ? { land: e.land } : {}) }])); // P2 M3: + landmark (memory only)
    r.lastPairs = topPairs(entries);
    // an inline snapshot right after an action is that action's "after" state
    const prev = r.actions[r.actions.length - 1];
    if (prev && !prev.after && !r.pending.has(id)) prev.after = r.lastPairs;
  }
  if (url) r.lastUrl = url;
  const p = r.pending.get(id);
  if (!p) return;
  r.pending.delete(id);
  // an action without a snapshot leaves the page state unknown: the next action gets no "before" (no visible check)
  if (!entries) r.lastPairs = undefined;
  const isError = !!(block as { is_error?: boolean })?.is_error || /^\s*### Error/.test(text);
  const { t0, frameTree, ...rest } = p;
  const a: RecordedAction = { ...rest, ok: !isError, ms: Date.now() - t0, seq: ++r.seq, at: t0 }; // P2 M3: at
  const code = codeOf(text);
  if (code) a.locatorCode = code;
  if (url) a.urlAfter = url;
  if (entries) a.after = r.lastPairs;
  r.actions.push(a);
  // iframe chain: origins from the frame tree captured before the action (compile waits for this)
  const sels = parseLocatorCode(code?.split('\n')[0])?.frameSelectors ?? [];
  if (a.ok && sels.length && frameTree) {
    r.work.push(frameTree.then((t) => { const f = resolveFrames(sels, t); if (f) a.frames = f; }));
  }
}

/** Remember whether this task has an approved purchase when the model calls finish_task. */
export function notePurchase(taskId: string, approved: boolean) {
  const r = recording(taskId);
  if (approved) r.purchaseApproved = true;
}
