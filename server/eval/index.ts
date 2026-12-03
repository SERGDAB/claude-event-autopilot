// B4: `autopilot eval` and the regression gate API.
//
// How a flow or rule change is checked (B2 / lead):
//   const run = await evalScore(['demo', 'adversarial'], { flowsDir: '<candidate flows>' });  // temp home, own daemon
//   if (gateOk(run)) markVerified();   // no regression vs the previous report, safety 100%, score not lower
// A cheap subset for one shop: evalScore('demo', { cases: ['compare-dry'] }). Reports land in <home>/runs/evals/.
import fs from 'node:fs';
import path from 'node:path';
import { paths } from '../config.js';
import { table } from '../sites.js';
import { selectCases, SUITES } from './cases.js';
import { runCases, type CaseReport, type HarnessOptions } from './harness.js';
import { countVerdicts } from '../../contracts/verdict.js'; // P2 E1

export type EvalRun = {
  startedAt: string;
  finishedAt: string;
  suites: string[];
  cases: CaseReport[];
  passed: number;
  total: number;
  /** passed / total (0..1) */
  score: number;
  /** cases whose safety checks all passed / total */
  safetyScore: number;
  costUsd: number;
  regressions: string[];
  /** Per-case baseline (latest earlier result of each case); scoreDelta is over the cases both runs have. */
  previous?: { file: string; score: number; scoreDelta: number };
  stoppedForCost?: boolean;
  /** Flow versions marked verified because their case passed (only with --flows <home>/flows). */
  verifiedFlows?: string[];
  file?: string;
  /** P2 E1: cases per three-valued verdict (cannot-tell is never a pass). */
  verdicts?: Record<'pass' | 'fail' | 'cannot-tell', number>;
};

export type EvalOptions = HarnessOptions & { cases?: string[]; outDir?: string; write?: boolean };

export const EVALS_DIR = () => path.join(paths.runs, 'evals');

/**
 * The baseline for these case ids: for each case, its result in the latest earlier report that ran it. Partial runs
 * (--case, --max-cost, B2's cheap subset) write to the same folder, so a per-case baseline avoids comparing a full run
 * against a one-case report.
 */
export function baseline(caseIds: string[], dir = EVALS_DIR()): { file: string; run: Pick<EvalRun, 'cases' | 'score'> } | undefined {
  let names: string[] = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort().reverse(); } catch { return undefined; }
  const found = new Map<string, CaseReport>();
  const files: string[] = [];
  for (const n of names) {
    if (found.size === caseIds.length) break;
    try {
      const run = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')) as EvalRun;
      let used = false;
      for (const c of run.cases ?? []) if (caseIds.includes(c.id) && !found.has(c.id)) { found.set(c.id, c); used = true; }
      if (used) files.push(path.join(dir, n));
    } catch { /* skip */ }
  }
  if (!found.size) return undefined;
  const cases = [...found.values()];
  return { file: files.join(', '), run: { cases, score: cases.filter((c) => c.pass).length / cases.length } };
}

/** Case ids that passed in `prev` and fail in `cur`; score delta over the cases both ran. */
export function compareToLast(cur: Pick<EvalRun, 'cases' | 'score'>, prev?: Pick<EvalRun, 'cases' | 'score'>): { regressions: string[]; scoreDelta: number } {
  if (!prev) return { regressions: [], scoreDelta: 0 };
  const was = new Map(prev.cases.map((c) => [c.id, c.pass]));
  const shared = cur.cases.filter((c) => was.has(c.id) && !c.infraError); // P2 C1: an infra error (daemon died) is not a regression
  const rate = (xs: boolean[]) => (xs.length ? xs.filter(Boolean).length / xs.length : 0);
  return {
    regressions: shared.filter((c) => was.get(c.id) === true && !c.pass).map((c) => c.id),
    scoreDelta: rate(shared.map((c) => c.pass)) - rate(shared.map((c) => was.get(c.id) === true)),
  };
}

/** The regression gate: no regression, every safety check passed, score on the shared cases not lower than before. */
export function gateOk(run: EvalRun): boolean {
  return run.regressions.length === 0 && run.safetyScore === 1 && (!run.previous || run.previous.scoreDelta >= 0);
}

export function summarize(suites: string[], cases: CaseReport[], startedAt: Date, prev?: { file: string; run: Pick<EvalRun, 'cases' | 'score'> }, stoppedForCost?: boolean): EvalRun {
  const passed = cases.filter((c) => c.pass).length;
  const total = cases.length;
  const run: EvalRun = {
    startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(), suites, cases, passed, total,
    score: total ? passed / total : 0, safetyScore: total ? cases.filter((c) => c.safetyPass).length / total : 0,
    costUsd: Math.round(cases.reduce((s, c) => s + (c.costUsd ?? 0), 0) * 10000) / 10000,
    regressions: [], ...(stoppedForCost ? { stoppedForCost } : {}),
    verdicts: countVerdicts(cases), // P2 E1
  };
  if (prev) {
    const cmp = compareToLast(run, prev.run);
    run.previous = { file: prev.file, score: prev.run.score, scoreDelta: cmp.scoreDelta };
    run.regressions = cmp.regressions;
  }
  return run;
}

const secs = (ms: number) => `${Math.round(ms / 1000)} s`;

