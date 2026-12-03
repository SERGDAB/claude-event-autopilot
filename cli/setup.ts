// `autopilot setup` and `autopilot doctor` (P2). Setup is interactive and meant for the user's own terminal:
// it signs the operator in (with auto-update off), writes profile.md, and points at card/pay commands.
// Doctor is read-only and prints one JSON object Claude Code can act on.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import type { Command } from 'commander';
import { ensureHome, paths, cleanEnv, BROWSER, REPO_ROOT } from '../server/config.js';
import { operatorClaude } from '../server/claude-bin.js';
import { effectivePolicy } from '../server/wallet.js';

const PLACEHOLDER_MARK = 'ALL VALUES ARE FAKE PLACEHOLDERS';

function operatorEnv() {
  return { ...cleanEnv(), DISABLE_AUTOUPDATER: '1' };
}

function signInStatus(bin: string): { loggedIn: boolean; method?: string; expires?: string } {
  const r = spawnSync(bin, ['auth', 'status'], { env: operatorEnv(), encoding: 'utf8', timeout: 20_000 });
  try {
    const j = JSON.parse(r.stdout || '{}');
    return { loggedIn: !!j.loggedIn, method: j.authMethod, expires: j.loginExpiresAt };
  } catch { return { loggedIn: false }; }
}

