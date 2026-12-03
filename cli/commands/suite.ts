// C3: `autopilot suite init|run|list|schedule|unschedule|leftovers` — test all the flows of your own site, every night,
// as a real person would. stdout: one JSON object (the CLI contract); progress and tables on stderr.
// Exit codes for `suite run`: 0 ok · 1 a flow failed/errored or cleanup failed · 2 config error · 3 degraded (nothing
// verified ran) · 4 another run of the same suite holds the lock.
import fs from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';

const print = (o: unknown): void => { process.stdout.write(JSON.stringify(o) + '\n'); };
const fail = (error: string, code: number) => { print({ ok: false, error }); process.exitCode = code; };

export function registerSuite(program: Command) {
  const suite = program.command('suite').description('site suites: test all the flows of your own site (sign-up, login, search, ...), nightly, with a report and a diff vs the last run');

  suite.command('init')
    .argument('<site>', 'your site domain, e.g. example.com')
    .option('--force', 'overwrite an existing suite file')
    .description('write AUTOPILOT_HOME/suites/<site>.json (from docs/examples/suites when there is one)')
    .action(async (site: string, o: { force?: boolean }) => {
      const { initText } = await import('../../server/suites/template.js');
      const { suiteFile, SUITES_DIR } = await import('../../server/suites/schema.js');
      try {
        const { text, from } = initText(site.toLowerCase());
        const file = suiteFile(site.toLowerCase());
        if (fs.existsSync(file) && !o.force) return fail(`${file} exists; edit it, or pass --force to replace it`, 2);
        fs.mkdirSync(SUITES_DIR(), { recursive: true });
        fs.writeFileSync(file, text);
        print({ ok: true, file, from, next: `edit the goals and checks, then: autopilot suite run ${site}` });
      } catch (e) { fail((e as Error).message, 2); }
    });

  suite.command('run')
    .argument('<site>')
    .option('--flow <ids>', 'only these flows (comma-separated); their needs outside the list count as met')
    .option('--report', 'print the markdown report to stderr at the end')
    .option('--no-retry', 'do not retry failed flows')
    .option('--scheduled', 'started by the scheduler (marks the run)')
    .option('--expect-hash <hash>', 'refuse to run if the suite file changed since it was scheduled')
    .option('--no-heal', 'strict replay (CI): only approved learned flows replay, and a failed step fails the flow instead of being repaired (also AUTOPILOT_NO_HEAL=1)') // P2 E3
    .option('--parallel <n>', 'P2 F2: at most n read-only flows at once (default: the daemon\'s slots, settings tasks.parallel)')
    .option('--serial', 'P2 F2: one flow at a time')
    .option('--orders', 'P2 H1: test orders: flows may press "Place order" on the start origin of the suite with test payment values (never the wallet or real money); allow the origin first with autopilot orders allow <origin>')
    .option('--budget <mode>', 'P2 H3: lean (flows that can share one operator session do, token diet; default for suites of at most 12 flows) or full (one session per flow)')
    .option('--screenshots', 'P2 H3: let lean runs take screenshots (off by default)')
    .option('--routine', 'P2 J1: lean ledger slices run on the routine model (AUTOPILOT_MODEL_ROUTINE or settings models.routine; local test hosts only)')
    .description('run the suite on your site (hands-free, dry run for purchases); writes runs/suites/<site>/<time>.json + .md')
    .action(async (site: string, o: { flow?: string; report?: boolean; retry: boolean; scheduled?: boolean; expectHash?: string; heal?: boolean; parallel?: string; serial?: boolean; budget?: string; screenshots?: boolean; orders?: boolean; routine?: boolean }) => {
      if (o.budget && o.budget !== 'lean' && o.budget !== 'full') return fail('--budget must be lean or full', 2); // P2 H3
      const { runSuite, LockHeld } = await import('../../server/suites/runner.js');
      const { SuiteError } = await import('../../server/suites/schema.js');
      try {
        const run = await runSuite(site.toLowerCase(), {
          ...(o.flow ? { flows: o.flow.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
          retry: o.retry !== false, trigger: o.scheduled ? 'schedule' : 'manual', ...(o.expectHash ? { expectHash: o.expectHash } : {}),
          ...(o.heal === false || process.env.AUTOPILOT_NO_HEAL === '1' ? { heal: false } : {}), // P2 E3
          ...(o.serial ? { parallel: 1 } : o.parallel && Number(o.parallel) >= 1 ? { parallel: Math.floor(Number(o.parallel)) } : {}), // P2 F2
          ...(o.orders ? { orders: true } : {}), // P2 H1
          ...(await (await import('./orders.js')).pinAsker()), // P2 H4: a hosted test origin asks the PIN at the start (own terminal only)
          ...(o.budget ? { budget: o.budget as 'lean' | 'full' } : {}), ...(o.screenshots ? { screenshots: true } : {}), // P2 H3
          ...(o.routine ? { routine: true } : {}), // P2 J1
        });
        if (o.report && run.markdown) process.stderr.write('\n' + fs.readFileSync(run.markdown, 'utf8') + '\n');
        const { diffLines } = await import('../../server/suites/report.js');
        print({
          ok: run.exitCode === 0, site: run.site, counts: run.counts, exitCode: run.exitCode, reason: run.exitReason,
          changes: diffLines(run), flows: run.flows.map((f) => ({ id: f.id, status: f.status, ...(f.note ? { note: f.note.slice(0, 300) } : {}), ...(f.healed ? { healed: f.healed } : {}) })), // P2 E3: healed
          costUsd: run.costUsd, modelCalls: run.modelCalls, ms: run.ms, budget: run.budget, report: run.file, markdown: run.markdown, // P2 H3
          ...(run.testOrders ? { testOrders: run.testOrders } : {}), // P2 H1
        });
        process.exitCode = run.exitCode;
      } catch (e) {
        if (e instanceof LockHeld) return fail(e.message, 4);
        if (e instanceof SuiteError) return fail(e.message, 2);
        fail((e as Error).message, 1);
      }
    });

  suite.command('list')
    .description('suites, their last run (pass/fail counts, changes) and schedule')
    .action(async () => {
      const { suiteStatus } = await import('../../server/suites/status.js');
      print({ suites: suiteStatus() });
    });

  suite.command('schedule')
    .argument('<site>')
    .requiredOption('--daily <HH:MM>', 'local time to run every day, e.g. 03:00')
    .option('--print', 'show what would be installed, install nothing')
    .description('run the suite every night (Windows Task Scheduler, macOS launchd, Linux cron); pins the current suite file')
    .action(async (site: string, o: { daily: string; print?: boolean }) => {
      const { planSchedule, applySchedule } = await import('../../server/suites/schedule.js');
      const { loadSuite } = await import('../../server/suites/schema.js');
      const { hashText } = await import('../../server/suites/runner.js');
      try {
        const { text, file } = loadSuite(site.toLowerCase());
        const plan = planSchedule(site.toLowerCase(), o.daily, hashText(text));
        if (o.print) return print({ ok: true, dryRun: true, suite: file, ...plan });
        const r = applySchedule(plan);
        if (!r.ok) return fail(`could not install the schedule: ${r.out}`, 1);
        print({ ok: true, site, daily: o.daily, name: plan.name, runs: plan.runs.join(' '), log: plan.log, files: Object.keys(plan.files),
          note: 'Runs as you, only while you are logged in (the browser needs your session). If you edit the suite file, run this command again: the nightly run refuses a changed file.' });
      } catch (e) { fail((e as Error).message, 2); }
    });

  suite.command('unschedule')
    .argument('<site>')
    .description('remove the nightly run')
    .action(async (site: string) => {
      const { unschedule } = await import('../../server/suites/schedule.js');
      try { const r = unschedule(site.toLowerCase()); print({ ok: r.ok, removed: r.removed, ...(r.ok ? {} : { error: r.out }) }); if (!r.ok) process.exitCode = 1; }
      catch (e) { fail((e as Error).message, 2); }
    });

  suite.command('leftovers')
    .argument('<site>')
    .option('--clear', 'you deleted them by hand: allow flows that create test data again')
    .description('test data a failed cleanup may have left on the site')
    .action(async (site: string, o: { clear?: boolean }) => {
      const { readState, writeState, stateFile } = await import('../../server/suites/report.js');
      const { isSite } = await import('../../server/suites/schema.js');
      if (!isSite(site.toLowerCase())) return fail(`not a domain: ${site}`, 2);
      const s = readState(site.toLowerCase());
      if (o.clear) { writeState(site.toLowerCase(), { ...s, leftovers: [] }); return print({ ok: true, cleared: s.leftovers.length }); }
      print({ ok: true, leftovers: s.leftovers, file: path.resolve(stateFile(site.toLowerCase())) });
    });
}
