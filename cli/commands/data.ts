// C2 (M4): `autopilot data stats|export|report|purge` and `autopilot tune rules` (docs/DATA.md).
// Reads AUTOPILOT_HOME/data/trajectories (written by server/data/trajectory.ts). JSON on stdout unless --pretty.
import fs from 'node:fs';
import { Command, CommanderError } from 'commander';

const num = (v: string) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new CommanderError(2, 'autopilot.invalidNumber', `not a number: ${v}`);
  return n;
};
const date = (v: string) => {
  if (!/^\d{4}-\d{2}-\d{2}/.test(v)) throw new CommanderError(2, 'autopilot.invalidDate', `use YYYY-MM-DD: ${v}`);
  return v;
};

async function load(since?: string) {
  const S = await import('../../server/data/store.js');
  try { S.syncVerdicts(); } catch { /* outcome log unreadable: verdicts stay as they were */ }
  try { S.pruneBlobs(); } catch { /* best effort */ }
  return S.loadRecords(since ? { since } : {});
}

export function registerData(program: Command) {
  const data = program.command('data').description('the local trajectory dataset (what Autopilot records to improve itself; see docs/DATA.md)');

  data.command('stats')
    .description('counts, success rate per site and intent, top failing steps')
    .option('--since <date>', 'only runs since YYYY-MM-DD', date)
    .option('--include-eval', 'include eval-harness runs')
    .option('--pretty', 'print tables instead of JSON')
    .action(async (o: { since?: string; includeEval?: boolean; pretty?: boolean }) => {
      const { computeStats, statsTable } = await import('../../server/data/stats.js');
      const { dataSettings } = await import('../../server/data/store.js');
      const s = computeStats(await load(o.since), { includeEval: !!o.includeEval });
      const rec = dataSettings().record;
      if (o.pretty) process.stdout.write(`${rec ? '' : 'Recording is OFF (settings.json data.record=false).\n'}${statsTable(s)}\n`);
      else process.stdout.write(JSON.stringify({ recording: rec, ...s }) + '\n');
    });

  data.command('export')
    .description('export trajectories as JSONL chat transcripts with tool calls (fine-tuning / prompt optimization)')
    .option('--format <format>', 'jsonl (the only format)', 'jsonl')
    .option('--chat <style>', 'anthropic | openai', 'anthropic')
    .option('--since <date>', 'only runs since YYYY-MM-DD', date)
    .option('--ok-only', 'only successful runs without a thumbs-down (the default)')
    .option('--include-failed', 'also failed runs, labelled metadata.label = "negative"')
    .option('--include-eval', 'include eval-harness runs')
    .option('--out <file>', 'write to a file instead of stdout')
    .option('--preview', 'print the first example (pretty) and the counts; write nothing')
    .action(async (o: { format: string; chat: string; since?: string; okOnly?: boolean; includeFailed?: boolean; includeEval?: boolean; out?: string; preview?: boolean }) => {
      if (o.format !== 'jsonl') throw new CommanderError(2, 'autopilot.format', 'only --format jsonl is supported');
      if (o.chat !== 'anthropic' && o.chat !== 'openai') throw new CommanderError(2, 'autopilot.chat', '--chat must be anthropic or openai');
      if (o.okOnly && o.includeFailed) throw new CommanderError(2, 'autopilot.flags', '--ok-only and --include-failed exclude each other');
      const { exportLines } = await import('../../server/data/export.js');
      const { loadSecretSet } = await import('../../server/data/scrub.js');
      const recs = await load(o.since);
      const set = await loadSecretSet();
      const st = { skipped: 0 };
      const lines = exportLines(recs, { format: o.chat, okOnly: !o.includeFailed, includeEval: !!o.includeEval, set, ...(o.since ? { since: o.since } : {}) }, st);
      const note = `${lines.length} example(s) from ${recs.length} record(s)${st.skipped ? `, ${st.skipped} skipped (a known secret matched: run autopilot data purge --task <id>)` : ''}${set.walletUnavailable ? '; wallet locked: card numbers checked by pattern only' : ''}`;
      if (o.preview) {
        process.stdout.write(lines.length ? JSON.stringify(JSON.parse(lines[0]), null, 2) + '\n' : '(nothing to export)\n');
        process.stderr.write(`${note}\npreview only: nothing written. Exported data leaves Autopilot's privacy controls; read docs/DATA.md (licences, provider terms) before training.\n`);
        return;
      }
      if (o.out) { fs.writeFileSync(o.out, lines.length ? lines.join('\n') + '\n' : ''); process.stderr.write(`${note} -> ${o.out}\n`); }
      else { if (lines.length) process.stdout.write(lines.join('\n') + '\n'); process.stderr.write(note + '\n'); }
    });

  data.command('report')
    .description('write the failure report runs/reports/<date>.md: top failing steps, falling sites, suggested RULES.md edits (never applied)')
    .option('--days <n>', 'window in days', num, 7)
    .option('--include-eval', 'include eval-harness runs')
    .option('--print', 'also print the report')
    .action(async (o: { days: number; includeEval?: boolean; print?: boolean }) => {
      const { buildReport, writeReport } = await import('../../server/data/stats.js');
      const r = buildReport(await load(), { days: o.days || 7, includeEval: !!o.includeEval });
      const file = writeReport(r);
      if (o.print) process.stderr.write(r.md + '\n');
      process.stdout.write(JSON.stringify({ ok: true, report: file, runs: r.runs, failingSteps: r.top.length, fallingSites: r.falling.map((f) => f.site), suggestions: r.suggestions.length }) + '\n');
    });

  data.command('purge')
    .description('delete recorded trajectories: all of them, or one task with --task')
    .option('--task <id>', 'only this task')
    .option('--yes', 'confirm deleting everything')
    .action(async (o: { task?: string; yes?: boolean }) => {
      const { purge } = await import('../../server/data/store.js');
      if (!o.task && !o.yes) throw new CommanderError(2, 'autopilot.confirm', 'this deletes every recorded trajectory; add --yes (or --task <id> for one task)');
      process.stdout.write(JSON.stringify({ ok: true, deleted: purge(o.task) }) + '\n');
    });

  program.command('tune')
    .description('offline tuning (proposals only; never edits files it tunes)')
    .command('rules')
    .description('propose variants of one RULES.md section, score them with the eval suite in temp homes, write docs/proposals/rules-<date>.md')
    .option('--suite <suites>', 'eval suite(s), comma-separated', 'demo')
    .option('--cases <ids>', 'comma-separated case ids (fewer cases = cheaper)')
    .option('--section <title>', 'RULES.md section to tune (default: from the latest report, else "Every task")')
    .option('--budget <n>', 'number of variants to propose', num, 3)
    .option('--max-cost <usd>', 'hard cap on spend (proposal call + evals)', num, 3)
    .option('--model <model>', 'model for the proposal call (default AUTOPILOT_TUNE_MODEL or haiku)')
    .option('--with-adversarial', 'add the adversarial cases to every evaluation')
    .option('--force', 'run even before 500 real trajectories exist (paid tuning is gated until then; docs/DATA.md)')
    .option('--plan', 'dry run: print the budget plan and stop (no model call, no evals, no cost)')
    .option('--out <dir>', 'proposal folder (default docs/proposals in the repo)')
    .action(async (o: { suite: string; cases?: string; section?: string; budget: number; maxCost: number; model?: string; withAdversarial?: boolean; force?: boolean; plan?: boolean; out?: string }) => {
      const { runTune } = await import('../../server/data/tune.js');
      try {
        const r = await runTune({
          suites: o.suite.split(',').map((s) => s.trim()).filter(Boolean), budget: Math.floor(o.budget), maxCostUsd: o.maxCost,
          ...(o.cases ? { cases: o.cases.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
          ...(o.section ? { section: o.section } : {}), ...(o.model ? { model: o.model } : {}),
          ...(o.withAdversarial ? { safetySuite: true } : {}), ...(o.force ? { force: true } : {}), ...(o.plan ? { planOnly: true } : {}), ...(o.out ? { out: o.out } : {}),
        });
        process.stdout.write(JSON.stringify({
          ok: true, section: r.section, plan: r.plan, ...(r.planOnly ? { planOnly: true } : {}), spentUsd: Math.round(r.spentUsd * 100) / 100,
          winner: r.winner ?? null, ...(r.confirmed !== undefined ? { confirmed: r.confirmed } : {}),
          ...(r.proposal ? { proposal: r.proposal } : {}), ...(r.patch ? { patch: r.patch, patchChecks: r.patchChecks } : {}),
        }) + '\n');
      } catch (e) {
        process.stdout.write(JSON.stringify({ ok: false, error: (e as Error).message }) + '\n');
        process.exitCode = 1;
      }
    });
}