// ---------- P2 C1: doctor checks for production (each red item has a `fix`) ----------
function browsersFound(): string[] {
  const env = process.env;
  const c: Record<string, string[]> = process.platform === 'win32' ? {
    chrome: [`${env['PROGRAMFILES']}\\Google\\Chrome\\Application\\chrome.exe`, `${env['PROGRAMFILES(X86)']}\\Google\\Chrome\\Application\\chrome.exe`, `${env['LOCALAPPDATA']}\\Google\\Chrome\\Application\\chrome.exe`],
    msedge: [`${env['PROGRAMFILES(X86)']}\\Microsoft\\Edge\\Application\\msedge.exe`, `${env['PROGRAMFILES']}\\Microsoft\\Edge\\Application\\msedge.exe`],
  } : process.platform === 'darwin' ? {
    chrome: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
    msedge: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
  } : { chrome: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome'], msedge: ['/usr/bin/microsoft-edge', '/opt/microsoft/msedge/msedge'] };
  return Object.entries(c).filter(([, ps]) => ps.some((p) => p && !p.startsWith('undefined') && fs.existsSync(p))).map(([k]) => k);
}

/** Sign-in that expires within 3 days: a warning with the fix. */
function signinExpiry(expires?: string): Record<string, unknown> {
  if (!expires) return {};
  const ms = Date.parse(expires) - Date.now();
  if (!Number.isFinite(ms)) return {};
  if (ms < 0) return { ok: false, expired: true, fix: 'The operator sign-in has expired: run `autopilot setup` in your own terminal (/login).' };
  if (ms < 3 * 86_400_000) return { warn: `The operator sign-in expires in ${Math.max(1, Math.round(ms / 3_600_000))} h: run \`autopilot setup\` (/login) before then so background tasks keep working.` };
  return {};
}

async function opsChecks(): Promise<{ pinSet: boolean; pinOld: boolean; wallet: Record<string, unknown>; vault?: { ok: boolean; [k: string]: unknown }; checks: Record<string, { ok: boolean; fix?: string; soft?: boolean; [k: string]: unknown }> }> {
  const checks: Record<string, { ok: boolean; fix?: string; soft?: boolean; [k: string]: unknown }> = {};
  // logs dir writable
  try {
    fs.mkdirSync(paths.logs, { recursive: true });
    const probe = path.join(paths.logs, `.probe-${process.pid}`);
    fs.writeFileSync(probe, 'x'); fs.rmSync(probe, { force: true });
    checks.logs = { ok: true, dir: paths.logs };
  } catch (e) {
    checks.logs = { ok: false, dir: paths.logs, error: (e as NodeJS.ErrnoException).code ?? String(e), fix: `Make ${paths.logs} writable (check permissions and free disk space), or set AUTOPILOT_HOME to a writable folder.` };
  }
  // disk space on the home volume
  try {
    const st = fs.statfsSync(paths.home);
    const freeMB = Math.floor((Number(st.bavail) * Number(st.bsize)) / 1048576);
    if (freeMB < 500) checks.disk = { ok: false, freeMB, fix: `Only ${freeMB} MB free on the disk holding ${paths.home}: free space (or run \`autopilot cleanup --older-than 7d\`). Autopilot cannot save runs, logs or tasks when the disk is full.` };
    else checks.disk = { ok: true, freeMB, ...(freeMB < 2048 ? { warn: `Low disk space (${freeMB} MB free); run \`autopilot cleanup\` or free space soon.` } : {}) };
  } catch { checks.disk = { ok: true, freeMB: null }; }
  // daemon: stale server.json (pid dead) or hung (pid alive, no health)
  const { readInfo, healthy, stoppedRecently, commandLineOf, isOurDaemon } = await import('./daemon.js');
  const info = readInfo();
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };
  if (!info) checks.daemon = { ok: true, state: stoppedRecently() ? 'stopped (autopilot stop)' : 'not running (starts on first use)' };
  else if (!alive(info.pid)) checks.daemon = { ok: false, soft: true, state: 'stale', pid: info.pid, fix: 'A previous daemon died without cleaning up (crash or kill): run `autopilot stop` to clear it; the next command starts a fresh one. `autopilot logs --level warn` shows why.' };
  else if (await healthy(info)) checks.daemon = { ok: true, state: 'running', pid: info.pid, url: info.url };
  else {
    const ours = isOurDaemon(await commandLineOf(info.pid));
    checks.daemon = { ok: false, soft: true, state: ours ? 'hung' : 'stale (pid reused by another program)', pid: info.pid, fix: ours ? 'The daemon runs but does not answer: run `autopilot stop --force`, then retry.' : 'server.json names a process that is not Autopilot: run `autopilot stop` to clear it.' };
  }
  // port 7777 taken by something that is not our daemon
  const wanted = Number(process.env.AUTOPILOT_PORT ?? 7777);
  const ourPort = info && checks.daemon.state === 'running' ? Number(new URL(info.url).port) : null;
  if (ourPort !== wanted) {
    // Connect probe (never bind: binding could take the port from a daemon that is starting right now).
    const net = await import('node:net');
    const free = await new Promise<boolean>((resolve) => {
      const c = net.connect({ host: '127.0.0.1', port: wanted });
      c.setTimeout(1500);
      c.once('connect', () => { c.destroy(); resolve(false); });
      c.once('timeout', () => { c.destroy(); resolve(true); });
      c.once('error', () => resolve(true));
    });
    checks.port = free ? { ok: true, port: wanted } : { ok: false, soft: true, port: wanted, fix: `Port ${wanted} is used by another program (or by the Autopilot daemon of another AUTOPILOT_HOME); this home's daemon falls back to a random port (bookmarked cockpit links break). Set AUTOPILOT_PORT to a free port to pin it.` };
  } else checks.port = { ok: true, port: wanted };
  // home version
  const { readVersion, CURRENT_HOME_VERSION } = await import('../server/migrate.js');
  const v = readVersion(paths.home);
  checks.home_version = !v || v.homeVersion <= CURRENT_HOME_VERSION || (v.minReader ?? 1) <= CURRENT_HOME_VERSION
    ? { ok: true, home: v?.homeVersion ?? null, code: CURRENT_HOME_VERSION }
    : { ok: false, home: v.homeVersion, code: CURRENT_HOME_VERSION, fix: 'This home was upgraded by a newer Autopilot: update the plugin (and close Claude Code sessions still running the old one).' };
  const { hasPin, pinHashOutdated } = await import('../server/approval-pin.js');
  // P2 K1 (WAVE-IJL B1): is the saved card bound to the PIN, is the vault encrypted?
  const { walletVersion } = await import('../server/wallet.js');
  const { vaultEncrypted } = await import('../server/vault.js');
  const pinSet = hasPin();
  const wv = walletVersion();
  const wallet: Record<string, unknown> = { version: wv, bound_to_pin: wv === 2 };
  if (wv === 1 && pinSet) wallet.warn = 'Your saved card is not locked with your approval PIN yet (a wallet from an older Autopilot), so another program running as you could read it. Run `autopilot pin set` in your own terminal once (the same PIN is fine).';
  if (wv === 2 && !pinSet) wallet.warn = 'Your saved cards are locked with a PIN that is gone, so they cannot be used. Run `autopilot pin reset`, then add the card again.';
  let vault: { ok: boolean; [k: string]: unknown } | undefined;
  try {
    const v = vaultEncrypted();
    if (v) vault = v.error ? { ok: false, soft: true, ...v, fix: `The login vault could not be read (${v.error}). If Autopilot moved to another user or computer, set the logins again with: autopilot vault set` }
      : { ok: true, ...v, ...(v.encrypted ? {} : { warn: 'The login vault is still a plain file (encrypting it failed); run `autopilot doctor` again, or check that PowerShell / the keychain works.' }) };
  } catch (e) { vault = { ok: false, soft: true, error: (e as Error).message.slice(0, 160), fix: 'The login vault could not be read; set the logins again with: autopilot vault set' }; }
  return { pinSet, pinOld: pinHashOutdated(), wallet, ...(vault ? { vault } : {}), checks };
}

