// P2 S2: `autopilot read <site> "<what>"`: a read-only lookup by the best tier (cache, the learned request, UI replay,
// then the live model, which learns the first two). stdout: one JSON object; a one-line summary on stderr.
// Exit codes: 0 a value · 1 no value · 2 could not start.
import type { Command } from 'commander';

const print = (o: unknown): void => { process.stdout.write(JSON.stringify(o) + '\n'); };

export function registerRead(program: Command) {
  program.command('read')
    .description('read-only lookup (a price, a stock count, an order status) on a site: the learned request tier answers in about a second with no model; the first time the model reads it and Autopilot learns how')
    .argument('<site>', 'the site, e.g. nordic-mugs.localhost:8088 or https://shop.example')
    .argument('<what...>', 'what to read, e.g. "price of Fjord Blue Mug"')
    .option('--ttl <seconds>', 'reuse an answer this many seconds old (default 60, AUTOPILOT_READ_TTL_MS)')
    .option('--fresh', 'skip the short answer cache')
    .option('--no-live', 'never call the model: only the learned tiers')
    .option('--timeout <seconds>', 'max seconds for a live read', '300')
    .action(async (site: string, whatParts: string[], o: { ttl?: string; fresh?: boolean; live?: boolean; timeout: string }) => {
      const what = whatParts.join(' ');
      const t0 = Date.now();
      try {
        const { ensureServer, api } = await import('../daemon.js');
        const info = await ensureServer();
        const timeout = Math.max(10, Math.min(900, Number(o.timeout) || 300));
        const r = await api<Record<string, unknown>>(info, 'POST', '/api/read', {
          site, what, ...(o.ttl !== undefined ? { ttlSec: Number(o.ttl) } : {}), ...(o.fresh ? { fresh: true } : {}), ...(o.live === false ? { live: false } : {}), timeoutSec: timeout,
        }, { timeoutMs: (timeout + 120) * 1000 });
        const wall = Date.now() - t0;
        print({ ...r, wallMs: wall });
        process.stderr.write(r.ok
          ? `${String(r.value)}  (tier: ${String(r.tier)}, ${(Number(r.ms) / 1000).toFixed(2)} s in the daemon, ${(wall / 1000).toFixed(2)} s in all, ${Number(r.modelCalls ?? 0)} model call(s))\n`
          : `no value: ${String(r.error ?? 'failed')}\n`);
        process.exitCode = r.ok ? 0 : 1;
      } catch (e) {
        print({ ok: false, error: `read could not start: ${(e as Error).message}` });
        process.exitCode = 2;
      }
    });
}
