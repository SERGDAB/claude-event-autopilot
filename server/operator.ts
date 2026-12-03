// The operator: an Agent SDK session (streaming input) that runs tasks in the user's browser.
// SDK messages are translated into UIEvents on the bus. Raw tool_result text never goes into events.
// P2 (Phase 0): a fresh SDK session per task (same system prompt every time, so the prompt cache still hits); the
// browser lives on in server/browser-host.ts. Browser actions go through BrowserGuard (server/guard.ts). Builder hooks
// (server/hooks.ts) are called at task start/end, tool use, tool result, usage and in the task prompt.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { query, type CanUseTool, type Options, type Query, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Bus, Operator, Redactor, TaskControl, TaskStats } from './types.js';
import { paths, BROWSER, MODEL, cleanEnv, domainOf } from './config.js';
import { createFrameStream } from './frames.js';
import { createInternalTools, INTERNAL_PREFIX } from './internal-tools.js';
import { paymentPromptLine } from './wallet.js'; // [checkout]
import { isTestOrders } from './test-orders.js'; // P2 H1
import { createBrowserGuard } from './guard.js'; // P2: vault + wallet + gate chain and scrub hook (was built inline here)
import { getBrowserHost, browserHostLaunched, PLAYWRIGHT_SERVER, provideOperatorDeps } from './browser-host.js'; // P2: shared browser; P2 B3: frame deps
import { callHooks, collectHooks } from './hooks.js'; // P2: builder hooks
import { operatorClaude } from './claude-bin.js'; // [checkout] restores claude.exe after a self-update
import { logError, logger } from './log.js'; // P2 C1: structured log
import { classifySdkStop, dryRunIdentityLine, fmtWhen, isDryTask, resumePromptLine, type SdkStop } from './autonomy.js'; // P2 E2
import { checkOperatorBinary } from './claude-bin.js'; // P2 E2 (A8)
import { beginTaskSession, endTaskSession, forgetIsolated, sessionContextFor } from './sessions.js'; // P2 F2: isolated session per parallel task
import type { ParallelFields } from './concurrency.js'; // P2 F2
import { leanDisallowed, leanSystemPrompt } from './diet.js'; // P2 H3: lean test runs
import { inlineSnapshot, readSnapFile, type SnapBase } from './lean-snap.js'; // P2 H3
import { addGuardAfter } from './guard.js'; // P2 H3
import { BROWSER_OUT_DIR } from './wallet.js'; // P2 H3
import { vaultScrubHook } from './vault.js'; // P2 H3
import { resetLeanSteps } from './suites/lean-steps.js'; // P2 H3
import { dropEscalate, judgeModel, onEscalate, routeModel, type Route } from './learn/route.js'; // P2 I3: model routing

type ToolKind = 'browser' | 'file' | 'shell' | 'ui' | 'other';
type In = Record<string, unknown>;

const NUDGE = 'You must end the task with finish_task(summary, data).';
const elog = logger('operator'); // P2 E2
// P2 E2: internal tools that change state outside the browser (a re-run would create a second account/inbox/secret)
const MUTATING_INTERNAL = new Set(['vault_new_password', 'vault_store_username', 'inbox_create', 'capture_secret', 'store_secret', 'inbox_save_receipt']);
const TERMINAL = new Set(['done', 'failed', 'cancelled']);

const SYSTEM_APPEND = `
# Autopilot operator
You are Autopilot's web operator. Your internal tools (server "autopilot"): set_plan, update_step, set_rung, show_cards,
ask_user, request_approval, capture_secret, store_secret, report_step, finish_task, notify, playbook_save, test_image.
Every task arrives as a message starting with "TASK <id>". Every task MUST end with a call to mcp__autopilot__finish_task(summary, data):
chat text alone never ends a task. Follow the operator rules in CLAUDE.md.

## Browser habits
- The user watches a live video of the browser window, streamed by Autopilot itself: you do not need screenshots for
  that. Read pages with snapshots and page text; take a screenshot only when you must see visual layout (an image,
  a chart, a canvas, whether something is covered).
- Read pages with the page-reading tools (get_page_text / read_page / find, or the snapshot tool). Do not run
  JavaScript in the page to read things: script execution always needs the user's approval and slows the task down.
- Clicks and typing may wait for the user's approval card; that is normal, just wait for the result.`;

// ---------- small async queue feeding the streaming-input generator ----------
class MsgQueue {
  private items: SDKUserMessage[] = [];
  private waiter: ((m: SDKUserMessage | null) => void) | null = null;
  private ended = false;
  push(m: SDKUserMessage) {
    if (this.ended) return;
    if (this.waiter) { const w = this.waiter; this.waiter = null; w(m); } else this.items.push(m);
  }
  end() {
    this.ended = true;
    if (this.waiter) { const w = this.waiter; this.waiter = null; w(null); }
  }
  async *iterate(): AsyncGenerator<SDKUserMessage> {
    while (true) {
      const next = this.items.length ? this.items.shift()! : this.ended ? null : await new Promise<SDKUserMessage | null>((r) => (this.waiter = r));
      if (!next) return;
      yield next;
    }
  }
}

const userMsg = (content: string): SDKUserMessage => ({
  type: 'user', parent_tool_use_id: null, session_id: '', message: { role: 'user', content },
});

// ---------- tool classification and labels (by name pattern and input, never hardcoded browser tool names) ----------
const FILE_TOOLS = /^(Read|Write|Edit|MultiEdit|Glob|Grep|NotebookEdit|LS)$/;
const SHELL_TOOLS = /^(Bash|BashOutput|KillShell|KillBash)$/;

export function isBrowserTool(name: string, input: In): boolean {
  if (name.startsWith(INTERNAL_PREFIX)) return false;
  if (!name.startsWith('mcp__')) return false; // WebFetch has a url but is not the browser
  return typeof input.url === 'string' || /browser|chrome|playwright|navigate|click|screenshot|tabs/i.test(name);
}

function classify(name: string, input: In): ToolKind {
  if (name.startsWith(INTERNAL_PREFIX)) return 'ui';
  if (isBrowserTool(name, input)) return 'browser';
  if (FILE_TOOLS.test(name)) return 'file';
  if (SHELL_TOOLS.test(name)) return 'shell';
  return 'other';
}

