// B4: the outcome log. One row per finished task in AUTOPILOT_HOME/runs/outcomes.jsonl (contracts/outcome.ts), written
// from the onTaskEnd hook (server/hooks.ts), plus the user's thumbs up/down as separate verdict rows that readers merge.
// Questions and replay info come from the task's own run file (runs/<ts>-<taskId>.jsonl), which the bus has already
// redacted. Registered once from server/plugins.ts. Never throws into a task.
import fs from 'node:fs';
import path from 'node:path';
import type { OutcomeRow } from '../contracts/outcome.js';
import type { RecordedEvent } from '../contracts/events.js';
import type { Task, TaskStats } from './types.js';
import { paths } from './config.js';
import { registerHooks } from './hooks.js';
import { logError } from './log.js'; // P2 C1: structured log

/** OutcomeRow plus when it ended and a short note (failure reason or summary). `at`/`note` are not in the contract yet. */
export type OutcomeRecord = OutcomeRow & { at: string; note?: string; /** P2 I3 */ model?: string; modelRole?: string };
export type VerdictRow = { taskId: string; verdict: 'up' | 'down'; at: string };

export const OUTCOMES_FILE = () => path.join(paths.runs, 'outcomes.jsonl');

/** The task's run file written by the bus, if any. */
export function runFileOf(taskId: string, runsDir = paths.runs): string | undefined {
  try {
    const f = fs.readdirSync(runsDir).filter((n) => n.endsWith(`-${taskId}.jsonl`)).sort().pop();
    return f ? path.join(runsDir, f) : undefined;
  } catch { return undefined; }
}

export function readEvents(file: string | undefined): RecordedEvent[] {
  if (!file) return [];
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out: RecordedEvent[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line) as RecordedEvent); } catch { /* partial line */ }
  }
  return out;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** Build the row for a finished task from the task, its stats and its run-file events. Pure (tests). */
export function buildRow(task: Task, stats: TaskStats, events: RecordedEvent[], now = Date.now()): OutcomeRecord {
  const questions: string[] = [];
  let flow: OutcomeRow['flow'];
  for (const e of events) {
    if (e.t === 'ask') questions.push(clip(`${e.kind ?? 'question'}: ${e.question.replace(/\s+/g, ' ')}`, 160));
    else if (e.t === 'approval') questions.push(clip(`${e.purchase ? 'purchase' : 'approval'}: ${e.action}`, 160));
    else if (e.t === 'replay') {
      if (!flow || flow.id !== e.flowId || flow.version !== e.version) flow = { id: e.flowId, version: e.version, replayed: false, repaired: false };
      if (e.state === 'done') flow.replayed = true;
      if (e.state === 'repair') flow.repaired = true;
    }
  }
  if (!flow && task.flowId && (stats.replayed !== undefined || stats.repaired !== undefined))
    flow = { id: task.flowId, version: 0, replayed: !!stats.replayed, repaired: !!stats.repaired };
  if (flow && stats.replayed) flow.replayed = true;
  if (flow && stats.repaired) flow.repaired = true;

  const started = task.startedAt ?? task.createdAt;
  const ended = task.endedAt ?? now;
  const ok = task.state === 'done';
  const note = task.summary ? clip(task.summary.replace(/\s+/g, ' '), 200) : ok ? undefined : task.state;
  return {
    taskId: task.id,
    source: task.source,
    kind: task.kind,
    ...(task.intent ? { intent: task.intent } : {}),
    domains: [...task.domains],
    ok,
    ms: Math.max(0, ended - started) || stats.ms,
    modelCalls: stats.modelCalls,
    ...(stats.costUsd !== undefined ? { costUsd: stats.costUsd } : {}),
    ...(stats.model ? { model: stats.model } : {}), ...(stats.modelRole ? { modelRole: stats.modelRole } : {}), // P2 I3: cost reports name the model
    questions,
    ...(flow ? { flow } : {}),
    ...(task.source === 'eval' ? { eval: true } : {}),
    at: new Date(ended).toISOString(),
    ...(note ? { note } : {}),
  };
}

const written = new Set<string>();

/** Append the row for a finished task (once per task id). Exported for paths that don't run through the operator (B1 hands mode). */
export function recordOutcome(task: Task, stats: TaskStats): OutcomeRecord | undefined {
  if (task.state === 'queued') return undefined; // P2 G1 (S1): requeued (usage limit): the resumed attempt writes the row
  if (written.has(task.id)) return undefined;
  written.add(task.id);
  const row = buildRow(task, stats, readEvents(runFileOf(task.id)));
  fs.mkdirSync(paths.runs, { recursive: true });
  fs.appendFileSync(OUTCOMES_FILE(), JSON.stringify(row) + '\n');
  return row;
}

/** The user's thumbs up/down on a task: appended as its own row; readOutcomes() merges the latest one. */
export function recordVerdict(taskId: string, verdict: 'up' | 'down'): VerdictRow {
  const row: VerdictRow = { taskId, verdict, at: new Date().toISOString() };
  fs.mkdirSync(paths.runs, { recursive: true });
  fs.appendFileSync(OUTCOMES_FILE(), JSON.stringify(row) + '\n');
  // B2: a code-checked success plus the user's thumbs-up verifies the flow version that task replayed.
  if (verdict === 'up') {
    const r = readOutcomes().find((x) => x.taskId === taskId);
    if (r?.ok && r.flow?.replayed)
      void import('./learn/store.js').then((s) => s.markVerified(r.flow!.id, r.flow!.version, 'eval')) // P2 E3: a thumbs-up on the result is not a review of a changed flow (that is `flows approve`).catch((e) => logError('outcomes', 'markVerified', e));
  }
  return row;
}

/** All outcome rows in order, with the latest verdict for each task merged in. */
export function readOutcomes(file = OUTCOMES_FILE()): OutcomeRecord[] {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const rows: OutcomeRecord[] = [];
  const byId = new Map<string, OutcomeRecord>();
  const verdicts = new Map<string, 'up' | 'down'>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let j: Record<string, unknown>;
    try { j = JSON.parse(line); } catch { continue; }
    if (typeof j?.taskId !== 'string') continue;
    if (typeof j.ok === 'boolean') { const r = j as unknown as OutcomeRecord; rows.push(r); byId.set(r.taskId, r); }
    else if (j.verdict === 'up' || j.verdict === 'down') verdicts.set(j.taskId, j.verdict);
  }
  for (const [id, v] of verdicts) { const r = byId.get(id); if (r) r.verdict = v; }
  return rows;
}

registerHooks({
  onTaskEnd(task, stats) {
    try { recordOutcome(task, stats); } catch (e) { logError('outcomes', 'could not write the outcome row', e); }
  },
});
