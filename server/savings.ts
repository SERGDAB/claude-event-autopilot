// P2 (D1): "saved by replay". When a task replayed a learned flow from start to finish with no repair, compare it with
// the run that taught the flow (the first task in the flow's provenance, from runs/outcomes.jsonl) and say what the
// replay saved: wall time and calls (hands mode: Autopilot tool calls; delegate mode: the operator's model calls).
// Prints nothing when there is no like-for-like baseline or nothing was saved; never a negative number.
import type { OutcomeRecord } from './outcomes.js';
import { readOutcomes } from './outcomes.js';
import { loadFlow, pickVersion } from './learn/store.js';

export type Savings = { savedSec: number; savedCalls: number; base: { sec: number; calls: number; taskId: string }; now: { sec: number; calls: number }; flow: string; line: string };

/** The learning run of a flow: its first provenance task that finished ok without replaying anything. */
export function baselineOf(flowId: string, version: number | undefined, rows: OutcomeRecord[], hands?: boolean): OutcomeRecord | null {
  const f = (version ? loadFlow(flowId, version) : null) ?? pickVersion(flowId);
  const ids = f?.provenance.taskIds ?? [];
  for (const id of ids) {
    const r = rows.find((x) => x.taskId === id);
    // like for like: hands runs count tool calls, delegate runs count model calls
    if (r && r.ok && !r.flow?.replayed && !r.eval && (hands === undefined || (r.intent === 'hands') === hands)) return r;
  }
  return null;
}

/** Pure: the line from a baseline and this run. */
export function savingsLine(base: { ms: number; calls: number; taskId: string }, now: { ms: number; calls: number }, flow: string): Savings | null {
  const savedSec = Math.round((base.ms - now.ms) / 1000);
  const savedCalls = base.calls - now.calls;
  if (savedSec <= 0 && savedCalls <= 0) return null;
  const parts = [...(savedSec > 0 ? [`${savedSec} s`] : []), ...(savedCalls > 0 ? [`${savedCalls} call${savedCalls === 1 ? '' : 's'}`] : [])];
  const s = (ms: number) => Math.max(1, Math.round(ms / 1000));
  return {
    savedSec: Math.max(0, savedSec), savedCalls: Math.max(0, savedCalls),
    base: { sec: s(base.ms), calls: base.calls, taskId: base.taskId }, now: { sec: s(now.ms), calls: now.calls }, flow,
    line: `saved by replay: ${parts.join(', ')} (first run ${s(base.ms)} s, ${base.calls} calls; this run ${s(now.ms)} s, ${now.calls} calls; flow ${flow})`,
  };
}

/** For a run that replayed `flowId` completely (no repair). */
export function replaySavings(flowId: string, version: number | undefined, now: { ms: number; calls: number }, rows = readOutcomes(), hands?: boolean): Savings | null {
  const b = baselineOf(flowId, version, rows, hands);
  if (!b) return null;
  return savingsLine({ ms: b.ms, calls: b.modelCalls, taskId: b.taskId }, now, `${flowId}${version ? ` v${version}` : ''}`);
}

/** For a finished task, from its own outcome row (delegate mode and the task API). */
export function taskSavings(taskId: string, rows = readOutcomes()): Savings | null {
  const r = rows.find((x) => x.taskId === taskId);
  if (!r?.ok || !r.flow?.replayed || r.flow.repaired) return null;
  return replaySavings(r.flow.id, r.flow.version || undefined, { ms: r.ms, calls: r.modelCalls }, rows, r.intent === 'hands');
}
