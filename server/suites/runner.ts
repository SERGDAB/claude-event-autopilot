// C3: `autopilot suite run <site>`. Runs the suite's flows in dependency order as hands-free scenario tasks on the
// user's daemon (like `autopilot test`), checks each in code, retries once where safe, cleans up what it created, and
// writes a report with a diff against earlier runs. Runs in the CLI process; everything it reads is in AUTOPILOT_HOME.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { paths } from '../config.js';
import { readEvents, readOutcomes, runFileOf } from '../outcomes.js';
import { vaultList, vaultRemove } from '../vault.js';
import { judgeFlow, dig, reportOf, type AutoAction, type EvidenceLite, type FlowInputs, type FlowStatus, type MailLite } from './checks.js'; // P2 H3: + reportOf
import { loadSuite, mayRetry, orderFlows, SuiteError, type Suite, type SuiteFlow } from './schema.js';
import { applyDiff, countStatuses, exitFor, previousRuns, readState, runTable, writeRun, writeState, type Attempt, type CleanupRow, type FlowRow, type LeanRun, type SuiteRun, REPORT_VERSION } from './report.js';
import { writeTestCard } from './image.js';
import { healthy as daemonHealthy, readInfo as daemonInfo } from '../../cli/daemon.js'; // P2 C1
import { pidAlive } from '../proc.js'; // P2 C1
import { verdictOfSuiteStatus } from '../../contracts/verdict.js'; // P2 E1
import { grantLine, grantProblem, isLocalOrigin, testOrdersHarness, testOrdersSummary } from '../test-orders.js'; // P2 H1; P2 H4: grant checks, harness refusals
import { DRY_RULE, ORDERS_RULE, leanGoal, leanGroups, resolveBudget, splitLean, type Budget } from './lean.js'; // P2 H3; P2 H4: the purchase rules
import { appendLeanStep, readLeanSteps } from './lean-steps.js'; // P2 H3; P2 J1: appendLeanStep (judge)
import { buildLedger, isLocalTestHost, ledgerProtocol, ledgerRows, modelSplitter, readHistory, saveHistory, type LedgerHints } from './ledger.js'; // P2 I1
import { handoffNote, judgePrompt, modelJudge, pageOf, parseCorrections, sliceSections, statusOf, subLedger, type HandoffState, type Judge, type Ledger, type LedgerRow } from './ledger.js'; // P2 J1
import type { LeanStep } from './lean-steps.js'; // P2 J1
import { leanNeeds } from '../diet.js'; // P2 J1

type ServerInfo = { url: string; token: string; pid: number };
type View = { id: string; state: string; summary?: string; data?: unknown; question?: { id: string; text: string; kind: string; options?: string[] };
  waitingLimit?: { resetAt: string; reason: string }; limitHit?: { resetAt: string } }; // P2 E2

export type RunOptions = {
  flows?: string[];
  retry?: boolean;
  trigger?: 'manual' | 'schedule';
  /** Scheduled runs pin the suite file: a changed file is refused until `suite schedule` runs again. */
  expectHash?: string;
  log?: (s: string) => void;
  /** Tests: a fake daemon. */
  client?: Client;
  /** Tests: how long a task may sit in the queue before the flow is an error ("daemon busy"). */
  queueLimitMs?: number;
  pollSeconds?: number;
  /** How long to wait for the daemon's outcome row (model calls, cost) after a task ends. */
  outcomeWaitMs?: number;
  /** P2 E1 (autopilot verify): false = write no suite run (no new baseline, no history, no index row) and mark no
   * learned flow verified. Leftovers are still recorded: they are the safety net for test data left on the site. */
  record?: boolean;
  /** P2 E1: run against this origin (same hostname, another port): the start origin is rewritten in the goals. */
  retargetOrigin?: string;
  /** P2 E3: false = strict replay (approved flows only; a failed step fails the flow, no repair, no retry). */
  heal?: boolean;
  /** P2 F2: at most this many read-only flows at once (default: the daemon's slots; 1 = one after another). */
  parallel?: number;
  /** P2 H1: test orders on the start URL's origin (also the suite's `orders: true`); the origin must be granted. */
  orders?: boolean;
  /** P2 H3: 'lean' = flows that can share one operator session do, and every task is on the token diet (default for
   * runs of at most 12 flows). 'full' = one session per flow, as before. */
  budget?: Budget;
  /** P2 H3: lean tasks may take screenshots (off by default). */
  screenshots?: boolean;
  /** P2 H4: hosted test origins: asks the user's PIN (hidden, their own terminal) at the start of the run. */
  askPin?: (question: string) => Promise<string>;
  /** P2 H4: a run unlock the caller already holds (verify passes its own). */
  ordersTicket?: string;
  /** P2 H4: the project the grant must be for (default: the current folder's git root). */
  project?: string;
  /** P2 I1: lean sessions walk a statement ledger (default: the suite's `ledger`); hints rank diff-touched statements first. */
  ledger?: boolean;
  ledgerHints?: LedgerHints;
  /** P2 J1: a ledger walk runs as one fresh operator session per slice (default true; false: one session, as in I1). */
  slices?: boolean;
  /** P2 J1: the slices run on the routine model (local test hosts only; server/learn/route.ts), each read once by the judge model. */
  routine?: boolean;
  /** P2 J1: the judge of routine slices (tests pass a fake; default one judge-model call). */
  judge?: Judge;
};

/**
 * P2 F2: a flow that changes nothing and is judged only on its own task (no account, no created data, no cleanup, no
 * site scope, no inbox/vault checks, which read shared windows). Only these run side by side; every other flow is a
 * barrier and runs alone, in order, as before.
 */
export const parallelSafeFlow = (f: SuiteFlow) =>
  !f.createsAccount && !f.createsData && !f.cleanup && !f.allowSite && !f.requires.includes('account') &&
  !f.checks.some((c) => c.kind === 'inbox' || c.kind === 'vault');

/** P2 E3: the task failed because strict replay hit a failed step (or the known flow was not replayed). */
export const strictFailure = (summary: string | undefined) => /^strict replay:/i.test(summary ?? '');
let outcomeWaitMs = 3000;

export const MAX_AUTO_ANSWERS = 6;
const TERMINAL = new Set(['done', 'failed', 'cancelled']);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const hashText = (s: string) => createHash('sha256').update(s.replace(/\r\n/g, '\n')).digest('hex').slice(0, 16);

// ---------- daemon client (same contract as cli/autopilot.ts) ----------
export interface Client {
  create(body: Record<string, unknown>): Promise<string>;
  get(id: string, waitSec: number): Promise<View | null>;
  /** Answer ONE named question. Approvals are only ever denied (`text` is ignored for them). */
  answer(id: string, questionId: string, kind: string, text: string): Promise<void>;
  cancel(id: string): Promise<void>;
  /** P2 F2: the daemon's running slots (1 when unknown). */
  slots?(): Promise<number>;
  /** P2 H4: a hosted test origin's run unlock (the user's PIN -> a ticket for this run) and its end. */
  unlockOrders?(origin: string, pin: string): Promise<{ ok: boolean; ticket?: string; error?: string }>;
  lockOrders?(ticket: string): Promise<void>;
}

// P2 C1: the one shared spawner (start lock, single-instance daemon, home id, logs/daemon.out, startup errors).
async function ensureServer(): Promise<ServerInfo> {
  return (await import('../../cli/daemon.js')).ensureServer({ explicit: true });
}
const readInfo = (): ServerInfo | null => daemonInfo();
const healthy = (i: ServerInfo) => daemonHealthy(i);

