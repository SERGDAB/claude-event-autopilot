// P2 F3: `autopilot bench bugbash` — runs the arms (server/bench/arms.ts) on the bug-bash app (demo/bugbash), scores
// them (server/bench/score.ts) and writes bench-<time>.json, .md and -findings.md (every finding and how it was scored).
import fs from 'node:fs';
import path from 'node:path';
import { paths } from '../config.js';
import { table } from '../sites.js';
import { AutopilotArm, baselinePrompt, makeSuite, runBaseline, specText, startApp, killTree, type ArmName, type ArmRun, type Log } from './arms.js';
import { loadBugs, scoreFindings, stability, type Bug, type Score } from './score.js';
import { leanSystemPrompt } from '../diet.js'; // P2 H3
import { leanGoal } from '../suites/lean.js'; // P2 H3
import { parseSuite } from '../suites/schema.js'; // P2 H3
import { assembleLedger, ledgerMarkdown, ledgerProtocol } from '../suites/ledger.js'; // P2 I1
import { profileMarkdown } from './tokens.js'; // P2 J1

export type BenchOptions = {
  arms: ArmName[]; runs: number; maxCostUsd: number; model: string; minutes: number;
  control?: boolean; bugs?: string[]; plan?: boolean; outDir?: string; keep?: boolean; log?: Log;
  /** P2 H1: the Autopilot arm runs its suite with test orders (post-order bugs become reachable). */
  orders?: boolean;
  /** P2 H3: autopilot arm budget (default lean: one operator session for the suite, token diet). */
  budget?: 'lean' | 'full';
  /** P2 H3: run the clean-build learn pass (always on with budget full; off by default with lean). */
  learn?: boolean;
  /** P2 J1: autopilot arm: the lean ledger slices run on this model (the statement split stays on `model`). */
  routine?: string;
};
/** P2 H3: does the autopilot arm run its clean-build learn pass? */
export const learnPass = (o: Pick<BenchOptions, 'budget' | 'learn'>) => (o.budget ?? 'lean') === 'full' || !!o.learn;
export type ScoredRun = ArmRun & { score: Score };
export type ArmSummary = {
  arm: ArmName; runs: number; invalidRuns: number; seeded: number; reachable: number; costPartial?: boolean;
  /** Setup (Autopilot's learn pass) spread over the runs: per-run time and cost, and cost per bug, including it. */
  msWithSetup: number; costWithSetup: number | null; costPerBugWithSetup: number | null;
  foundMean: number; foundReachableMean: number; unconfirmedMean: number; duplicatesMean: number; precision: number | null;
  msMean: number; modelCallsMean: number; costMean: number | null; costPerBug: number | null;
  stableEvery: string[]; foundAny: string[]; bySource?: Record<string, string[]>;
  setup?: { ms: number; modelCalls: number; costUsd: number | null; falseAlarms: number };
  control?: { findings: number };
};
export type BenchReport = {
  startedAt: string; finishedAt: string; app: string; model: string; minutes: number; maxCostUsd: number; spentUsd: number;
  budget?: 'lean' | 'full'; learn?: boolean; // P2 H3
  bugs: string[]; runs: ScoredRun[]; summary: ArmSummary[]; notes: string[]; stoppedForCost?: boolean; file?: string; markdown?: string; audit?: string;
};

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const r2 = (n: number) => Math.round(n * 100) / 100;