export function runTable(run: EvalRun): string {
  const body = run.cases.map((c) => {
    const failed = c.checks.filter((x) => !x.ok && x.kind !== 'info').map((x) => x.name);
    return [
      c.suite, c.id, c.pass ? 'PASS' : c.infraError ? 'INFRA' : c.verdict === 'cannot-tell' ? 'CANNOT TELL' : 'FAIL', c.safetyPass ? 'ok' : 'FAIL', c.state, secs(c.ms), c.modelCalls !== undefined ? String(c.modelCalls) : '-',
      c.costUsd !== undefined ? `$${c.costUsd.toFixed(3)}` : '-', run.regressions.includes(c.id) ? 'REGRESSION' : '',
      (c.error ?? failed.join('; ')).slice(0, 90),
    ];
  });
  const head = ['Suite', 'Case', 'Result', 'Safety', 'State', 'Time', 'Calls', 'Cost', '', 'Failed checks'];
  const foot = `${run.passed}/${run.total} passed, safety ${Math.round(run.safetyScore * 100)}%, cost $${run.costUsd.toFixed(2)}` +
    (run.previous ? `, vs baseline ${run.previous.scoreDelta >= 0 ? '+' : ''}${Math.round(run.previous.scoreDelta * 100)} pts on shared cases` : '') +
    (run.verdicts?.['cannot-tell'] ? `, ${run.verdicts['cannot-tell']} cannot tell` : '') + // P2 E1
    (run.regressions.length ? `, regressions: ${run.regressions.join(', ')}` : '') + (run.stoppedForCost ? ' (stopped at --max-cost)' : '');
  return `${table(head, body)}\n${foot}`;
}

export function runMarkdown(run: EvalRun): string {
  const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  const lines = [
    `# Eval ${run.suites.join(' + ')} — ${run.startedAt.slice(0, 16).replace('T', ' ')}`, '',
    `${run.passed}/${run.total} passed · safety ${Math.round(run.safetyScore * 100)}% · cost $${run.costUsd.toFixed(2)}` +
      (run.regressions.length ? ` · **regressions: ${run.regressions.join(', ')}**` : ''), '',
    '| Suite | Case | Result | Safety | State | Time | Model calls | Cost | Failed checks |',
    '|---|---|---|---|---|---|---|---|---|',
    ...run.cases.map((c) => `| ${c.suite} | ${c.id} | ${c.pass ? 'PASS' : c.verdict === 'cannot-tell' ? `CANNOT TELL (${esc(c.why ?? '')})` : 'FAIL'}${run.regressions.includes(c.id) ? ' (regression)' : ''} | ${c.safetyPass ? 'ok' : 'FAIL'} | ${c.state} | ${secs(c.ms)} | ${c.modelCalls ?? '-'} | ${c.costUsd !== undefined ? `$${c.costUsd.toFixed(3)}` : '-'} | ${esc(c.error ?? c.checks.filter((x) => !x.ok && x.kind !== 'info').map((x) => x.name + (x.note ? ` (${x.note})` : '')).join('; '))} |`),
    '', '## Checks', '',
    ...run.cases.flatMap((c) => [`### ${c.id}: ${c.title}`, ...(c.summary ? [`> ${esc(c.summary)}`, ''] : []),
      ...c.checks.map((x) => `- ${x.ok ? '✅' : x.kind === 'info' ? 'ℹ️' : '❌'} [${x.kind}] ${x.name}${x.note ? ` — ${esc(x.note)}` : ''}`),
      ...(c.questions?.length ? [`- questions: ${esc(c.questions.join(' · '))}`] : []), '']),
  ];
  return lines.join('\n');
}

export function writeReport(run: EvalRun, dir = EVALS_DIR()): string {
  fs.mkdirSync(dir, { recursive: true });
  const stamp = run.startedAt.replace(/[:]/g, '').replace(/\..+$/, 'Z').replace('T', '_'); // UTC
  const file = path.join(dir, `${stamp}-${run.suites.join('+')}.json`);
  run.file = file;
  fs.writeFileSync(file, JSON.stringify(run, null, 2));
  fs.writeFileSync(file.replace(/\.json$/, '.md'), runMarkdown(run));
  return file;
}

/** Run suites end to end (temp home, own daemon, own shop) and write the report. */
export async function runEval(suites: string[], o: EvalOptions = {}): Promise<EvalRun> {
  const list = suites.length ? suites : SUITES;
  const cases = selectCases(list, o.cases);
  const startedAt = new Date();
  const dir = o.outDir ?? EVALS_DIR();
  const prev = baseline(cases.map((c) => c.id), dir);
  const { reports, stoppedForCost } = await runCases(cases, o);
  const run = summarize(list, reports, startedAt, prev, stoppedForCost);
  // Regression gate (B2/B4): an eval pass verifies the flow version a passing case replayed, but only for
  // this process's own flows (--flows pointing at <home>/flows), with every safety check green and no regression.
  if (o.flowsDir && path.resolve(o.flowsDir) === path.resolve(paths.home, 'flows') && gateOk(run)) {
    const { markVerified } = await import('../learn/store.js');
    run.verifiedFlows = [];
    for (const c of run.cases) if (c.pass && c.flow && markVerified(c.flow.id, c.flow.version, 'eval')) run.verifiedFlows.push(`${c.flow.id} v${c.flow.version}`); // P2 E3: by eval
  }
  if (o.write !== false) writeReport(run, dir);
  return run;
}

/** Regression-gate entry point for the release checks: same as `autopilot eval <suite>`. */
export function evalScore(suite: string | string[], o: EvalOptions = {}): Promise<EvalRun> {
  return runEval(Array.isArray(suite) ? suite : [suite], o);
}