const clip = (s: unknown, n = 60) => {
  const str = String(s ?? '').replace(/\s+/g, ' ').trim();
  return str.length > n ? str.slice(0, n - 1) + '…' : str;
};
const q = (s: unknown) => `“${clip(s, 50)}”`;

function relPath(p: unknown): string {
  const s = String(p ?? '');
  if (!s) return 'a file';
  const rel = path.relative(paths.home, s);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : path.basename(s);
}

function browserLabel(name: string, input: In, domain?: string): string {
  const short = name.replace(/^mcp__.+?__/, '').replace(/^browser_/, '');
  const target = input.element ?? input.action_summary ?? input.description ?? input.text ?? input.ref;
  const action = typeof input.action === 'string' ? input.action : '';
  if (typeof input.url === 'string' && /navigate|open|goto|tabs_create|^navigate/i.test(short + action)) return `Opened ${domainOf(input.url) ?? clip(input.url)}`;
  if (typeof input.url === 'string' && !action) return `Opened ${domainOf(input.url) ?? clip(input.url)}`;
  const a = (action || short).toLowerCase();
  if (/screenshot|zoom/.test(a)) return 'Took a screenshot';
  if (/double_click|triple_click|left_click|right_click|click/.test(a)) return target ? `Clicked ${q(target)}` : 'Clicked';
  if (/^type|fill|form_input|type$/.test(a)) {
    const what = input.element ?? input.action_summary;
    return what ? `Typed into ${q(what)}` : 'Typed text';
  }
  if (/key|press/.test(a)) return `Pressed ${clip(input.text ?? input.key, 30) || 'a key'}`;
  if (/scroll/.test(a)) return 'Scrolled';
  if (/hover/.test(a)) return 'Hovered';
  if (/drag/.test(a)) return 'Dragged';
  if (/wait/.test(a)) return 'Waited';
  if (/back/.test(a)) return 'Went back';
  if (/snapshot|read_page|get_page_text|find|text/.test(a)) return domain ? `Read the page on ${domain}` : 'Read the page';
  if (/tabs|tab_/.test(a)) return 'Checked browser tabs';
  if (/console|network/.test(a)) return 'Checked the page console';
  if (/javascript|evaluate/.test(a)) return 'Ran a script in the page';
  if (/upload/.test(a)) return 'Uploaded a file';
  if (/select/.test(a)) return target ? `Selected ${q(target)}` : 'Selected an option';
  return `Browser: ${short.replace(/_/g, ' ')}`;
}

const INTERNAL_LABELS: Record<string, (i: In) => string> = {
  set_plan: (i) => `Planned: ${clip(i.title)}`,
  update_step: (i) => `Step ${clip(i.id, 8)} ${clip(i.state, 10)}`,
  set_rung: (i) => `Rung ${i.rung} on ${clip(i.domain, 40)}`,
  show_cards: (i) => `Showed ${Array.isArray(i.items) ? i.items.length : ''} cards`.replace('  ', ' '),
  ask_user: (i) => (i.kind === 'handoff' || i.kind === 'payment' ? 'Handed off to you' : i.kind === 'bank_approval' ? 'Waiting for your bank approval' : 'Asked you a question'), // [checkout] kinds
  request_purchase: (i) => `Asked to pay ${clip(i.total, 12)} ${clip(i.currency, 4)} at ${clip(i.merchant, 30)}`, // [checkout]
  request_approval: (i) => `Asked approval: ${clip(i.action)}`,
  capture_secret: (i) => `Captured ${clip(i.name, 40)}`,
  store_secret: (i) => `Stored ${clip(i.name, 40)}`,
  report_step: (i) => `Reported ${clip(i.result, 10)}: ${clip(i.text, 40)}`,
  finish_task: () => 'Finished the task',
  read_product: (i) => (i.name ? `Read product ${q(i.name)}` : 'Read the product'), // P2 B3
  notify: (i) => `Notified: ${clip(i.text, 40)}`,
  playbook_save: (i) => `Saved the playbook for ${clip(i.domain, 40)}`, test_image: () => 'Made a test image', // P2 E2
  inbox_create: (i) => `Opened an inbox for ${clip(i.site, 40)}`, inbox_wait: (i) => `Waited for email on ${clip(i.site, 40)}`, inbox_list: (i) => `Checked inbox for ${clip(i.site, 40)}`, inbox_save_receipt: (i) => `Saved receipt ${clip(i.orderId, 30)}`, // [mailbox]
};

function labelFor(name: string, input: In, kind: ToolKind, domain?: string): string {
  if (kind === 'ui') return (INTERNAL_LABELS[name.slice(INTERNAL_PREFIX.length)] ?? (() => name.slice(INTERNAL_PREFIX.length)))(input);
  if (kind === 'browser') return browserLabel(name, input, domain);
  switch (name) {
    case 'Read': return `Read ${relPath(input.file_path)}`;
    case 'Write': return `Wrote ${relPath(input.file_path)}`;
    case 'Edit': case 'MultiEdit': return `Edited ${relPath(input.file_path)}`;
    case 'NotebookEdit': return `Edited ${relPath(input.notebook_path)}`;
    case 'Glob': return `Listed files ${clip(input.pattern, 40)}`;
    case 'Grep': return `Searched files for ${q(input.pattern)}`;
    case 'LS': return `Listed ${relPath(input.path)}`;
    case 'Bash': return `Ran ${clip(input.command, 80)}`;
    case 'BashOutput': return 'Checked command output';
    case 'WebSearch': return `Searched the web for ${q(input.query)}`;
    case 'WebFetch': return `Read ${domainOf(String(input.url ?? '')) ?? 'a web page'} docs`;
    case 'TodoWrite': return 'Updated notes';
    case 'Task': case 'Agent': return `Delegated: ${clip(input.description, 40)}`;
  }
  return name.replace(/^mcp__/, '').replace(/__/g, ': ').replace(/_/g, ' ');
}

/** Playbook file under paths.playbooks -> domain (file name without .md), else null. */
function playbookDomain(filePath: unknown): string | null {
  if (typeof filePath !== 'string') return null;
  const rel = path.relative(paths.playbooks, path.resolve(paths.home, filePath));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !rel.endsWith('.md')) return null;
  return path.basename(rel, '.md');
}

