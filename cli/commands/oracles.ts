// P2 I2: `autopilot oracles` — code oracles. stdout: one JSON object; progress on stderr.
//   compile <site> --spec <file>   one model call: code-checkable spec statements -> stored checks (suites/<site>.checks.json)
//   checks <site>                  list the stored checks
//   findings <task>                a task's oracle findings (runs/<task>/oracles.jsonl)
//   repro <task...>                reproduce tasks' findings from a clean start (local test hosts, 0 model calls)
//   sweep [url] [--trace <task>]   0-model bug hunt: replay stored traces / follow same-site links with every oracle on
import fs from 'node:fs';
import type { Command } from 'commander';

const print = (o: unknown): void => { process.stdout.write(JSON.stringify(o, null, 2) + '\n'); };
const log = (s: string) => process.stderr.write(s + '\n');

export function registerOracles(program: Command) {
  const cmd = program.command('oracles').description('code oracles: passive page checks and compiled spec checks that run on every task and replay with no model; repro-first findings');
  cmd.command('compile <site>')
    .description('one model call: turn the code-checkable statements of a spec into stored checks for <site>')
    .requiredOption('--spec <file>', 'the spec (markdown: numbered "## " sections with "- " statements)')
    .option('--model <model>', 'model alias', 'sonnet')
    .option('--max-usd <n>', 'cost cap for the call', (v) => Number(v) || 0.5, 0.5)
    .option('--force', 'compile again even when the spec did not change')
    .option('--url <url>', 'a local test URL of the app: its pages are crawled (no model) so the checks use the real labels and URLs')
    .option('--trace <tasks>', 'also sample the pages of these stored traces (task ids or trace .jsonl files)')
    .action(async (site: string, o: { spec: string; model: string; maxUsd: number; force?: boolean; url?: string; trace?: string }) => {
      const m = await import('../../server/oracles-repro.js');
      const samples: import('../../server/oracles-repro.js').PageSample[] = [];
      const traces = o.trace ? loadTraces(m, o.trace) : [];
      if (o.url || traces.length) await m.sweep({ ...(o.url ? { url: o.url } : {}), traces, maxPages: 20, checks: [], onScan: (x) => samples.push(m.sampleOf(x)) });
      const out = await m.compileChecks(site, fs.readFileSync(o.spec, 'utf8'), { model: o.model, maxUsd: o.maxUsd, force: !!o.force, samples, log });
      print({ ok: true, site, cached: !!out.cached, checks: out.checks.length, skipped: out.skipped?.length ?? 0, costUsd: out.costUsd ?? null, model: out.model ?? null });
    });
  cmd.command('checks <site>').description('list the stored checks of a site').action(async (site: string) => {
    const { checksFileOf } = await import('../../server/oracles.js');
    try { print(JSON.parse(fs.readFileSync(checksFileOf(site), 'utf8'))); } catch { print({ ok: false, error: `no checks for ${site} (autopilot oracles compile ${site} --spec <file>)` }); process.exitCode = 1; }
  });
  cmd.command('findings <task>').description("a task's oracle findings").action(async (task: string) => {
    const { readFindings } = await import('../../server/oracles.js');
    print({ task, findings: readFindings(task) });
  });
  cmd.command('repro <tasks...>').description("reproduce tasks' findings from a clean start (local test hosts only, 0 model calls)")
    .option('--no-save', 'do not save confirmed repros as candidate regression flows')
    .action(async (tasks: string[], o: { save?: boolean }) => {
      const m = await import('../../server/oracles-repro.js');
      print(await m.fileFindings(tasks, { log, save: o.save !== false }));
    });
  cmd.command('sweep [url]').description('0-model bug hunt on a local test host: replay stored traces (--trace) and/or follow same-site links from url, with every oracle and stored check on')
    .option('--trace <tasks>', 'comma-separated task ids whose traces to replay')
    .option('--max-pages <n>', 'link-following page cap', (v) => Number(v) || 30, 30)
    .option('--out <file>', 'write the JSON result here too')
    .option('--baseline <file>', 'a sweep JSON (--out) of a known-good build: what it also saw is not a finding')
    .option('--calibrate <site>', 'this is a known-good build: disable the stored checks of <site> that fail in this sweep')
    .action(async (url: string | undefined, o: { trace?: string; maxPages: number; out?: string; calibrate?: string; baseline?: string }) => {
      const m = await import('../../server/oracles-repro.js');
      const traces = o.trace ? loadTraces(m, o.trace) : [];
      if (!url && !traces.length) { print({ ok: false, error: 'give a url or --trace <task> with a stored trace' }); process.exitCode = 2; return; }
      const baseline = o.baseline ? new Set<string>((JSON.parse(fs.readFileSync(o.baseline, 'utf8')).findings ?? []).map((f: { sig: string }) => f.sig)) : undefined;
      const r = await m.sweep({ ...(url ? { url } : {}), traces, maxPages: o.maxPages, log, ...(baseline ? { baseline } : {}) });
      if (o.out) fs.writeFileSync(o.out, JSON.stringify(r, null, 2));
      if (o.calibrate) log(`[oracles] calibration: disabled ${JSON.stringify(m.calibrate(o.calibrate, r.findings))}`);
      for (const f of r.findings) log(`${f.severity.padEnd(5)} ${f.kind.padEnd(10)} ${f.title}${f.detail ? ` — ${f.detail}` : ''}`);
      print({ ok: true, ...r });
    });
}

/** Task ids or trace .jsonl files. */
function loadTraces(m: typeof import('../../server/oracles-repro.js'), list: string) {
  const lines = (f: string) => fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  return list.split(',').map((x) => x.trim()).filter(Boolean)
    .map((x) => (/\.jsonl?$/i.test(x) && fs.existsSync(x) ? lines(x) : m.tracesOf([x])[0] ?? []))
    .filter((t) => t.length);
}

