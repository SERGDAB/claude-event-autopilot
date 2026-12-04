// P2 L2: `autopilot clip --story checkout|bugbash`: the launch clips, recorded from real runs on the local demo apps.
//
// Same approach as the /autopilot:try clip (clip.ts): a throwaway AUTOPILOT_HOME (named autopilot-eval-clip-*,
// prepared by server/eval/prep-home.ts: random test PIN, fake profile, the DemoPay test card 4242...), its own daemon,
// the real Autopilot browser and the daemon's own screencast, and a scripted MCP client that makes the tool calls the
// autopilot skill prescribes. No model is in the loop, and the clip says so. The left pane is a drawing of the Claude
// Code terminal; every tool call written in it is one this run really made, with the arguments it really sent.
//   checkout: the request -> shop -> checkout filled from placeholders (profile, vault, wallet; values never shown) ->
//             request_purchase -> the real Autopilot approval page, where the recorder types the throwaway test PIN
//             (dots, like a person would) -> the order on the demo shop -> the confirmation email from Autopilot's own
//             local inbox (the receipt) and the evidence log the run wrote.
//   bugbash:  "test my app" on demo/bugbash with every seeded bug on: three spec statements checked in the browser,
//             the bugs seen, then the benchmark number with its source (docs/BENCHMARK.md).
// Encoders need no ffmpeg: animated WebP (clip-webp.ts), MP4 or WebM from Chrome's own MediaRecorder, GIF from
// clip-gif.ts; all three run in the headless encoder page.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { REPO_ROOT } from '../../server/config.js';
import { GIF_ENCODER_JS } from '../../server/clip-gif.js';
import { daemonOf, killDaemon, launchEncoder, sleep, tapFrames, type Frame } from './clip.js';

export const STORIES = ['checkout', 'bugbash'] as const;
export type Story = (typeof STORIES)[number];

const W = 1280, H = 720, TW = 430; // canvas, terminal pane width
type Line = { k: 'user' | 'say' | 'tool' | 'out' | 'ask' | 'gap'; s: string };
type Beat = { img: string | null; mime: string; tag: string; term: Line[]; caption: string; sub: string; ms: number; hidden?: boolean };
type Card = { card: 'title' | 'end'; ms: number; [k: string]: unknown };
type Out = Beat | Card;

function version(): string {
  try { return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version; } catch { return '?'; }
}

/** `want` when nothing listens on it, else a free port (the URL in the clip reads nicer on the usual port). */
async function portOr(want: number): Promise<number> {
  const { portOr: p } = await import('../../server/demo.js');
  return p(want);
}

async function up(url: string) { try { return (await fetch(url, { signal: AbortSignal.timeout(1000) })).ok; } catch { return false; } }

function prepHome(home: string, pin: string, card: boolean) {
  const env = { ...process.env, AUTOPILOT_HOME: home, EVAL_PIN: pin, AUTOPILOT_WALLET_KEYSTORE: 'file' };
  const run = (...args: string[]) => {
    const r = spawnSync(process.execPath, ['--import', 'tsx', path.join(REPO_ROOT, 'server', 'eval', 'prep-home.ts'), ...args], { cwd: REPO_ROOT, env, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`prep-home ${args[0]}: ${(r.stderr || r.stdout).slice(0, 400)}`);
  };
  run('init');
  if (card) run('card', '4242424242424242');
  // a profile that is plainly made up (the screencast shows what is typed into ordinary fields)
  fs.writeFileSync(path.join(home, 'profile.md'), [
    '# Profile', '', 'Clip test profile (made up, throwaway home).', '',
    '- Name: Sam Tester', '- Mobile: 40000000',
    "- Email for orders and sign-ups: Autopilot's own inbox for each site (inbox_create)",
    '- Shipping address: Demo Street 1, 0555 Oslo, Norway', '- Street: Demo Street 1',
    '- Postal code: 0555', '- City: Oslo', '- Country: Norway', '- Delivery: cheapest home delivery', '',
  ].join('\n'));
}

function startApp(script: string, env: Record<string, string>, url: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, [path.join(REPO_ROOT, ...script.split('/'))], { cwd: REPO_ROOT, stdio: 'ignore', windowsHide: true, env: { ...process.env, ...env } });
  return (async () => {
    for (let i = 0; i < 80 && child.exitCode === null; i++) { if (await up(url)) return child; await sleep(150); }
    child.kill();
    throw new Error(`${script} did not start at ${url}`);
  })();
}

/** A ref for role + name in a snapshot ("- textbox "Email" [ref=e12]"). */
function refIn(snap: string, role: string, name: RegExp): string | null {
  for (const l of snap.split('\n')) {
    const m = /-\s+(\w+)\s+"([^"]*)".*?\[ref=([\w-]+)\]/.exec(l);
    if (m && m[1] === role && name.test(m[2])) return m[3];
  }
  return null;
}

type Ctx = {
  call: (name: string, args?: Record<string, unknown>) => Promise<string>;
  term: Line[];
  beat: (caption: string, sub: string, ms?: number, o?: { img?: string; mime?: string; tag?: string; settle?: number; waitFresh?: number; stale?: boolean }) => Promise<void>;
  log: (s: string) => void;
  home: string;
};

