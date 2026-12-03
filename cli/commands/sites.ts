// B4: `autopilot sites` — the site board from runs/outcomes.jsonl (per domain: runs, success rate, median time, model
// calls and cost, last failure, flows known, walls). One JSON object by default; a table with --pretty.
import type { Command } from 'commander';

export function registerSites(program: Command) {
  program.command('sites')
    .description('per-site success rate, speed and cost from the outcome log')
    .option('--pretty', 'print a table instead of JSON')
    .option('--include-eval', 'include eval-harness runs')
    .option('--domain <domain>', 'only this domain')
    .action(async (o: { pretty?: boolean; includeEval?: boolean; domain?: string }) => {
      const { loadSiteBoard, siteTable } = await import('../../server/sites.js');
      const sites = loadSiteBoard({ includeEval: !!o.includeEval, ...(o.domain ? { domain: o.domain } : {}) });
      process.stdout.write(o.pretty ? siteTable(sites) + '\n' : JSON.stringify({ sites }) + '\n');
    });
}