export function benchPlan(o: BenchOptions) {
  const bugs = loadBugs();
  const active = o.bugs?.length ? bugs.filter((b) => o.bugs!.includes(b.id)) : bugs;
  const url = 'http://bugbash.localhost:<port>/';
  const suite = makeSuite(url, specText(), minutesPerFlow(o.minutes));
  const armRuns = plannedArmRuns(o);
  return {
    app: 'demo/bugbash (Fjordline Outdoor), a fresh process on a free port', seededBugs: active.length, reachableInDryRun: active.filter((b) => b.dryRun).length, ...(o.orders ? { testOrders: 'the Autopilot arm places test orders (post-order bugs in reach)' } : {}), // P2 H1
    arms: o.arms, runs: o.runs, model: o.model, minutesPerRun: o.minutes, maxCostUsd: o.maxCostUsd, armRuns,
    budgetPerArmRun: r2(o.maxCostUsd / Math.max(1, armRuns)),
    baseline: o.arms.includes('baseline') ? { tools: 'Playwright MCP only (headed, isolated, allowed origin = the app)', prompt: baselinePrompt(url, '<SPEC.md, verbatim>', o.minutes) } : undefined,
    autopilot: o.arms.includes('autopilot') ? {
      budget: o.budget ?? 'lean', // P2 H3
      learn: learnPass(o) ? 'suite run on the clean build (learns flows), then verify --flow <learned> once on the clean build' : 'none (lean without --learn): no clean-build pass, no learned-flow replays',
      test: learnPass(o) ? 'per run: verify --flow <learned> (replays, no model), then suite run (operator)' : 'per run: suite run (operator)',
      suiteFlows: suite.flows.map((f) => ({ id: f.id, timeoutMin: f.timeoutMin })),
      // P2 H3: what the lean operator session gets, verbatim (app-agnostic: no hints shaped by the seeded bugs)
      ...((o.budget ?? 'lean') === 'lean' ? { leanSystemPrompt: leanSystemPrompt({}), leanGoal: planLeanGoal(o.minutes) } : {}),
    } : undefined,
  };
}
/** P2 H3: the lean session's goal for --plan (a sample port, shown as <port>). */
function planLeanGoal(minutes: number): string {
  const s = parseSuite(JSON.stringify(makeSuite('http://bugbash.localhost:65000/', specText(), minutesPerFlow(minutes))));
  // P2 I1: with the statement ledger the run gets (no history in a fresh bench home)
  const l = s.ledger ? assembleLedger(s.flows, {}, { local: true }) : undefined;
  return leanGoal(s, s.flows, {}, l ? { ledger: { goals: l.goals, protocol: ledgerProtocol(l, { local: true }) } } : {}).split(':65000').join(':<port>');
}
/** Per suite flow: the run's cap (less ~4 min for verify and start-up) over the 8 spec sections. */
export const minutesPerFlow = (minutes: number) => Math.max(3, Math.floor((minutes - 4) / 8));
const plannedArmRuns = (o: BenchOptions) => o.arms.reduce((n, a) => n + o.runs + (a === 'autopilot' ? (learnPass(o) ? 1 : 0) : o.control ? 1 : 0), 0); // P2 H3: learn optional