// ---------- the operator ----------
interface Session {
  q: Query; queue: MsgQueue; loop: Promise<void>;
  /** P2: the task this session was started for (undefined: plain chat). */
  taskId?: string;
  /** P2: distinct assistant message ids = model calls. */
  modelIds: Set<string>;
  costUsd?: number;
  /** P2 E2: a usage-limit / transient stop seen in a session exception (handled when the loop ends). */
  stop?: SdkStop;
  /** P2 I3: the model route this session started with, the model the SDK reported, and an escalation to the judge. */
  route?: Route;
  model?: string;
  escalatedTo?: string;
}
interface Running {
  ctl: TaskControl;          // the TaskManager's control
  wrapped: TaskControl;      // what internal tools see: finish/fail also end the run
  ended: boolean;
  finishCalled: boolean;
  nudged: boolean;
  interrupted: boolean;
  /** P2 E2: a usage-limit / transient stop was handled (requeued or failed). */
  stopped?: boolean;
  /** P2 E2: this run's own SDK session (a requeued task keeps its id, so the id cannot tell attempts apart). */
  session?: Session | null;
  end: () => void;
}

/** P2 F2: what the operator pool (server/operator-pool.ts) reads from an instance. */
export interface OperatorInstance extends Operator {
  /** The task this instance runs now (undefined: free). */
  taskId(): string | undefined;
  /** The previous task's SDK session is still winding down. */
  retiring(): boolean;
  /** P2 F2: resolves when the previous task's session has closed and its onTaskEnd hooks ran. */
  windDown?(): Promise<void>;
  /** P2 F2: the last task this instance ran (and whether it was isolated). */
  lastTask?(): { id: string; isolated: boolean } | null;
  /** P2 F2: internal. */
  runTaskInner?(ctl: TaskControl): Promise<void>;
  /** Wallet hidden mode of this instance's guard (the shared screencast OR-s every instance). */
  suppressFrame(): boolean;
  /** This instance's task runs in its own isolated browser context. */
  isolated(): boolean;
}

let fakeLimitUsed = false; // P2 E2: AUTOPILOT_FAKE_LIMIT test hook fires once per daemon (P2 F2: module-wide, not per instance)

