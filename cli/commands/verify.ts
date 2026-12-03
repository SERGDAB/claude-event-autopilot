// P2 E1: `autopilot verify` — test what I just changed (docs/verify.md). stdout: one JSON object (the CLI contract);
// progress and a table on stderr. Exit codes: 0 pass (or nothing to verify) · 1 a flow failed · 2 could not start ·
// 3 the --timeout was reached · 4 cannot tell (nothing failed, but at least one flow could not be decided).
import fs from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';

const print = (o: unknown): void => { process.stdout.write(JSON.stringify(o) + '\n'); };

export function registerVerify(program: Command) {
  program.command('verify')
    .description('test what you just changed: maps your git diff to learned flows and site-suite flows, runs them against your dev server (learned replays use no model), and gives pass / fail / cannot-tell per flow with evidence')
    .option('--base <ref>', 'diff against the merge base with this branch or commit', 'main')
    .option('--url <url>', 'your running app (default: a local suite start URL, else http://localhost:3000); a non-local URL is read only unless --allow-writes')
    .option('--suite <site>', 'site suite to draw flows from (default: the suite for the --url host, if any)')
    .option('--flow <ids>', 'only these flows (comma-separated learned flow ids or suite flow ids), whatever the diff says')
    .option('--max <n>', 'max learned replays', (v) => Math.max(1, Math.min(50, Number(v) || 8)), 8)
    .option('--timeout <min>', 'overall time budget in minutes', (v) => Math.max(1, Math.min(240, Number(v) || 20)), 20)
    .option('--report <format>', '"md": also print the compact markdown (for gh pr comment --body-file) to stderr; "json": print the full run')
    .option('--out <file>', 'copy the report (markdown with --report md, else JSON) to this file')
    .option('--evidence-note <text>', 'one line for the markdown\'s evidence section, e.g. where CI uploaded the files')
    .option('--allow-writes', 'allow state-changing steps on a non-local --url (signup, forms); never purchases')
    .option('--orders', 'P2 H1: test orders: suite flows and the exploratory check may press "Place order" on --url with test payment values (never the wallet or real money); the origin must be allowed first with autopilot orders allow <origin>')
    .option('--strict', 'exit 4 (cannot tell) when changed ui/code files map to no flow, instead of passing on the flows that ran')
    .option('--keep-state', 'replay with the app\'s existing cookies and storage (default for a local --url: a new tab with them cleared)')
    .option('--plan', 'show what would run and why; start nothing')
    .option('--cwd <dir>', 'the project directory (default: the current directory)')
    .option('--budget <mode>', 'P2 H3: lean (suite flows share one operator session, token diet; default when at most 12 flows run) or full')
    .action(async (o: { base: string; url?: string; suite?: string; flow?: string; max: number; timeout: number; report?: string; out?: string; evidenceNote?: string; allowWrites?: boolean; orders?: boolean; keepState?: boolean; strict?: boolean; plan?: boolean; cwd?: string; budget?: string }) => {
      if (o.budget && o.budget !== 'lean' && o.budget !== 'full') { print({ ok: false, error: '--budget must be lean or full' }); process.exitCode = 2; return; } // P2 H3
      const { runVerify, VerifyStartError } = await import('../../server/verify/run.js');
      const { pinAsker } = await import('./orders.js'); // P2 H4: hosted test origins ask the PIN at the start of the run
      if (o.report && o.report !== 'md' && o.report !== 'json') { print({ ok: false, error: '--report must be md or json' }); process.exitCode = 2; return; }
      try {
        const run = await runVerify({
          cwd: path.resolve(o.cwd ?? process.cwd()), base: o.base, ...(o.url ? { url: o.url } : {}), ...(o.suite ? { suite: o.suite } : {}),
          ...(o.flow ? { flows: o.flow.split(',').map((s) => s.trim()).filter(Boolean) } : {}), max: o.max, timeoutMin: o.timeout,
          ...(o.evidenceNote ? { evidenceNote: o.evidenceNote } : {}), ...(o.allowWrites ? { allowWrites: true } : {}), ...(o.orders ? { orders: true, ...(await pinAsker()) } : {}), ...(o.keepState ? { keepState: true } : {}), ...(o.strict ? { strict: true } : {}), ...(o.plan ? { planOnly: true } : {}),
          ...(o.budget ? { budget: o.budget as 'lean' | 'full' } : {}), // P2 H3
        });
        if (o.out) {
          const src = o.report === 'md' ? run.markdown! : run.json!;
          fs.mkdirSync(path.dirname(path.resolve(o.out)), { recursive: true });
          fs.copyFileSync(src, path.resolve(o.out));
        }
        if (o.report === 'md' && run.markdown) process.stderr.write('\n' + fs.readFileSync(run.markdown, 'utf8') + '\n');
        print({
          ok: run.exitCode === 0, exitCode: run.exitCode, reason: run.exitReason, target: run.target, counts: run.counts,
          flows: run.rows.map((r) => ({ id: r.id, tier: r.tier, verdict: r.verdict, ...(r.why ? { why: r.why.slice(0, 300) } : {}) })),
          ...(o.report === 'json' ? { run } : {}),
          ...(run.testOrders ? { testOrders: run.testOrders } : {}), // P2 H1
          modelCalls: run.modelCalls, costUsd: run.costUsd, dir: run.dir, report: run.json, markdown: run.markdown, ...(o.out ? { out: path.resolve(o.out) } : {}),
        });
        process.exitCode = run.exitCode;
      } catch (e) {
        if (e instanceof VerifyStartError) { print({ ok: false, exitCode: 2, error: e.message }); process.exitCode = 2; return; }
        print({ ok: false, exitCode: 2, error: `verify could not start: ${(e as Error).message}` });
        process.exitCode = 2;
      }
    });
}
