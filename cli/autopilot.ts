// The `autopilot` command. Every command prints exactly one JSON object to stdout. See contracts/api.md.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { Command, CommanderError } from 'commander';
import { REPO_ROOT, ensureHome, paths } from '../server/config.js';
import { installSkill } from './install-skill.js';
import { registerSetup } from './setup.js'; // [checkout]

type ServerInfo = { url: string; token: string; pid: number };
type View = { id: string; state: string; summary?: string; data?: unknown; question?: unknown; waitingLimit?: { resetAt: string; reason: string }; limitHit?: { resetAt: string } }; // P2 E2: limit fields

let printed = false;
function out(obj: unknown) {
  if (printed) return;
  printed = true;
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// P2 C1: one start path for CLI and MCP (cli/daemon.ts: start lock, single-instance daemon, logs/daemon.out,
// startup errors surfaced). A CLI command is an explicit start, so it ignores the `autopilot stop` hold.
async function ensureServer(): Promise<ServerInfo> {
  return (await import('./daemon.js')).ensureServer({ explicit: true });
}

async function api<T>(info: ServerInfo, method: string, p: string, body?: unknown, timeoutMs = 30_000): Promise<T> {
  const r = await fetch(`${info.url}${p}`, {
    method,
    headers: { authorization: `Bearer ${info.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await r.text();
  let j: any;
  try { j = JSON.parse(text); } catch { j = { error: text || r.statusText }; }
  if (!r.ok) throw new Error(j?.error ? String(j.error) : `HTTP ${r.status}`);
  return j as T;
}

const STOP = new Set(['done', 'failed', 'needs_user', 'cancelled']);

/** Long-polls until the task settles or `seconds` elapse. Returns the CLI shape. */
async function waitFor(info: ServerInfo, id: string, seconds: number) {
  const deadline = Date.now() + Math.max(0, seconds) * 1000;
  let v: View;
  for (;;) {
    const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    const w = Math.min(remaining, 60);
    v = await api<View>(info, 'GET', `/api/tasks/${encodeURIComponent(id)}?wait=${w}`, undefined, (w + 15) * 1000);
    if (STOP.has(v.state) || v.waitingLimit || Date.now() >= deadline) break; // P2 E2: a usage-limit wait returns at once
  }
  const res: Record<string, unknown> = { task_id: v.id, state: v.state };
  if (v.summary !== undefined) res.summary = v.summary;
  if (v.data !== undefined) res.data = v.data;
  if (v.question !== undefined) res.question = v.question;
  // P2 E2: waiting for a usage limit: it resumes by itself; starting it again would only queue a duplicate
  if (v.waitingLimit) res.waiting_limit = { resets_at: v.waitingLimit.resetAt, reason: v.waitingLimit.reason, next: `It resumes by itself after the reset. Do not start it again; check later with: autopilot wait ${v.id}` };
  if (v.limitHit) res.limit_hit = { resets_at: v.limitHit.resetAt, next: 'Run it again after the reset.' };
  return res;
}

const num = (v: string) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new CommanderError(2, 'autopilot.invalidNumber', `not a number: ${v}`);
  return n;
};

function openBrowser(u: string) {
  if (process.env.AUTOPILOT_NO_OPEN === '1') return Promise.resolve();
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  return new Promise<void>((resolve) => execFile(cmd, [u], () => resolve()));
}

const program = new Command();
program
  .name('autopilot')
  .description('Let Claude Code use any website through your own browser. Every command prints one JSON object.')
  .exitOverride()
  .configureOutput({ writeErr: () => {} });

program.command('do')
  .argument('<goal>', 'what to do')
  .option('--site <site>', 'site or service name')
  .option('--project <dir>', 'project directory')
  .option('--wait <seconds>', 'max seconds to wait before returning', num, 45)
  .option('--dry-run', 'stop at the payment step; never press pay/place-order') // [checkout]
  .option('--allow-site', 'with --site: the goal is the user permission for state-changing steps on that site (sign up, publish, buy...); purchases still need the PIN, deletes and scripts still ask') // P2 T2
  .action(async (goal: string, o: { site?: string; project?: string; wait: number; dryRun?: boolean; allowSite?: boolean }) => {
    // P2 T2: --allow-site works like `test --allow-site`, and only together with --site
    let allowSites: string[] | undefined;
    if (o.allowSite) {
      if (!o.site) return out({ error: '--allow-site needs --site <domain>: the one site whose state-changing steps it allows' });
      const host = (await import('../server/autonomy.js')).siteHost(o.site);
      if (!host) return out({ error: `--site ${o.site} is not a domain` });
      allowSites = [host];
    }
    const info = await ensureServer();
    const { id } = await api<{ id: string }>(info, 'POST', '/api/tasks', {
      goal, source: 'claude_code',
      ...(o.site ? { site: o.site } : {}), ...(o.project ? { projectDir: path.resolve(o.project) } : {}),
      ...(o.dryRun ? { dryRun: true } : {}), // [checkout]
      ...(allowSites ? { allowSites } : {}), // P2 T2
    });
    const res = await waitFor(info, id, o.wait);
    out(allowSites ? { ...res, site_scope: `${allowSites[0]} (--allow-site; purchases still need your PIN, deletes and scripts still ask)` } : res); // P2 T2
  });

// P2: website tests. Autopilot signs up with its own inbox and vault password, runs the steps, returns a report.
// P2: read-only price/stock comparison so Claude Code (the brain) can pick before it buys.
program.command('find')
  .description('read-only: compare offers for an item across shops (price, shipping, total, stock); buys nothing')
  .argument('<item>', 'what to look for, e.g. "Pokémon Delta Reign booster pack"')
  .option('--max <amount>', 'budget including shipping, e.g. 300')
  .option('--sites <list>', 'comma-separated shop URLs or domains to check (default: find 3-5 shops yourself)')
  .option('--ship-to <postcode>', 'postal code for shipping prices (default: the profile)')
  .option('--postal', 'opt-in (needs --sites): where shipping shows only in the cart/checkout, Autopilot may type ONLY the postal code into that shop\'s shipping estimator') // P2 E2 (A7)
  .option('--wait <seconds>', 'max seconds to wait before returning', num, 300)
  .option('--serial', 'P2 F2: with 2+ --sites, run the per-shop tasks one after another (default: side by side when the daemon has slots)')
  .option('--one-task', 'P2 F2: one task for all shops (the old way)')
  .action(async (item: string, o: { max?: string; sites?: string; shipTo?: string; wait: number; postal?: boolean; serial?: boolean; oneTask?: boolean }) => {
    const sites = o.sites?.split(',').map((s) => s.trim()).filter(Boolean);
    // P2 E2 (A7): the postal code is the only thing a find may type, and only when asked, on the shops named
    let postal: string | undefined;
    if (o.postal) {
      if (!sites?.length) return out({ error: '--postal needs --sites (the shops whose shipping estimator may get the postal code).' });
      const { profilePostalCode, readProfile } = await import('../server/setup.js');
      postal = (o.shipTo ?? profilePostalCode(readProfile()) ?? '').trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9 -]{1,9}$/.test(postal)) return out({ error: 'No postal code: pass --ship-to <postcode> (or add "Postal code:" to the profile).' });
    }
    const goalFor = (shops: string[] | undefined) => [
      postal
        ? `Find offers for: ${item}. READ ONLY: do not log in or sign up. Do not type anything into forms, with one exception: where a shop shows shipping only in its cart or checkout, you may add 1 to its cart, open the cart or checkout, and type ONLY the postal code ${postal} into its shipping / postal-code estimator field to read the shipping price. Type nothing else (no name, email, phone or address), press no order, continue or submit button, then empty the cart again.`
        : `Find offers for: ${item}. READ ONLY: do not log in, sign up, open checkout or type anything into forms. Only if a shop publishes no shipping price, you may add 1 to its cart to read the shipping line in the cart, then remove it again.`,
      shops?.length
        ? (shops.length === 1 ? `Check only this shop: ${shops[0]}.` : `Check these shops: ${shops.join(', ')}.`)
        : 'Find 3-5 shops that sell it new to the shipping country (use a search engine in the browser; skip private-seller marketplaces).',
      `For each shop: product title, url, price, shipping to ${o.shipTo ?? "the profile's postal code"} (the cheapest home delivery; read it from the shop's shipping info, not the checkout), total, currency, in_stock (from the visible button state), delivery time.`,
      'On each product page (or listing, with name) call read_product for price and stock: it reads the structured data and the visible buy button; trust the button, not page text.', // P2 B3
      o.max ? `Budget: max ${o.max} including shipping; mark offers over it with over_budget: true.` : '',
      'finish_task with data.offers sorted by total (in-stock first), data.best (the cheapest in-stock offer within budget, or null) and data.why (one line).',
    ].filter(Boolean).join(' ');
    const info = await ensureServer();
    const body = (shops: string[] | undefined, group?: string) => ({ goal: goalFor(shops), source: 'claude_code', dryRun: true, ...(postal ? { params: { postal: { code: postal } } } : {}), ...(group ? { group } : {}) }); // P2 E2
    if (!sites || sites.length < 2 || o.oneTask) {
      const { id } = await api<{ id: string }>(info, 'POST', '/api/tasks', body(sites));
      return out(await waitFor(info, id, o.wait));
    }
    // P2 F2: one read-only task per shop, merged in code (server/find.ts). Side by side when the daemon has slots
    // (settings tasks.parallel + isolated sessions); --serial waits for each before starting the next.
    const { mergeFind } = await import('../server/find.js');
    const group = `find-${Date.now().toString(36)}`;
    const t0 = Date.now();
    const deadline = t0 + o.wait * 1000;
    const one = async (site: string) => {
      if (Date.now() >= deadline) return { site, task_id: '', state: 'not_started' }; // --serial past --wait: start no more
      const { id } = await api<{ id: string }>(info, 'POST', '/api/tasks', body([site], group));
      const r = await waitFor(info, id, Math.max(1, Math.ceil((deadline - Date.now()) / 1000)));
      return { site, task_id: id, state: String(r.state), ...(r.summary !== undefined ? { summary: String(r.summary) } : {}), ...(r.data !== undefined ? { data: r.data } : {}), ...(r.question !== undefined ? { question: r.question } : {}) };
    };
    const parts = [];
    if (o.serial) for (const s of sites) parts.push(await one(s));
    else parts.push(...(await Promise.all(sites.map(one))));
    // sub-tasks still queued or running at the deadline are cancelled (they would hold slots); a sub-task waiting for an
    // answer is left open and listed (answer it with its task id, or cancel it)
    for (const p of parts) if (p.task_id && (p.state === 'queued' || p.state === 'running')) {
      await api(info, 'POST', `/api/tasks/${encodeURIComponent(p.task_id)}/cancel`).catch(() => {});
      p.state = 'cancelled';
      p.summary = `cancelled: --wait ${o.wait} s reached`;
    }
    const max = o.max !== undefined ? Number(o.max) : undefined;
    const merged = mergeFind(parts, Number.isFinite(max) ? { max } : {});
    const settled = parts.every((p) => ['done', 'failed', 'cancelled'].includes(p.state));
    out({
      state: parts.every((p) => p.state === 'done') ? 'done' : settled ? 'partial' : 'running',
      mode: o.serial ? 'serial' : 'parallel', wall_ms: Date.now() - t0,
      tasks: parts.map(({ data: _d, ...p }) => p),
      data: merged,
      ...(merged.incomplete.some((i) => i.question) ? { next: 'A shop task needs an answer and holds a slot until then: autopilot answer <task_id> <text>, or autopilot cancel <task_id> (see data.incomplete).' } : {}),
    });
  });

program.command('test')
  .argument('<scenario>', 'what to test, step by step, and what counts as passing')
  .option('--site <site>', 'site under test')
  .option('--wait <seconds>', 'max seconds to wait before returning', num, 300)
  .option('--no-dry-run', 'allow a real purchase inside the test (default: stop before paying)')
  .option('--allow-site', 'the scenario is the user permission for state-changing steps on --site (sign up, publish...); purchases still need the PIN')
  .option('--no-site-scope', 'P2 E2: when you run it yourself, do not give --site its default scope') // P2 E2 (A2)
  .action(async (scenario: string, o: { site?: string; wait: number; dryRun: boolean; allowSite?: boolean; siteScope?: boolean }) => {
    // P2 E2 (A2): run by a person (a terminal, no coding-agent environment): the server gives --site its scope by default
    // (deletes and scripts still ask; purchases need the PIN). An agent keeps needing --allow-site.
    const { isUserRun, siteHost } = await import('../server/autonomy.js');
    const byUser = isUserRun(process.env, !!(process.stdin.isTTY && process.stdout.isTTY));
    const host = siteHost(o.site);
    if (o.allowSite && o.site && !host) return out({ error: `--site ${o.site} is not a domain` });
    const info = await ensureServer();
    const { id } = await api<{ id: string }>(info, 'POST', '/api/tasks', {
      goal: scenario, source: byUser ? 'user' : 'claude_code', kind: 'scenario', dryRun: o.dryRun !== false,
      ...(o.site ? { site: o.site } : {}), ...(o.allowSite && host ? { allowSites: [host] } : o.siteScope === false ? { allowSites: [] } : {}),
    });
    const res = await waitFor(info, id, o.wait);
    const scope = o.allowSite && host ? `${host} (--allow-site)` : byUser && host && o.siteScope !== false ? `${host} (default for a test you started; deletes and scripts still ask)` : undefined;
    out(scope ? { ...res, site_scope: scope } : res);
  });

program.command('wait')
  .argument('<task_id>')
  .option('--wait <seconds>', 'max seconds to wait', num, 45)
  .action(async (id: string, o: { wait: number }) => {
    out(await waitFor(await ensureServer(), id, o.wait));
  });

program.command('answer')
  .argument('<task_id>')
  .argument('<text>')
  .action(async (id: string, text: string) => {
    // P2: purchase approvals need the user's approval PIN (a coding agent has a TTY too). Try without; if the server
    // asks for the PIN and a person is at a real terminal, ask for it without echo and retry once.
    const info = await ensureServer();
    const url = `/api/tasks/${encodeURIComponent(id)}/answer`;
    const first = await api<{ ok?: unknown; error?: string }>(info, 'POST', url, { text }).catch((e: Error) => ({ ok: false, error: e.message }));
    if (first.ok || !/PIN/.test(String(first.error ?? '')) || !(process.stdin.isTTY && process.stdout.isTTY)) return out(first);
    const pin = await readHidden('Approval PIN (hidden): ');
    out(await api(info, 'POST', url, { text, pin }).catch((e: Error) => ({ ok: false, error: e.message })));
  });

program.command('cancel')
  .argument('<task_id>')
  .action(async (id: string) => {
    out(await api(await ensureServer(), 'POST', `/api/tasks/${encodeURIComponent(id)}/cancel`));
  });

program.command('actions')
  .argument('<site>')
  .action(async (site: string) => {
    const actions = await api(await ensureServer(), 'GET', `/api/actions?site=${encodeURIComponent(site)}`);
    out({ site, actions });
  });

program.command('provision')
  .argument('<service>')
  .requiredOption('--needs <list>', 'comma-separated env var names or resources')
  .option('--project <dir>', 'project directory (default: current directory)')
  .option('--mode <mode>', 'test or live', 'test')
  .option('--wait <seconds>', 'max seconds to wait before returning', num, 45)
  .action(async (service: string, o: { needs: string; project?: string; mode: string; wait: number }) => {
    const needs = o.needs.split(',').map((s) => s.trim()).filter(Boolean);
    if (!needs.length) throw new CommanderError(2, 'autopilot.needs', '--needs is empty');
    const info = await ensureServer();
    const { id } = await api<{ id: string }>(info, 'POST', '/api/provision', {
      service, needs, mode: o.mode, projectDir: path.resolve(o.project ?? process.cwd()),
    });
    out(await waitFor(info, id, o.wait));
  });

program.command('board')
  .action(async () => {
    const info = await ensureServer();
    const url = `${info.url}/?token=${info.token}`;
    await openBrowser(url);
    out({ opened: info.url }); // P2 G1 (S2): the token stays out of the output (agents run this and read it)
  });

program.command('server')
  .description('run the server in the foreground')
  .action(async () => {
    printed = true; // the server logs to stdout itself
    await import('../server/index.js');
  });

program.command('install-skill')
  .option('--merge', 'merge the allow rule into <project>/.claude/settings.json')
  .option('--project <dir>', 'project directory')
  .action(async (o: { merge?: boolean; project?: string }) => {
    out(await installSkill({ merge: !!o.merge, ...(o.project ? { projectDir: path.resolve(o.project) } : {}) }));
  });

// ----- vault: logins Autopilot types for you; values never reach the AI -----

/** Read a value without echoing it (TTY), or from stdin when piped. */
async function readHidden(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    let s = '';
    for await (const c of process.stdin) s += c;
    return s.replace(/\r?\n$/, '');
  }
  const readline = await import('node:readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  const r = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
  let muted = false;
  r._writeToOutput = (s: string) => { if (!muted) process.stderr.write(s); };
  return new Promise((resolve) => {
    rl.question(prompt, (v) => { rl.close(); process.stderr.write('\n'); resolve(v); });
    muted = true;
  });
}

// P2: the approval PIN (only the user knows it; purchases can't be approved without it).
program.command('pin')
  .description('set or change the approval PIN that purchases need (in your own terminal; never share it in chat)')
  .argument('<action>', 'set | reset (a forgotten PIN: deletes the saved cards too)')
  .action(async (action: string) => {
    if (action === 'reset') { // P2 K1: saved cards are locked with the PIN, so a forgotten PIN means new cards
      if (!(process.stdin.isTTY && process.stdout.isTTY)) return out({ error: 'Run this yourself in a terminal.' });
      const yes = await readHidden('This deletes your approval PIN and every saved card (add them again after). Type RESET to go on: ');
      if (yes.trim() !== 'RESET') return out({ ok: false, error: 'Nothing changed.' });
      const { resetPinAndCards } = await import('../server/wallet.js');
      return out({ ok: true, ...resetPinAndCards(), next: 'Set a new PIN with `autopilot pin set`, then add your card again with `autopilot card add`.' });
    }
    if (action !== 'set') return out({ error: 'usage: autopilot pin set | autopilot pin reset' });
    if (!(process.stdin.isTTY && process.stdout.isTTY)) return out({ error: 'Run this yourself in a terminal: it asks for the PIN without showing it.' });
    const info = await ensureServer();
    const settings = await api<{ hasPin?: boolean }>(info, 'GET', '/api/settings');
    const current = settings.hasPin ? await readHidden('Current PIN (hidden): ') : undefined;
    const pin = await readHidden('New approval PIN, 6+ characters (hidden): ');
    const again = await readHidden('Repeat it (hidden): ');
    if (pin !== again) return out({ ok: false, error: 'The two PINs differ.' });
    // P2 G1 (S2): the first PIN is written here, by the user's terminal, not over the daemon's API (which refuses a first
    // set outside the cockpit's purchase card). Same file the daemon reads (approval-pin.json in AUTOPILOT_HOME).
    if (!settings.hasPin) {
      const { hasPin } = await import('../server/approval-pin.js');
      const { setPinAndWallet } = await import('../server/wallet.js'); // P2 K1: also locks a saved card with the PIN
      if (!hasPin()) return out(await setPinAndWallet(pin));
    }
    out(await api(info, 'POST', '/api/pin', { pin, ...(current ? { current } : {}) }).catch((e: Error) => ({ ok: false, error: e.message })));
  });

const vault = program.command('vault').description('logins Autopilot types for you (stored in AUTOPILOT_HOME/.env.vault; the AI never sees them)');
vault.command('set')
  .argument('<site>', 'site domain, e.g. github.com')
  .argument('<field>', 'password, username, totp (2FA seed), or any name')
  .option('--generate', 'generate a strong password instead of typing one')
  .action(async (site: string, field: string, o: { generate?: boolean }) => {
    const { vaultSet, generatePassword } = await import('../server/vault.js');
    ensureHome();
    const value = o.generate ? generatePassword() : await readHidden(`${field} for ${site} (hidden): `);
    if (!value) return out({ error: 'empty value' });
    vaultSet(site, field, value);
    out({ ok: true, stored: `${site}/${field}`, placeholder: `{{vault:${site.toLowerCase()}/${field.toLowerCase()}}}` });
  });
vault.command('list')
  .argument('[site]')
  .action(async (site?: string) => {
    const { vaultList } = await import('../server/vault.js');
    out({ entries: vaultList(site) });
  });
vault.command('rm')
  .argument('<site>')
  .argument('[field]')
  .action(async (site: string, field?: string) => {
    const { vaultRemove } = await import('../server/vault.js');
    out({ removed: vaultRemove(site, field) });
  });

// ----- [checkout] wallet cards and payment policy (server/wallet.ts); never through argv, never through the server -----

/** Several hidden answers: prompts one by one on a TTY; when piped, one value per stdin line (stdin is read once). */
async function readHiddenFields(prompts: string[]): Promise<string[]> {
  if (process.stdin.isTTY) {
    const vals: string[] = [];
    for (const p of prompts) vals.push(await readHidden(p));
    return vals;
  }
  let s = '';
  for await (const c of process.stdin) s += c;
  const lines = s.split(/\r?\n/);
  return prompts.map((_, i) => lines[i] ?? '');
}

/** [checkout] Changing cards or payment settings is the user's job, typed in their own terminal (not Claude Code). */
function requireHuman(what: string) {
  if (process.stdin.isTTY && process.stdout.isTTY) return true; // no env override: an agent could set it
  out({ ok: false, error: `${what} must be run by the user in their own terminal, not by an AI agent or script.` });
  process.exitCode = 1;
  return false;
}

const card = program.command('card').description('payment cards Autopilot can type after you approve a purchase (AUTOPILOT_HOME/wallet.enc; the AI never sees them)');
card.command('add')
  .option('--label <label>', 'card label', 'default')
  .option('--store-cvc', 'also store the CVC (otherwise you type it at each payment)')
  .action(async (o: { label: string; storeCvc?: boolean }) => {
    if (!requireHuman('Adding a card')) return; // [checkout]
    const { makeCard, cardAdd } = await import('../server/wallet.js');
    ensureHome();
    const prompts = ['Card number (hidden): ', 'Expiry MM/YY (hidden): ', 'Name on card (hidden): ', 'Postal code (hidden): '];
    if (o.storeCvc) prompts.push('CVC (hidden): ');
    const [number, exp, name, zip, cvc] = await readHiddenFields(prompts);
    const c = makeCard({ label: o.label, number, exp, name, zip, ...(o.storeCvc ? { cvc } : {}) });
    // P2 K1: once a PIN is set the card is locked with it, so it is asked here (hidden)
    const { hasPin } = await import('../server/approval-pin.js');
    const { walletVersion } = await import('../server/wallet.js');
    const pin = hasPin() || walletVersion() === 2 ? await readHidden('Approval PIN (hidden): ') : undefined;
    const r = await cardAdd(c, pin);
    out({ ok: true, ...r, placeholder: `{{card:${c.label}/number}}` });
  });
card.command('list')
  .action(async () => {
    const { cardList } = await import('../server/wallet.js');
    out({ cards: await cardList() });
  });
card.command('rm')
  .argument('<label>')
  .action(async (label: string) => {
    if (!requireHuman('Removing a card')) return; // [checkout]
    const { cardRemove } = await import('../server/wallet.js');
    out({ removed: await cardRemove(label) });
  });

const pay = program.command('pay').description('payment mode, limits and the autopay allow-list (AUTOPILOT_HOME/config.json)');
pay.command('mode')
  .argument('<mode>', 'handoff | card | autopay')
  .action(async (mode: string) => {
    if (!requireHuman('Changing the payment mode')) return; // [checkout]
    if (!['handoff', 'card', 'autopay'].includes(mode)) throw new CommanderError(2, 'autopilot.mode', 'mode must be handoff, card or autopay');
    const { savePolicy } = await import('../server/wallet.js');
    ensureHome();
    out({ ok: true, payment: savePolicy({ mode: mode as 'handoff' | 'card' | 'autopay' }) });
  });
pay.command('limits')
  .option('--per <n>', 'max per purchase', num)
  .option('--daily <n>', 'max per day', num)
  .option('--currency <code>', 'currency of the limits, e.g. NOK')
  .action(async (o: { per?: number; daily?: number; currency?: string }) => {
    if (!requireHuman('Changing payment limits')) return; // [checkout]
    const { savePolicy } = await import('../server/wallet.js');
    if (o.currency !== undefined && !/^[A-Za-z]{3}$/.test(o.currency)) throw new CommanderError(2, 'autopilot.currency', 'currency must be a 3-letter code');
    ensureHome();
    out({ ok: true, payment: savePolicy({
      ...(o.per !== undefined ? { perPurchaseMax: o.per } : {}),
      ...(o.daily !== undefined ? { dailyMax: o.daily } : {}),
      ...(o.currency !== undefined ? { currency: o.currency.toUpperCase() } : {}),
    }) });
  });
// cmd.exe passes '*' with its quotes; '*' = the shop each task was started for (never other domains)
const siteArg = (site: string) => site.trim().replace(/^(['"])(.*)$/, '$2').trim();
pay.command('allow')
  .argument('<site>', "a domain, or '*' for the shop each task was started for")
  .action(async (site: string) => {
    if (!requireHuman('Changing the autopay allow-list')) return; // [checkout]
    const { loadPolicy, savePolicy, normalizeSite } = await import('../server/wallet.js');
    const s = normalizeSite(siteArg(site));
    if (s !== '*' && !s.includes('.')) throw new CommanderError(2, 'autopilot.site', 'site must be a domain, e.g. elkjop.no');
    ensureHome();
    const cur = loadPolicy().allowSites;
    out({ ok: true, payment: savePolicy({ allowSites: cur.includes(s) ? cur : [...cur, s] }) });
  });
pay.command('disallow')
  .argument('<site>')
  .action(async (site: string) => {
    if (!requireHuman('Changing the autopay allow-list')) return; // [checkout]
    const { loadPolicy, savePolicy, normalizeSite } = await import('../server/wallet.js');
    const s = normalizeSite(siteArg(site));
    ensureHome();
    out({ ok: true, payment: savePolicy({ allowSites: loadPolicy().allowSites.filter((x) => x !== s) }) });
  });
pay.command('strict-new-sites')
  .argument('<on|off>', 'on: the first purchase on each site shows the purchase card (default off)')
  .action(async (v: string) => {
    if (!requireHuman('Changing the payment settings')) return; // [checkout]
    if (!['on', 'off'].includes(v)) throw new CommanderError(2, 'autopilot.strict', 'use on or off');
    const { savePolicy } = await import('../server/wallet.js');
    ensureHome();
    out({ ok: true, payment: savePolicy({ strictNewSites: v === 'on' }) });
  });
// P2 M5: card values go into a child frame only on the shop's own site, an exact known processor card-field host
// (server/card-frames.ts) or a host the user adds here, in their own terminal
pay.command('card-frame')
  .description('payment-provider frames saved cards may be typed into (besides the built-in list)')
  .argument('<add|rm|list>')
  .argument('[host]', 'the exact host of the card form frame, e.g. pay.provider.example')
  .action(async (action: string, host?: string) => {
    const { loadPolicy, savePolicy } = await import('../server/wallet.js');
    const { CARD_FRAME_HOSTS, normalizeCardFrameHost } = await import('../server/card-frames.js');
    if (action === 'list') { out({ builtIn: CARD_FRAME_HOSTS, added: loadPolicy().cardFrameHosts ?? [], local: 'http://pay.localhost (DemoPay)' }); return; }
    if (action !== 'add' && action !== 'rm') throw new CommanderError(2, 'autopilot.cardframe', 'use add, rm or list');
    if (!requireHuman('Changing where saved cards may be typed')) return;
    const h = normalizeCardFrameHost(host ?? '');
    if (!h) throw new CommanderError(2, 'autopilot.cardframe', 'give the exact host of the card form frame, e.g. pay.provider.example (no wildcards)');
    ensureHome();
    const cur = loadPolicy().cardFrameHosts ?? [];
    out({ ok: true, payment: savePolicy({ cardFrameHosts: action === 'add' ? (cur.includes(h) ? cur : [...cur, h]) : cur.filter((x) => x !== h) }) });
  });
pay.command('status')
  .action(async () => {
    const { effectivePolicy, spentToday, cardList, pendingSpend } = await import('../server/wallet.js');
    const p = effectivePolicy();
    let cards: unknown;
    try { cards = await cardList(); } catch (e) { cards = { error: (e as Error).message }; }
    const pending = pendingSpend(); // P2 G1 (B2): pay clicks never confirmed by the task; they count toward the limits
    out({ payment: p, spentToday: spentToday(p.currency), currency: p.currency ?? null, cards,
      ...(pending.length ? { pending: pending.map((e) => ({ id: e.id, merchant: e.merchant, total: e.total, currency: e.currency, taskId: e.taskId, time: e.time })),
        pendingNote: 'Pay was pressed but the task never confirmed the order. These count toward your limits. Check your bank/shop; if nothing was charged: autopilot pay clear <id>' } : {}),
      autopay: p.mode === 'autopay' && p.allowSites.length > 0
        ? `on for ${p.allowSites.includes('*') ? "the shop each task is for ('*')" : 'allow-listed sites'}, within limits; the first order ever${p.strictNewSites ? ' and the first order on each site' : ''} still shows the purchase card`
        : 'off' });
  });

// P2 G1 (B2): payments whose pay click happened but whose order the task never confirmed
pay.command('pending')
  .description('pay clicks the task never confirmed (they count toward the limits until you clear them)')
  .action(async () => {
    const { pendingSpend } = await import('../server/wallet.js');
    out({ pending: pendingSpend().map((e) => ({ id: e.id, merchant: e.merchant, total: e.total, currency: e.currency, taskId: e.taskId, time: e.time })) });
  });
pay.command('clear')
  .description('clear a pending payment that did not go through (check your bank or the shop first)')
  .argument('<id>', 'the id from autopilot pay pending')
  .action(async (id: string) => {
    if (!requireHuman('Clearing a pending payment')) return;
    const { voidSpend } = await import('../server/wallet.js');
    const ok = voidSpend(id);
    out(ok ? { ok: true, cleared: id } : { ok: false, error: `no pending payment ${id} (autopilot pay pending lists them)` });
    if (!ok) process.exitCode = 1;
  });

registerSetup(program); // [checkout] autopilot setup / doctor (cli/setup.ts)
(await import('./commands/eval.js')).registerEval(program); (await import('./commands/sites.js')).registerSites(program); // B4: eval, sites
(await import('./commands/index.js')).register(program); // P2 (B1): autopilot mcp, autopilot install
(await import('./commands/flows.js')).registerFlows(program); // P2 B2: autopilot flows / flow export
(await import('./commands/ops.js')).registerOps(program); // P2 C1: start, stop, logs, cleanup
(await import('./commands/data.js')).registerData(program); // C2 (M4): autopilot data stats|export|report|purge, tune rules
(await import('./commands/suite.js')).registerSuite(program); // C3: autopilot suite init/run/list/schedule
(await import('./commands/verify.js')).registerVerify(program); // P2 E1: autopilot verify (test what I just changed)
(await import('./commands/bench.js')).registerBench(program); // P2 F3: autopilot bench bugbash
(await import('./commands/oracles.js')).registerOracles(program); // P2 I2: autopilot oracles compile|checks|findings|repro|sweep
(await import('./commands/read.js')).registerRead(program); // P2 S2: autopilot read <site> "<what>" (request-tier reads)

try {
  await program.parseAsync(process.argv);
} catch (err) {
  if (err instanceof CommanderError) {
    if (err.code === 'commander.helpDisplayed' || err.code === 'commander.version' || err.code === 'commander.help') {
      process.exit(0);
    }
    out({ error: err.message.replace(/^error:\s*/i, '') });
    process.exit(2);
  }
  out({ error: (err as Error)?.message ?? String(err) });
}