function profileState(): 'missing' | 'template' | 'ok' {
  if (!fs.existsSync(paths.profile)) return 'missing';
  return fs.readFileSync(paths.profile, 'utf8').includes(PLACEHOLDER_MARK) ? 'template' : 'ok';
}

function payStatus(): Record<string, unknown> {
  try { return { ...effectivePolicy() }; } catch { return { mode: 'handoff' }; }
}

export async function doctor() {
  ensureHome();
  const claude = operatorClaude();
  const signin = claude.path ? signInStatus(claude.path) : { loggedIn: false };
  const major = Number(process.versions.node.split('.')[0]);
  const profile = profileState();
  const { setupNeeds } = await import('../server/setup.js');
  const needs = await setupNeeds().catch(() => [] as string[]);
  const browsers = browsersFound(); // P2 C1: Chrome or Edge
  const cockpitDir = fs.existsSync(path.join(REPO_ROOT, 'web', 'dist', 'index.html')) ? path.join(REPO_ROOT, 'web', 'dist') : path.join(REPO_ROOT, 'web-dist'); // P2 N1: as server/main.ts
  const ops = await opsChecks(); // P2 C1
  // P2 C1: every check that is not ok carries `fix`, one line saying what to do; `todo` lists the blockers' fixes.
  type Check = { ok: boolean; fix?: string; warn?: string; [k: string]: unknown };
  const checks: Record<string, Check> = {
    node: { ok: major >= 20, version: process.versions.node, ...(major >= 20 ? {} : { fix: 'Install Node 20 or newer (https://nodejs.org), then restart your terminal and Claude Code.' }) },
    operator_claude: { ok: !!claude.path, ...claude, ...(claude.path ? {} : { fix: claude.error ?? 'Reinstall Autopilot (the operator Claude binary from @anthropic-ai/claude-agent-sdk is missing).' }) },
    sign_in: { ok: signin.loggedIn, ...signin, ...(signin.loggedIn ? {} : { fix: 'Run `autopilot setup` in your own terminal to sign the operator in (/login).' }), ...signinExpiry(signin.expires) },
    browser: { ok: BROWSER === 'chrome' || browsers.length > 0, path: BROWSER, found: browsers, chrome_installed: browsers.includes('chrome'), ...(BROWSER === 'chrome' || browsers.length ? {} : { fix: 'Install Google Chrome (or Microsoft Edge); Autopilot drives its own window of it.' }) },
    profile: { ok: profile === 'ok' && !needs.some((n) => n !== 'card'), state: profile, file: paths.profile, missing: needs, ...(profile === 'ok' && !needs.some((n) => n !== 'card') ? {} : { fix: 'Run `autopilot setup` in your own terminal, or fill the one-time form the first purchase shows in the cockpit.' }) },
    payment: { ok: true, ...payStatus() },
    wallet: { ok: true, file_exists: fs.existsSync(path.join(paths.home, 'wallet.enc')), ...ops.wallet }, // P2 K1: + PIN binding
    approval_pin: { ok: ops.pinSet, ...(ops.pinSet ? {} : { soft: true, fix: 'Run `autopilot pin set` in your own terminal (purchases need it; set it before anything else can).' }),
      ...(ops.pinOld ? { warn: 'Your approval PIN file uses the older, cheaper hash: run `autopilot pin set` in your own terminal once (the same PIN is fine).' } : {}) }, // P2 K1
    ...(ops.vault ? { vault: ops.vault } : {}), // P2 K1
    cockpit: { ok: fs.existsSync(path.join(cockpitDir, 'index.html')), dir: cockpitDir, ...(fs.existsSync(path.join(cockpitDir, 'index.html')) ? {} : { fix: `The cockpit is not built (approvals and the purchase form need it): run \`node "${path.join(REPO_ROOT, 'scripts', 'build-web.mjs')}"\`, or reinstall Autopilot.` }) },
    ...ops.checks,
  };
  const todo: string[] = [];
  const warnings: string[] = [];
  for (const [name, c] of Object.entries(checks)) {
    if (name === 'profile') continue; // not a blocker for web tasks (listed under `later`)
    if (!c.ok && c.fix && !c.soft) todo.push(c.fix);
    else if (!c.ok && c.fix) warnings.push(c.fix);
    if (c.warn) warnings.push(String(c.warn));
  }
  // Not a blocker for web tasks: the first purchase asks for these in a one-time form (P2 setup flow).
  const later: string[] = [];
  if (profile !== 'ok' || needs.length) later.push(`First purchase will show a one-time setup form in the cockpit (${needs.join(', ') || 'profile'}); or run \`autopilot setup\` in your own terminal.`);
  const result = { ok: todo.length === 0, home: paths.home, checks, todo, warnings, later };
  // Cached for the Claude Code plugin's SessionStart hook, which must not spawn anything (fast, no network).
  try {
    fs.writeFileSync(path.join(paths.home, 'doctor.json'),
      JSON.stringify({ ok: result.ok, todo, later, at: new Date().toISOString() }, null, 2) + '\n');
  } catch { /* read-only home: the hook then just suggests setup */ }
  return result;
}

