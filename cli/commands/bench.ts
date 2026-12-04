// P2 F3: `autopilot bench bugbash` — Claude Code + Autopilot vs Claude Code + plain Playwright MCP on the bug-bash demo app
// (docs/BENCHMARK.md). stdout: one JSON object (the CLI contract); progress and the table on stderr.
import { Command, CommanderError } from 'commander';

const num = (v: string) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new CommanderError(2, 'autopilot.invalidNumber', `not a number: ${v}`);
  return n;
};
const print = (o: unknown) => process.stdout.write(JSON.stringify(o) + '\n');

export function registerBench(program: Command) {
  program.command('bench')
    .description('benchmark "find the bugs in my web app": Claude Code + Autopilot (learned flows + verify + site suite) vs Claude Code + plain Playwright MCP, on the local bug-bash demo app with seeded bugs')
    .argument('<name>', 'bugbash')
    .option('--arms <list>', 'autopilot,baseline', 'autopilot,baseline')
    .option('--runs <n>', 'test runs per arm (bugs on)', num, 1)
    .option('--max-cost <usd>', 'no new arm-run starts past this spend; each run gets a share as its budget', num, 8)
    .option('--model <model>', 'same model for both arms', 'sonnet')
    .option('--minutes <n>', 'wall-clock cap per arm-run', num, 30)
    .option('--bugs <ids>', 'only these seeded bugs (comma-separated; default: all in demo/bugbash/bugs.json)')
    .option('--control', 'also run the baseline once on the clean build (Autopilot\'s learn pass already runs on it)')
    .option('--plan', 'print what would run (prompt, suite flows, caps); start nothing')
    .option('--out <dir>', 'report folder (default: AUTOPILOT_HOME/runs/bench)')
    .option('--keep', 'keep temp homes and folders for debugging')
    .option('--orders', 'P2 H1: the Autopilot arm places test orders on the bench app (its own temp home grants the app origin), so post-order bugs are in reach')
    .option('--rescore <report>', 'score a saved bench-*.json again with the current matcher (no model, no browser)')
    .option('--budget <mode>', 'P2 H3: autopilot arm: lean (default: one operator session for the suite, token diet) or full (one session per spec section, learn pass)', 'lean')
    .option('--learn', 'P2 H3: also run the autopilot arm\'s clean-build learn pass with --budget lean')
    .option('--routine <model>', 'P2 J1: autopilot arm: the lean ledger slices run on this cheaper model (e.g. haiku); the statement split stays on --model')
    .action(async (name: string, o: { arms: string; runs: number; maxCost: number; model: string; minutes: number; bugs?: string; control?: boolean; plan?: boolean; out?: string; keep?: boolean; rescore?: string; budget: string; learn?: boolean; orders?: boolean; routine?: string }) => {
      if (o.budget !== 'lean' && o.budget !== 'full') { print({ ok: false, error: '--budget must be lean or full' }); process.exitCode = 2; return; } // P2 H3
      if (name !== 'bugbash') { print({ ok: false, error: `unknown benchmark ${name} (known: bugbash)` }); process.exitCode = 2; return; }
      const arms = o.arms.split(',').map((s) => s.trim()).filter(Boolean);
      if (!arms.length || arms.some((a) => a !== 'autopilot' && a !== 'baseline')) { print({ ok: false, error: '--arms: autopilot and/or baseline' }); process.exitCode = 2; return; }
      const { runBench, benchPlan, benchTable } = await import('../../server/bench/bugbash.js');
      const { loadBugs } = await import('../../server/bench/score.js');
      const known = loadBugs().map((b) => b.id);
      const bugs = o.bugs?.split(',').map((s) => s.trim()).filter(Boolean);
      const unknown = bugs?.filter((b) => !known.includes(b)) ?? [];
      if (unknown.length) { print({ ok: false, error: `unknown bug ids: ${unknown.join(', ')}` }); process.exitCode = 2; return; }
      const opts = { arms: arms as ('autopilot' | 'baseline')[], runs: Math.max(1, Math.floor(o.runs)), maxCostUsd: o.maxCost, model: o.model, minutes: Math.max(5, o.minutes),
        ...(bugs?.length ? { bugs } : {}), ...(o.control ? { control: true } : {}), ...(o.out ? { outDir: o.out } : {}), ...(o.keep ? { keep: true } : {}),
        budget: o.budget as 'lean' | 'full', ...(o.learn ? { learn: true } : {}), ...(o.orders ? { orders: true } : {}), ...(o.routine ? { routine: o.routine } : {}) }; // P2 H3; P2 H1: orders; P2 J1: routine
      if (o.plan) { print({ ok: true, plan: benchPlan(opts) }); return; }
      if (o.rescore) {
        const { rescoreBench } = await import('../../server/bench/bugbash.js');
        const rep = rescoreBench(o.rescore);
        process.stderr.write(`\n${benchTable(rep)}\nreport: ${rep.markdown}\n`);
        print({ ok: true, summary: rep.summary, report: rep.file, markdown: rep.markdown, audit: rep.audit });
        return;
      }
      const rep = await runBench(opts);
      process.stderr.write(`\n${benchTable(rep)}\nspent $${rep.spentUsd.toFixed(2)}; report: ${rep.markdown}\n`);
      print({ ok: true, spentUsd: rep.spentUsd, stoppedForCost: !!rep.stoppedForCost, summary: rep.summary, report: rep.file, markdown: rep.markdown, audit: rep.audit, notes: rep.notes });
    });
}
