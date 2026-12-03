// Internal interfaces between server modules. Owned by P1 (lead).
// Stream A agents build against these in parallel; change only via the lead.
import type { CanUseTool, McpHttpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import type { BrowserContext, Page } from 'playwright-core';
import type { UIEvent, RecordedEvent, TaskState, Purchase, AskKind, TaskStats } from '../contracts/events.js';
export type { Purchase, AskKind, TaskStats };

// ---------- Event bus (server/bus.ts) ----------
export interface Bus {
  /** Redacts, timestamps, records and broadcasts. */
  emit(e: UIEvent): void;
  subscribe(fn: (e: RecordedEvent) => void): () => void;
  /** Events of the current/last task, for a freshly connected cockpit. */
  backlog(): RecordedEvent[];
}

// ---------- Tasks (server/tasks.ts) ----------
export type TaskSource = 'claude_code' | 'user' | 'mcp' | 'eval'; // P2: 'mcp' (plugin MCP server), 'eval' (eval harness)
export type TaskKind = 'delegated' | 'scenario';

export interface TaskSpec {
  goal: string;
  source: TaskSource;
  kind: TaskKind;
  site?: string;
  params?: Record<string, unknown>;
  projectDir?: string;
  /** scenario tests: stop one click before paying (default true) */
  dryRun?: boolean;
  /** provisioning: service name and env vars needed */
  provision?: { service: string; needs: string[]; mode: string };
  // ----- P2 (Phase 0) extras -----
  /** Short normalized intent, e.g. "buy", "signup", "read" (learning/outcomes group runs by it). */
  intent?: string;
  /** JSON Schema the result `data` should satisfy (checked at finish later). */
  outputSchema?: Record<string, unknown>;
  /** Active-time budget in ms (time in needs_user does not count). Default 15 min (tasks.ts). */
  timeoutMs?: number;
  /** P2: sites where the goal itself is the user's permission for state-changing steps (not purchases: those need the PIN). */
  allowSites?: string[];
  /** Replay this learned flow (contracts/flow.ts Flow.id) before falling back to the model. */
  flowId?: string;
  /** P2 E2: allowSites came by default (a test the user started with --site): deletes and scripts still ask. */
  siteScopeDefault?: boolean;
  /** P2 E3: false = strict replay: a failed flow step fails the task; nothing is repaired or relearned. */
  heal?: boolean;
  /** P2 F2: tasks of one group (a suite run, a find fan-out) share their site locks (server/concurrency.ts). */
  group?: string;
  /** P2 H1: test orders on these granted origins (server/test-orders.ts); state is kept on the task (persisted). */
  testOrders?: { origins: string[]; unlockId?: string }; // P2 H4: unlockId = a hosted origin's run unlock (daemon memory)
  testOrdersState?: { downgraded?: string; orders: number };
  /** P2 H3: 'lean' = a test run on the token diet (small prompt, fewer tools, snapshot diffs). */
  diet?: 'lean';
  /** P2 H3: a lean task may take screenshots (off by default). */
  screenshots?: boolean;
}

export interface Question { id: string; text: string; kind: AskKind | 'approval'; options?: string[] }

export interface Task extends TaskSpec {
  id: string;
  state: TaskState;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  summary?: string;
  data?: unknown;
  question?: Question;
  domains: string[];
}

/** What GET /api/tasks/:id and the CLI return. */
export interface TaskView {
  id: string; state: TaskState; summary?: string; data?: unknown; question?: Question;
  /** P2 C1: the daemon stopped while this task ran (state is 'failed' or 'cancelled'; summary says what to check). */
  interrupted?: boolean;
  /** P2 C1: it had started and was not a dry run: it may have changed something on a site. */
  mayHaveSideEffects?: boolean;
  /** P2 C1: a purchase approval was requested: a payment may have been submitted. Never retry such a task by itself. */
  purchaseRequested?: boolean;
  /** P2 E2: queued, waiting for a usage limit to reset; it resumes by itself (do not start it again). */
  waitingLimit?: { resetAt: string; reason: string };
  /** P2 E2: it stopped at a usage limit and was not resumed; the limit resets at this time. */
  limitHit?: { resetAt: string };
}

export type ApprovalDecision = 'approved' | 'edited' | 'denied';
export interface ApprovalRequest {
  action: string;
  risk: 'low' | 'med' | 'high';
  details: string;
  draft?: string;
  /** allowed service/mode/actions for ~10 min after approval */
  scope?: string[];
  frame?: string;
  /** request_purchase: the purchase this approval is for (cockpit shows a purchase card) */
  purchase?: Purchase;
}
export interface ApprovalResult { decision: ApprovalDecision; finalText?: string; /** P2 M6: why Autopilot itself denied it (time limit, no PIN), told to the task */ reason?: string }

/** Given to the operator and the gate for the running task. Implemented by TaskManager. */
export interface TaskControl {
  readonly task: Task;
  setState(state: TaskState, note?: string): void;
  /** Blocks until answered from the cockpit, `autopilot answer`, or the API. Sets needs_user meanwhile. */
  ask(q: { question: string; kind?: AskKind; options?: string[] }): Promise<string>;
  /** Blocks until the user decides. Sets needs_user meanwhile. Records a scope grant on approval. */
  approve(req: ApprovalRequest): Promise<ApprovalResult>;
  /** Unexpired scope grants (strings from approved requests' `scope`). */
  scopes(): string[];
  /** Called by finish_task. Resolves runTask. */
  finish(summary: string, data?: unknown, stats?: TaskStats): void; // P2: optional stats on task_result
  fail(reason: string): void;
  addDomain(domain: string): void;
  /** Aborted when the task is cancelled. */
  readonly signal: AbortSignal;
  /** P2 E2: something changed state (a click that submits, typing, a payment step, a new vault entry). Blocks auto re-runs. */
  noteAction?(why: string): void;
  /**
   * P2 E2: the SDK stopped (usage limit or a transient error): put the task back in the queue to run again by itself at
   * `retryAt`, if it is eligible (server/autonomy.ts autoRetryVerdict). ok=false: the caller fails it, saying `why`.
   */
  requeue?(o: { kind: 'limit' | 'transient'; retryAt: number; reason: string }): { ok: boolean; why?: string };
  /** P2 G1 (S5): a purchase was requested (also on the autopay path): persist it, so crash recovery says "do not retry". */
  notePurchase?(): void;
}

// ---------- Operator (server/operator.ts) ----------
export interface Operator {
  /** Runs one task to completion (finish_task, failure, or cancel). P2 F2: the pool runs several, one per task. */
  runTask(ctl: TaskControl): Promise<void>;
  /** User chat text while a task runs (steering) or with no task (plain chat). P2 F2: taskId = which running task. */
  sendUserText(text: string, files?: string[], taskId?: string): void;
  /** P2 F2: taskId = interrupt only that task (without: every running one). */
  interrupt(taskId?: string): Promise<void>;
  setCareful(on: boolean): void;
  close(): Promise<void>;
}

// ---------- Gate (server/gate.ts) ----------
export interface GateContext {
  home: string;
  /** null when no task is running */
  ctl: TaskControl | null;
  careful: boolean;
  bus: Bus;
}
export type CreateGate = (getCtx: () => GateContext) => CanUseTool;

// ---------- Secrets and redaction (server/redact.ts, server/secrets.ts) ----------
export interface Redactor {
  /** Register a secret value to mask from now on. */
  add(value: string): void;
  /** Mask every known secret (and obvious key-shaped strings) in a string. */
  redact(s: string): string;
  /** Deep-redact any JSON value (strings inside objects/arrays). */
  redactValue<T>(v: T): T;
}

// ---------- P2 (Phase 0): browser host, guard, traces and hooks ----------

/** server/browser-host.ts: owns the one persistent browser context. Outlives operator sessions. */
export interface BrowserHost {
  /** The shared persistent context (launches Chrome/Edge on first use). */
  context(): Promise<BrowserContext>;
  /** The current page of that context (opens one if none). */
  page(): Promise<Page>;
  /** mcpServers.playwright entry for the operator: Playwright MCP over localhost HTTP with a bearer token. */
  mcpConfig(): McpHttpServerConfig;
  /** Best effort on cancel/timeout: dismiss open dialogs, stop page loads. */
  interrupt(): Promise<void>;
  close(): Promise<void>;
}

/**
 * server/guard.ts: the one pre/post chain every browser action goes through (operator, hands-mode tools, replay).
 * pre = wallet.wrap(withVault(gate)); post = vault scrub + wallet scrub/page-URL tracking.
 */
export interface BrowserGuard {
  pre: CanUseTool;
  /** Scrubs a tool result. Returns the response the model may see (unchanged object if nothing to scrub). */
  post(tool: string, input: Record<string, unknown>, response: unknown, toolUseId?: string): Promise<unknown>;
  /** True if a screenshot from this tool result must not reach the Live View (payment page hidden). */
  suppressFrame(toolUseId?: string): boolean;
  /** Task start/end. */
  reset(taskId?: string): void;
}

/** One browser action as the model wrote it (placeholders unsubstituted) plus what Playwright reported. */
export interface ActionTrace {
  taskId: string;
  toolUseId: string;
  tool: string;
  /** The model's raw input: placeholders exactly as written, never substituted values. */
  modelInput: Record<string, unknown>;
  /** From the "Ran Playwright code" block of the result, e.g. "await page.getByRole('button', { name: 'Buy' }).click();" */
  locatorCode?: string;
  urlBefore?: string;
  urlAfter?: string;
  ok: boolean;
  ms: number;
}

/** Builder extension points (server/hooks.ts). Every member optional; errors are caught and logged. */
export interface TaskHooks {
  onTaskStart?(ctl: TaskControl): void;
  /** Assistant tool_use with the model's raw input (placeholders as written, NOT substituted). */
  onToolUse?(taskId: string, id: string, name: string, input: Record<string, unknown>): void;
  /** The tool_result block as the model sees it (after scrubbing). */
  onToolResult?(taskId: string, id: string, block: unknown): void;
  /** Each SDK result message: cumulative session cost, usage and turns. */
  onUsage?(taskId: string, costUsd: number | undefined, usage: unknown, numTurns: number | undefined): void;
  /** After the task's SDK session closed (cost is final). */
  onTaskEnd?(task: Task, stats: TaskStats): void;
  /** Extra lines appended to the task prompt. */
  promptLines?(task: Task): string[];
  /** Extra internal tools (results of the SDK's tool()), added to the `autopilot` MCP server. */
  internalTools?(deps: unknown): unknown[];
  /** P2 E3: a reason the task may not finish now (finish_task then fails the task with it), or null. */
  finishVeto?(taskId: string): string | null | undefined;
}