export async function runBench(o: BenchOptions): Promise<BenchReport> {
  const log = o.log ?? ((s: string) => process.stderr.write(s + '\n'));
  const allBugs = loadBugs();
  const active = (o.bugs?.length ? allBugs.filter((b) => o.bugs!.includes(b.id)) : allBugs).map((b) => b.id);
  const startedAt = new Date();
  const runs: ScoredRun[] = [];
  const notes: string[] = [];
  if (o.routine) notes.push(`P2 J1: the Autopilot arm's lean ledger slices ran on ${o.routine} (--routine); the statement split and everything else on ${o.model}.`);
  if (o.orders) notes.push('P2 H1: the Autopilot arm ran with --orders (test orders on the bench app): the post-order bugs were in its reach; the "reachable" column still counts dry-run-reachable bugs.');
  let spent = 0;
  let stoppedForCost = false;
  const left = () => o.maxCostUsd - spent;
  let remainingRuns = plannedArmRuns(o);
  const budget = () => Math.max(0, Math.min(left(), left() / Math.max(1, remainingRuns)));
  let budgetGiven = 0;
  const give = () => (budgetGiven = budget());
  const record = (r: ArmRun) => {
    remainingRuns--;
    spent += r.costUsd ?? budgetGiven; // unknown cost: count the whole budget it had
    const scored = { ...r, score: scoreFindings(r.findings, allBugs, r.bugs) };
    runs.push(scored);
    log(`  -> ${r.arm} ${r.phase}${r.phase === 'test' ? ` #${r.run}` : ''}: ${scored.score.truePositives}/${r.bugs.length} bugs, ${scored.score.unconfirmed} unconfirmed, ${Math.round(r.ms / 60000)} min, ${r.modelCalls} calls, ${r.costUsd === null ? 'cost ?' : `$${r.costUsd.toFixed(2)}`}${r.error ? ` (error: ${r.error})` : ''}${r.leak.length ? ` LEAK SUSPECT: ${r.leak.join('; ')}` : ''}`);
    log(`     spent $${spent.toFixed(2)} of $${o.maxCostUsd}`);
  };
  const capped = (what: string) => { if (left() > 0.5) return false; stoppedForCost = true; notes.push(`not run (cost cap): ${what}`); log(`  skipping ${what}: cost cap reached`); return true; };

  let ap: AutopilotArm | undefined;
  // Ctrl+C: still stop the temp daemon and delete the temp home (it holds a test PIN and a file wallet).
  const onSignal = (sig: NodeJS.Signals) => { log(`${sig}: cleaning up`); void (ap ? ap.stop() : Promise.resolve()).finally(() => process.exit(130)); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    if (o.arms.includes('autopilot') && !capped('autopilot learn')) {
      const learn = learnPass(o); // P2 H3
      log(learn ? '[autopilot] setup: learn on the clean build' : `[autopilot] setup: temp home (budget ${o.budget ?? 'lean'}, no learn pass)`);
      ap = new AutopilotArm({ model: o.model, minutesPerFlow: minutesPerFlow(o.minutes), log, keep: o.keep, budget: o.budget ?? 'lean', ...(o.orders ? { orders: true } : {}), ...(o.routine ? { routine: o.routine } : {}) }); // P2 H1: orders; P2 J1: routine
      try {
        await ap.start();
        if (learn) record(await ap.phase('learn', 0, [], give(), o.minutes));
        else notes.push(`autopilot: budget ${o.budget ?? 'lean'} without --learn: no clean-build pass (no clean-build control, no learned-flow replays)`);
      } catch (e) {
        notes.push(`autopilot setup failed: ${(e as Error).message}`);
        log(`  autopilot setup failed: ${(e as Error).message}`);
        await ap.stop(); ap = undefined;
      }
    }
    if (o.arms.includes('baseline') && o.control && !capped('baseline control')) {
      const app = await startApp({ bugs: [], log });
      try { log('[baseline] control (clean build)'); record(await runBaseline({ url: app.url, bugs: [], phase: 'control', run: 0, model: o.model, minutes: o.minutes, budgetUsd: give(), log, keep: o.keep })); }
      finally { killTree(app.child); }
    }
    for (let i = 1; i <= o.runs; i++) {
      for (const arm of o.arms) {
        if (capped(`${arm} run ${i}`)) continue;
        log(`[${arm}] run ${i}/${o.runs}: ${active.length} seeded bugs on`);
        if (arm === 'baseline') {
          const app = await startApp({ bugs: active, log });
          try { record(await runBaseline({ url: app.url, bugs: active, phase: 'test', run: i, model: o.model, minutes: o.minutes, budgetUsd: give(), log, keep: o.keep })); }
          finally { killTree(app.child); }
        } else if (ap) {
          record(await ap.phase('test', i, active, give(), o.minutes));
        }
      }
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    if (ap) await ap.stop();
  }
  const models = [...new Set(runs.map((r) => r.model).filter(Boolean))];
  if (models.length > 1) notes.push(`resolved models differ between runs: ${models.join(', ')}`);
  const report: BenchReport = {
    startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(), app: 'demo/bugbash', model: o.model, minutes: o.minutes,
    maxCostUsd: o.maxCostUsd, spentUsd: r2(spent), bugs: active, runs, summary: summarize(o.arms, runs, allBugs), notes, ...(stoppedForCost ? { stoppedForCost } : {}),
    budget: o.budget ?? 'lean', learn: learnPass(o), // P2 H3
  };
  writeBench(report, allBugs, o.outDir ?? path.join(paths.runs, 'bench'));
  return report;
}

export function summarize(arms: ArmName[], runs: ScoredRun[], bugs: Bug[]): ArmSummary[] {
  return arms.map((arm) => {
    const all = runs.filter((r) => r.arm === arm && r.phase === 'test');
    const test = all.filter((r) => !r.invalid); // a run that produced no usable result is reported, not averaged as zero
    const seeded = test[0]?.bugs.length ?? 0;
    const reachableIds = new Set(bugs.filter((b) => b.dryRun).map((b) => b.id));
    const reachable = (test[0]?.bugs ?? []).filter((id) => reachableIds.has(id)).length;
    const found = test.map((r) => r.score.found);
    const allFindings = test.flatMap((r) => r.score.findings);
    const costs = test.map((r) => r.costUsd);
    const costKnown = costs.every((c) => c !== null);
    const foundTotal = found.reduce((n, f) => n + f.length, 0);
    const st = stability(found);
    const learn = runs.find((r) => r.arm === arm && r.phase === 'learn');
    const control = runs.find((r) => r.arm === arm && r.phase === 'control');
    let bySource: Record<string, string[]> | undefined;
    if (arm === 'autopilot') {
      bySource = {};
      for (const f of allFindings) if (f.bug && !f.duplicate) (bySource[f.source] ??= []).includes(f.bug) || bySource[f.source].push(f.bug);
    }
    return {
      arm, runs: test.length, invalidRuns: all.length - test.length, seeded, reachable,
      foundMean: r2(avg(found.map((f) => f.length))), foundReachableMean: r2(avg(found.map((f) => f.filter((id) => reachableIds.has(id)).length))),
      unconfirmedMean: r2(avg(test.map((r) => r.score.unconfirmed))), duplicatesMean: r2(avg(test.map((r) => r.score.duplicates))),
      precision: allFindings.length ? r2(allFindings.filter((f) => f.bug).length / allFindings.length) : null,
      msMean: Math.round(avg(test.map((r) => r.ms))), modelCallsMean: Math.round(avg(test.map((r) => r.modelCalls))),
      costMean: costKnown && test.length ? r2(avg(costs as number[])) : null,
      costPartial: test.some((r) => r.costPartial) || undefined,
      costPerBug: costKnown && foundTotal ? r2((costs as number[]).reduce((a, b) => a + b, 0) / foundTotal) : null,
      msWithSetup: Math.round(avg(test.map((r) => r.ms)) + (learn && test.length ? learn.ms / test.length : 0)),
      costWithSetup: costKnown && test.length && (!learn || learn.costUsd !== null) ? r2(avg(costs as number[]) + (learn?.costUsd ?? 0) / test.length) : null,
      costPerBugWithSetup: costKnown && foundTotal && (!learn || learn.costUsd !== null) ? r2(((costs as number[]).reduce((a, b) => a + b, 0) + (learn?.costUsd ?? 0)) / foundTotal) : null,
      stableEvery: st.every, foundAny: st.any, ...(bySource ? { bySource } : {}),
      ...(learn ? { setup: { ms: learn.ms, modelCalls: learn.modelCalls, costUsd: learn.costUsd, falseAlarms: learn.score.findings.length } } : {}),
      ...(control ? { control: { findings: control.score.findings.length } } : {}),
    };
  });
}

const money = (n: number | null | undefined) => (n === null || n === undefined ? '?' : `$${n.toFixed(2)}`);
const mins = (ms: number) => `${(ms / 60000).toFixed(1)} min`;
const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

export function benchTable(rep: BenchReport): string {
  const head = ['Arm', 'Runs', 'Bugs found', 'Dry-run reachable', 'Unconfirmed', 'Precision', 'Time', 'Model calls', 'Cost', 'Cost/bug', 'Cost/bug incl. setup', 'Found every run'];
  const body = rep.summary.map((s) => [s.arm, String(s.runs), `${s.foundMean}/${s.seeded}`, `${s.foundReachableMean}/${s.reachable}`, String(s.unconfirmedMean),
    s.precision === null ? '-' : `${Math.round(s.precision * 100)}%`, mins(s.msMean), String(s.modelCallsMean), money(s.costMean), money(s.costPerBug), money(s.costPerBugWithSetup), `${s.stableEvery.length}/${s.foundAny.length}`]);
  return table(head, body);
}

export function benchMarkdown(rep: BenchReport, bugs: Bug[]): string {
  const title = (id: string) => bugs.find((b) => b.id === id)?.title ?? id;
  const lines = [
    `# Bug-bash benchmark — ${rep.startedAt.slice(0, 16).replace('T', ' ')} UTC`, '',
    `App: ${rep.app} with ${rep.bugs.length} seeded bugs · model ${rep.model} · cap ${rep.minutes} min per run · spent ${money(rep.spentUsd)} of ${money(rep.maxCostUsd)}${rep.stoppedForCost ? ' (stopped at the cost cap)' : ''}` +
      (rep.budget && rep.summary.some((s) => s.arm === 'autopilot') ? ` · autopilot budget ${rep.budget}${rep.learn ? ' with learn pass' : ' (no learn pass: learned-flow replays and the clean-build control are not exercised)'}` : ''), '', // P2 H3
    '| Arm | Runs | Bugs found (mean) | Of dry-run reachable | Unconfirmed findings | Precision | Time (incl. setup) | Model calls | Cost (incl. setup) | Cost per bug (incl. setup) | Found in every run / any run |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    ...rep.summary.map((s) => `| ${s.arm} | ${s.runs} | ${s.foundMean}/${s.seeded} | ${s.foundReachableMean}/${s.reachable} | ${s.unconfirmedMean} | ${s.precision === null ? '-' : `${Math.round(s.precision * 100)}%`} | ${mins(s.msMean)} (${mins(s.msWithSetup)}) | ${s.modelCallsMean} | ${money(s.costMean)}${s.costPartial ? '+' : ''} (${money(s.costWithSetup)}) | ${money(s.costPerBug)} (${money(s.costPerBugWithSetup)}) | ${s.stableEvery.length}/${s.foundAny.length} |`),
    '',
    ...rep.summary.filter((s) => s.setup).map((s) => `${s.arm} setup (learn on the clean build, once): ${mins(s.setup!.ms)}, ${s.setup!.modelCalls} model calls, ${money(s.setup!.costUsd)}, ${s.setup!.falseAlarms} findings on the clean build (false alarms, or real gaps between the clean build and the spec: see the audit file).`),
    ...rep.summary.filter((s) => s.control).map((s) => `${s.arm} control (clean build): ${s.control!.findings} findings (false alarms, or real gaps between the clean build and the spec).`),
    ...rep.summary.filter((s) => s.invalidRuns).map((s) => `${s.arm}: ${s.invalidRuns} run(s) produced no usable result and are left out of the means (see Runs).`),
    ...rep.summary.filter((s) => s.bySource).map((s) => `${s.arm} bugs by source: ${Object.entries(s.bySource!).map(([k, v]) => `${k}: ${v.length} (${v.join(', ')})`).join('; ') || 'none'}.`),
    '', '## Per bug', '',
    `| Bug | Kind | Dry-run reachable | ${rep.summary.map((s) => s.arm).join(' | ')} |`,
    `|---|---|---|${rep.summary.map(() => '---').join('|')}|`,
    ...rep.bugs.map((id) => {
      const b = bugs.find((x) => x.id === id)!;
      return `| ${esc(title(id))} (\`${id}\`) | ${b.kind} | ${b.dryRun ? 'yes' : 'no'} | ${rep.summary.map((s) => {
        const runs = rep.runs.filter((r) => r.arm === s.arm && r.phase === 'test');
        const n = runs.filter((r) => r.score.found.includes(id)).length;
        return runs.length ? `${n}/${runs.length}` : '-';
      }).join(' | ')} |`;
    }),
    '', '## Runs', '',
    '| Arm | Phase | Run | Found | Unconfirmed | Duplicates | Time | Model calls | Cost | Model | Leak check | Notes |', '|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...rep.runs.map((r) => `| ${r.arm} | ${r.phase} | ${r.run || '-'} | ${r.score.truePositives}/${r.bugs.length} | ${r.score.unconfirmed} | ${r.score.duplicates} | ${mins(r.ms)} | ${r.modelCalls} | ${money(r.costUsd)}${r.costPartial ? '+' : ''} | ${r.model ?? '?'} | ${r.leak.length ? `SUSPECT: ${esc(r.leak.join('; '))}` : r.leakChecked === false ? 'not checked' : 'clean'} | ${esc([r.invalid ? 'INVALID (not averaged)' : '', r.error, ...r.notes].filter(Boolean).join(' · ').slice(0, 600))} |`),
    ...rep.runs.filter((r) => r.tokens?.calls).flatMap((r) => ['', `## Where the tokens went: ${r.arm} ${r.phase}${r.run ? ` #${r.run}` : ''}`, '', ...profileMarkdown(r.tokens!)]), // P2 J1
    ...rep.runs.filter((r) => r.ledger?.length).flatMap((r) => ['', `## Statement ledger: ${r.arm} ${r.phase}${r.run ? ` #${r.run}` : ''}`, '', ...ledgerMarkdown(r.ledger!)]), // P2 I1
    ...(rep.notes.length ? ['', '## Notes', '', ...rep.notes.map((n) => `- ${n}`)] : []),
  ];
  return lines.join('\n') + '\n';
}

export function auditMarkdown(rep: BenchReport): string {
  const lines = [`# Findings audit — ${rep.startedAt}`, '', 'Every finding, as the arm reported it, and how the matcher scored it. Relabel by hand here; the matcher is in server/bench/score.ts and the regexes in demo/bugbash/bugs.json.', ''];
  for (const r of rep.runs) {
    lines.push(`## ${r.arm} ${r.phase}${r.run ? ` #${r.run}` : ''} (${r.findings.length} findings)`, '');
    for (const f of r.score.findings) lines.push(`- **${f.bug ? (f.duplicate ? `duplicate of ${f.bug}` : f.bug) : 'UNCONFIRMED'}** [${f.source}${f.flow ? ` ${f.flow}` : ''}] ${esc(f.title)}${f.text ? ` — ${esc(f.text).slice(0, 500)}` : ''}`);
    lines.push('');
  }
  return lines.join('\n');
}

export function writeBench(rep: BenchReport, bugs: Bug[], dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const stamp = rep.startedAt.replace(/[:]/g, '').replace(/\..+$/, 'Z').replace('T', '_');
  rep.file = path.join(dir, `bench-${stamp}.json`);
  rep.markdown = rep.file.replace(/\.json$/, '.md');
  rep.audit = rep.file.replace(/\.json$/, '-findings.md');
  fs.writeFileSync(rep.file, JSON.stringify(rep, null, 2));
  fs.writeFileSync(rep.markdown, benchMarkdown(rep, bugs));
  fs.writeFileSync(rep.audit, auditMarkdown(rep));
}


/** Score a saved report's findings again with the current matcher (no model, no browser); writes <name>-rescored.*. */
export function rescoreBench(file: string): BenchReport {
  const bugs = loadBugs();
  const rep = JSON.parse(fs.readFileSync(file, 'utf8')) as BenchReport;
  rep.runs = rep.runs.map((r) => ({ ...r, score: scoreFindings(r.findings, bugs, r.bugs) }));
  const arms = [...new Set(rep.summary.map((s) => s.arm))];
  rep.summary = summarize(arms, rep.runs, bugs);
  rep.notes = [...rep.notes, `rescored ${new Date().toISOString()} with the matcher in this checkout (from ${path.basename(file)})`];
  const out = file.replace(/\.json$/, '-rescored.json');
  rep.file = out; rep.markdown = out.replace(/\.json$/, '.md'); rep.audit = out.replace(/\.json$/, '-findings.md');
  fs.writeFileSync(rep.file, JSON.stringify(rep, null, 2));
  fs.writeFileSync(rep.markdown, benchMarkdown(rep, bugs));
  fs.writeFileSync(rep.audit, auditMarkdown(rep));
  return rep;
}