export function createOperator(deps: {
  bus: Bus; gate?: CanUseTool; redactor: Redactor; getCtl: () => TaskControl | null;
  /** P2 F2: a gate of this instance's own (its ctl = this instance's task); used instead of `gate`. */
  makeGate?: (getCtl: () => TaskControl | null, bus: Bus) => CanUseTool;
  /** P2 F2: false = the pool provides the screencast deps (provideOperatorDeps) itself. */
  provideFrames?: boolean;
  /** P2 F2: the shared profile's screencast stream (pool-level): approval/purchase cards of a profile task use its latest frame. */
  sharedFrames?: import('./frames.js').FrameStream;
}): OperatorInstance {
  const { redactor } = deps;
  let running: Running | null = null;
  let session: Session | null = null;
  // P2 F2: every event this instance emits names its task (several operators run at once)
  const stampTask = () => running?.ctl.task.id ?? session?.taskId;
  const bus: Bus = {
    emit: (e) => { const id = stampTask(); deps.bus.emit(id && !e.task ? { ...e, task: id } : e); },
    subscribe: (fn) => deps.bus.subscribe(fn),
    backlog: () => deps.bus.backlog(),
  };
  const gate: CanUseTool = deps.makeGate ? deps.makeGate(() => running?.wrapped ?? null, bus) : deps.gate!;
  const ownFrames = createFrameStream(bus);
  let iso: { taskId: string; key: string } | null = null; // P2 F2: the isolated session of the running task
  let lastIso: { taskId: string; key: string } | null = null; // P2 F2: kept after the end (a cancel interrupts after r.end)
  // P2 F2: what internal tools see as "the latest frame": a profile task's live screencast (shared stream) or its own
  // tool screenshots; an isolated task never sees the profile's frames.
  const frames: import('./frames.js').FrameStream = {
    push: (b, m, d) => ownFrames.push(b, m, d),
    latest: () => (!iso && deps.sharedFrames?.latest()) || ownFrames.latest(),
    clear: () => { ownFrames.clear(); if (!iso) deps.sharedFrames?.clear(); },
  };
  // P2 F2: chat that arrives while this instance starts its task (before the SDK session exists) waits for the prompt
  let starting = false;
  const early: string[] = [];
  let lastTask: { id: string; isolated: boolean } | null = null;
  // P2: internal tools are built per SDK session (fresh session per task; builder tools from hooks are picked up).
  const makeTools = () => createInternalTools({ bus, redactor, frames, getCtl: () => running?.wrapped ?? deps.getCtl(), getDomain: () => currentDomain() /* [checkout] */, guard /* P2 B2: flow replay */ });

  let retiring: Promise<void> = Promise.resolve(); // P2: the previous task's session winding down
  let retiringNow = false; // P2 F2: for the pool (pick a free instance that is not winding down)
  let closed = false;
  let careful: boolean | null = null;
  let carefulAnnounced: boolean | null = null;
  let turnActive = false;
  let idleWaiters: (() => void)[] = [];
  // P2: last navigated domain per task (was one variable). Key '' = no task.
  const domains = new Map<string, string>();
  const domainKey = () => running?.ctl.task.id ?? '';
  const currentDomain = () => domains.get(domainKey());
  // [checkout] wallet: card placeholders only under an approved purchase; payment pages hidden after a card is typed.
  // P2: the vault/wallet/gate chain and the scrub hook now live in BrowserGuard (same chain, same order).
  const guard = createBrowserGuard({ gate, redactor, getCtl: () => running?.wrapped ?? deps.getCtl(), getDomain: () => currentDomain() });
  const wallet = guard.wallet;
  // ---- P2 H3: snapshot diffs for this instance's lean task, on the model's own browser calls only (a flow replay's
  // results go to the replay code, not the model). Inlined text is redacted; nothing while the wallet hides a page.
  const leanIds = new Set<string>();
  let leanBase: SnapBase | undefined;
  const leanTask = () => (running && !running.ended && running.ctl.task.diet === 'lean' ? running.ctl.task : undefined);
  const leanScrub = vaultScrubHook(redactor); // the same vault scrub (secrets + current TOTP codes) the raw result got
  const offLean = addGuardAfter(async (tool, _input, output, ctl, toolUseId) => {
    const t = leanTask();
    if (!t || !ctl || ctl.task.id !== t.id || !toolUseId || !leanIds.has(toolUseId)) return output;
    if (!/^mcp__.+__browser_/.test(tool) || guard.suppressFrame(toolUseId)) return output;
    const r = inlineSnapshot(output, { ...(leanBase ? { last: leanBase } : {}), read: (rel) => readSnapFile(rel, BROWSER_OUT_DIR(), paths.home), redact: (s) => redactor.redact(s),
      ...(Array.isArray((t.params as { leanSections?: unknown } | undefined)?.leanSections) ? { compact: true } : {}) }); // P2 J1: a lean walk (never compiled by learn) sees compacted pages
    leanBase = r.last;
    if (r.output === output) return output;
    const h = (await leanScrub.hooks[0]({ hook_event_name: 'PostToolUse', tool_name: tool, tool_input: {}, tool_response: r.output } as never, toolUseId, { signal: new AbortController().signal })) as { hookSpecificOutput?: { updatedMCPToolOutput?: unknown } };
    return h?.hookSpecificOutput && 'updatedMCPToolOutput' in h.hookSpecificOutput ? h.hookSpecificOutput.updatedMCPToolOutput : r.output;
  });
  // ---- end P2 H3
  const host = BROWSER === 'playwright' ? getBrowserHost() : null; // P2
  if (host) void host.start().catch((e) => logError('operator', 'browser host failed to start', e));
  if (deps.provideFrames !== false) provideOperatorDeps({ bus, redactor, frames, suppress: () => guard.suppressFrame() }); // P2 B3: screencast frames (evidence.ts); P2 F2: the pool provides its own

  // per-session stream state
  const toolStarts = new Map<string, { t: number; playbook?: { domain: string; isNew: boolean } }>();
  const skipTools = new Set<string>();
  let msgId: string | null = null;
  let textEmitted = false;

  const setIdle = () => {
    turnActive = false;
    const w = idleWaiters; idleWaiters = [];
    for (const f of w) f();
  };
  const waitIdle = (ms: number) => new Promise<boolean>((resolve) => {
    if (!turnActive) return resolve(true);
    const t = setTimeout(() => { idleWaiters = idleWaiters.filter((f) => f !== done); resolve(false); }, ms);
    const done = () => { clearTimeout(t); resolve(true); };
    idleWaiters.push(done);
  });

  let lastRoute: Route | undefined; // P2 I3: the route buildOptions chose (copied onto the session it starts)
  function buildOptions(): Options {
    const env = cleanEnv();
    env.ENABLE_CLAUDEAI_MCP_SERVERS = 'false'; // keep the user's claude.ai connectors out of the operator
    env.DISABLE_AUTOUPDATER = '1'; // [checkout] the self-update moved claude.exe on Windows
    const mcpServers: Options['mcpServers'] = { autopilot: makeTools().server }; // P2: per session
    // P2: Playwright MCP is served by the browser host from its persistent context (pinned @playwright/mcp, no npx).
    // Output dir (swept for card data) and profile are set there. The name keeps "playwright" for the classifiers.
    if (host) {
      const cfg = host.mcpConfig();
      // P2 F2: a parallel task drives its own isolated context (E3 hook: the session header picks it)
      mcpServers[PLAYWRIGHT_SERVER] = iso ? { ...cfg, headers: { ...((cfg.headers ?? {}) as Record<string, string>), 'x-autopilot-session': iso.key } } : cfg;
    }
    const opts: Options = {
      cwd: paths.home,
      env,
      settingSources: ['project'],
      settings: { disableClaudeAiConnectors: true },
      includePartialMessages: true,
      permissionMode: 'default',
      // Vault: placeholders become real values for the browser only, on their own site; results are scrubbed.
      // [checkout] Wallet wraps the vault: card placeholders only under an approved purchase; one scrub hook for both.
      canUseTool: guard.pre, // P2: = wallet.wrap(withVault(gate)) as before
      hooks: { PostToolUse: [guard.hook] }, // P2: = wallet.scrubHook(vaultScrubHook(redactor)) as before
      mcpServers,
      // WebFetch/WebSearch are left to the gate (allowed only for provisioning). Internal and browser tools stay out of
      // allowedTools so canUseTool sees every call.
      // P2: newer Claude Code on Windows adds a PowerShell tool the gate cannot classify (every call became an approval
      // card). The operator has Bash, Read, Glob and Grep, which the gate understands.
      disallowedTools: ['PowerShell'],
      systemPrompt: { type: 'preset', preset: 'claude_code', append: SYSTEM_APPEND },
      stderr: (d: string) => { if (process.env.AUTOPILOT_DEBUG) process.stderr.write(`[operator] ${d}`); },
    };
    if (BROWSER === 'chrome') opts.extraArgs = { chrome: null };
    // ---- P2 H3: a lean test run: small prompt, no CLAUDE.md, no built-in tools, fewer MCP tools.
    // The safety chain (canUseTool gate, guard, wallet, purchase dry-run deny, site scope) is code and stays as is.
    const lt = running?.ctl.task;
    if (lt?.diet === 'lean') {
      opts.systemPrompt = leanSystemPrompt({ ...(lt.screenshots ? { screenshots: true } : {}) });
      opts.settingSources = [];
      opts.tools = [];
      env.ENABLE_TOOL_SEARCH = 'false'; // the few tools left load up front: no ToolSearch turns
      const multi = Array.isArray((lt.params as { leanSections?: unknown } | undefined)?.leanSections);
      const needs = (lt.params as { leanNeeds?: unknown } | undefined)?.leanNeeds; // P2 J1: the walk's tool needs (same for every slice)
      opts.disallowedTools = [...(opts.disallowedTools ?? []), ...leanDisallowed({ playwright: PLAYWRIGHT_SERVER, dry: isDryTask(lt), multiSection: multi, ...(lt.screenshots ? { screenshots: true } : {}),
        ...(Array.isArray(needs) && needs.every((x) => typeof x === 'string') ? { needs: needs as string[] } : {}) })];
    }
    // ---- end P2 H3
    // ---- P2 I3: model routing: the cheap model only for a task whose whole job is to replay
    // a known flow (a cached suite re-run, strict replay, on a local test host); everything else on the judge model
    const route: Route = lt ? routeModel(lt) : { ...(MODEL ? { model: MODEL } : {}), role: 'judge', why: 'chat' };
    if (route.model) opts.model = route.model;
    lastRoute = route;
    // ---- end P2 I3
    const claudeBin = operatorClaude(); // [checkout]
    if (claudeBin.path) opts.pathToClaudeCodeExecutable = claudeBin.path; // [checkout]
    // P2: the Playwright MCP entry carries a bearer token; send MCP configs over stdin, not the child's command line
    // (readable by other local users). Safe: pathToClaudeCodeExecutable is always the SDK's own bundled binary.
    opts.mcpServersDelivery = 'initialize';
    return opts;
  }

  function ensureSession(taskId?: string): Session {
    if (session) return session;
    const queue = new MsgQueue();
    carefulAnnounced = null; // P2: a fresh session has not heard about Careful mode yet
    const qy = query({ prompt: queue.iterate(), options: buildOptions() });
    const s: Session = { q: qy, queue, loop: Promise.resolve(), taskId, modelIds: new Set(), ...(lastRoute ? { route: lastRoute } : {}) }; // P2 I3: route
    s.loop = (async () => {
      try {
        for await (const m of qy) handle(m, s);
      } catch (e) {
        if (!closed) {
          const stop = classifySdkStop((e as Error)?.message); // P2 E2: usage limit / transient error
          if (stop) { s.stop = stop; elog.warn('operator session stopped', { kind: stop.kind, reason: stop.reason }); }
          else {
            logError('operator', 'session crashed', e);
            bus.emit({ t: 'toast', level: 'error', text: `Operator session stopped: ${clip((e as Error).message, 120)}` });
          }
        }
      } finally {
        if (session === s) session = null;
        toolStarts.clear(); skipTools.clear(); msgId = null; textEmitted = false;
        setIdle();
        const mine = !!running && (!running.session || running.session === s); // P2 E2: not an older attempt's session
        if (running && !running.ended && mine && s.stop) onSdkStop(s.stop, s); // P2 E2
        else if (running && !running.ended && mine) running.wrapped.fail('operator session ended');
        else if (!closed) bus.emit({ t: 'status', state: 'idle' });
      }
    })();
    session = s;
    return s;
  }

  /**
   * P2: end a session: no more input, let its current turn (the wrap-up after finish_task) finish so the final result
   * (cost) arrives, then close it. Interrupts after `graceMs`.
   */
  async function retireSession(s: Session, graceMs = 20_000): Promise<void> {
    if (session === s) session = null;
    s.queue.end();
    const ended = await Promise.race([s.loop.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), graceMs))]);
    if (!ended) {
      await s.q.interrupt().catch(() => {});
      await Promise.race([s.loop, new Promise((r) => setTimeout(r, 3000))]);
    }
    try { s.q.close(); } catch { /* already closed */ }
  }

  function push(text: string, taskId?: string) {
    if (closed) return;
    let prefix = '';
    if (careful !== null && careful !== carefulAnnounced) {
      prefix = careful
        ? '(Careful mode is ON: browser clicks and typing go to the user for approval, so expect waits; reversible clicks (add to / remove from cart, menus, filters, pages) do not.)\n' // P2 E2
        : '(Careful mode is OFF: clicks and typing no longer need approval, but the gates in your rules still apply.)\n';
      carefulAnnounced = careful;
    }
    turnActive = true;
    ensureSession(taskId).queue.push(userMsg(prefix + text));
  }

  // ---------- message stream -> UIEvents ----------
  const hookTaskId = (s?: Session) => running?.ctl.task.id ?? s?.taskId;

  function handle(m: SDKMessage, s?: Session) {
    switch (m.type) {
      case 'stream_event': {
        if (m.parent_tool_use_id) return; // subagent internals
        turnActive = true;
        const ev = m.event as any;
        if (ev.type === 'message_start') { msgId = ev.message?.id ?? randomUUID(); textEmitted = false; }
        else if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
          if (!msgId) msgId = randomUUID();
          textEmitted = true;
          bus.emit({ t: 'text_delta', msgId, text: ev.delta.text });
        } else if (ev.type === 'message_stop') {
          if (msgId && textEmitted) bus.emit({ t: 'text_done', msgId });
          msgId = null; textEmitted = false;
        }
        return;
      }
      case 'assistant': {
        if (m.parent_tool_use_id) return;
        turnActive = true;
        if (s) s.modelIds.add((m.message as any)?.id ?? m.uuid); // P2: model calls
        for (const b of (m.message.content as any[]) ?? []) if (b?.type === 'tool_use') {
          if (leanTask() && typeof b.id === 'string') leanIds.add(b.id); // P2 H3
          const tid = hookTaskId(s);
          // P2: the model's raw input, placeholders as written (canUseTool substitutes later, for the browser only)
          if (tid) callHooks('onToolUse', tid, b.id, b.name, (b.input ?? {}) as In);
          onToolUse(b.id, b.name, (b.input ?? {}) as In);
        }
        return;
      }
      case 'user': {
        const content = (m.message as any)?.content;
        if (!Array.isArray(content)) return;
        for (const b of content) if (b?.type === 'tool_result') {
          const tid = hookTaskId(s);
          if (tid) callHooks('onToolResult', tid, b.tool_use_id, b); // P2
          onToolResult(b);
        }
        return;
      }
      case 'result': {
        // P2: usage for hooks (total_cost_usd is cumulative for the session = the task, with a session per task)
        const r = m as any;
        if (s && typeof r.total_cost_usd === 'number') s.costUsd = r.total_cost_usd;
        const tid = hookTaskId(s);
        if (tid) callHooks('onUsage', tid, r.total_cost_usd, r.usage, r.num_turns);
        setIdle();
        // P2 E2 (A1/A9): an SDK error result (usage limit, rate limit, network/overload): requeue or fail, no nudge.
        // Only error results are classified, never assistant text (a page could make the model print "limit reached").
        if (r.is_error === true || (typeof r.subtype === 'string' && r.subtype.startsWith('error'))) {
          const stop = classifySdkStop([r.result, ...(Array.isArray(r.errors) ? r.errors : [])].filter((x) => typeof x === 'string').join(' '));
          if (stop && running && !running.ended) { onSdkStop(stop, s); return; }
        }
        onResult();
        return;
      }
      case 'system': { // P2 H3: what a lean session really got (tools, MCP servers, model), for the report
        const sm = m as any;
        if (sm.subtype === 'init' && s && typeof sm.model === 'string') s.model = sm.model.slice(0, 80); // P2 I3: for cost reports
        const t = leanTask();
        if (sm.subtype === 'init' && t) {
          try {
            const dir = path.join(paths.runs, t.id.replace(/[^a-z0-9_-]/gi, '_'));
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, 'lean-init.json'), JSON.stringify({ model: sm.model, tools: sm.tools ?? [], mcpServers: (sm.mcp_servers ?? []).map((x: any) => ({ name: x.name, status: x.status })) }, null, 2));
          } catch (e) { logError('operator', 'lean init note', e); }
        }
        return;
      }
      default:
        return;
    }
  }

  function onToolUse(id: string, name: string, input: In) {
    if (name === 'ToolSearch') { skipTools.add(id); return; }
    const kind = classify(name, input);
    let domain: string | undefined;
    if (kind === 'browser') {
      const d = typeof input.url === 'string' ? domainOf(input.url) : undefined;
      if (d) {
        domains.set(domainKey(), d); // P2: per task
        running?.ctl.addDomain(d);
      }
      domain = d ?? currentDomain();
    }
    const entry: { t: number; playbook?: { domain: string; isNew: boolean } } = { t: Date.now() };
    if (name === 'Write' || name === 'Edit' || name === 'MultiEdit') {
      const pd = playbookDomain(input.file_path);
      if (pd) entry.playbook = { domain: pd, isNew: !fs.existsSync(path.resolve(paths.home, String(input.file_path))) };
    }
    toolStarts.set(id, entry);
    const label = labelFor(name, input, kind, domain);
    // P2 E2: a new vault entry, inbox or secret is a state change (no automatic re-run after it)
    if (kind === 'ui' && MUTATING_INTERNAL.has(name.slice(INTERNAL_PREFIX.length))) running?.ctl.noteAction?.(label);
    bus.emit(domain ? { t: 'tool_start', id, kind, label, domain } : { t: 'tool_start', id, kind, label });
    if (kind !== 'ui') bus.emit({ t: 'status', state: 'working' });
  }

  function onToolResult(b: any) {
    const id: string = b.tool_use_id;
    // P2 E2: live-test hook for A1 (a usage limit after the first tool result). Daemon env only, and only under
    // AUTOPILOT_TEST=1; never from task input.
    if (!fakeLimitUsed && process.env.AUTOPILOT_TEST === '1' && process.env.AUTOPILOT_FAKE_LIMIT && running && !running.ended) {
      fakeLimitUsed = true;
      const secs = Math.max(5, Number(process.env.AUTOPILOT_FAKE_LIMIT) || 60);
      onSdkStop({ kind: 'limit', retryAt: Date.now() + secs * 1000, reason: "You've hit your limit (AUTOPILOT_FAKE_LIMIT test hook)" });
    }
    // screenshots -> Live View (also for skipped/unknown ids)
    if (Array.isArray(b.content)) {
      for (const c of b.content) {
        if (c?.type === 'image' && c.source?.type === 'base64' && typeof c.source.data === 'string' && !wallet.suppressFrame(id) /* [checkout] */)
          frames.push(c.source.data, c.source.media_type, currentDomain());
      }
    }
    if (skipTools.delete(id)) return;
    const start = toolStarts.get(id);
    if (!start) return;
    toolStarts.delete(id);
    const ok = !b.is_error;
    bus.emit({ t: 'tool_end', id, ok, ms: Date.now() - start.t });
    if (ok && start.playbook) bus.emit({ t: 'playbook', domain: start.playbook.domain, isNew: start.playbook.isNew });
  }

  /**
   * P2 E2 (A1/A9): the SDK stopped for a usage limit or a transient error. Requeue the task (TaskManager decides if it is
   * safe: once, nothing changed yet, no purchase; limits only for dry-run/suite/eval tasks), else fail it with the reason.
   */
  function onSdkStop(stop: SdkStop, s?: Session) {
    const r = running;
    if (!r || r.ended || r.finishCalled || r.stopped) return;
    if (s?.taskId && s.taskId !== r.ctl.task.id) return;
    if (s && r.session && s !== r.session) return; // P2 E2: a stop from an earlier attempt's session
    r.stopped = true;
    if (TERMINAL.has(r.ctl.task.state) || r.ctl.signal.aborted) { r.end(); return; }
    const res = r.ctl.requeue ? r.ctl.requeue({ kind: stop.kind, retryAt: stop.retryAt, reason: stop.reason }) : { ok: false, why: 'this task cannot be re-run automatically' };
    session?.q.interrupt().catch(() => {});
    if (res.ok) { elog.info('task requeued after an SDK stop', { task: r.ctl.task.id, kind: stop.kind }); r.end(); return; }
    const what = stop.kind === 'limit'
      ? `Usage limit reached (${stop.resetText ?? `resets about ${fmtWhen(stop.retryAt)}`})`
      : `The operator's connection failed (${clip(stop.reason, 100)})`;
    r.wrapped.fail(`${what}. Not ${stop.kind === 'limit' ? 'resumed' : 'retried'} automatically: ${res.why ?? 'not eligible'}. ` +
      (stop.kind === 'limit' ? `Run it again after ${fmtWhen(stop.retryAt)}.` : 'Check the site, then run it again.'));
  }

  function onResult() {
    const r = running;
    if (!r) { bus.emit({ t: 'status', state: 'idle' }); return; }
    if (r.ended || r.finishCalled) return;
    if (TERMINAL.has(r.ctl.task.state)) { r.end(); return; }
    if (r.interrupted) return; // stopped by the user: wait for their next message instead of nudging
    if (!r.nudged) {
      r.nudged = true;
      push(NUDGE);
      return;
    }
    r.wrapped.fail('ended without finish_task');
  }

  // ---------- task prompt ----------
  function taskPrompt(ctl: TaskControl, paymentLine?: string): string {
    const t = ctl.task;
    const parts = [
      `TASK ${t.id} from ${t.source}: ${t.goal}. Site: ${t.site || 'none'}. ` +
      `Params: ${t.params && Object.keys(t.params).length ? JSON.stringify(t.params) : 'none'}. Project dir: ${t.projectDir || 'none'}.`,
    ];
    if (t.kind === 'scenario' && t.diet === 'lean') { // P2 H3: no set_plan in a lean run
      parts.push(`SCENARIO TEST (lean). dryRun=${t.dryRun !== false}. Call report_step for every statement you check` +
        `${Array.isArray((t.params as { leanSections?: unknown } | undefined)?.leanSections) ? ', with its section' : ''}. With dryRun never press the final pay/place-order button.`);
    } else if (t.kind === 'scenario') {
      const dry = t.dryRun !== false;
      parts.push(`SCENARIO TEST. dryRun=${dry}. Plan with set_plan marking hand-off steps, call report_step for every step, ` +
        `hand-offs via ask_user kind 'handoff'. ${isTestOrders(t) ? 'Test orders: see the TEST ORDERS line.' : 'With dryRun never press the final pay/place-order button.'}`); // P2 H1
    }
    // [checkout] dry runs of delegated tasks, and the payment policy for every task
    if (t.kind !== 'scenario' && t.dryRun === true)
      parts.push('dryRun=true: stop at the payment step, never press pay/place-order, finish with cart, delivery, total.');
    // P2 E2 (A4): dry runs never ask for the setup form; they get the test-identity / stop-before-personal-data rule
    if (paymentLine && isDryTask(t)) paymentLine = paymentLine.replace(/\s*setup needed:.*$/s, '');
    if (paymentLine && !isTestOrders(t)) parts.push(paymentLine); // P2 H1: no wallet / payment-mode line in a test-orders run
    const idLine = dryRunIdentityLine(t);
    if (idLine) parts.push(idLine);
    const resume = resumePromptLine(t as typeof t & { autoRetries?: number }); // P2 E2: second attempt
    if (resume) parts.push(resume);
    if (t.provision) {
      const dir = t.projectDir || '<projectDir>';
      parts.push(`PROVISION ${t.provision.service}, needs ${t.provision.needs.join(', ') || 'unspecified'}, mode ${t.provision.mode}. ` +
        `Follow the provisioning rules; secrets only via capture_secret/store_secret into ${path.join(dir, '.env.local')}.`);
    }
    parts.push(...collectHooks<string>('promptLines', t)); // P2: builder lines
    return parts.join('\n');
  }

  // P2: numbers for task_result.stats and onTaskEnd
  function statsOf(s: Session | null, startedAt: number): TaskStats {
    return { ms: Date.now() - startedAt, modelCalls: s?.modelIds.size ?? 0, ...(s?.costUsd !== undefined ? { costUsd: s.costUsd } : {}),
      // P2 I3: which model the cost was spent on (routine -> judge when a failed replay escalated it)
      ...(s && (s.model || s.route?.model) ? { model: `${s.model ?? s.route?.model}${s.escalatedTo ? ` -> ${s.escalatedTo}` : ''}` } : {}),
      ...(s?.route ? { modelRole: s.escalatedTo ? 'routine+judge' : s.route.role } : {}) };
  }

  return {
    async runTask(ctl: TaskControl) {
      if (closed) { ctl.fail('operator closed'); return; }
      starting = true; early.length = 0; // P2 F2
      try { await this.runTaskInner!(ctl); } finally { starting = false; early.length = 0; }
    },

    async runTaskInner(ctl: TaskControl) {
      if (running && !running.ended) throw new Error('operator is already running a task');

      // P2: fresh SDK session per task. Let the previous one (wrap-up after finish_task, or plain chat) wind down first.
      await retiring;
      if (session) await retireSession(session);
      // P2 E2 (A8): the operator's Claude binary must exist and start, or the task would end "without finish_task"
      const pre = await checkOperatorBinary();
      if (!pre.ok) {
        ctl.fail(`Autopilot cannot start its operator: ${pre.error}. Fix: ${pre.fix}`);
        return;
      }
      if (host) await host.start(); // P2: Playwright MCP endpoint (the browser itself launches on first use)
      if (ctl.signal.aborted) return; // P2 F2: cancelled while starting: no session, no lease
      iso = null;
      if ((ctl.task as typeof ctl.task & ParallelFields).isolated && host) {
        // P2 F2: own headless context; cookies copied only for the task's named scope sites (find copies none)
        try {
          const key = await beginTaskSession(ctl.task.id, ctl.task.allowSites ?? [], { signal: ctl.signal });
          iso = { taskId: ctl.task.id, key };
        } catch (e) {
          if (!ctl.signal.aborted) ctl.fail(`Autopilot could not open an isolated browser session for this parallel task: ${(e as Error).message}`);
          return;
        }
        if (ctl.signal.aborted) { await endTaskSession(ctl.task.id, iso.key); iso = null; return; }
      } else forgetIsolated(ctl.task.id);
      const paymentLine = await paymentPromptLine().catch(() => undefined); // [checkout]
      if (ctl.signal.aborted) { if (iso) { await endTaskSession(ctl.task.id, iso.key); iso = null; } return; } // P2 F2
      const startedAt = Date.now();
      let mySession: Session | null = null;
      leanIds.clear(); leanBase = undefined; // P2 H3: a new task starts with no page seen
      if (ctl.task.diet === 'lean') resetLeanSteps(ctl.task.id); // P2 H3: a requeued attempt starts its step log over

      await new Promise<void>((resolve) => {
        let timer: NodeJS.Timeout | null = null;
        const onAbort = () => {
          session?.q.interrupt().catch(() => {});
          r.end();
        };
        const r: Running = {
          ctl,
          ended: false, finishCalled: false, nudged: false, interrupted: false,
          wrapped: null as unknown as TaskControl,
          end: () => {
            if (r.ended) return;
            r.ended = true;
            if (timer) clearInterval(timer);
            guard.reset(ctl.task.id); // [checkout] task ended: leave hidden mode, close purchase scopes
            if (iso && iso.taskId === ctl.task.id) { void endTaskSession(iso.taskId, iso.key); lastIso = iso; iso = null; } // P2 F2: lease freed with the slot
            lastTask = { id: ctl.task.id, isolated: !!lastIso && lastIso.taskId === ctl.task.id };
            ctl.signal.removeEventListener('abort', onAbort);
            dropEscalate(ctl.task.id); // P2 I3
            if (running === r) running = null;
            domains.delete(ctl.task.id);
            bus.emit({ t: 'status', state: 'idle' });
            // P2: close this task's session in the background (the next runTask waits for it), then report stats.
            const s = mySession;
            // P2 G1 (S1): a requeue is not the task's end. The hooks still clean up, now (before the next attempt can start),
            // and see the state 'queued': the outcome row is written by the attempt that really ends the task (outcomes.ts).
            const requeued = ctl.task.state === 'queued';
            if (requeued) callHooks('onTaskEnd', { ...ctl.task, domains: [...ctl.task.domains] }, statsOf(s, startedAt));
            retiringNow = true; // P2 F2
            retiring = (async () => {
              if (s) await retireSession(s);
              if (!requeued) callHooks('onTaskEnd', ctl.task, statsOf(s, startedAt));
            })().catch((e) => logError('operator', 'retire failed', e)).finally(() => { retiringNow = false; });
            resolve();
          },
        };
        r.wrapped = {
          get task() { return ctl.task; },
          get signal() { return ctl.signal; },
          setState: (s, note) => ctl.setState(s, note),
          ask: (qq) => ctl.ask(qq),
          approve: (req) => ctl.approve(req),
          scopes: () => ctl.scopes(),
          addDomain: (d) => ctl.addDomain(d),
          noteAction: (why) => ctl.noteAction?.(why), // P2 E2
          notePurchase: () => ctl.notePurchase?.(), // P2 G1 (S5)
          requeue: (o) => (ctl.requeue ? ctl.requeue(o) : { ok: false, why: 'not supported' }), // P2 E2
          finish: (summary, data) => { r.finishCalled = true; try { ctl.finish(summary, data, statsOf(mySession, startedAt)); } finally { r.end(); } }, // P2: stats
          fail: (reason) => { try { ctl.fail(reason); } finally { r.end(); } },
        };
        running = r;
        guard.reset(ctl.task.id); // [checkout]
        frames.clear();
        domains.delete(ctl.task.id);
        callHooks('onTaskStart', r.wrapped); // P2

        if (ctl.signal.aborted) { r.end(); return; }
        ctl.signal.addEventListener('abort', onAbort, { once: true });
        // fallback: the TaskManager may end the task itself (timeout, cancel via API)
        timer = setInterval(() => { if (TERMINAL.has(ctl.task.state)) r.end(); }, 1000);

        bus.emit({ t: 'status', state: 'thinking' });
        try {
          push(taskPrompt(ctl, paymentLine), ctl.task.id); // [checkout] payment line
          mySession = session; // P2: this task's own session
          starting = false; // P2 F2: chat sent during the start window goes in now, after the task prompt
          for (const m of early.splice(0)) push(`USER MESSAGE during task ${ctl.task.id} (steering or an answer; keep going and still end with finish_task): ${m}`);
          r.session = session; // P2 E2
          { // P2 I3: a routine session switches to the judge model when a replay step fails (heal / by-hand work)
            const ss = session;
            if (ss?.route?.role === 'routine') onEscalate(ctl.task.id, async () => { const j = judgeModel(); await ss.q.setModel(j); ss.escalatedTo = j ?? 'default model'; });
          }
        } catch (e) {
          r.wrapped.fail(`could not start the operator: ${(e as Error).message}`);
        }
      });
    },

    sendUserText(text: string, files?: string[]) {
      const id = randomUUID();
      bus.emit(files?.length ? { t: 'user_msg', msgId: id, text, files } : { t: 'user_msg', msgId: id, text });
      if (starting && !running) { // P2 F2: the task's session (and its isolation header) does not exist yet
        early.push(`${text}${files?.length ? `\nAttached files (local paths): ${files.join(', ')}` : ''}`);
        return;
      }
      if (running) running.interrupted = false;
      const fileNote = files?.length ? `\nAttached files (local paths): ${files.join(', ')}` : '';
      const body = running
        ? `USER MESSAGE during task ${running.ctl.task.id} (steering or an answer; keep going and still end with finish_task): ${text}${fileNote}`
        : `${text}${fileNote}`;
      if (!running) bus.emit({ t: 'status', state: 'thinking' });
      // P2: with no task, wait for the browser endpoint and any retiring session before starting a chat session
      if (!running && !session) { void retiring.then(() => host?.start()).then(() => push(body), () => push(body)); return; }
      push(body);
    },

    async interrupt(taskId?: string) {
      if (taskId && running && running.ctl.task.id !== taskId) return; // P2 F2: not this instance's task
      if (running) running.interrupted = true;
      if (session) await session.q.interrupt().catch(() => {});
      // P2 F2: an isolated task stops only its own pages; the shared profile is someone else's. A cancel aborts first
      // (r.end clears `iso`), so the ended task's session is looked up too.
      const mine = iso ?? lastIso;
      const tid = taskId ?? running?.ctl.task.id;
      if (mine && tid && mine.taskId === tid) {
        const c = sessionContextFor(mine.taskId);
        if (c) await Promise.all(c.pages().map((p) => Promise.race([p.evaluate(() => window.stop()).catch(() => {}), new Promise((r) => setTimeout(r, 1000))])));
        return;
      }
      if (host && browserHostLaunched()) await host.interrupt().catch(() => {}); // P2: dismiss dialogs, stop loads
    },
    taskId: () => (running && !running.ended ? running.ctl.task.id : undefined), // P2 F2
    retiring: () => retiringNow, // P2 F2: the previous task's session is still winding down (wrap-up turn)
    windDown: () => retiring, // P2 F2
    lastTask: () => lastTask, // P2 F2
    suppressFrame: () => guard.suppressFrame(), // P2 F2
    isolated: () => !!iso && !!running && !running.ended && iso.taskId === running.ctl.task.id, // P2 F2

    setCareful(on: boolean) {
      careful = on; // the gate reads careful from server state; the model hears about it with the next message
    },

    async close() {
      closed = true;
      offLean(); // P2 H3
      const s = session;
      if (running && !running.ended) running.wrapped.fail('operator closed');
      if (s) {
        s.queue.end();
        await Promise.race([s.loop, new Promise((r) => setTimeout(r, 3000))]);
        try { s.q.close(); } catch { /* already closed */ }
        session = null;
      }
      if (host) await host.close().catch(() => {}); // P2: the server is stopping: close the browser too
    },
  };
}
