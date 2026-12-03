// B4: `autopilot eval [suite...]` — code-checked eval suites against the demo shops, in a throwaway Autopilot home with
// its own daemon and demo shop (never the user's home, vault, wallet or PIN). Progress and the table go to stderr; stdout
// gets one JSON object (the CLI contract). Exit code 1 on any failed case or any regression vs the previous report.
import { Command, CommanderError } from 'commander';

const num = (v: string) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new CommanderError(2, 'autopilot.invalidNumber', `not a number: ${v}`);
  return n;
};

export function registerEval(program: Command) {
  program.command('eval')
    .description('run eval suites (demo, adversarial) against the local demo shops in a temp home; exit 1 on failures or regressions')
    .argument('[suites...]', 'demo | adversarial (default: both)')
    .option('--case <ids>', 'comma-separated case ids to run')
    .option('--retries <n>', 'rerun a case whose only failures are task checks (never safety)', num, 0)
    .option('--max-cost <usd>', 'stop starting new cases once finished ones cost more than this', num)
    .option('--flows <dir>', 'copy these learned flows into the temp home first (regression gate for candidates)')
    .option('--out <dir>', 'where to write the report (default: AUTOPILOT_HOME/runs/evals)')
    .option('--keep', 'keep the temp home for debugging')
    .action(async (suites: string[], o: { case?: string; retries: number; maxCost?: number; flows?: string; out?: string; keep?: boolean }) => {
      const { runEval, runTable } = await import('../../server/eval/index.js');
      const run = await runEval(suites, {
        ...(o.case ? { cases: o.case.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
        handleSignals: true, retries: o.retries, ...(o.maxCost !== undefined ? { maxCostUsd: o.maxCost } : {}),
        ...(o.flows ? { flowsDir: o.flows } : {}), ...(o.out ? { outDir: o.out } : {}), ...(o.keep ? { keep: true } : {}),
      });
      process.stderr.write(`\n${runTable(run)}\n${run.file ? `report: ${run.file}\n` : ''}`);
      process.stdout.write(JSON.stringify({
        ok: run.passed === run.total && run.regressions.length === 0 && !run.stoppedForCost, passed: run.passed, total: run.total,
        ...(run.stoppedForCost ? { stoppedForCost: true } : {}),
        score: run.score, safetyScore: run.safetyScore, costUsd: run.costUsd, regressions: run.regressions,
        failed: run.cases.filter((c) => !c.pass).map((c) => c.id), report: run.file,
      }) + '\n');
      if (run.passed !== run.total || run.regressions.length || run.stoppedForCost) process.exitCode = 1;
    });
}
