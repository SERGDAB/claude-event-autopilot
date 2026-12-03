// P2 C1: operations commands. Each prints one JSON object.
//   autopilot start                       start the daemon (clears an `autopilot stop` hold)
//   autopilot stop [--force]              graceful stop (browser, MCP sessions, logs flushed); --force kills it if it hangs
//   autopilot logs [--tail N] [--level warn] [--component x] [--since 1h]
//   autopilot cleanup [--older-than 30d] [--dry-run]
import type { Command } from 'commander';
import { CommanderError } from 'commander';
import { ensureHome, paths } from '../../server/config.js';

const print = (o: unknown) => process.stdout.write(JSON.stringify(o) + '\n');

export function registerOps(program: Command) {
  program.command('start')
    .description('start the Autopilot daemon (also after `autopilot stop`)')
    .action(async () => {
      const { ensureServer } = await import('../daemon.js');
      const info = await ensureServer({ explicit: true });
      print({ ok: true, url: info.url, pid: info.pid, home: paths.home });
    });

  program.command('stop')
    .description('stop the Autopilot daemon: cancels the running task, closes the browser; nothing stays running')
    .option('--force', 'kill it if it does not stop within 15 s (only if it is provably this home\'s daemon)')
    .action(async (o: { force?: boolean }) => {
      const { stopServer, STOP_HOLD_MS } = await import('../daemon.js');
      const r = await stopServer({ force: !!o.force });
      if (!r.ok) process.exitCode = 1;
      print({ ...r, note: r.note ?? `Open Claude Code sessions will not restart it by themselves for ${STOP_HOLD_MS / 60_000} min; \`autopilot start\` (or any autopilot command) starts it again.` });
    });

  program.command('logs')
    .description('show the structured server log (AUTOPILOT_HOME/logs/server.log, newest last)')
    .option('--tail <n>', 'number of entries', '200')
    .option('--level <level>', 'minimum level: debug | info | warn | error')
    .option('--component <name>', 'only this component (server, tasks, operator, bus, daemon...)')
    .option('--since <age>', 'only entries newer than this, e.g. 30m, 2h, 1d')
    .action(async (o: { tail: string; level?: string; component?: string; since?: string }) => {
      const { readLogLines } = await import('../../server/log.js');
      const { parseAge } = await import('../../server/retention.js');
      const tail = Number(o.tail);
      if (!Number.isInteger(tail) || tail < 1) throw new CommanderError(2, 'autopilot.tail', '--tail must be a positive whole number');
      if (o.level && !['debug', 'info', 'warn', 'error'].includes(o.level)) throw new CommanderError(2, 'autopilot.level', '--level must be debug, info, warn or error');
      const since = o.since ? parseAge(o.since) : null;
      if (o.since && since === null) throw new CommanderError(2, 'autopilot.since', '--since must look like 30m, 2h or 1d');
      const lines = readLogLines(paths.log, {
        tail, ...(o.level ? { level: o.level as 'debug' } : {}), ...(o.component ? { component: o.component } : {}),
        ...(since !== null ? { sinceMs: Date.now() - since } : {}),
      });
      print({ file: paths.log, count: lines.length, lines });
    });

  program.command('cleanup')
    .description('delete old run data (run logs, evidence, frames, Playwright files); never vault, wallet, flows or outcomes')
    .option('--older-than <age>', 'delete eligible data older than this (e.g. 30d, 12h); default: settings.json retention')
    .option('--dry-run', 'only list what would be deleted')
    .action(async (o: { olderThan?: string; dryRun?: boolean }) => {
      const { cleanup, parseAge } = await import('../../server/retention.js');
      const ms = o.olderThan ? parseAge(o.olderThan) : null;
      if (o.olderThan && ms === null) throw new CommanderError(2, 'autopilot.age', '--older-than must look like 30d, 12h or 2w');
      ensureHome();
      const r = cleanup({ dryRun: !!o.dryRun, ...(ms !== null ? { olderThanMs: ms } : {}) });
      print({ ok: true, dryRun: r.dryRun, deletedCount: r.deleted.length, bytes: r.bytes, deleted: r.deleted.slice(0, 200), skipped: r.skipped.slice(0, 50), settings: r.settings });
    });
}
