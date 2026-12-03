// P2 H1: `autopilot orders allow|revoke|list` — which of your own test origins may take test orders.
// P2 H4: what a grant proves and what it does not. Granting needs your approval PIN, typed hidden in
// your own terminal; the grant is signed with a per-install key and bound to this project, and lasts 30 days. A stored
// grant alone is enough only for local origins (localhost, 127.0.0.1, [::1], *.localhost: an app on this machine).
// For a hosted test origin (staging/dev/test/qa/sandbox/preview hosts, *.test) every run asks your PIN again at its
// start, so a coding agent with a shell cannot switch hosted test orders on: it does not know the PIN. On a local origin
// an agent that can run code as you could in principle forge the stored grant; the harm stays on your own machine.
// stdout: one JSON object.
import { createInterface } from 'node:readline/promises';
import type { Command } from 'commander';

const print = (o: unknown): void => { process.stdout.write(JSON.stringify(o) + '\n'); };

/** A hidden question on stderr (stdout is the JSON contract). */
async function hidden(q: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  const r = rl as unknown as { _writeToOutput: (s: string) => void };
  let muted = false;
  r._writeToOutput = (s: string) => { if (!muted) process.stderr.write(s); };
  const p = rl.question(q);
  muted = true;
  const v = await p;
  rl.close();
  process.stderr.write('\n');
  return v;
}

/** P2 H4: `askPin` for suite run / verify --orders, only when a person can type it (a real terminal). */
export async function pinAsker(): Promise<{ askPin?: (q: string) => Promise<string> }> {
  return process.stdin.isTTY && process.stderr.isTTY ? { askPin: hidden } : {};
}

const NOT_A_TTY = 'Run this yourself in an interactive terminal: it asks for your approval PIN without showing it. On Windows use PowerShell or Windows Terminal (Git Bash / mintty does not count as one).';

export function registerOrders(program: Command) {
  const o = program.command('orders').description('test orders on your own app: let suite/verify/bench runs press "Place order" on an origin you own, with test payment values only (never the wallet, never real money)');

  o.command('allow')
    .argument('<origin>', 'your test app, e.g. http://localhost:3000 or https://staging.example.com')
    .description('allow test orders on this origin for this project, for 30 days (asks your approval PIN; local origins, or staging/dev/test/qa/sandbox/preview hosts, which also ask the PIN at the start of every run)')
    .action(async (origin: string) => {
      const t = await import('../../server/test-orders.js');
      const { hasPin } = await import('../../server/approval-pin.js');
      const norm = t.normalizeOrigin(origin);
      const why = norm ? t.originProblem(norm) : `not an http(s) origin: ${origin}`;
      if (why) { print({ ok: false, error: why }); process.exitCode = 2; return; }
      if (!(process.stdin.isTTY && process.stderr.isTTY)) { print({ ok: false, error: NOT_A_TTY }); process.exitCode = 2; return; }
      if (!hasPin()) { print({ ok: false, error: 'Set an approval PIN first (autopilot pin set).' }); process.exitCode = 2; return; }
      const project = t.projectRoot();
      const local = t.isLocalOrigin(norm!);
      process.stderr.write(`Test orders on ${norm} for ${project}: Autopilot test runs started with --orders from this project may press the final order button there, ` +
        'with published test card numbers or non-card test payment and a fake test identity, for 30 days. Only allow an app you run yourself ' +
        '(not a proxy to a real shop or an app whose backend is production). ' +
        (local ? 'This is a local origin: the grant alone is enough. '
          : 'This is a hosted origin: every run also asks this PIN at its start, in your own terminal. ') +
        'Apps that hand over to a hosted payment page (a redirect to the payment provider) cannot be tested this way: the run stops at the hand-over. ' +
        'Revoke any time: autopilot orders revoke ' + norm + '\n');
      for (let i = 0; i < 3; i++) {
        const r = t.grantOrigin(await hidden('Approval PIN (hidden): '), norm!, project);
        if (r.ok) { print({ ok: true, origin: r.origin, project, local, expiresInDays: t.GRANT_DAYS }); return; }
        process.stderr.write(`${r.error}\n`);
        if (/locked|No approval PIN|grant key/i.test(r.error ?? '')) break;
      }
      print({ ok: false, error: 'not allowed' });
      process.exitCode = 1;
    });

  o.command('revoke').argument('<origin>').description('stop test orders on this origin')
    .action(async (origin: string) => {
      const t = await import('../../server/test-orders.js');
      print({ ok: true, removed: t.revokeOrigin(origin) });
    });

  o.command('list').description('origins allowed for test orders (void when the PIN changed or after 30 days; hosted ones also ask the PIN per run)')
    .action(async () => {
      const t = await import('../../server/test-orders.js');
      print({ ok: true, origins: t.listGrants(), log: t.TEST_ORDERS_LOG() });
    });
}