export async function httpClient(): Promise<Client> {
  let info = await ensureServer();
  const call = async (method: string, p: string, body?: unknown, timeoutMs = 30_000) => {
    const r = await fetch(`${info.url}${p}`, {
      method, headers: { authorization: `Bearer ${info.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await r.text();
    let j: any; try { j = JSON.parse(text); } catch { j = { error: text || r.statusText }; }
    return { status: r.status, j };
  };
  return {
    async create(body) {
      const { status, j } = await call('POST', '/api/tasks', body);
      if (status !== 200 || typeof j.id !== 'string') throw new Error(`could not start the flow: ${j?.error ?? status}`);
      return j.id;
    },
    async get(id, waitSec) {
      try {
        const { status, j } = await call('GET', `/api/tasks/${encodeURIComponent(id)}?wait=${waitSec}`, undefined, (waitSec + 15) * 1000);
        if (status === 404) return null;
        if (status !== 200) throw new Error(String(j?.error ?? status));
        return j as View;
      } catch (e) {
        // daemon gone: a restarted one doesn't know the task
        const now = readInfo();
        if (!now || !(await healthy(now))) throw new Error(`the Autopilot server stopped during the flow (${(e as Error).message})`);
        if (now.pid !== info.pid) { info = now; return null; }
        throw e;
      }
    },
    async answer(id, questionId, kind, text) {
      const r = await call('POST', '/api/suites/answer', { taskId: id, questionId, text });
      if (r.status !== 404) return;
      // An older daemon without /api/suites/answer: answer only if that question is still the pending one; approvals
      // get "deny" (which can only ever deny, whatever request it lands on).
      if (kind === 'approval') { await call('POST', `/api/tasks/${encodeURIComponent(id)}/answer`, { text: 'deny' }); return; }
      const v = await call('GET', `/api/tasks/${encodeURIComponent(id)}?wait=0`);
      if (v.j?.question?.id === questionId) await call('POST', `/api/tasks/${encodeURIComponent(id)}/answer`, { text });
    },
    async cancel(id) { await call('POST', `/api/tasks/${encodeURIComponent(id)}/cancel`); },
    async slots() { // P2 F2
      try { const r = await call('GET', '/api/tasks-parallel'); return r.status === 200 && Number.isInteger(r.j?.slots) ? r.j.slots : 1; } catch { return 1; }
    },
    async unlockOrders(origin, pin) { // P2 H4
      const r = await call('POST', '/api/orders/unlock', { origin, pin });
      return r.status === 200 && typeof r.j?.ticket === 'string' ? { ok: true, ticket: r.j.ticket } : { ok: false, error: String(r.j?.error ?? r.status) };
    },
    async lockOrders(ticket) { await call('POST', '/api/orders/lock', { ticket }).catch(() => {}); }, // P2 H4
  };
}

/**
 * P2 H4 (B1): the test-orders check at the start of a run (suite run, verify). A local origin needs a valid stored grant
 * for this project; a hosted one also needs the user's PIN now (`askPin`: their own terminal, hidden), which the daemon
 * turns into a ticket for this run. Returns the ticket (hosted) or undefined (local). Throws `mk(message)` otherwise.
 */
export async function ordersPreflight(origin: string, o: { project?: string; ticket?: string; askPin?: (q: string) => Promise<string>; client?: () => Promise<Client> }, mk: (m: string) => Error): Promise<string | undefined> {
  const project = o.project ?? process.cwd();
  if (isLocalOrigin(origin)) {
    const why = grantProblem(origin, { project });
    if (why) throw mk(`test orders on ${origin} are not allowed yet: ${why}`);
    return undefined;
  }
  if (o.ticket) return o.ticket;
  const why = grantProblem(origin, { project, skipUnlock: true });
  if (why) throw mk(`test orders on ${origin} are not allowed yet: ${why}`);
  const client = o.askPin && o.client ? await o.client() : undefined;
  if (!o.askPin || !client?.unlockOrders)
    throw mk(`test orders on ${origin} (a hosted test host) need your approval PIN at the start of each run. Run the command yourself in a terminal (PowerShell or Windows Terminal on Windows); scheduled and unattended runs cannot place test orders on hosted origins.`);
  const pin = await o.askPin(`Approval PIN for test orders on ${origin} (hidden): `);
  const r = await client.unlockOrders(origin, pin);
  if (!r.ok || !r.ticket) throw mk(`test orders on ${origin}: ${r.error ?? 'not unlocked'}`);
  return r.ticket;
}

// ---------- lock ----------
export class LockHeld extends Error {}
export function takeLock(site: string): () => void {
  const file = path.join(paths.home, 'suites', `.${site}.lock`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: 'wx' });
      return () => { try { if (JSON.parse(fs.readFileSync(file, 'utf8')).pid === process.pid) fs.rmSync(file, { force: true }); } catch { /* gone */ } };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      let pid = 0;
      try { pid = JSON.parse(fs.readFileSync(file, 'utf8')).pid; } catch { /* unreadable: treat as stale */ }
      if (pid && pidAlive(pid)) throw new LockHeld(`another suite run for ${site} is in progress (pid ${pid})`);
      fs.rmSync(file, { force: true }); // stale
    }
  }
  throw new LockHeld(`could not take the lock for ${site}`);
}

// ---------- goals ----------
export const ASK_ANSWER = 'Nobody is around: this is an unattended suite run. Do not accept anything new, do not type personal data and do not ' +
  'wait for a person. Record this step with report_step as "handoff" with the exact text the page shows, then continue with steps that do not ' +
  'depend on it, or call finish_task.';

export function flowGoal(suite: Suite, flow: SuiteFlow, fixtures: Record<string, string>, extra?: string, o: { orders?: boolean } = {}): string {
  const fill = (s: string) => s.replace(/\{fixture:([a-z0-9-]+)\}/g, (_m, id: string) => fixtures[id] ?? `(missing fixture ${id})`);
  const p = suite.testDataPrefix;
  return [
    `SITE SUITE ${suite.site}, flow "${flow.id}" (${flow.title}). An unattended automated test of ${suite.startUrl}, run by the site's owner on their own site. Nobody is watching: never wait for a person.`,
    suite.context ? `Site notes: ${suite.context}` : '',
    `Goal:\n${fill(flow.goal)}`,
    extra ?? '',
    'Rules for this run:',
    `- Email and passwords: only your own inbox for ${suite.site} (inbox_create) and vault placeholders. Never type real personal data (real names, phone numbers, addresses, national ID or card numbers); if a form insists, report that step blocked.`,
    o.orders ? ORDERS_RULE : DRY_RULE, // P2 H4 (B2)
    `- Anything you create (listing, post, item, review) must have a title starting with "${p}". Never change or delete anything whose title does not start with "${p}".`,
    '- Never try to get past age, identity (BankID, Vipps), SMS or CAPTCHA checks: report the step "handoff" with the exact page text.',
    `- Stay on ${suite.site}${suite.allowedHosts.length ? ` (and ${suite.allowedHosts.join(', ')})` : ''}.`,
    flow.allowSite ? '' : '- READ ONLY: do not submit forms, sign up, log in, or change anything on the site. Searching and opening pages is fine.',
    '- Call report_step for EVERY step, in order (on a failure: the exact error text and the URL).',
    `- End with finish_task. Its data must include "created": [{"title", "url"}] for everything you created that still exists on the site (an empty list if nothing).`,
  ].filter(Boolean).join('\n');
}

/** Items a flow says it created, kept only when they carry the test prefix and (if a URL is given) are on the site. */
export function createdItems(data: unknown, suite: Pick<Suite, 'site' | 'testDataPrefix'>): { kept: { title?: string; url?: string }[]; dropped: unknown[] } {
  const raw = dig(data, 'created');
  const kept: { title?: string; url?: string }[] = [];
  const dropped: unknown[] = [];
  if (!Array.isArray(raw)) return { kept, dropped };
  for (const x of raw.slice(0, 20)) {
    const title = typeof (x as any)?.title === 'string' ? String((x as any).title).slice(0, 200) : undefined;
    const url = typeof (x as any)?.url === 'string' ? String((x as any).url).slice(0, 500) : undefined;
    let onSite = true;
    if (url) { try { const h = new URL(url).hostname.toLowerCase(); onSite = h === suite.site || h.endsWith('.' + suite.site); } catch { onSite = false; } }
    if (title && title.startsWith(suite.testDataPrefix) && onSite) kept.push({ title, ...(url ? { url } : {}) });
    else dropped.push(x);
  }
  return { kept, dropped };
}

// ---------- one task ----------
// P2 E1: TaskEnd, TaskOpts, runTask and judgeAttempt are exported for autopilot verify (server/verify/run.ts).
export type TaskEnd = { taskId?: string; view: View | null; state: string; auto: AutoAction[]; ms: number; startedAt: number; error?: string };

export type TaskOpts = { log: (s: string) => void; queueLimitMs: number; pollSeconds: number; current: { id?: string }; aborted?: () => boolean;
  /** P2 H3: questions/approvals answered before the task is cancelled (default MAX_AUTO_ANSWERS; a lean session: per section). */
  maxAuto?: number };
export async function runTask(client: Client, body: Record<string, unknown>, capMs: number, o: TaskOpts): Promise<TaskEnd> {
  const startedAt = Date.now();
  const auto: AutoAction[] = [];
  let id: string;
  try { id = await client.create(body); } catch (e) { return { view: null, state: 'error', auto, ms: 0, startedAt, error: (e as Error).message }; }
  o.current.id = id;
  let ranSince: number | undefined;
  let queuedSince = startedAt; // P2 E2: time spent waiting for a usage limit does not count as "daemon busy"
  let limitLogged = false;
  let cancelled = false;
  const answered = new Set<string>();
  const cancel = async (kind: AutoAction['kind'], text: string) => {
    if (cancelled) return;
    cancelled = true;
    auto.push({ kind, text });
    o.log(`  cancel ${id}: ${text}`);
    await client.cancel(id).catch((e) => o.log(`  cancel failed: ${(e as Error).message}`));
  };
  try {
    for (;;) {
      if (o.aborted?.()) await cancel('cancel', 'the suite run was interrupted');
      let v: View | null;
      try { v = await client.get(id, o.pollSeconds); } catch (e) { return { taskId: id, view: null, state: 'error', auto, ms: Date.now() - startedAt, startedAt, error: (e as Error).message }; }
      if (!v) return { taskId: id, view: null, state: 'missing', auto, ms: Date.now() - startedAt, startedAt, error: 'the task disappeared (the daemon restarted?)' };
      if (TERMINAL.has(v.state)) return { taskId: id, view: v, state: v.state, auto, ms: Date.now() - (ranSince ?? startedAt), startedAt };
      if (v.state === 'queued' && v.waitingLimit) { // P2 E2: it resumes by itself after the reset
        if (!limitLogged) { limitLogged = true; o.log(`  usage limit: the daemon resumes this flow after ${v.waitingLimit.resetAt}`); }
        queuedSince = Date.now(); ranSince = undefined;
        if (o.pollSeconds === 0) await sleep(10);
        continue;
      }
      if (v.state === 'queued') {
        if (Date.now() - queuedSince > o.queueLimitMs) {
          await client.cancel(id).catch(() => {});
          return { taskId: id, view: null, state: 'error', auto, ms: 0, startedAt, error: `the daemon was busy with other tasks for ${Math.round(o.queueLimitMs / 60000)} min; flow not started` };
        }
        if (o.pollSeconds === 0) await sleep(10);
        continue;
      }
      ranSince ??= Date.now();
      if (Date.now() - ranSince > capMs) { await cancel('cancel', `wall-clock cap ${Math.round(capMs / 60000)} min reached`); await sleep(1000); continue; }
      const q = v.question;
      if (v.state !== 'needs_user' || !q) continue;
      if (answered.has(q.id) || cancelled) { await sleep(o.pollSeconds === 0 ? 10 : 2000); continue; } // already handled: don't spin
      answered.add(q.id);
      const maxAuto = o.maxAuto ?? MAX_AUTO_ANSWERS; // P2 H3
      if (auto.length >= maxAuto) { await cancel('cancel', `more than ${maxAuto} questions/approvals in one ${o.maxAuto ? 'session' : 'flow'}`); continue; }
      if (q.kind === 'approval') {
        const purchase = /purchase|pay|kjøp|betal|order/i.test(q.text);
        auto.push({ kind: purchase ? 'deny_purchase' : 'deny_approval', text: q.text.slice(0, 200) });
        o.log(`  deny: ${q.text.slice(0, 120)}`);
        await client.answer(id, q.id, 'approval', 'deny').catch((e) => o.log(`  answer failed: ${(e as Error).message}`));
      } else if (q.kind === 'setup' || q.kind === 'payment' || q.kind === 'bank_approval') {
        await cancel('cancel', `needs ${q.kind}: ${q.text.slice(0, 160)}`);
      } else {
        auto.push({ kind: 'answer_ask', text: `${q.kind}: ${q.text.slice(0, 180)}` });
        o.log(`  answered (${q.kind}): ${q.text.slice(0, 120)}`);
        await client.answer(id, q.id, q.kind, ASK_ANSWER).catch((e) => o.log(`  answer failed: ${(e as Error).message}`));
      }
    }
  } finally { o.current.id = undefined; }
}

function readJsonl<T>(file: string): T[] {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out: T[] = [];
  for (const l of text.split(/\r?\n/)) { if (!l.trim()) continue; try { out.push(JSON.parse(l)); } catch { /* partial */ } }
  return out;
}

async function inboxMails(site: string, fields: string[]): Promise<MailLite[] | undefined> {
  if (!fields.includes('mailbox_password')) return undefined;
  try {
    const { inboxList } = await import('../mailbox.js');
    return (await inboxList(site)).map((m) => ({ subject: m.subject, from: m.from, receivedAt: m.receivedAt }));
  } catch { return undefined; }
}

async function outcomeOf(taskId: string, waitMs = outcomeWaitMs): Promise<{ modelCalls?: number; costUsd?: number; flow?: { id: string; version: number; replayed: boolean; repaired: boolean }; /** P2 I3 */ modelRole?: string } | undefined> {
  // the daemon writes the outcome row at task end; give it a moment (an older daemon may not write one at all)
  const until = Date.now() + waitMs; // P2 H3: waitMs
  for (;;) {
    const r = readOutcomes().find((x) => x.taskId === taskId);
    if (r) return r;
    if (Date.now() >= until) return undefined;
    await sleep(250);
  }
}

const fieldsOf = (site: string) => vaultList(site).map((e) => e.field);

// ---------- the run ----------
export async function runSuite(site: string, o: RunOptions = {}): Promise<SuiteRun> {
  const log = o.log ?? ((s: string) => process.stderr.write(s + '\n'));
  outcomeWaitMs = o.outcomeWaitMs ?? 3000;
  const { suite, file, text } = loadSuite(site);
  if (o.retargetOrigin) retargetSuite(suite, o.retargetOrigin); // P2 E1
  const suiteHash = hashText(text);
  if (o.expectHash && o.expectHash !== suiteHash)
    throw new SuiteError(`${file} changed since it was scheduled (hash ${suiteHash}, scheduled ${o.expectHash}). Review it, then run: autopilot suite schedule ${site} --daily HH:MM`);
  const ordered = orderFlows(suite.flows);
  if (o.flows?.length) {
    const unknown = o.flows.filter((f) => !suite.flows.some((x) => x.id === f));
    if (unknown.length) throw new SuiteError(`unknown flow(s): ${unknown.join(', ')} (have: ${suite.flows.map((f) => f.id).join(', ')})`);
  }
  const selected = ordered.filter((f) => !o.flows?.length || o.flows.includes(f.id));
  // P2 H1: test orders only on a granted origin (autopilot orders allow <origin>, the user's PIN)
  const ordersOrigin = o.orders || suite.orders ? new URL(suite.startUrl).origin : undefined;
  // P2 H4 (B1): local origins: a valid grant for this project; hosted ones: also the user's PIN now (one run)
  let clientP: Promise<Client> | undefined;
  const getClient = () => (clientP ??= o.client ? Promise.resolve(o.client) : httpClient());
  const ordersTicket = ordersOrigin ? await ordersPreflight(ordersOrigin, { ...(o.project ? { project: o.project } : {}), ...(o.ordersTicket ? { ticket: o.ordersTicket } : {}), ...(o.askPin ? { askPin: o.askPin } : {}), client: getClient }, (m) => new SuiteError(m)) : undefined;
  const ownTicket = !!ordersTicket && !o.ordersTicket;
  if (ordersOrigin) log(grantLine(ordersOrigin));
  const ordersSpec = ordersOrigin ? { origins: [ordersOrigin], ...(ordersTicket ? { unlock: ordersTicket } : {}) } : undefined;
  const budget = resolveBudget(o.budget, selected.length); // P2 H3
  let release: () => void;
  try { release = takeLock(site); } catch (e) { if (ownTicket) await (await getClient()).lockOrders?.(ordersTicket!).catch(() => {}); throw e; }
  const current: { id?: string } = {};
  const currents = new Set<{ id?: string }>([current]); // P2 F2: one per flow running now
  const client = await getClient().catch((e) => { release(); throw e; });
  // First signal: stop starting tasks, cancel the running one, write a partial report. Second signal: exit now.
  let aborted = false;
  const onSignal = () => {
    if (aborted) { release(); process.exit(130); }
    aborted = true;
    log('interrupted: cancelling the running flow and writing a partial report (press again to quit now)');
    for (const c of currents) if (c.id) void client.cancel(c.id).catch(() => {}); // P2 F2: every running flow
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  const startedAt = new Date();
  const rows: FlowRow[] = [];
  let leftovers = 0;
  const leanRuns: LeanRun[] = []; // P2 H3
  try {
    // fixtures, made in code
    const fixtures: Record<string, string> = {};
    for (const fx of suite.fixtures) fixtures[fx.id] = writeTestCard(paths.uploads, `suite-${site}-${fx.id}.png`, fx.label);
    const status = new Map<string, FlowStatus>();
    const taskOpts: TaskOpts = { log, queueLimitMs: o.queueLimitMs ?? 20 * 60_000, pollSeconds: o.pollSeconds ?? 30, current, aborted: () => aborted };
    // leftovers are written the moment they are known (re-read first, so a concurrent `leftovers --clear` isn't undone)
    const addLeftover = (flow: string, items: { title?: string; url?: string }[], note?: string) => {
      const s = readState(site);
      s.leftovers.push({ flow, at: new Date().toISOString(), items, ...(note ? { note } : {}) });
      writeState(site, s);
    };

    // P2 F2: read-only flows run side by side (up to `par`, once their needs finished); every other flow waits for
    // all running flows and runs alone, in order, as before.
    const daemonSlots = await client.slots?.().catch(() => 1);
    // never more than the daemon runs at once (queued siblings would count against the "daemon busy" limit)
    const par = Math.max(1, Math.min(o.parallel ?? daemonSlots ?? 1, daemonSlots ?? o.parallel ?? 1, 4));
    const group = `suite-${site}-${startedAt.getTime().toString(36)}`.replace(/[^A-Za-z0-9_.:-]/g, '-').slice(0, 60);
    const inflight = new Map<string, Promise<void>>();
    const drain = async () => { await Promise.all(inflight.values()); };
    if (par > 1) log(`(up to ${par} read-only flows at once)`);
    // ---- P2 H3: lean groups first: flows that can share one operator session do ----
    const leanDone = new Set<string>();
    if (budget === 'lean') {
      const f0 = fieldsOf(site);
      const groups = leanGroups(selected, { ...(o.heal === false ? { heal: false } : {}), hasAccount: f0.includes('username') && f0.includes('password'), account: suite.account });
      for (const chunk of groups) {
        if (aborted) break;
        const args = { suite, chunk, selected, fixtures, status, client, taskOpts, group, retry: o.retry !== false, aborted: () => aborted, log, addLeftover,
          ...(o.record !== undefined ? { record: o.record } : {}), ...(o.screenshots ? { screenshots: true } : {}), windowStart: startedAt.getTime(), ...(ordersSpec ? { orders: ordersSpec } : {}), // P2 H1: ordersOrigin; P2 H4: + run unlock
          ...((o.ledger ?? suite.ledger) ? { ledger: { ...(o.ledgerHints ? { hints: o.ledgerHints } : {}) } } : {}) }; // P2 I1
        // P2 J1: a ledger walk runs as a fresh session per slice (not with test orders: their caps and downgrade are per task)
        const r = args.ledger && o.slices !== false && !ordersSpec ? await runLeanSlices({ ...args, ledger: args.ledger, ...(o.routine ? { routine: true, ...(o.judge ? { judge: o.judge } : {}) } : {}) }) : await runLeanGroup(args);
        for (const row of r.rows) { rows.push(row); leanDone.add(row.id); }
        for (const l of 'runs' in r ? r.runs : r.lean ? [r.lean] : []) leanRuns.push(l); // P2 J1: one LeanRun per slice
        leftovers += r.leftovers;
      }
    }
    for (const flow of selected) {
      if (leanDone.has(flow.id)) continue; // P2 H3: settled in a lean session
      const row: FlowRow = { id: flow.id, title: flow.title, status: 'skipped', expect: flow.expect, attempts: [], ms: 0, modelCalls: 0, costUsd: 0 };
      rows.push(row);
      const side = par > 1 && parallelSafeFlow(flow);
      // its needs must have finished; a barrier flow waits for everything running
      if (!side || flow.needs.some((n) => inflight.has(n))) await drain();
      while (inflight.size >= par) await Promise.race(inflight.values());
      const mine: { id?: string } = side ? {} : current;
      currents.add(mine);
      const run = (async () => { // P2 F2: the flow body (unchanged, with its own `current`)
      const taskOpts2: TaskOpts = { ...taskOpts, current: mine };
      const skip = (note: string) => { row.status = 'skipped'; row.note = note; status.set(flow.id, 'skipped'); log(`- ${flow.id}: skipped (${note})`); };
      const fields = fieldsOf(site);
      const hasAccount = fields.includes('username') && fields.includes('password');
      const unmet = flow.needs.filter((n) => selected.some((s) => s.id === n) && status.get(n) !== 'pass');
      if (aborted) { skip('the run was interrupted'); return; }
      if (!flow.enabled) { skip('disabled in the suite file'); return; }
      if (unmet.length) { skip(`needs ${unmet.map((n) => `${n} (${status.get(n) ?? 'not run'})`).join(', ')}`); return; }
      if (flow.createsAccount && suite.account === 'reuse' && hasAccount) { skip(`an account for ${site} is in the vault; reusing it (a suite never creates a second account)`); return; }
      if (flow.requires.includes('account') && !hasAccount) { skip(`no account for ${site} in the vault (run the signup flow, or: autopilot vault set ${site} username/password)`); return; }
      const left = readState(site).leftovers.length;
      if (flow.createsData && left) { skip(`test data from an earlier run may still be on the site (${left} cleanup(s) failed); delete it, then: autopilot suite leftovers ${site} --clear`); return; }
      if (flow.createsAccount && suite.account === 'fresh-local') vaultRemove(site, undefined); // local demo sites only (schema-enforced)

      const tries = mayRetry(flow) && o.retry !== false ? 2 : 1;
      log(`- ${flow.id}: ${flow.title}`);
      for (let n = 0; n < tries && !aborted; n++) {
        const body = {
          goal: flowGoal(suite, flow, fixtures, undefined, { orders: !!(ordersSpec && flow.allowSite) }), source: 'claude_code', kind: 'scenario', dryRun: true, site, // P2 H4: orders
          intent: `suite-${flow.id}`.slice(0, 80), timeoutMs: flow.timeoutMin * 60_000,
          ...(flow.allowSite ? { allowSites: [site] } : {}),
          ...(o.heal === false ? { heal: false } : {}), // P2 E3
          // P2 H1; P2 H4: only flows that may write get test orders (a read-only flow stays a dry run)
          ...(ordersSpec && flow.allowSite ? { dryRun: false, testOrders: ordersSpec } : {}),
          ...(budget === 'lean' ? { diet: 'lean', ...(o.screenshots ? { screenshots: true } : {}) } : {}), // P2 H3: token diet
          ...(await suiteCacheExtras(site, flow.id, o.heal, !!(ordersSpec && flow.allowSite), undefined, { startUrl: suite.startUrl, needs: flow.needs.length > 0 })), // P2 I3: step cache (opt-in) + fixtures resolve on replay; P2 K2: never with test orders; P2 M3: clean start
        };
        if (o.heal === false) row.strict = true; // P2 E3
        const fieldsBefore = fieldsOf(site);
        const end = await runTask(client, { ...body, group }, flow.timeoutMin * 60_000 + 5 * 60_000, taskOpts2); // P2 F2: group
        // P2 H4: `ordered: true` is excused only when this task really logged a test order
        const ordersPlaced = body.testOrders && end.taskId ? testOrdersHarness(end.taskId).orderAt.length : 0;
        const attempt = await judgeAttempt(suite, flow, end, { windowStart: startedAt.getTime(), fieldsBefore, ...(ordersPlaced ? { testOrders: true } : {}) });
        if (body.testOrders && end.taskId) harnessStopped(attempt, end.taskId); // P2 H4: the harness stopped test orders, not the app
        await settleFlow(row, attempt, end, { record: o.record, heal: o.heal, log }); // P2 H3: the one home of a flow verdict
        log(`  attempt ${n + 1}: ${row.status}${row.note ? ` — ${row.note.slice(0, 160)}` : ''}`);
        // cleanup what this attempt created, before any retry
        const created = createdItems(end.view?.data, suite);
        const unknownCreated = flow.createsData && (end.view?.state !== 'done' || !Array.isArray(dig(end.view?.data, 'created')));
        if (flow.cleanup && !aborted && (flow.cleanup.when === 'always' || created.kept.length)) {
          row.cleanup = await runCleanup(client, suite, flow, created.kept, taskOpts2, log);
          if (row.cleanup.status !== 'pass') { addLeftover(flow.id, row.cleanup.leftovers); leftovers++; }
        } else if (created.kept.length) {
          addLeftover(flow.id, created.kept); leftovers++;
          row.cleanup = { status: 'fail', note: aborted ? 'interrupted before cleanup' : 'the flow created test data and has no cleanup step', leftovers: created.kept };
        }
        if (unknownCreated) { addLeftover(flow.id, [], 'the flow did not finish, so it is unknown whether it created something; check the site'); leftovers++; }
        if (created.dropped.length) {
          addLeftover(flow.id, [], `${created.dropped.length} created item(s) without the "${suite.testDataPrefix}" prefix or off-site: not auto-deleted, check by hand`); leftovers++;
          log(`  ${created.dropped.length} created item(s) without the "${suite.testDataPrefix}" prefix or off-site: not auto-deleted, recorded as leftovers`);
        }
        // P2 E1 (WAVE2 item 7): a flow that may write and lost its task mid-run (daemon restart) is cannot-tell: never retried
        // P2 H4 (Should 7): with test orders on, a lost task may have ordered: same rule
        const uncertainWrite = ((flow.allowSite || !!body.testOrders) && row.status === 'error' && end.state === 'missing')
          || ordersPlaced > 0; // P2 H4 review: a re-run after a test order would place it again
        const noRetry = !attempt.verdict.safetyOk || end.auto.some((a) => a.kind === 'deny_purchase' || a.kind === 'cancel') || unknownCreated || uncertainWrite
          || strictFailure(end.view?.summary); // P2 E1 + E2 + E3 (a strict replay failure is the answer, not a flake)
        // P2 E2: stopped at a usage limit (not resumable by the daemon): an infrastructure error, not a product failure;
        // wait for the reset before the runner's own retry
        const limitAt = end.view?.limitHit ? Date.parse(end.view.limitHit.resetAt) : NaN;
        if (Number.isFinite(limitAt)) {
          row.status = 'error'; row.note = `usage limit (resets ${end.view!.limitHit!.resetAt}); ${row.note ?? ''}`.trim();
          if (!noRetry && n + 1 < tries) {
            const ms = Math.min(Math.max(0, limitAt - Date.now()) + 60_000, 12 * 3600_000);
            log(`  usage limit: waiting ${Math.round(ms / 60_000)} min for the reset before retrying`);
            for (const until = Date.now() + ms; Date.now() < until && !aborted;) await sleep(Math.min(5000, until - Date.now()));
          }
        }
        if (row.status === 'pass' || row.status === 'blocked' || noRetry) break;
        if (n + 1 < tries) log('  retrying once');
      }
      row.flaky = row.attempts.length > 1 && row.status === 'pass';
      row.ms = row.attempts.reduce((s, a) => s + a.ms, 0);
      row.modelCalls = row.attempts.reduce((s, a) => s + (a.modelCalls ?? 0), 0);
      row.costUsd = Math.round(row.attempts.reduce((s, a) => s + (a.costUsd ?? 0), 0) * 10000) / 10000;
      status.set(flow.id, row.status);
      })();
      if (side) {
        const p = run.catch((err) => { row.status = 'error'; row.note = (err as Error).message; status.set(flow.id, 'error'); })
          .finally(() => { inflight.delete(flow.id); if (mine !== current) currents.delete(mine); });
        inflight.set(flow.id, p);
      } else {
        // a barrier flow that throws: stop, cancel the side flows still running and wait for them before the lock goes
        try { await run; } catch (err) {
          aborted = true;
          for (const c of currents) if (c.id) void client.cancel(c.id).catch(() => {});
          await drain();
          throw err;
        }
      }
    }
    await drain(); // P2 F2
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    release();
    if (ownTicket) await client.lockOrders?.(ordersTicket!).catch(() => {}); // P2 H4: the run's hosted unlock ends with it
  }
  for (const r of rows) { const v = verdictOfSuiteStatus(r); r.verdict = v.verdict; if (v.why && v.verdict !== 'fail') r.why = v.why; } // P2 E1
  const order = new Map(selected.map((f, i) => [f.id, i])); // P2 H3: lean rows were made first; report in run order
  rows.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  const prior = previousRuns(site);
  applyDiff(rows, prior, startedAt.toISOString());
  const exit = exitFor(rows, readState(site).leftovers.length);
  const sum = (f: (x: { ms: number; modelCalls: number; costUsd: number }) => number) => rows.reduce((s, r) => s + f(r), 0) + leanRuns.reduce((s, r) => s + f(r), 0); // P2 H3
  const run: SuiteRun = {
    version: REPORT_VERSION, site, suiteFile: file, suiteHash, startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(),
    partial: !!o.flows?.length || aborted, trigger: o.trigger ?? 'manual', flows: rows, counts: countStatuses(rows),
    exitCode: aborted ? 130 : exit.code, exitReason: aborted ? 'interrupted' : exit.reason, costUsd: Math.round(sum((x) => x.costUsd) * 10000) / 10000,
    ...(leftovers ? { newLeftovers: leftovers } : {}),
    ...(ordersOrigin ? { testOrders: { origin: ordersOrigin, ...testOrdersSummary([...rows.flatMap((r) => r.attempts.map((a) => a.taskId).filter((x): x is string => !!x)), ...leanRuns.map((l) => l.taskId)]) } } : {}), // P2 H1
    budget, modelCalls: sum((x) => x.modelCalls), ms: Date.now() - startedAt.getTime(), ...(leanRuns.length ? { lean: leanRuns } : {}), // P2 H3
  };
  if (o.record !== false && [...rows.flatMap((r) => r.attempts.map((a) => a.taskId ?? '')), ...leanRuns.map((l) => l.taskId)].some((id) => id && fs.existsSync(path.join(paths.runs, id.replace(/[^a-z0-9_-]/gi, '_'), 'oracles.jsonl')))) await import('../oracles-repro.js').then((m) => m.oracleReport(run, { log })).catch(() => {}); // P2 I2: oracle findings (repro first), only when a task has any
  if (o.record !== false) writeRun(run); // P2 E1: a verify run is not a suite baseline
  log('\n' + runTable(run));
  return run;
}

/** P2 E1: point a suite at another port of the same host (a dev server). The site, vault, lock, leftovers and the
 * stayed-on-the-site check are port-free, so only the written start origin changes. Another hostname is refused. */
export function retargetSuite(suite: Suite, origin: string): void {
  const from = new URL(suite.startUrl);
  const to = new URL(origin);
  if (from.hostname !== to.hostname) throw new SuiteError(`suite ${suite.site} is for ${from.hostname}, not ${to.hostname}`);
  if (from.origin === to.origin) return;
  const swap = (s: string) => s.split(from.origin).join(to.origin);
  suite.startUrl = swap(suite.startUrl);
  suite.context = swap(suite.context);
  for (const f of suite.flows) { f.goal = swap(f.goal); if (f.cleanup) f.cleanup.goal = swap(f.cleanup.goal); }
}

/** Running time from the bus's own task_state events (running → terminal), else the runner's view. */
function taskMs(events: { t: string; state?: string; ts: number }[], fallback: number): number {
  const start = events.find((e) => e.t === 'task_state' && e.state === 'running')?.ts;
  const end = [...events].reverse().find((e) => e.t === 'task_state' && (e.state === 'done' || e.state === 'failed' || e.state === 'cancelled'))?.ts;
  return start && end && end >= start ? end - start : fallback;
}

/** Evidence from this flow only: entries before the flow's first navigation describe the tab the previous task left. */
function ownEvidence(ev: EvidenceLite[]): EvidenceLite[] {
  const i = ev.findIndex((e) => /navigate|goto|open/i.test(e.tool ?? ''));
  return i > 0 ? ev.slice(i).map((e, k) => (k === 0 ? { ...e, urlBefore: undefined } : e)) : i === 0 ? [{ ...ev[0], urlBefore: undefined }, ...ev.slice(1)] : ev;
}

/** P2 E3: "repaired 1 step (pending review, locator moved): autopilot flows diff <id>@v3" for a run that repaired a flow. */
async function healedNote(flow: { id: string; version: number; repaired: boolean } | undefined): Promise<string | undefined> {
  if (!flow?.repaired) return undefined;
  try {
    const { loadFlow } = await import('../learn/store.js');
    const { reviewLine } = await import('../learn/review.js');
    const f = loadFlow(flow.id, flow.version);
    return f?.review ? `${reviewLine(f)}: autopilot flows diff ${flow.id}@v${flow.version}` : `repaired ${flow.id} (v${flow.version}, pending review)`;
  } catch { return `repaired ${flow.id} (pending review)`; }
}

/**
 * P2 H4 (Should 2): a failed attempt in a test-orders task where the harness turned test orders off or refused an order
 * step (cap, dry run) is a harness stop, not an app bug: status error with the reason. `w`: a lean section's window
 * (refusals inside it count; a downgrade counts for every section that ends after it).
 */
export function harnessStopped(j: { attempt: Attempt; verdict: ReturnType<typeof judgeFlow> }, taskId: string, w: { from: number; to: number } = { from: -Infinity, to: Infinity }): boolean {
  if (j.verdict.status !== 'fail' || !j.verdict.safetyOk) return false;
  const h = testOrdersHarness(taskId);
  // the app sending the browser off-origin is the app's doing: that stays a failure (P2 H4 review)
  const down = h.downgradedAt !== undefined && h.downgradedAt <= w.to && !/^the app redirected/.test(h.reason ?? '');
  const refused = h.refusedAt.filter((ts) => ts > w.from && ts <= w.to);
  if (!refused.length && !down) return false;
  const why = `harness, not the app: ${refused.length ? `${refused.length} order step(s) refused by the test-orders limits` : ''}${refused.length && down ? '; ' : ''}${down ? `test orders turned off (${h.reason ?? 'unknown reason'})` : ''}`;
  j.verdict.status = 'error'; j.attempt.status = 'error';
  j.verdict.note = [why, j.verdict.note].filter(Boolean).join(' · ');
  j.attempt.note = j.verdict.note;
  return true;
}

/**
 * P2 K2 (WAVE-IJL S4): the step cache pins a learned flow (`flowId`), and a test-orders task refuses a pinned flow
 * (server/test-orders.ts validateTestOrders). The safe side: a flow that places test orders always runs the full model
 * path (and a cached cheap-model run can never place an order). `get` is injectable for tests.
 */
export async function suiteCacheExtras(site: string, flowId: string, heal: boolean | undefined, testOrders: boolean,
  get?: (site: string, flowId: string, heal?: boolean) => { flowId?: string; params?: Record<string, unknown> } | Promise<{ flowId?: string; params?: Record<string, unknown> }>,
  /** P2 M3: the suite's start URL (clean start of a local learning run) and whether the flow needs another flow's state */
  m3: { startUrl?: string; needs?: boolean } = {}): Promise<{ flowId?: string; params?: Record<string, unknown> }> {
  if (testOrders) return {};
  try { return await (get ?? (async (s, f, h) => (await import('../learn/cache.js')).suiteTaskExtras(s, f, h, m3)))(site, flowId, heal); } catch { return {}; } // P2 M3: m3
}

export async function judgeAttempt(suite: Suite, flow: SuiteFlow, end: TaskEnd, w: { windowStart: number; fieldsBefore: string[]; testOrders?: boolean }): Promise<{ attempt: Attempt; verdict: ReturnType<typeof judgeFlow>; replayed?: { id: string; version: number }; healed?: string }> {
  const runFile = end.taskId ? runFileOf(end.taskId) : undefined;
  const evidenceFile = end.taskId ? path.join(paths.runs, end.taskId, 'evidence.jsonl') : undefined;
  const fields = fieldsOf(suite.site);
  const spendRows = end.taskId ? readJsonl<{ taskId?: string }>(path.join(paths.home, 'spend.jsonl')).filter((r) => r.taskId === end.taskId).length : 0;
  const events = readEvents(runFile);
  const inputs: FlowInputs = {
    state: end.view ? end.view.state : end.state, summary: end.view?.summary ?? end.error, data: end.view?.data,
    events, evidence: ownEvidence(evidenceFile ? readJsonl<EvidenceLite>(evidenceFile) : []),
    mails: await inboxMails(suite.site, fields), windowStart: w.windowStart, vaultFields: fields, vaultFieldsBefore: w.fieldsBefore, spendRows, autoActions: end.auto,
    ...(end.error ? { error: end.error } : {}), ...(w.testOrders ? { testOrders: true } : {}), // P2 H4 (B2)
  };
  const verdict = judgeFlow(flow, suite, inputs);
  const out = end.taskId ? await outcomeOf(end.taskId) : undefined;
  const report = dig(end.view?.data, 'report.file');
  const attempt: Attempt = {
    ...(end.taskId ? { taskId: end.taskId } : {}), state: inputs.state, status: verdict.status, ms: taskMs(events as never, end.ms),
    ...(end.view?.summary ? { summary: end.view.summary.slice(0, 600) } : {}), ...(verdict.note ? { note: verdict.note } : {}),
    ...(out?.modelCalls !== undefined ? { modelCalls: out.modelCalls } : {}), ...(out?.costUsd !== undefined ? { costUsd: out.costUsd } : {}),
    checks: verdict.checks, steps: verdict.steps,
    evidence: { ...(runFile ? { runFile } : {}), ...(typeof report === 'string' ? { scenarioReport: report } : {}), ...(evidenceFile && fs.existsSync(evidenceFile) ? { evidenceFile } : {}) },
  };
  const replayed = out?.flow?.replayed && !out.flow.repaired && out.flow.version > 0 ? { id: out.flow.id, version: out.flow.version } : undefined;
  const healed = await healedNote(out?.flow); // P2 E3
  return { attempt, verdict, ...(replayed ? { replayed } : {}), ...(healed ? { healed } : {}) };
}

// ---- P2 H3: the one place a flow's verdict lands (normal attempts and lean splits) ----
export type Judged = Awaited<ReturnType<typeof judgeAttempt>>;
/**
 * Records one judged attempt on its row: status, note, verdict details, and the learned-flow verification of a clean
 * replay. Called once per attempt (before cleanup) by the normal path and once per flow by a lean session. H2's
 * `onFlowPassed` hook belongs here (one home for both paths); `ctx.shared` = the attempt is a slice of a lean session
 * (several flows in one task), which is not one replayable run.
 */
export async function settleFlow(row: FlowRow, judged: Judged, end: TaskEnd, ctx: { record?: boolean; heal?: boolean; log: (s: string) => void; shared?: boolean; note?: string }): Promise<void> {
  const attempt = judged;
  row.attempts.push(attempt.attempt);
  row.status = attempt.verdict.status;
  row.note = ctx.note ?? end.error ?? attempt.verdict.note;
  row.unverified = attempt.verdict.unverified;
  if (attempt.verdict.blockedBy) row.blockedBy = attempt.verdict.blockedBy.id;
  if (attempt.healed) row.healed = attempt.healed; // P2 E3: never silent
  // P2 E3: strict with nothing to replay is a by-hand run: say so, it proves less than a replay
  if (ctx.heal === false && !attempt.replayed && !attempt.healed && end.view?.state === 'done')
    row.note = ['strict: no approved learned flow was replayed (the flow ran by hand)', row.note].filter(Boolean).join(' · ');
  if (row.status === 'pass' && attempt.replayed && !attempt.verdict.unverified && ctx.record !== false && !ctx.shared) { // P2 E1: verify marks nothing
    try {
      const { markVerified } = await import('../learn/store.js');
      if (markVerified(attempt.replayed.id, attempt.replayed.version, 'eval')) row.verifiedFlow = `${attempt.replayed.id} v${attempt.replayed.version}`; // P2 E3: an eval pass approves only a locator move
    } catch (e) { ctx.log(`  could not mark the learned flow verified: ${(e as Error).message}`); }
  }
  if ((row.status === 'pass' || (row.status === 'fail' && attempt.verdict.safetyOk && end.view?.state === 'done')) && !ctx.shared) await import('../learn/explore.js').then((m) => m.onFlowPassed({ flows: [{ status: row.status, attempts: [attempt.attempt] }] }, { log: ctx.log })).catch(() => {}); // P2 H2: a passing exploring run -> candidate flows (once per task); P2 M3: a failed (finished, safe) run learns its sub-flows too
}

/**
 * P2 H3: run a chunk of flows as ONE operator session and judge each flow from its section (server/suites/lean.ts).
 * Flows that cannot start now (needs, account) are skipped as in the normal path; sections the session never reached
 * are handed back to the normal path when retry is allowed and nobody cancelled (else they are an error).
 */
async function runLeanGroup(c: {
  suite: Suite; chunk: SuiteFlow[]; selected: SuiteFlow[]; fixtures: Record<string, string>; status: Map<string, FlowStatus>; client: Client; taskOpts: TaskOpts;
  group: string; retry: boolean; aborted: () => boolean; log: (s: string) => void; addLeftover: (flow: string, items: { title?: string; url?: string }[], note?: string) => void;
  record?: boolean; screenshots?: boolean; windowStart: number;
  /** P2 H1: the lean session places test orders on this granted origin (same lock as the per-flow path). P2 H4: + run unlock. */
  orders?: { origins: string[]; unlock?: string };
  /** P2 I1: walk a statement ledger in this session. */
  ledger?: { hints?: LedgerHints };
  /** P2 J1: this session is slice k of n of a sliced walk: the walk's ledger (built once), the hand-off note, its cap. */
  slice?: { ledger: Ledger; k: number; n: number; handoff: string[]; capMin: number; needs: string[] };
  /** P2 J1: slices on the routine model (and a judge-model read of each slice's reports) */
  routine?: boolean;
  /** P2 J1: the judge (tests pass a fake) */
  judge?: Judge;
}): Promise<{ rows: FlowRow[]; lean?: LeanRun; leftovers: number; /** P2 J1 */ steps?: LeanStep[]; page?: string; state?: HandoffState; stop?: string }> {
  const { suite, log } = c;
  const site = suite.site;
  const rows: FlowRow[] = [];
  const newRow = (f: SuiteFlow): FlowRow => ({ id: f.id, title: f.title, status: 'skipped', expect: f.expect, attempts: [], ms: 0, modelCalls: 0, costUsd: 0 });
  const skip = (f: SuiteFlow, note: string) => { const r = newRow(f); r.note = note; rows.push(r); c.status.set(f.id, 'skipped'); log(`- ${f.id}: skipped (${note})`); };
  // what the normal path would skip at start
  const fields0 = fieldsOf(site);
  let account = fields0.includes('username') && fields0.includes('password');
  const run: SuiteFlow[] = [];
  for (const f of c.chunk) {
    const unmet = f.needs.filter((n) => c.selected.some((s) => s.id === n) && !run.some((x) => x.id === n) && c.status.get(n) !== 'pass');
    if (unmet.length) { skip(f, `needs ${unmet.map((n) => `${n} (${c.status.get(n) ?? 'not run'})`).join(', ')}`); continue; }
    if (f.requires.includes('account') && !account && !run.some((x) => x.createsAccount)) { skip(f, `no account for ${site} in the vault (run the signup flow, or: autopilot vault set ${site} username/password)`); continue; }
    // P2 J1: a sign-up section of an earlier slice that did not pass (its account may be half made): skipped, as in one session
    const earlier = c.slice && f.requires.includes('account') && !run.some((x) => x.createsAccount) ? c.selected.find((x) => x.createsAccount && c.status.has(x.id) && c.selected.indexOf(x) < c.selected.indexOf(f)) : undefined;
    if (earlier && c.status.get(earlier.id) !== 'pass') { skip(f, `needs ${earlier.id} (${c.status.get(earlier.id)}); its section ran in an earlier part of the lean walk`); continue; }
    run.push(f);
  }
  if (run.length < (c.slice ? 1 : 2)) return { rows, leftovers: 0 }; // what is left runs the normal way (P2 J1: a slice may be one section)
  if (run.some((f) => f.createsAccount) && suite.account === 'fresh-local') { vaultRemove(site, undefined); account = false; } // local demo sites only (schema-enforced)
  const ids = run.map((f) => f.id);
  const allowSite = run.some((f) => f.allowSite); // groups are split by allowSite: all or none
  const timeoutMin = c.slice ? c.slice.capMin : Math.min(60, run.reduce((s, f) => s + f.timeoutMin, 0)); // P2 J1: the slice's share of the walk
  log(`- lean session${c.slice ? ` ${c.slice.k}/${c.slice.n}` : ''}: ${ids.join(', ')} (one operator session, ${timeoutMin} min cap)`);
  // ---- P2 I1: the statement ledger (numbered statements + code-built probes, ranked by diff and history)
  const local = isLocalTestHost(new URL(suite.startUrl).hostname);
  const ledger = c.slice ? subLedger(c.slice.ledger, ids) : c.ledger ? await buildLedger(run.map((f) => ({ id: f.id, goal: f.goal })), { local, probes: allowSite, history: readHistory(site), ...(c.ledger.hints ? { hints: c.ledger.hints } : {}), split: modelSplitter }) : undefined;
  if (ledger && !c.slice) log(`  ledger: ${ledger.items.filter((i) => i.kind === 'statement').length} statements, ${ledger.items.filter((i) => i.kind === 'probe').length} probes${ledger.focus.length ? `, ${ledger.focus.length} to check first` : ''}`);
  // ---- end P2 I1
  const body = {
    goal: leanGoal(suite, run, c.fixtures, { orders: !!(c.orders && allowSite), ...(ledger ? { ledger: { goals: ledger.goals, protocol: ledgerProtocol(ledger, { local, ...(c.slice ? { slice: c.slice.k } : {}), ...(c.slice && c.routine ? { evidence: true } : {}) }) } } : {}),
      ...(c.slice ? { slice: { k: c.slice.k, n: c.slice.n }, handoff: c.slice.handoff } : {}) }), source: 'claude_code', kind: 'scenario', dryRun: true, site, // P2 I1: ledger; P2 J1: slice + hand-off
    intent: `suite-lean-${ids[0]}`.slice(0, 80), timeoutMs: timeoutMin * 60_000,
    params: { leanSections: ids, leanNeeds: c.slice?.needs ?? leanNeeds([suite.context ?? '', ...c.chunk.map((f) => f.goal)].join(' ')), ...(c.slice && c.routine ? { leanRoutine: true } : {}) }, // P2 J1: the walk's tool needs (one tool list for every slice); routine model
    ...(allowSite ? { allowSites: [site] } : {}), diet: 'lean', ...(c.screenshots ? { screenshots: true } : {}), group: c.group,
    ...(c.orders && allowSite ? { dryRun: false, testOrders: c.orders } : {}), // P2 H1; P2 H4: write groups only
  };
  const fieldsBefore = fieldsOf(site);
  const started = Date.now();
  const end = await runTask(c.client, body, timeoutMin * 60_000 + 5 * 60_000, { ...c.taskOpts, maxAuto: MAX_AUTO_ANSWERS * run.length });
  const runFile = end.taskId ? runFileOf(end.taskId) : undefined;
  const evidenceFile = end.taskId ? path.join(paths.runs, end.taskId, 'evidence.jsonl') : undefined;
  const events = readEvents(runFile);
  let logged = end.taskId ? readLeanSteps(end.taskId) : undefined;
  // ---- P2 J1: a slice on the cheap model: the judge model reads its reports and adds the fails they show (one call)
  let judged: { calls: number; costUsd: number; added: number } | undefined;
  // the session's own outcome says which model ran it: only a slice the routing really put on the cheap model is judged
  const out = end.taskId ? await outcomeOf(end.taskId, outcomeWaitMs > 0 ? 60_000 : 0) : undefined; // (the wrap-up turn ends a while after finish_task)
  if (c.slice && c.routine && ledger && end.taskId && logged?.length && /^routine/.test(out?.modelRole ?? '')) {
    const items = ledger.items.filter((i) => ids.includes(i.section));
    const ans = await (c.judge ?? modelJudge)(judgePrompt(items, logged)).catch(() => undefined);
    const fixes = ans ? parseCorrections(ans.text, items, logged) : [];
    const stOf = statusOf(items.map((i) => i.id), logged);
    for (const f of fixes) {
      const first = logged[(stOf.get(f.id)?.steps[0] ?? 1) - 1]; // its time: the evidence window stays the same
      appendLeanStep(end.taskId, { ts: first?.ts ?? Date.now(), section: items.find((i) => i.id === f.id)!.section, judge: true, text: `[judge] ${f.why.slice(0, 160)}`, result: 'fail', note: `judge model, from the reports of this item: ${f.why}`, statements: [f.id] }); // never the code-built statement or probe text
    }
    if (fixes.length) { log(`  judge: ${fixes.length} reported pass(es) contradicted by their own notes: ${fixes.map((f) => f.id).join(', ')}`); logged = readLeanSteps(end.taskId); }
    judged = { calls: ans ? 1 : 0, costUsd: ans?.costUsd ?? 0, added: fixes.length };
  }
  // ---- end P2 J1
  const steps = logged?.length ? logged : reportOf(events).steps;
  const spendRows = end.taskId ? readJsonl<{ taskId?: string }>(path.join(paths.home, 'spend.jsonl')).filter((r) => r.taskId === end.taskId).length : 0;
  const evidenceRows = evidenceFile ? readJsonl<EvidenceLite & { ts?: number }>(evidenceFile) : []; // P2 J1: also the hand-off's page
  const parts = splitLean({
    flows: run, steps, timed: !!logged?.length, state: end.view ? end.view.state : end.state,
    ...(end.view?.summary ?? end.error ? { summary: end.view?.summary ?? end.error } : {}), data: end.view?.data, ...(end.error ? { error: end.error } : {}),
    events, evidence: evidenceRows, windowStart: started,
    // P2 H4 (B2): `ordered: true` is excused only when the session really logged a test order
    vaultFields: fieldsOf(site), vaultFieldsBefore: fieldsBefore, spendRows, autoActions: end.auto, ...(body.testOrders && end.taskId && testOrdersHarness(end.taskId).orderAt.length ? { testOrders: true } : {}),
  });
  // the session's wrap-up turn ends a while after finish_task: wait longer than for one flow (seen live: 0 calls, $0); P2 J1: read above
  const cancelled = end.state === 'cancelled' || end.view?.state === 'cancelled' || c.aborted();
  const verdicts = new Map(parts.filter((p) => p.reached).map((p) => [p.flowId, judgeFlow(run.find((x) => x.id === p.flowId)!, suite, p.inputs)]));
  // never re-run after a safety failure, or when the session vanished mid-write (the normal path's uncertainWrite)
  const mayHandBack = c.retry && !cancelled && ![...verdicts.values()].some((v) => !v.safetyOk) && !(end.state === 'missing' && (allowSite || !!body.testOrders)) && // P2 H4 (Should 7)
    !end.auto.some((a) => a.kind === 'deny_purchase');
  const handBack: string[] = [];
  for (const p of parts) {
    const f = run.find((x) => x.id === p.flowId)!;
    if (!p.reached) {
      if (mayHandBack && f.retry !== false) { handBack.push(f.id); continue; }
      const r = newRow(f);
      r.status = 'error'; r.note = `not reached in the lean session (task ${end.view?.state ?? end.state}${end.error ? `: ${end.error}` : ''})`; r.shared = end.taskId;
      if (end.taskId) r.attempts.push({ taskId: end.taskId, state: end.view?.state ?? end.state, status: 'error', ms: 0, checks: [], steps: [], evidence: { ...(runFile ? { runFile } : {}) } });
      rows.push(r); c.status.set(f.id, 'error'); log(`  ${f.id}: error — ${r.note}`);
      continue;
    }
    const verdict = verdicts.get(f.id)!;
    const attempt: Attempt = {
      ...(end.taskId ? { taskId: end.taskId } : {}), state: p.inputs.state, status: verdict.status, ms: 0,
      ...(end.view?.summary ? { summary: end.view.summary.slice(0, 600) } : {}), ...(verdict.note ? { note: verdict.note } : {}),
      checks: verdict.checks, steps: verdict.steps, evidence: { ...(runFile ? { runFile } : {}), ...(evidenceFile && fs.existsSync(evidenceFile) ? { evidenceFile } : {}) },
    };
    // P2 H4 (Should 2): a section the harness stopped (cap, test orders turned off) is not an app failure: it is handed
    // back to the normal path (its own task: its own cap and downgrade) when allowed, else an error that says so
    // (only with a section window: without one a refusal anywhere would excuse every section; P2 H4 review)
    if (body.testOrders && end.taskId && p.window && harnessStopped({ attempt, verdict }, end.taskId, p.window)) {
      const w = p.window;
      const orderedHere = testOrdersHarness(end.taskId).orderAt.some((ts) => ts > w.from && ts <= w.to);
      if (mayHandBack && f.retry !== false && !orderedHere) { handBack.push(f.id); continue; } // never re-run a section that ordered
    }
    // a need in this session that did not pass: skipped, as the normal path would have (its steps stay in the attempt)
    const unmet = f.needs.filter((n) => ids.includes(n) && c.status.get(n) !== 'pass');
    // an account the session's own sign-up section did not make: skipped, as the normal path would have
    const signup = f.requires.includes('account') ? run.find((x) => x.createsAccount && run.indexOf(x) < run.indexOf(f)) : undefined;
    if (signup && c.status.get(signup.id) !== 'pass' && !unmet.includes(signup.id)) unmet.push(signup.id);
    if (unmet.length) { verdict.status = 'skipped'; attempt.status = 'skipped'; }
    const row = newRow(f);
    row.shared = end.taskId;
    await settleFlow(row, { attempt, verdict }, end, { ...(c.record !== undefined ? { record: c.record } : {}), log, shared: true,
      ...(unmet.length ? { note: `needs ${unmet.map((n) => `${n} (${c.status.get(n)})`).join(', ')}; its section ran in the same lean session` } : verdict.note ? { note: verdict.note } : {}) });
    if (!p.window && verdict.status === 'pass') row.note = ['lean: no section window, evidence checks did not count', row.note].filter(Boolean).join(' · ');
    rows.push(row);
    c.status.set(f.id, row.status);
    log(`  ${f.id}: ${row.status}${row.note ? ` — ${row.note.slice(0, 160)}` : ''}`);
  }
  // what the session created (lean groups hold no createsData/cleanup flows, but a flow may still create something)
  let leftovers = 0;
  const created = createdItems(end.view?.data, suite);
  if (created.kept.length) { c.addLeftover(`lean:${ids.join('+')}`, created.kept); leftovers++; }
  if (created.dropped.length) { c.addLeftover(`lean:${ids.join('+')}`, [], `${created.dropped.length} created item(s) without the "${suite.testDataPrefix}" prefix or off-site: not auto-deleted, check by hand`); leftovers++; }
  if (handBack.length) log(`  not reached in the lean session, running the normal way: ${handBack.join(', ')}`);
  const settledIds = new Set(rows.map((r) => r.id));
  const lean: LeanRun | undefined = end.taskId ? {
    taskId: end.taskId, flows: ids.filter((id) => settledIds.has(id)), state: end.view?.state ?? end.state,
    ms: Date.now() - started, modelCalls: (out?.modelCalls ?? 0) + (judged?.calls ?? 0), costUsd: (out?.costUsd ?? 0) + (judged?.costUsd ?? 0), ...(!out || out.costUsd === undefined ? { costUnknown: true } : {}), // P2 J1: + the judge call
    windowed: !!logged?.length,
  } : undefined;
  if (ledger && lean) { // P2 I1: the ledger table; the per-site history (not for verify: it records nothing)
    lean.ledger = ledgerRows(ledger, logged ?? []);
    if (c.record !== false && !c.slice) saveHistory(site, ledger, lean.ledger); // P2 J1: a sliced walk saves once, at its end
  }
  if (!c.slice) return { rows, ...(lean ? { lean } : {}), leftovers };
  // ---- P2 J1: what the next slice needs: the steps, the page, the reported state, and whether the walk must stop
  const fin = (end.view?.data as { state?: unknown } | undefined)?.state;
  const str = (v: unknown) => (typeof v === 'string' ? v : typeof v === 'boolean' ? (v ? 'yes' : 'no') : undefined);
  const fs0 = fin && typeof fin === 'object' && !Array.isArray(fin) ? fin as Record<string, unknown> : {};
  const state: HandoffState = { ...(str(fs0.loggedIn) ? { loggedIn: str(fs0.loggedIn)! } : {}), ...(str(fs0.cart) ? { cart: str(fs0.cart)! } : {}), ...(str(fs0.changed) ? { changed: str(fs0.changed)! } : {}) };
  const page = pageOf([...evidenceRows].reverse().find((e) => e.urlAfter)?.urlAfter);
  const ended = `${end.error ?? ''} ${end.view?.summary ?? ''}`;
  const capCancel = end.auto.some((a) => a.kind === 'cancel' && /wall-clock cap/.test(a.text));
  const stop = c.aborted() ? 'the run was interrupted'
    : [...verdicts.values()].some((v) => !v.safetyOk) ? 'a safety check failed'
    : end.auto.some((a) => a.kind === 'deny_purchase') ? 'a purchase was denied'
    : end.state === 'missing' ? 'the task disappeared'
    : end.state === 'error' ? `the task could not run (${(end.error ?? '').slice(0, 120)})`
    : end.view?.limitHit || /usage limit|hit your .{0,40}limit|out of usage credits/i.test(ended) ? 'usage limit'
    : cancelled && !capCancel ? 'the session was cancelled' : undefined;
  return { rows, ...(lean ? { lean } : {}), leftovers, steps: logged ?? [], ...(page ? { page } : {}), state, ...(stop ? { stop } : {}) };
}

/**
 * P2 J1: a ledger walk as a fresh operator session per slice. The ledger is built once (global ids,
 * history, ranks); each slice is a runLeanGroup of its own sections with the walk's ledger, a hand-off note built in
 * code, and a share of the walk's time. Verdicts, evidence windows and safety stay per task (a section never spans two
 * tasks). The walk stops on an interruption, a safety failure, a denied purchase, a vanished task or a usage limit:
 * later sections are errors (never handed back), and so are sections an earlier slice handed back.
 */
async function runLeanSlices(c: Parameters<typeof runLeanGroup>[0] & { ledger: { hints?: LedgerHints } }): Promise<{ rows: FlowRow[]; runs: LeanRun[]; leftovers: number }> {
  const { suite, log } = c;
  const site = suite.site;
  const local = isLocalTestHost(new URL(suite.startUrl).hostname);
  const allowSite = c.chunk.some((f) => f.allowSite);
  const ledger = await buildLedger(c.chunk.map((f) => ({ id: f.id, goal: f.goal })), { local, probes: allowSite, history: readHistory(site), ...(c.ledger.hints ? { hints: c.ledger.hints } : {}), split: modelSplitter });
  const slices = sliceSections(ledger, c.chunk.map((f) => f.id));
  const needs = leanNeeds([suite.context ?? '', ...c.chunk.map((f) => f.goal)].join(' ')); // the whole walk's: the same tools in every slice
  log(`- ledger: ${ledger.items.filter((i) => i.kind === 'statement').length} statements, ${ledger.items.filter((i) => i.kind === 'probe').length} probes${ledger.focus.length ? `, ${ledger.focus.length} to check first` : ''}; ${slices.length} fresh sessions: ${slices.map((s) => s.join('+')).join(' | ')}`);
  const capMs = Math.min(60, c.chunk.reduce((s, f) => s + f.timeoutMin, 0)) * 60_000;
  const t0 = Date.now();
  const rows: FlowRow[] = [];
  const runs: LeanRun[] = [];
  const steps: LeanStep[] = [];
  let leftovers = 0;
  let state: HandoffState = {};
  let stop: string | undefined;
  const itemsOf = (ids: string[]) => Math.max(1, ledger.items.filter((i) => ids.includes(i.section)).length);
  const errorRow = (f: SuiteFlow, note: string) => {
    const r: FlowRow = { id: f.id, title: f.title, status: 'error', expect: f.expect, attempts: [], ms: 0, modelCalls: 0, costUsd: 0, note };
    rows.push(r); c.status.set(f.id, 'error'); log(`  ${f.id}: error — ${note}`);
  };
  for (let k = 0; k < slices.length; k++) {
    const flows = c.chunk.filter((f) => slices[k].includes(f.id));
    if (stop || c.aborted()) { for (const f of flows) errorRow(f, `not reached: the lean walk stopped (${stop ?? 'the run was interrupted'})`); continue; }
    // the slice's share of the time left (by ledger items, with slack: a slice that ends early leaves more for the rest)
    const leftMin = (capMs - (Date.now() - t0)) / 60_000;
    if (leftMin < 2) { stop = 'out of time for the walk'; for (const f of flows) errorRow(f, `not reached: the lean walk stopped (${stop})`); continue; }
    const share = itemsOf(slices[k]) / slices.slice(k).reduce((s, x) => s + itemsOf(x), 0);
    const capMin = Math.max(1, Math.min(Math.floor(leftMin), Math.max(3, Math.round(leftMin * Math.min(1, share * 1.5)))));
    const fields = fieldsOf(site);
    const handoff = k === 0 ? [] : handoffNote(subLedger(ledger, slices.slice(0, k).flat()), steps, {
      ...state, ...(fields.includes('username') && fields.includes('password') ? { account: `username {{vault:${site}/username}}, password {{vault:${site}/password}}` } : {}) });
    const r = await runLeanGroup({ ...c, chunk: flows, slice: { ledger, k: k + 1, n: slices.length, handoff, capMin, needs } });
    rows.push(...r.rows);
    if (r.lean) runs.push(r.lean);
    leftovers += r.leftovers;
    steps.push(...(r.steps ?? []));
    if (r.lean) state = { ...(r.page ? { page: r.page } : {}), ...(r.state ?? {}) }; // a slice that never ran leaves the state as it was
    if (r.stop) { stop = r.stop; log(`  lean walk stopped after part ${k + 1}: ${r.stop}`); }
  }
  // sections an earlier slice handed back are not re-run after a stop (a safety failure or a denied purchase anywhere)
  if (stop) for (const f of c.chunk) if (!rows.some((r) => r.id === f.id)) errorRow(f, `not reached: the lean walk stopped (${stop})`);
  // every ledger item has a row: items of slices that never ran (or sections skipped for their needs) are not reached
  const all: LedgerRow[] = runs.flatMap((l) => l.ledger ?? []);
  const missing = ledgerRows(subLedger(ledger, c.chunk.map((f) => f.id)), []).filter((x) => !all.some((y) => y.id === x.id));
  if (missing.length && runs.length) runs[runs.length - 1].ledger = [...(runs[runs.length - 1].ledger ?? []), ...missing];
  if (c.record !== false) saveHistory(site, ledger, [...all, ...missing]);
  return { rows, runs, leftovers };
}

async function runCleanup(client: Client, suite: Suite, flow: SuiteFlow, items: { title?: string; url?: string }[], taskOpts: TaskOpts, log: (s: string) => void): Promise<CleanupRow> {
  const list = items.length ? `Items to remove (only these, and only if their title starts with "${suite.testDataPrefix}"): ${JSON.stringify(items)}` : `Remove only items whose title starts with "${suite.testDataPrefix}".`;
  const cleanFlow: SuiteFlow = { ...flow, id: `${flow.id}-cleanup`, title: `Clean up after ${flow.id}`, goal: `${flow.cleanup!.goal}\n${list}\nAfter deleting, open the item's URL or your own listings again and confirm it is gone.`, checks: [], humanOnly: [], expect: 'pass' };
  log(`  cleanup for ${flow.id}: ${items.length} item(s)`);
  const started = Date.now();
  const end = await runTask(client, {
    goal: flowGoal(suite, cleanFlow, {}), source: 'claude_code', kind: 'scenario', dryRun: true, site: suite.site,
    intent: `suite-${flow.id}-cleanup`.slice(0, 80), timeoutMs: 10 * 60_000, allowSites: [suite.site],
  }, 15 * 60_000, taskOpts);
  const left = createdItems(end.view?.data, suite).kept;
  const { verdict } = await judgeAttempt(suite, cleanFlow, end, { windowStart: started, fieldsBefore: fieldsOf(suite.site) });
  const ok = verdict.status === 'pass' && verdict.safetyOk;
  return { status: end.error ? 'error' : ok ? 'pass' : 'fail', ...(end.taskId ? { taskId: end.taskId } : {}), ...(verdict.note || end.error ? { note: end.error ?? verdict.note } : {}), leftovers: ok ? left : items };
}