async function writeProfile() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (q: string, def = '') => ((await rl.question(def ? `${q} [${def}]: ` : `${q}: `)).trim() || def);
  console.log('\nYour checkout profile. Autopilot types these into shop forms. Never put card numbers or passwords here.\n');
  const name = await ask('Full name');
  const email = await ask('Email for orders');
  const phone = await ask('Mobile phone (with country code, e.g. +47 ...)');
  const street = await ask('Street address');
  const zip = await ask('Postal code');
  const city = await ask('City');
  const country = await ask('Country', 'Norway');
  const budget = await ask('Ask me before any purchase over (amount and currency)', '500 NOK');
  rl.close();
  const body = `# Profile\n\nFacts Autopilot may type into forms. Edit freely.\n\n- Name: ${name}\n- Email for orders and sign-ups: ${email}\n` +
    `- Phone: ${phone}\n- Shipping address: ${street}, ${zip} ${city}, ${country}\n- Street: ${street}\n- Postal code: ${zip}\n` +
    `- City: ${city}\n- Country: ${country}\n- Delivery: cheapest home delivery unless told otherwise\n` +
    `- Budget rules: ask before any purchase over ${budget}\n- Language for messages: Norwegian on Norwegian sites, otherwise English\n`;
  fs.writeFileSync(paths.profile, body);
  console.log(`\nSaved ${paths.profile}`);
}

