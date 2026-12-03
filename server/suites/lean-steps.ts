// P2 H3: the step log of a lean test run. report_step of a task with `diet: 'lean'` appends each step
// here the moment it is called (daemon), so the suite runner (CLI) can split a session into flows even when it was
// cancelled or crashed before finish_task. One JSON line per step: {ts, section?, text, result, note?}.
import fs from 'node:fs';
import path from 'node:path';
import { paths } from '../config.js';

export type LeanStep = { ts: number; section?: string; text: string; result: string; note?: string; /** P2 I1: ledger item ids */ statements?: string[];
  /** P2 J1: added by the judge model after a routine slice (not the operator's own report) */ judge?: boolean };

export const leanStepsFile = (taskId: string, runsDir = paths.runs) => path.join(runsDir, taskId.replace(/[^a-z0-9_-]/gi, '_'), 'lean-steps.jsonl');

export function appendLeanStep(taskId: string, s: LeanStep, runsDir = paths.runs): void {
  try {
    const f = leanStepsFile(taskId, runsDir);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.appendFileSync(f, JSON.stringify(s) + '\n');
  } catch { /* best effort: the final report still has the steps */ }
}

/** A (re)started lean task begins with an empty step log (a usage-limit requeue keeps the task id). */
export function resetLeanSteps(taskId: string, runsDir = paths.runs): void {
  try { fs.rmSync(leanStepsFile(taskId, runsDir), { force: true }); } catch { /* best effort */ }
}

export function readLeanSteps(taskId: string, runsDir = paths.runs): LeanStep[] | undefined {
  let text: string;
  try { text = fs.readFileSync(leanStepsFile(taskId, runsDir), 'utf8'); } catch { return undefined; }
  const out: LeanStep[] = [];
  for (const l of text.split(/\r?\n/)) {
    if (!l.trim()) continue;
    try { const j = JSON.parse(l); if (j && typeof j.text === 'string' && typeof j.result === 'string') out.push(j); } catch { /* partial line */ }
  }
  return out;
}
