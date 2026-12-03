// P2 C4: `autopilot browser status | use-real-chrome | use-own | detach` and `autopilot routes <domain>`.
// Turning real-Chrome mode on needs the approval PIN (typed hidden, in the user's own terminal), the same proof as a
// purchase: a coding agent with a terminal cannot switch the user's everyday browser on by itself.
import { createInterface } from 'node:readline/promises';
import type { Command } from 'commander';

async function hidden(q: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const r = rl as unknown as { _writeToOutput: (s: string) => void };
  let muted = false;
  r._writeToOutput = (s: string) => { if (!muted) process.stdout.write(s); };
  const p = rl.question(q);
  muted = true;
  const v = await p;
  rl.close();
  process.stdout.write('\n');
  return v;
}

async function daemonCall(method: string, p: string): Promise<unknown> {
  const { readInfo, healthy, api } = await import('../daemon.js');
  const i = readInfo();
  if (!i || !(await healthy(i).catch(() => false))) return null;
  return api(i, method, p).catch(() => null);
}

/** The consent flow (also used by `autopilot setup`). Returns true when the mode was switched on. */
export async function realChromeConsent(o: { channel?: string; userDataDir?: string; profile?: string } = {}): Promise<boolean> {
  const rc = await import('../../server/real-chrome.js');
  const { hasPin } = await import('../../server/approval-pin.js');
  if (!process.stdin.isTTY) { console.error('Run this in your own terminal: it asks for your approval PIN.'); return false; }
  if (!hasPin()) { console.error('Set an approval PIN first (autopilot setup, or autopilot pin set). Turning on real-Chrome mode needs it.'); return false; }
  const channel = o.channel === 'msedge' ? 'msedge' : 'chrome';
  console.log(`\n${rc.CONSENT_TEXT}\n`);
  const ext = rc.extensionStatus({ enabled: false, channel, ...(o.userDataDir ? { userDataDir: o.userDataDir } : {}), ...(o.profile ? { profileDir: o.profile } : {}) });
  if (ext.installed) console.log(`Playwright Extension found in profile "${ext.profile}" (${ext.userDataDir}).`);
  else console.log(`The Playwright Extension is not installed yet. Install it in the Chrome profile you want to use:\n  ${rc.EXTENSION_URL}\n(Until it is installed, Autopilot keeps using its own window.)`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const yes = (await rl.question('\nType "yes" to let Autopilot use your real Chrome as described: ')).trim().toLowerCase() === 'yes';
  rl.close();
  if (!yes) { console.log('Not changed. Autopilot keeps using its own window.'); return false; }
  for (let i = 0; i < 3; i++) {
    const pin = await hidden('Approval PIN (hidden): ');
    const r = rc.enableRealChrome(pin, { channel, ...(o.userDataDir ? { userDataDir: o.userDataDir } : {}), ...(o.profile ? { profileDir: o.profile } : {}) });
    if (r.ok) {
      await daemonCall('POST', '/api/browser/detach'); // a running daemon reconnects on the next browser action
      console.log('Real-Chrome mode is on. If Autopilot\'s own window is open, close it (or restart Autopilot) to switch. The next browser task opens the extension\'s connect page in your Chrome: click Allow (do not select your own tabs).\nStop any time: autopilot browser use-own');
      return true;
    }
    console.log(r.error);
    if (/locked|No approval PIN/i.test(r.error ?? '')) break;
  }
  return false;
}

export function registerBrowser(program: Command) {
  const b = program.command('browser').description('which browser Autopilot uses: its own window (default) or your real Chrome');
  b.command('status').description('mode, consent, extension and last fallback (JSON)').action(async () => {
    const rc = await import('../../server/real-chrome.js');
    const live = await daemonCall('GET', '/api/browser/status');
    const s = rc.readRealChrome();
    const c = rc.consentState(s);
    process.stdout.write(JSON.stringify(live ?? { mode: 'own-window (daemon not running)', realChrome: { enabled: s.enabled, consent: c.ok ? 'ok' : c.why, extension: rc.extensionStatus(s) } }, null, 2) + '\n');
  });
  b.command('use-real-chrome').description('let Autopilot work in your everyday Chrome (asks for consent and your approval PIN)')
    .option('--channel <chrome|msedge>', 'browser', 'chrome')
    .option('--user-data-dir <dir>', 'Chrome user data dir (default: the standard one)')
    .option('--profile <name>', 'profile directory, e.g. "Default" or "Profile 1"')
    .action(async (o: { channel?: string; userDataDir?: string; profile?: string }) => { if (!(await realChromeConsent(o))) process.exitCode = 1; });
  b.command('use-own').description("go back to Autopilot's own window (disconnects from your Chrome now)").action(async () => {
    const rc = await import('../../server/real-chrome.js');
    rc.disableRealChrome();
    const r = await daemonCall('POST', '/api/browser/detach');
    console.log(`Autopilot uses its own window again${r ? ' (disconnected from your Chrome)' : ''}. Your Chrome and its tabs stay open; to remove access completely, also remove the Playwright Extension.`);
  });
  b.command('detach').description('disconnect from your Chrome now (the mode stays on; the next task asks to connect again)').action(async () => {
    const r = await daemonCall('POST', '/api/browser/detach') as { detached?: boolean } | null;
    console.log(r?.detached ? 'Disconnected from your Chrome.' : 'Not connected.');
  });

  program.command('routes <domain>').description('probe a site\'s cheap structured routes (robots, Shopify JSON, UCP, Web Bot Auth, sitemap); probe-and-log only')
    .option('--product <handle>', 'Shopify product handle to read')
    .option('--force', 'ignore the 24 h cache')
    .option('--forget', 'clear the "hostile" mark (the site refused automated access) for this site')
    .action(async (domain: string, o: { product?: string; force?: boolean; forget?: boolean }) => {
      const routes = await import('../../server/routes.js');
      const { siteOf } = await import('../../server/walls.js');
      const site = siteOf(domain.replace(/^https?:\/\//, '').replace(/[/:].*$/, '')) ?? domain;
      if (o.forget) {
        if (!process.stdin.isTTY) { console.error('Run --forget in your own terminal.'); process.exitCode = 1; return; }
        routes.forgetHostile(site); console.log(`${site}: hostile mark cleared (it returns if the site blocks automated access again on 2 days).`); return;
      }
      try {
        const r = await routes.probeSite(domain, { ...(o.force ? { force: true } : {}), ...(o.product ? { product: o.product } : {}) });
        const h = routes.hostileOf(site);
        process.stdout.write(JSON.stringify({ site: r.routes.domain, summary: routes.routesSummary(r.routes), hostile: h, ...r }, null, 2) + '\n');
      } catch (e) { console.error((e as Error).message); process.exitCode = 1; }
    });
}
