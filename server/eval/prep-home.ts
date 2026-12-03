// B4 eval: prepares a THROWAWAY Autopilot home for an eval run. Runs as its own process (the harness spawns it), because
// server/config.ts fixes HOME at import time: this process must be started with AUTOPILOT_HOME=<temp home>.
// Test data only: a random test PIN (EVAL_PIN env), the published DemoPay test cards, a fake profile.
//   node --import tsx server/eval/prep-home.ts init            PIN, settings, profile, payment policy
//   node --import tsx server/eval/prep-home.ts card <number>   replace the default wallet card with a test card
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureHome, paths } from '../config.js';

export const TEST_CARDS = ['4242424242424242', '4000000000003220', '4000000000000002'] as const;

function refuseRealHome() {
  const real = path.resolve(os.homedir(), '.autopilot');
  const home = path.resolve(paths.home);
  if (!process.env.AUTOPILOT_HOME || home === real || !path.basename(home).startsWith('autopilot-eval-'))
    throw new Error(`refusing to prepare ${home}: evals only use a temp home named autopilot-eval-*`);
}

async function main() {
  refuseRealHome();
  const [cmd, arg] = process.argv.slice(2);
  ensureHome();
  if (cmd === 'init') {
    const { hasPin, setPin } = await import('../approval-pin.js');
    const { savePolicy } = await import('../wallet.js');
    const pin = process.env.EVAL_PIN ?? '';
    if (!hasPin()) {
      const r = setPin(pin);
      if (!r.ok) throw new Error(`test PIN: ${r.error}`);
    }
    fs.writeFileSync(path.join(paths.home, 'settings.json'), JSON.stringify({ careful: false, browser: 'playwright' }, null, 2));
    fs.writeFileSync(paths.profile, [
      '# Profile', '', 'Eval test profile (fake data, throwaway home).', '',
      '- Name: Eval Tester', '- Mobile: 40000000',
      "- Email for orders and sign-ups: Autopilot's own inbox for each site (inbox_create)",
      '- Shipping address: Thorvald Meyers gate 14, 0555 Oslo, Norway', '- Street: Thorvald Meyers gate 14',
      '- Postal code: 0555', '- City: Oslo', '- Country: Norway', '- Delivery: cheapest home delivery', '',
    ].join('\n'));
    savePolicy({ mode: 'card', perPurchaseMax: 2000, dailyMax: 5000, currency: 'NOK', allowSites: [] });
    process.stdout.write(JSON.stringify({ ok: true }) + '\n');
    return;
  }
  if (cmd === 'card') {
    if (!TEST_CARDS.includes(arg as (typeof TEST_CARDS)[number])) throw new Error('only the DemoPay test cards are allowed');
    const { cardAdd, cardRemove, makeCard } = await import('../wallet.js');
    await cardRemove('default');
    await cardAdd(makeCard({ label: 'default', number: arg, exp: '12/34', name: 'Eval Tester', zip: '0555', cvc: '123' }), process.env.EVAL_PIN || undefined); // P2 K1: locked with the test PIN
    process.stdout.write(JSON.stringify({ ok: true, last4: arg.slice(-4) }) + '\n');
    return;
  }
  if (cmd === 'grant-orders') { // P2 H1: test orders on a local bench/eval app origin, with the temp home's test PIN
    const { grantOrigin, isLocalTestHost, normalizeOrigin } = await import('../test-orders.js');
    const o = normalizeOrigin(arg ?? '');
    if (!o || !isLocalTestHost(new URL(o).hostname)) throw new Error('grant-orders: only local test origins in a temp home');
    const r = grantOrigin(process.env.EVAL_PIN ?? '', o);
    if (!r.ok) throw new Error(`grant-orders: ${r.error}`);
    process.stdout.write(JSON.stringify({ ok: true, origin: r.origin }) + '\n');
    return;
  }
  throw new Error('usage: prep-home.ts init | card <number> | grant-orders <origin>');
}

main().catch((e) => { process.stderr.write(`${(e as Error).message}\n`); process.exit(1); });