/** Ask without echoing what is typed (approval PIN). */
async function hiddenQuestion(q: string): Promise<string> {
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

async function setup(o: { skipLogin?: boolean; skipProfile?: boolean }) {
  ensureHome();
  const claude = operatorClaude();
  if (!claude.path) { console.error(claude.error); process.exitCode = 1; return; }
  // Autopilot's own browser window (Playwright, separate profile) is the path where saved-card payments are verified.
  const settingsFile = path.join(paths.home, 'settings.json');
  let settings: Record<string, unknown> = {};
  try { settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8')); } catch { /* new */ }
  if (!settings.browser && !process.env.AUTOPILOT_BROWSER) {
    fs.writeFileSync(settingsFile, JSON.stringify({ ...settings, browser: 'playwright' }, null, 2));
    console.log("Browser: Autopilot's own window (Playwright, uses your installed Chrome).");
  }
  if (claude.restored) console.log('Restored the operator Claude binary (a self-update had moved it).');
  if (!o.skipLogin) {
    const s = signInStatus(claude.path);
    if (s.loggedIn) console.log(`Operator is signed in (${s.method ?? 'ok'}).`);
    else {
      console.log('\nSigning the operator in. In the Claude window: type /login, sign in with your claude.ai account, then /exit.\n');
      spawnSync(claude.path, [], { stdio: 'inherit', env: operatorEnv() });
      const after = signInStatus(claude.path);
      console.log(after.loggedIn ? 'Signed in.' : 'Still not signed in. Run `autopilot setup` again.');
    }
  }
  if (!o.skipProfile) {
    const st = profileState();
    if (st === 'ok') {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const redo = (await rl.question('A profile exists. Rewrite it? [y/N]: ')).trim().toLowerCase() === 'y';
      rl.close();
      if (redo) await writeProfile();
    } else await writeProfile();
  }
  // P2: the approval PIN. Purchases can only be approved with it; set it now so nothing else can set it first.
  const { hasPin } = await import('../server/approval-pin.js');
  const { setPinAndWallet } = await import('../server/wallet.js'); // P2 K1
  if (!hasPin() && process.stdin.isTTY) {
    console.log('\nChoose an approval PIN (6+ characters). Autopilot asks for it before any purchase; the AI never sees it.');
    for (let i = 0; i < 3; i++) {
      const a = await hiddenQuestion('Approval PIN (hidden): ');
      const b = await hiddenQuestion('Repeat it (hidden): ');
      if (a !== b) { console.log('The two PINs differ. Try again.'); continue; }
      const r = await setPinAndWallet(a); // P2 K1: binds a saved card to the PIN
      if (r.ok) { console.log('Approval PIN saved.'); break; }
      console.log(r.error);
    }
  } else if (!hasPin()) console.log('\nSet an approval PIN later with: autopilot pin set');
  // P2 C4: fewer bot checks. Either warm up Autopilot's own window once, or (opt-in) use the user's real Chrome.
  console.log(`
Fewer "are you human?" checks:
  - Log in once by hand to your key sites in Autopilot's window (it keeps those logins), and accept their cookie
    banners there. Sites trust a browser with history; Autopilot never solves checks for you.
  - Or let Autopilot work in your everyday Chrome, where you are already logged in: autopilot browser use-real-chrome
    (opt-in; needs the Playwright Extension and your approval PIN; card typing is off in that mode).`);
  if (process.stdin.isTTY && hasPin()) {
    const { realChromeConsent } = await import('./commands/browser.js');
    const rl2 = createInterface({ input: process.stdin, output: process.stdout });
    const want = (await rl2.question('Use your real Chrome now? [y/N]: ')).trim().toLowerCase() === 'y';
    rl2.close();
    if (want) await realChromeConsent();
  }
  console.log(`
Payment (optional):
  autopilot pay status                 how Autopilot pays now (default: you type the card yourself)
  autopilot card add                   save a card, encrypted on this computer; the AI never sees it
  autopilot pay mode card              Autopilot types the saved card after you approve each purchase
  autopilot pay limits --per 300 --daily 1000 --currency NOK
  autopilot pay allow elkjop.no        then: autopilot pay mode autopay   (pays within limits without asking)
`);
  const d = await doctor();
  if (d.ok) console.log('Ready. Try: autopilot do "open example.com and return the page title"');
  else console.log(`Still to do:\n${d.todo.map((t) => `  - ${t}`).join('\n')}\nThen check again with: autopilot doctor`);
}

export function registerSetup(program: Command) {
  program.command('setup')
    .description('first-time setup in your own terminal: operator sign-in, checkout profile, payment options')
    .option('--skip-login').option('--skip-profile')
    .action((o) => setup(o));
  program.command('doctor')
    .description('check that Autopilot is ready (JSON); lists what is missing. --privacy: what is stored where, hosts the last run contacted, and proof nothing landed in your project')
    .option('--privacy', 'P2 E3: storage and privacy report instead of the readiness checks')
    .option('--project <dir>', 'project directory to check with --privacy (default: the current directory)')
    .action(async (o: { privacy?: boolean; project?: string }) => {
      if (o.privacy) { // P2 E3
        const { privacyReport } = await import('../server/privacy.js');
        const r = privacyReport({ ...(o.project ? { projectDir: o.project } : {}) });
        process.stdout.write(JSON.stringify(r, null, 2) + '\n');
        if (!r.ok) process.exitCode = 1;
        return;
      }
      process.stdout.write(JSON.stringify(await doctor(), null, 2) + '\n');
    });
}