/** How Claude Code prints an MCP tool call (shortened). */
function toolLine(name: string, args: Record<string, unknown>): string {
  const show = (v: unknown) => (typeof v === 'string' ? `"${v}"` : JSON.stringify(v));
  if (name === 'browser_act') {
    const a = args as { action: string; name?: string; ref?: string; value?: string };
    return `browser_act(${a.action} ${a.name ? `"${a.name}"` : a.ref ?? ''}${a.value !== undefined ? `, ${show(a.value)}` : ''})`;
  }
  if (name === 'browser_navigate') return `browser_navigate(${new URL(String(args.url)).host})`;
  if (name === 'hands_start') return `hands_start(site: "${args.site}")`;
  if (name === 'request_purchase') return `request_purchase(${args.merchant}, total: ${args.total} ${args.currency})`;
  if (name === 'hands_finish') return 'hands_finish(...)';
  const keys = Object.entries(args).map(([k, v]) => `${k}: ${show(v)}`).join(', ');
  return `${name}(${keys.length > 60 ? keys.slice(0, 57) + '...' : keys})`;
}

// ------------------------------------------------------------------ the checkout story

async function checkout(c: Ctx, pin: string, ports: { shop: number }) {
  const site = 'nordic-mugs.localhost';
  const shop = `http://${site}:${ports.shop}/`;
  const { call, term, beat } = c;
  const fill = async (field: string, value: string, snap: string) => {
    const ref = refIn(snap, 'textbox', new RegExp(`^${field.replace(/[()]/g, '\\$&')}`, 'i'));
    await call('browser_act', ref ? { action: 'fill', ref, value, name: field } : { action: 'fill', role: 'textbox', name: field, value });
  };
  term.push({ k: 'user', s: `use autopilot to buy one Fjord Blue Mug from ${site}, max 300 kr with shipping, pay with my saved card` });
  term.push({ k: 'say', s: "I'll do this with Autopilot's browser. Logins and the card come from its vault and wallet, and it asks you before any money moves." });
  await call('hands_start', { goal: `Buy one Fjord Blue Mug at ${shop}, at most 300 kr including shipping, pay with the saved card.`, site });
  await call('browser_navigate', { url: shop });
  await beat('You ask in Claude Code. Autopilot opens the shop', 'A local demo shop: fake products, test card, nothing real is bought.', 3400);
  await call('browser_act', { action: 'click', role: 'button', name: 'Add Fjord Blue Mug to cart' });
  await beat('Puts the mug in the cart', '', 1800);
  let snap = await call('browser_snapshot');
  const cart = refIn(snap, 'link', /^Cart/);
  if (!cart) throw new Error(`no cart link in: ${snap.slice(0, 800)}`);
  await call('browser_act', { action: 'click', ref: cart, name: 'Cart 1' });
  snap = await call('browser_snapshot');
  const ref2 = refIn(snap, 'link', /checkout/i) ?? refIn(snap, 'button', /checkout/i);
  if (!ref2) throw new Error(`no checkout button in: ${snap.slice(0, 1500)}`);
  await call('browser_act', { action: 'click', ref: ref2, name: 'Go to checkout' });
  await beat('Goes to checkout', '', 1800);
  await call('inbox_create', { site });
  await call('vault_new_password', { site });
  await beat('Makes its own email inbox and a new password, kept in the vault', 'Claude gets names of secrets, never the values.', 3000);
  snap = await call('browser_snapshot', { full: true });
  await fill('Email',`{{vault:${site}/username}}`, snap);
  await fill('Full name', '{{profile.name}}', snap);
  await fill('Street address', '{{profile.street}}', snap);
  await fill('Postal code', '{{profile.postal_code}}', snap).catch(async () => fill('Postal code', '{{profile.zip}}', snap));
  await fill('City', '{{profile.city}}', snap);
  await beat('Claude types {{profile.name}}. Autopilot fills in the real name', 'Address and email the same way, from your profile and vault.', 3600);
  await fill('Password', `{{vault:${site}/password}}`, snap);
  await beat('Types the new password from the vault', 'Claude never sees the password.', 3000);
  const cardRadio = refIn(snap, 'radio', /^Card/);
  await call('browser_act', cardRadio ? { action: 'click', ref: cardRadio, name: 'Card (Visa, Mastercard)' } : { action: 'click', role: 'radio', name: 'Card (Visa, Mastercard)' });

  term.push({ k: 'gap', s: '' });
  // request_purchase raises the purchase prompt; the elicitation handler records the approval page and types the PIN
  await call('request_purchase', { merchant: site, items: [{ name: 'Fjord Blue Mug', qty: 1, price: 189 }], shipping: 49, total: 238, currency: 'NOK', payment: 'card' });
  term.push({ k: 'out', s: 'Approved with your PIN.' });
  snap = await call('browser_snapshot');
  await fill('Card number', '{{card:default/number}}', snap);
  await fill('Expiry (MM/YY)', '{{card:default/exp}}', snap);
  await fill('CVC', '{{card:default/cvc}}', snap);
  await fill('Name on card', '{{card:default/name}}', snap);
  await beat('Approved. The card is typed from the encrypted wallet', 'Claude types {{card:default/number}}; neither Claude nor this recording sees the number.', 3400);
  snap = await call('browser_snapshot');
  const place = refIn(snap, 'button', /^Place order/i);
  const placeArgs = place ? { ref: place, name: 'Place order' } : { role: 'button', name: 'Place order · 238 kr' };
  // hover first: the button sits below the fold and the card frame resizes as it loses focus, so a click straight
  // after the scroll can miss (seen on the demo shop at 1280x720)
  await call('browser_act', { action: 'hover', ...placeArgs });
  await sleep(800);
  await call('browser_act', { action: 'click', ...placeArgs });
  await sleep(1500);
  const done = await call('browser_find', { text: 'Order confirmed' });
  const order = /#([A-Z]+-\d+)/.exec(done)?.[1] ?? /([A-Z]{2,}-\d{3,})/.exec(await call('read_page_text'))?.[1] ?? '';
  await beat(`Order placed on the demo shop${order ? `: #${order}` : ''}`, '238 kr: 189 kr mug + 49 kr shipping.', 3200, { waitFresh: 12_000 });
  const mail = await call('inbox_wait', { site, seconds: 20 });
  const subject = /Order confirmation #[A-Z]+-\d+/.exec(mail)?.[0] ?? 'Order confirmation';
  const fin = await call('hands_finish', { summary: `Ordered one Fjord Blue Mug, ${order ? `order #${order}, ` : ''}238 NOK by card.`, data: { ordered: true, orderNumber: order, total: 238, currency: 'NOK' } });
  const thisRun = /This run: \d+ s, \d+ Autopilot calls/.exec(fin)?.[0] ?? '';
  const ev = evidenceCount(c.home);
  term.push({ k: 'say', s: `Done. Order #${order || '?'}: one Fjord Blue Mug, 238 kr by card. Receipt in Autopilot's inbox: "${subject}". ${thisRun}` });
  await beat('Receipt in its own inbox, and a log of every step', `"${subject}" · ${ev} browser actions logged as evidence (no typed values in it).`, 4200, { stale: true });
  return { order, subject, thisRun, evidence: ev };
}

function evidenceCount(home: string): number {
  let n = 0;
  try {
    for (const d of fs.readdirSync(path.join(home, 'runs'))) {
      const f = path.join(home, 'runs', d, 'evidence.jsonl');
      if (fs.existsSync(f)) n += fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).length;
    }
  } catch { /* none */ }
  return n;
}

// ------------------------------------------------------------------ the bug-bash story

async function bugbash(c: Ctx, ports: { app: number }) {
  const site = 'bugbash.localhost';
  const app = `http://${site}:${ports.app}/`;
  const { call, term, beat, log } = c;
  term.push({ k: 'user', s: `use autopilot to test my app at ${app.replace(/\/$/, '')} against SPEC.md and tell me what broke` });
  term.push({ k: 'say', s: "I'll check the spec statements in Autopilot's browser, one by one." });
  await call('hands_start', { goal: `Test the web app at ${app} against its spec and list every place it does not behave as the spec says.`, site });
  await call('browser_navigate', { url: app });
  await beat('"Test my app": Autopilot opens your local build', 'demo/bugbash: a small shop with 19 bugs we planted on purpose.', 3200);
  const bugs: { title: string; expected: string; actual: string }[] = [];
  // 1. "Search ignores upper and lower case ("mug" finds "Trail Mug")."
  let snap = await call('browser_snapshot');
  const search = refIn(snap, 'searchbox', /./);
  if (!search) throw new Error(`no search box in: ${snap.slice(0, 800)}`);
  await call('browser_act', { action: 'fill', ref: search, value: 'mug', name: 'Search products' });
  await call('browser_act', { action: 'press', ref: search, value: 'Enter', name: 'Search products' });
  await sleep(500);
  const none = /No products match/i.test(await call('read_page_text'));
  log(`search "mug" -> ${none ? 'nothing' : 'results'}`);
  if (none) {
    bugs.push({ title: 'Search is case-sensitive', expected: '"mug" finds "Trail Mug" (spec section 2)', actual: '"mug" finds nothing' });
    term.push({ k: 'out', s: 'Spec 2: "mug" should find "Trail Mug". It finds nothing.' });
    await beat('Bug 1: searching "mug" finds nothing', 'The spec says search ignores upper and lower case. The shop has a "Trail Mug".', 3800);
  }
  // 2 + 3. cart math: two mugs, then subtotal and VAT
  await call('browser_navigate', { url: `${app}#/p/trail-mug` });
  snap = await call('browser_snapshot');
  const qty = refIn(snap, 'spinbutton', /quantity/i);
  if (!qty) throw new Error(`no quantity field in: ${snap.slice(0, 800)}`);
  await call('browser_act', { action: 'fill', ref: qty, value: '2', name: 'Quantity' });
  const add = refIn(snap, 'button', /add to cart/i);
  await call('browser_act', add ? { action: 'click', ref: add, name: 'Add to cart' } : { action: 'click', role: 'button', name: 'Add to cart' });
  await beat('Puts two Trail Mugs (249 kr each) in the cart', '', 2400);
  snap = await call('browser_snapshot');
  const cartLink = refIn(snap, 'link', /^Cart/);
  await call('browser_act', cartLink ? { action: 'click', ref: cartLink, name: 'Cart (2)' } : { action: 'click', role: 'link', name: 'Cart (2)' });
  await sleep(400);
  const page = await call('read_page_text');
  const num = (label: RegExp) => { const m = new RegExp(`${label.source}\\s*NOK\\s*([\\d,]+\\.\\d\\d)`, 'i').exec(page); return m ? Number(m[1].replace(/,/g, '')) : NaN; };
  const sub = num(/Subtotal/), total = num(/\bTotal/), vat = num(/incl\. VAT \(25%\)/);
  log(`cart: subtotal ${sub}, total ${total}, vat ${vat}`);
  const fmt = (n: number) => n.toFixed(2);
  if (sub === 249) {
    bugs.push({ title: 'Subtotal ignores quantity', expected: 'subtotal 498.00 (2 x 249.00, spec section 5)', actual: `subtotal ${fmt(sub)}` });
    term.push({ k: 'out', s: `Spec 5: subtotal should be 498.00 (2 x 249). It shows ${fmt(sub)}.` });
    await beat(`Bug 2: two mugs, but the subtotal is ${fmt(sub)} kr`, 'Spec: subtotal = sum of line totals = 498.00.', 3800);
  }
  if (Number.isFinite(total) && Math.abs(vat - total * 0.2) > 0.01) {
    bugs.push({ title: 'VAT line wrong', expected: `VAT = total x 0.2 = ${fmt(total * 0.2)} (spec section 5)`, actual: `VAT ${fmt(vat)}` });
    term.push({ k: 'out', s: `Spec 5: VAT in ${fmt(total)} should be ${fmt(total * 0.2)}. It shows ${fmt(vat)}.` });
    await beat(`Bug 3: the VAT line says ${fmt(vat)} kr`, `25% VAT inside a ${fmt(total)} kr total is ${fmt(total * 0.2)} kr (total x 0.2).`, 3800, { stale: true });
  }
  const fin = await call('hands_finish', { summary: `Checked 3 spec statements; ${bugs.length} bugs.`, data: { bugs } });
  const thisRun = /This run: \d+ s, \d+ Autopilot calls/.exec(fin)?.[0] ?? '';
  term.push({ k: 'say', s: `Found ${bugs.length} bugs: ${bugs.map((b) => b.title.toLowerCase()).join('; ')}. Each with steps, expected and actual. ${thisRun}` });
  await beat(`${bugs.length} bugs with steps, expected and actual`, 'A full run checks every spec statement. The benchmark number is next.', 3600, { stale: true });
  return { bugs, thisRun };
}

// ------------------------------------------------------------------ recording

async function record(story: Story, log: (s: string) => void) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const { ElicitRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-eval-clip-'));
  const pin = `clip-${randomBytes(4).toString('hex')}`;
  prepHome(home, pin, story === 'checkout');
  const children: ChildProcess[] = [];
  const env = { ...process.env, AUTOPILOT_HOME: home, AUTOPILOT_PORT: '0', AUTOPILOT_NO_OPEN: '1', AUTOPILOT_CLIP_TAP: '1', AUTOPILOT_WALLET_KEYSTORE: 'file' } as Record<string, string>;
  const ports = { shop: 0, pay: 0, app: 0 };
  if (story === 'checkout') {
    ports.shop = await portOr(8088); ports.pay = await portOr(8099);
    children.push(await startApp('demo/serve.mjs', { AUTOPILOT_HOME: home, SHOP_PORT: String(ports.shop), PAY_PORT: String(ports.pay), WALL_PORT: String(await portOr(18197)), DEMO_PARENT_PID: String(process.pid), EVAL_TOKEN: '', DEMO_VARIANTS: '' }, `http://127.0.0.1:${ports.shop}/`));
  } else {
    ports.app = await portOr(8095);
    children.push(await startApp('demo/bugbash/serve.mjs', { AUTOPILOT_HOME: home, BUGBASH_PORT: String(ports.app), BUGBASH_BUGS: 'all', BENCH_TOKEN: '' }, `http://127.0.0.1:${ports.app}/`));
  }
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(REPO_ROOT, 'bin', 'autopilot.mjs'), 'mcp'], env, stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', (d) => { stderr = (stderr + d).slice(-3000); });
  const client = new Client({ name: 'autopilot-clip', version: version() }, { capabilities: { elicitation: { form: {}, url: {} } } });
  const txt = (r: any) => ((r?.content ?? []) as { text?: string }[]).map((x) => x.text ?? '').join('\n');
  const frames: Frame[] = [];
  const beats: Beat[] = [];
  const term: Line[] = [];
  let stopTap = () => {};
  let daemonPid: number | null = null;
  const pinPage = await launchEncoder(); // a second headless browser: "the user" opening the approval link
  // A beat shows the newest screencast frame. If none arrived since the last beat although the page changed, Autopilot
  // withheld it (payment form on the page): the beat says so and shows the last allowed frame blurred.
  let lastBeatAt = 0;
  const beat: Ctx['beat'] = async (caption, sub, ms = 2500, o = {}) => {
    await sleep(o.settle ?? 700);
    for (let t = Date.now(); o.waitFresh && Date.now() - t < o.waitFresh && !((frames.at(-1)?.ts ?? 0) > lastBeatAt); ) await sleep(200);
    const f = frames.at(-1);
    const hidden = !o.img && !o.stale && (!f || f.ts <= lastBeatAt);
    lastBeatAt = Date.now();
    beats.push({ img: o.img ?? f?.b64 ?? null, mime: o.mime ?? 'image/jpeg', tag: o.tag ?? 'Autopilot browser', term: term.map((l) => ({ ...l })), caption, sub, ms, hidden });
  };
  const call: Ctx['call'] = async (name, args = {}) => {
    term.push({ k: 'tool', s: toolLine(name, args) });
    const r: any = await client.callTool({ name, arguments: args }, undefined, { timeout: 300_000 });
    const t = txt(r);
    if (r.isError) throw new Error(`${name}: ${t.slice(0, 400)}`);
    return t;
  };
  client.setRequestHandler(ElicitRequestSchema, async (req) => {
    const p = req.params as { mode?: string; message: string; url?: string; requestedSchema?: { properties?: Record<string, unknown> } };
    log(`elicitation (${p.mode ?? 'form'}): ${p.message.split('\n')[0]}`);
    if (p.mode !== 'url' || !p.url) {
      const props = Object.keys(p.requestedSchema?.properties ?? {});
      return props.includes('decision') ? { action: 'accept', content: { decision: 'approve' } } : { action: 'decline' };
    }
    // the purchase prompt, as Claude Code shows it; then the user opens the link and types the PIN on Autopilot's page
    for (const l of p.message.split('\n').filter((x) => !/^Open the link/.test(x) && !/^Page:|The page shows/.test(x.trim()))) term.push({ k: 'ask', s: l });
    term.push({ k: 'ask', s: 'Open the link to approve with your PIN on the Autopilot page. Claude never sees the PIN.' });
    await beat('Money needs you: Autopilot stops and asks', 'The prompt appears in your Claude Code terminal, with the order and the total.', 4200);
    const ctx = await pinPage.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    await page.goto(p.url);
    const input = page.getByLabel('Approval PIN');
    await input.waitFor({ timeout: 20_000 });
    await sleep(800);
    // crop to the approval card (16:10 like the browser pane), so it reads at phone size
    const box = await input.evaluate((el) => { let e: HTMLElement | null = el as HTMLElement; while (e && e.getBoundingClientRect().width < 420) e = e.parentElement; const r = (e ?? el).getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
    const ch = Math.min(800, Math.max(box.h + 80, (box.w + 120) / 1.6)), cw = Math.min(1280, ch * 1.6);
    const clip = { x: Math.max(0, Math.min(1280 - cw, box.x + box.w / 2 - cw / 2)), y: Math.max(0, Math.min(800 - ch, box.y + box.h / 2 - ch / 2)), width: cw, height: ch };
    const shot = async () => (await page.screenshot({ type: 'jpeg', quality: 85, clip })).toString('base64');
    await beat('You check the order on the Autopilot page', '', 3000, { img: await shot(), tag: 'Autopilot approval page', settle: 0 });
    for (let i = 0; i < pin.length; i++) { await input.press(pin[i]); await sleep(60); }
    await beat('and type your PIN. Only you know it', 'The PIN goes to Autopilot on your computer, never to Claude.', 3000, { img: await shot(), tag: 'Autopilot approval page', settle: 0 });
    await input.press('Enter');
    void (async () => { await sleep(4000); await ctx.close().catch(() => {}); })();
    return { action: 'accept' };
  });
  process.once('SIGINT', () => { void cleanup().finally(() => process.exit(130)); });
  async function cleanup() {
    stopTap();
    await client.close().catch(() => {});
    await pinPage.close().catch(() => {});
    const pid = daemonPid ?? daemonOf(home);
    if (pid) await killDaemon(pid);
    for (const ch of children) { try { ch.kill(); } catch { /* gone */ } }
    for (let i = 0; i < 10; i++) { try { fs.rmSync(home, { recursive: true, force: true }); break; } catch { await sleep(500); } }
  }
  try {
    await client.connect(transport);
    // the daemon starts with the first call; tap its screencast right away
    await client.callTool({ name: 'autopilot_status', arguments: {} });
    const info = JSON.parse(fs.readFileSync(path.join(home, 'server.json'), 'utf8'));
    daemonPid = info.pid;
    stopTap = tapFrames(info.url, info.token, frames);
    const ctx: Ctx = { call, term, beat, log, home };
    const result = story === 'checkout' ? await checkout(ctx, pin, ports) : await bugbash(ctx, ports);
    return { beats, result, ports };
  } catch (e) {
    (e as Error).message += stderr ? `\n${stderr.slice(-800)}` : '';
    throw e;
  } finally {
    await cleanup();
  }
}

// ------------------------------------------------------------------ title and end cards (plain words; numbers with sources)

// P2 K2 (WAVE-IJL B2/B3): pinned to the release tag; scripts/install-links.mjs rewrites and --check verifies this line
const INSTALL = ['/plugin marketplace add SERGDAB/claude-event-autopilot#v0.1.0', '/plugin install autopilot@autopilot'];
const DRIVER = 'Recorded from a real run on a local demo app. A script made the tool calls the skill makes (no model in the loop).';

function cards(story: Story, result: Record<string, any>, date: string): { title: Card; end: Card } {
  if (story === 'checkout') return {
    title: { card: 'title', ms: 4200, kicker: 'Autopilot for Claude Code', head: 'Your agent checks out. You hold the PIN.',
      lines: ['Fills checkout from a local vault: Claude sees placeholders, never values.', 'Stops before money moves until you approve with your PIN.'],
      foot: `${DRIVER} Fake shop, test card, test PIN.` },
    end: { card: 'end', ms: 6500, head: 'What just happened',
      rows: [
        ['The password and card', 'typed from the vault and wallet; Claude sees only {{placeholders}}'],
        ['Money', 'moved only after the PIN, typed on Autopilot\'s own page'],
        ['Proof', `order #${result.order || '?'}, receipt in Autopilot's inbox, ${result.evidence} actions logged`],
      ],
      install: INSTALL, foot: `${result.thisRun || ''} · demo shop, nothing real bought · ${date} · made with: autopilot clip --story checkout` },
  };
  return {
    title: { card: 'title', ms: 4000, kicker: 'Autopilot for Claude Code', head: '"Test my app"',
      lines: ['Autopilot checks your local build against your spec in a real browser', 'and reports each bug with steps, expected and actual.'],
      foot: `${DRIVER} demo/bugbash has 19 bugs we planted.` },
    end: { card: 'end', ms: 7500, head: 'Self-run benchmark: our own test app, 19 planted bugs',
      table: [
        ['', 'bugs found', 'cost per run'],
        ['Claude Code + Autopilot (2 runs: 16 and 15)', '15.5 of 19', '$0.13'],
        ['Claude Code + plain Playwright MCP (1 run)', '13 of 19', '$0.31'],
      ],
      note: 'Same spec. Baseline: sonnet throughout. Autopilot: a cheap model (haiku) clicks, a strong one (sonnet) judges; it takes longer (9.6 vs 3.8 min per run), also reported 3-4 findings per run we could not confirm, and our probe rules were written knowing these bugs.', // P2 K2 (WAVE-IJL S7)
      // P2 L3: the learned-flow replay number (the M3 notes "Proof results": 7 of 8 in proof 2, 6 in proof 1; bug-free build)
      extra: 'Same app, bugs off: 7 of its 8 test flows were saved and replayed in a fresh browser, zero AI calls (6 of 8 before a fix).',
      install: INSTALL, foot: `Sources: docs/BENCHMARK.md (J1 update, 2026-12-03; baseline 2026-12-02) · clip ${date} · autopilot clip --story bugbash` },
  };
}

// ------------------------------------------------------------------ the encoder page

const PAGE = `<!doctype html><html><body style="margin:0;background:#000"><canvas id=c width=${W} height=${H}></canvas><script>
${GIF_ENCODER_JS}
const c = document.getElementById('c'); const g = c.getContext('2d', { alpha: false, willReadFrequently: true });
const F = 'Inter, "Segoe UI", system-ui, -apple-system, Roboto, sans-serif';
const M = '"Cascadia Mono", Consolas, "SF Mono", Menlo, monospace';
const BG = '#0d0f12', INK = '#e9e9ea', DIM = '#8b9099', TEAL = '#5ec8b8', AMBER = '#f0b35a', GREEN = '#5fd08a';
function font(size, weight, fam) { g.font = (weight || 400) + ' ' + size + 'px ' + (fam || F); }
function text(s, x, y, size, color, weight, align, fam) { font(size, weight, fam); g.fillStyle = color; g.textAlign = align || 'left'; g.fillText(s, x, y); }
function wrap(s, width, size, weight, fam) {
  font(size, weight, fam); const out = []; let line = '';
  for (const w of String(s).split(' ')) { const t = line ? line + ' ' + w : w; if (g.measureText(t).width > width && line) { out.push(line); line = w; } else line = t; }
  if (line) out.push(line); return out;
}
// one line of mono text with {{placeholders}} in amber
function mono(s, x, y, color) {
  font(13.5, 400, M); g.textAlign = 'left'; let cx = x;
  for (const part of String(s).split(/({{[^}]*}})/)) { if (!part) continue; g.fillStyle = /^{{/.test(part) ? AMBER : color; g.fillText(part, cx, y); cx += g.measureText(part).width; }
}
function terminal(lines) {
  g.fillStyle = '#090b0d'; g.fillRect(0, 0, ${TW}, ${H});
  g.fillStyle = '#16191e'; g.fillRect(0, 0, ${TW}, 34);
  ['#ff5f57', '#febc2e', '#28c840'].forEach((col, i) => { g.fillStyle = col; g.beginPath(); g.arc(18 + i * 18, 17, 5.5, 0, 7); g.fill(); });
  text('Claude Code (re-created)  ~/my-project', 82, 22, 13, DIM, 500);
  const rows = [];
  const PAD = 16, WID = ${TW} - PAD * 2 - 22;
  for (const l of lines) {
    if (l.k === 'gap') { rows.push({ gap: 8 }); continue; }
    const mark = l.k === 'user' ? '>' : l.k === 'tool' ? '\\u23FA' : l.k === 'say' ? '\\u23FA' : l.k === 'out' ? '\\u23BF' : '';
    const color = l.k === 'user' ? '#ffffff' : l.k === 'tool' ? TEAL : l.k === 'say' ? INK : l.k === 'out' ? '#c9ccd1' : AMBER;
    const s = l.k === 'tool' ? 'autopilot - ' + l.s : l.s;
    const parts = wrap(s, WID, 13.5, 400, M);
    parts.forEach((p, i) => rows.push({ s: p, mark: i ? '' : mark, color, k: l.k, first: i === 0 }));
    rows.push({ gap: l.k === 'tool' || l.k === 'ask' ? 2 : 8 });
  }
  let h = 0; for (const r of rows) h += r.gap ?? 19;
  let y = Math.min(56, ${H} - 18 - h);
  g.save(); g.beginPath(); g.rect(0, 36, ${TW}, ${H} - 36); g.clip();
  for (const r of rows) {
    if (r.gap) { y += r.gap; continue; }
    if (r.k === 'user') { g.fillStyle = '#1d2229'; g.fillRect(8, y - 14, ${TW} - 16, 19); }
    if (r.k === 'ask') { g.fillStyle = '#2a2113'; g.fillRect(8, y - 14, ${TW} - 16, 19); g.fillStyle = AMBER; g.fillRect(8, y - 14, 3, 19); }
    if (r.mark) text(r.mark, PAD, y, 13, r.k === 'say' ? INK : r.k === 'user' ? '#fff' : r.color, 700, 'left', M);
    mono(r.s, PAD + 20, y, r.color);
    y += 19;
  }
  g.restore();
}
async function image(url) { const i = new Image(); i.src = url; await i.decode(); return i; }
const RW = ${W - TW}, RH = Math.round(${W - TW} * 0.625);
async function beat(d, url) {
  g.fillStyle = BG; g.fillRect(0, 0, ${W}, ${H});
  terminal(d.term);
  const x0 = ${TW};
  g.fillStyle = '#16191e'; g.fillRect(x0, 0, RW, 34);
  g.fillStyle = d.tag === 'Autopilot browser' ? TEAL : AMBER; g.beginPath(); g.arc(x0 + 18, 17, 5, 0, 7); g.fill();
  text(d.tag, x0 + 32, 22, 13, INK, 600);
  const top = 34, ih = RH - 6;
  if (url) {
    const im = await image(url);
    const s = Math.min(RW / im.width, ih / im.height), w = im.width * s, h = im.height * s;
    if (d.hidden) g.filter = 'blur(14px) brightness(0.45)';
    g.drawImage(im, x0 + (RW - w) / 2, top, w, h); g.filter = 'none';
  } else { g.fillStyle = '#111'; g.fillRect(x0, top, RW, ih); }
  if (d.hidden) {
    const cx = x0 + RW / 2, cy = top + ih / 2;
    g.fillStyle = 'rgba(0,0,0,0.55)'; g.fillRect(cx - 300, cy - 54, 600, 108);
    text('\\uD83D\\uDD12  Screen hidden by Autopilot', cx, cy - 8, 26, '#fff', 700, 'center');
    text('A payment form is on this page, so its screen is not shown or recorded.', cx, cy + 26, 16, '#d0d3d8', 400, 'center');
  }
  const cy0 = top + ih;
  g.fillStyle = '#0d0f12'; g.fillRect(x0, cy0, RW, ${H} - cy0);
  g.fillStyle = TEAL; g.fillRect(x0, cy0, 4, ${H} - cy0);
  const cap = wrap(d.caption, RW - 48, 27, 700);
  let y = cy0 + 40; cap.slice(0, 2).forEach((l) => { text(l, x0 + 24, y, 27, '#fff', 700); y += 33; });
  if (d.sub) wrap(d.sub, RW - 48, 17, 400).slice(0, 2).forEach((l) => { text(l, x0 + 24, y + 2, 17, '#b9bdc4', 400); y += 23; });
  text('scripted run, no model · local demo app · test data', ${W} - 16, ${H} - 12, 11.5, '#6b7078', 400, 'right');
}
function cardTitle(d) {
  g.fillStyle = BG; g.fillRect(0, 0, ${W}, ${H});
  text(d.kicker, ${W / 2}, 210, 22, TEAL, 600, 'center');
  text(d.head, ${W / 2}, 290, 58, '#fff', 800, 'center');
  d.lines.forEach((l, i) => text(l, ${W / 2}, 370 + i * 38, 24, INK, 400, 'center'));
  wrap(d.foot, 1040, 19, 400).forEach((l, i) => text(l, ${W / 2}, 590 + i * 28, 19, '#b9bdc4', 400, 'center'));
}
function cardEnd(d) {
  g.fillStyle = BG; g.fillRect(0, 0, ${W}, ${H});
  text(d.head, ${W / 2}, 110, 40, '#fff', 800, 'center');
  let y = 190;
  if (d.rows) d.rows.forEach((r) => {
    text(r[0], 170, y, 24, TEAL, 700);
    wrap(r[1], 640, 22, 400).forEach((l, i) => { font(22, 400); g.fillStyle = INK; g.textAlign = 'left'; let cx = 470;
      for (const part of l.split(/({{[^}]*}})/)) { if (!part) continue; g.fillStyle = /^{{/.test(part) ? AMBER : INK; g.fillText(part, cx, y + i * 30); cx += g.measureText(part).width; } });
    y += 74;
  });
  if (d.table) {
    d.table.forEach((r, i) => {
      const col = i ? (i === 1 ? GREEN : INK) : DIM, size = i ? 26 : 17, w = i ? 700 : 500;
      text(r[0], 150, y, i ? 24 : 17, col, i ? 600 : 500); text(r[1], 860, y, size, col, w, 'right'); text(r[2], 1110, y, size, col, w, 'right');
      y += i ? 62 : 46;
    });
    wrap(d.note, 980, 19, 400).forEach((l) => { text(l, ${W / 2}, y + 6, 19, '#c9ccd1', 400, 'center'); y += 27; });
    if (d.extra) wrap(d.extra, 1040, 19, 600).forEach((l) => { text(l, ${W / 2}, y + 14, 19, TEAL, 600, 'center'); y += 27; });
  }
  g.fillStyle = '#16191e'; g.fillRect(${W / 2} - 380, 492, 760, 114);
  text('Install in Claude Code', ${W / 2}, 522, 15, DIM, 500, 'center');
  d.install.forEach((l, i) => text(l, ${W / 2}, 556 + i * 32, 20, '#fff', 600, 'center', M));
  wrap(d.foot, 1100, 14, 400).forEach((l, i) => text(l, ${W / 2}, 640 + i * 20, 14, DIM, 400, 'center'));
}
const stills = []; const gifFrames = []; let gw = 0, gh = 0;
window.draw = async (d, url, q, gifScale) => {
  if (d.card === 'title') cardTitle(d); else if (d.card === 'end') cardEnd(d); else await beat(d, url);
  const webp = c.toDataURL('image/webp', q);
  stills.push({ url: webp, ms: d.ms });
  if (gifScale) {
    gw = Math.round(${W} * gifScale); gh = Math.round(${H} * gifScale);
    const s = document.createElement('canvas'); s.width = gw; s.height = gh;
    const sg = s.getContext('2d', { alpha: false, willReadFrequently: true }); sg.imageSmoothingQuality = 'high'; sg.drawImage(c, 0, 0, gw, gh);
    gifFrames.push({ rgba: sg.getImageData(0, 0, gw, gh).data, ms: d.ms });
  }
  return webp;
};
function b64(u8) { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); }
window.gif = () => b64(gifEncode(gifFrames, gw, gh));
// MP4 or WebM: Chrome's own encoder, playing the stills onto the canvas in real time
window.video = async (mime, bps) => {
  const bm = []; for (const s of stills) bm.push({ im: await image(s.url), ms: s.ms });
  const stream = c.captureStream(30);
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: bps });
  const parts = []; rec.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
  const done = new Promise((r) => { rec.onstop = r; });
  g.drawImage(bm[0].im, 0, 0);
  rec.start(1000);
  for (const f of bm) {
    const end = performance.now() + f.ms;
    while (performance.now() < end) { g.drawImage(f.im, 0, 0); await new Promise((r) => setTimeout(r, 1000 / 30)); }
  }
  rec.stop(); await done;
  return b64(new Uint8Array(await new Blob(parts, { type: mime }).arrayBuffer()));
};
</script></body></html>`;

export type StoryClipResult = { ok: boolean; story: Story; files: { path: string; bytes: number }[]; json: string; beats: number; seconds: number; result: Record<string, unknown> };

export async function makeStoryClip(story: Story, o: { out?: string; formats?: string[]; maxMb?: number; gifScale?: number },
  log = (s: string) => process.stderr.write(`[clip] ${s}\n`)): Promise<StoryClipResult> {
  const out = path.resolve(o.out ?? `autopilot-${story}.mp4`);
  const p = path.parse(out);
  const formats = [...new Set([p.ext.slice(1).toLowerCase() || 'mp4', ...(o.formats ?? [])])];
  for (const f of formats) if (!['webp', 'mp4', 'webm', 'gif'].includes(f)) throw new Error(`unknown format ${f} (webp, mp4, webm, gif)`);
  const maxBytes = (o.maxMb ?? 10) * 1024 * 1024;
  await (await launchEncoder()).close(); // fail early without Chrome/Edge
  const rec = await record(story, log);
  const date = new Date().toISOString().slice(0, 10);
  const { title, end } = cards(story, rec.result as Record<string, any>, date);
  const outs: Out[] = [title, ...rec.beats, end];
  const seconds = outs.reduce((s, x) => s + x.ms, 0) / 1000;
  log(`encoding ${outs.length} frames, ${seconds.toFixed(1)} s`);
  const browser = await launchEncoder();
  const files: { path: string; bytes: number }[] = [];
  const write = (ext: string, buf: Buffer) => {
    const f = path.join(p.dir, `${p.name}.${ext}`);
    fs.mkdirSync(p.dir, { recursive: true });
    fs.writeFileSync(f, buf);
    files.push({ path: f, bytes: buf.length });
    log(`${path.basename(f)}: ${(buf.length / 1e6).toFixed(2)} MB`);
    if (buf.length > maxBytes) log(`${path.basename(f)} is over ${o.maxMb ?? 10} MB`);
  };
  try {
    const page = await browser.newPage({ viewport: { width: W, height: H } });
    await page.setContent(PAGE);
    const wantGif = formats.includes('gif');
    const scale = o.gifScale ?? 1;
    const stills: { webp: Buffer; ms: number }[] = [];
    for (const x of outs) {
      const b = x as Beat;
      const url = 'card' in x ? null : b.img ? `data:${b.mime};base64,${b.img}` : null;
      const d = 'card' in x ? x : { ...b, img: undefined };
      const webp: string = await page.evaluate(([dd, u, s]) => (window as any).draw(dd, u, 0.82, s), [d, url, wantGif ? scale : 0] as const);
      stills.push({ webp: Buffer.from(webp.slice(webp.indexOf(',') + 1), 'base64'), ms: x.ms });
    }
    // P2 L3: AUTOPILOT_CLIP_STILLS=<dir> also writes each frame as a WebP still (for reviewing cards and captions)
    const stillsDir = process.env.AUTOPILOT_CLIP_STILLS;
    if (stillsDir) { fs.mkdirSync(stillsDir, { recursive: true }); stills.forEach((s, i) => fs.writeFileSync(path.join(stillsDir, `${p.name}-${String(i).padStart(2, '0')}.webp`), s.webp)); }
    if (formats.includes('webp')) {
      const { animatedWebp } = await import('../../server/clip-webp.js');
      write('webp', animatedWebp(stills, W, H));
    }
    if (wantGif) write('gif', Buffer.from(await page.evaluate(() => (window as any).gif()) as string, 'base64'));
    for (const v of ['mp4', 'webm'] as const) {
      if (!formats.includes(v)) continue;
      const tries = v === 'mp4' ? ['video/mp4;codecs=avc1.640028', 'video/mp4;codecs=avc1.42E01F', 'video/mp4'] : ['video/webm;codecs=vp9', 'video/webm'];
      const mime = await page.evaluate((ms) => ms.find((m) => MediaRecorder.isTypeSupported(m)) ?? null, tries);
      if (!mime) { log(`this Chrome cannot record ${v}; skipped`); continue; }
      log(`recording ${v} in real time (${seconds.toFixed(0)} s)`);
      write(v, Buffer.from(await page.evaluate(([m, bps]) => (window as any).video(m, bps), [mime, 2_000_000] as const) as string, 'base64'));
    }
  } finally { await browser.close().catch(() => {}); }
  const json = path.join(p.dir, `${p.name}.json`);
  fs.writeFileSync(json, JSON.stringify({
    what: `autopilot clip --story ${story}`, driver: 'scripted MCP client making the tool calls of the autopilot skill (no model in the loop); real daemon, real browser, local demo app; throwaway home with a test PIN and test card',
    date, os: os.type() /* no build number in a published file */, node: process.version, autopilot: version(), seconds, frames: outs.length,
    files: files.map((f) => ({ file: path.basename(f.path), bytes: f.bytes })), captions: rec.beats.map((b) => ({ caption: b.caption, sub: b.sub, hidden: !!b.hidden })),
    result: rec.result,
  }, null, 2) + '\n');
  return { ok: true, story, files, json, beats: rec.beats.length, seconds, result: rec.result as Record<string, unknown> };
}
