// P2 M4: frame-prefixed refs in a reused browser. Plain script: npx tsx server/m4.test.ts.
// Real headless browser + the real @playwright/mcp in-process, two MCP sessions on ONE browser context (the second
// session's top-page refs carry a frame prefix, "f4e3"), temp home, local pages only, no model calls.
// Every check marked (was: ...) failed before M4.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ap-m4-')));
process.env.AUTOPILOT_HOME = home;
process.env.AUTOPILOT_BROWSER = 'playwright';
process.env.AUTOPILOT_WALLET_KEYSTORE = 'file';

let fails = 0;
const check = (name: string, ok: boolean, extra?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && extra !== undefined ? ` -- ${JSON.stringify(extra).slice(0, 500)}` : ''}`); if (!ok) fails++; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PT = await import('./page-truth.js');
const V = await import('./vault.js');
const W = await import('./wallet.js');
const P = await import('./purchase.js');
const R = await import('./oracles-repro.js');
const { createRedactor } = await import('./redact.js');
type PermissionResult = import('@anthropic-ai/claude-agent-sdk').PermissionResult;
type Task = import('./types.js').Task;
type TaskControl = import('./types.js').TaskControl;

// ---------------------------------------------------------------- static: no ref-shape frame checks left
{
  const hands = fs.readFileSync(path.join(import.meta.dirname, 'hands.ts'), 'utf8');
  check('hands.ts no longer refuses vault values by the ref\'s shape (was: /^f\\d+/ = "embedded frame")', !/\/\^f\\d\+\/i?\.test\(ref\)/.test(hands));
  check('typedParts: a placeholder outside a type/fill call is refused', typeof PT.typedParts('mcp__playwright__browser_evaluate', { function: '() => "{{vault:a.b/password}}"' }, (v) => JSON.stringify(v ?? '').includes('{{vault:')) === 'string');
  const parts = PT.typedParts('mcp__playwright__browser_fill_form', { fields: [{ name: 'u', target: 'f4e3', value: 'x' }, { name: 'p', target: 'f4e5', value: '{{vault:a.b/password}}' }] }, (v) => JSON.stringify(v ?? '').includes('{{vault:'));
  check('typedParts: only fill_form fields with a placeholder are checked', Array.isArray(parts) && parts.length === 1 && parts[0].target === 'f4e5', parts);
  check('typedParts: press_sequentially (types into focus, no target) is refused even with a target named', typeof PT.typedParts('mcp__playwright__browser_press_sequentially', { target: 'f4e3', text: '{{vault:a.b/password}}' }, (v) => JSON.stringify(v ?? '').includes('{{vault:')) === 'string');
  const { underIframe } = await import('./hands.js');
  const tree = '- generic [ref=f4e1]:\n  - textbox "Password" [ref=f4e3]\n  - iframe [ref=f4e4]:\n    - generic [ref=f5e1]:\n      - textbox "Password" [ref=f5e3]\n  - button "Log in" [ref=f4e6]';
  check('hands underIframe: by the snapshot tree, not the prefix', !underIframe(tree, 'f4e3') && underIframe(tree, 'f5e3') && !underIframe(tree, 'f4e6') && underIframe(tree, 'f9e9') && !underIframe('- textbox "a" [ref=e2]', 'e2'));
}

// ---------------------------------------------------------------- local sites (Host header picks the site)
const LOGIN = (port: number) => `<!doctype html><title>Log in</title><h1>Log in</h1>
<form onsubmit="return false"><label>Email <input id="email" name="email"></label><label>Password <input id="pw" type="password" name="password"></label>
<button type="submit">Log in</button></form>
<iframe title="Partner login" src="http://other.localhost:${port}/frame" width="400" height="120"></iframe>
<button id="nameless" style="width:30px;height:20px"></button>`;
const FRAME = `<!doctype html><title>Partner</title><label>Password <input id="fpw" type="password"></label>`;
const CHECKOUT = (port: number) => `<!doctype html><title>Checkout</title><h1>Checkout</h1>
<label>Name on card <input id="cname" autocomplete="cc-name"></label>
<iframe title="Secure card payment" src="http://pay.localhost:${port}/card" width="400" height="80"></iframe>
<iframe title="Offers" src="http://ads.localhost:${port}/card" width="400" height="80"></iframe>`;
const CARD = `<!doctype html><title>Card</title><label>Card number <input id="cc" autocomplete="cc-number"></label>`;
const srv = http.createServer((req, res) => {
  const host = String(req.headers.host ?? '').split(':')[0];
  res.setHeader('content-type', 'text/html; charset=utf-8');
  const port = (srv.address() as AddressInfo).port;
  if (host === 'other.localhost') return void res.end(FRAME);
  if (host === 'pay.localhost' || host === 'ads.localhost') return void res.end(CARD);
  if (host === 'shop.localhost') return void res.end(CHECKOUT(port));
  res.end(LOGIN(port));
});
await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
const port = (srv.address() as AddressInfo).port;
const SITE = `http://site.localhost:${port}`;
const SHOP = `http://shop.localhost:${port}`;

let browser: import('playwright-core').Browser | null = null;
try { browser = await R.launchHeadless(); } catch (e) { console.log(`SKIP  m4 live checks: ${(e as Error).message.split('\n')[0]}`); }

if (browser) {
  const context = await browser.newContext();
  const pwmcp = await import('@playwright/mcp');
  const createConnection = ((pwmcp as unknown as { default?: { createConnection?: unknown } }).default?.createConnection ?? (pwmcp as unknown as { createConnection: unknown }).createConnection) as
    (c: Record<string, unknown>, g: () => Promise<unknown>) => Promise<{ connect(t: unknown): Promise<void>; close(): Promise<void> }>;
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  type Content = { type: string; text?: string }[];
  /** One MCP session on the shared context (what a new Claude Code / hands session gets from the browser host). */
  async function session(name: string) {
    const server = await createConnection({ browser: { isolated: false }, sharedBrowserContext: true, outputDir: path.join(home, 'out') }, async () => context);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name, version: '1.0.0' });
    await client.connect(b);
    const raw = async (tool: string, args: Record<string, unknown> = {}) => (await client.callTool({ name: tool, arguments: args })) as { content: Content; isError?: boolean };
    const mcp = async (tool: string, args: Record<string, unknown> = {}) => (await raw(tool, args)).content.map((c) => c.text ?? '').join('\n');
    return { raw, mcp, close: async () => { await client.close().catch(() => {}); await server.close().catch(() => {}); } };
  }
  const refOf = (snap: string, re: RegExp, nth = 0) => { const lines = snap.split('\n').filter((l) => re.test(l)); return /\[ref=([a-z0-9]+)\]/i.exec(lines[nth] ?? '')?.[1] ?? ''; };
  const page = () => context.pages().find((p) => !p.isClosed())!;
  PT._setTruthPages(async () => page());

  // ---------------------------------------------------------------- session 1, then session 2 on the same browser
  const s1 = await session('m4-first');
  await s1.mcp('browser_navigate', { url: `${SITE}/login` });
  const snap1 = await s1.mcp('browser_snapshot');
  const first = refOf(snap1, /textbox "Password"/);
  await s1.close();
  check('session 1: top-page refs are plain ("e3")', /^e\d+$/.test(first), first);

  const s2 = await session('m4-second');
  await s2.mcp('browser_navigate', { url: `${SITE}/login` });
  const snap2 = await s2.mcp('browser_snapshot');
  const topPw = refOf(snap2, /textbox "Password"/, 0);
  const framePw = refOf(snap2, /textbox "Password"/, 1);
  const topEmail = refOf(snap2, /textbox "Email"/);
  const pre = (r: string) => /^f(\d+)e/.exec(r)?.[1];
  check('session 2: the top page\'s refs carry a frame prefix (the M2 finding, reproduced)', !!pre(topPw) && !!pre(framePw) && pre(topPw) !== pre(framePw), { topPw, framePw });

  // ---------------------------------------------------------------- vault through withVault (guard order)
  const PW = 'M4-Vault-Secret-pw!';
  V.vaultSet('site.localhost', 'password', PW);
  V.vaultSet('site.localhost', 'username', 'kari@example.test');
  V.vaultSet('other.localhost', 'password', 'Other-site-pw-9');
  const allow = async (_t: string, input: Record<string, unknown>) => ({ behavior: 'allow' as const, updatedInput: input });
  const vault = V.withVault(allow as never, () => 'site.localhost', () => 'm4-task');
  const opts = { signal: new AbortController().signal, toolUseID: 'x' } as never;
  const vcall = async (tool: string, input: Record<string, unknown>) => (await vault(`mcp__playwright__${tool}`, input, opts)) as PermissionResult;
  const ph = '{{vault:site.localhost/password}}';

  let r = await vcall('browser_type', { element: 'Password', target: topPw, text: ph });
  check(`vault: placeholder into the top-page field with a prefixed ref (${topPw}) is allowed (was: refused in hands mode)`, r.behavior === 'allow' && (r as unknown as { updatedInput: { text: string } }).updatedInput.text === PW, r);
  if (r.behavior === 'allow') await s2.mcp('browser_type', r.updatedInput as Record<string, unknown>);
  check('vault: the value really reached the top-page field', (await page().locator('#pw').inputValue()) === PW);

  r = await vcall('browser_type', { element: 'Password', target: framePw, text: ph });
  check('vault: the same placeholder into the password field inside a real iframe is refused', r.behavior === 'deny' && /embedded frames/.test(r.message), r);
  r = await vcall('browser_type', { element: 'Password', target: framePw, text: '{{vault:other.localhost/password}}' });
  check('vault: an iframe field is refused even for the iframe\'s own site (only the top frame of the matching site)', r.behavior === 'deny', r);
  r = await vcall('browser_type', { element: 'Password', target: 'f99e1', text: ph });
  check('vault: a ref that is not on the page is refused (fail closed)', r.behavior === 'deny' && /could not be checked/.test(r.message), r);
  r = await vcall('browser_type', { element: 'Password', text: ph });
  check('vault: typing with no field named is refused when a page exists', r.behavior === 'deny', r);
  r = await vcall('browser_type', { element: 'Password', target: '#pw', text: ph });
  check('vault: a CSS selector to the top-page field resolves and is allowed', r.behavior === 'allow', r);
  r = await vcall('browser_type', { element: 'Password', target: `iframe[title="Partner login"] >> internal:control=enter-frame >> #fpw`, text: ph });
  check('vault: a selector reaching into the iframe is refused', r.behavior === 'deny', r);
  r = await vcall('browser_fill_form', { fields: [{ name: 'Email', type: 'textbox', target: topEmail, value: '{{vault:site.localhost/username}}' }, { name: 'Password', type: 'textbox', target: framePw, value: ph }] });
  check('vault: fill_form with one field inside the iframe is refused as a whole', r.behavior === 'deny', r);
  r = await vcall('browser_fill_form', { fields: [{ name: 'Email', type: 'textbox', target: topEmail, value: '{{vault:site.localhost/username}}' }, { name: 'Password', type: 'textbox', target: topPw, value: ph }] });
  check('vault: fill_form with both top-page fields (prefixed refs) is allowed', r.behavior === 'allow', r);
  r = await vcall('browser_evaluate', { function: `() => '${ph}'` });
  check('vault: a placeholder in a page script is refused when a page exists', r.behavior === 'deny', r);
  const elsewhere = V.withVault(allow as never, () => 'site.localhost', () => 'm4-task');
  await page().goto(`http://other.localhost:${port}/frame`);
  const snapO = await s2.mcp('browser_snapshot');
  r = (await elsewhere('mcp__playwright__browser_type', { target: refOf(snapO, /textbox "Password"/), text: ph }, opts)) as PermissionResult;
  check('vault: the field\'s own page must be the placeholder\'s site', r.behavior === 'deny', { r, pages: context.pages().map((p) => p.url()), snapO: snapO.slice(0, 600) });

  // ---------------------------------------------------------------- hands mode: the full chain, a second session
  {
    const { createHands } = await import('./hands.js');
    const { createTaskManager } = await import('./tasks.js');
    const { withTaskRunners, registerRunner } = await import('./runtime.js');
    const { createBus } = await import('./bus.js');
    const redactor = createRedactor();
    const bus = createBus(redactor);
    const operator = withTaskRunners({ async runTask(ctl: TaskControl) { ctl.finish('x'); }, sendUserText() {}, async interrupt() {}, setCareful() {}, async close() {} } as never);
    const tm = createTaskManager({ bus, operator });
    const s3 = await session('m4-hands');
    const port3 = {
      async call(tool: string, args: Record<string, unknown>) { const x = await s3.raw(tool, args); return { content: x.content, ...(x.isError ? { isError: true } : {}) }; },
      async pageText() { return { url: page().url(), title: await page().title(), text: await page().innerText('body') }; },
      async front() {}, async interrupt() {},
    };
    const hands = createHands({ bus, redactor, tm, browser: port3 as never, careful: () => false, heartbeatMs: 60_000, idleMs: 60_000, tickMs: 50 });
    registerRunner(hands.runner);
    const st = await hands.start({ goal: 'Log in on site.localhost', site: 'site.localhost', waitMs: 5000 });
    const run = async (tool: string, input: Record<string, unknown> = {}, ms = 15_000) => {
      const c = hands.call(st.task_id, st.handle, tool, input);
      if ('error' in c) return { done: true, result: c.error as { content: { text?: string }[]; isError?: boolean } };
      return (await hands.waitJob(c.callId, ms, st.handle)) as { done: boolean; result: { content: { text?: string }[]; isError?: boolean } } | null;
    };
    const txt = (x: unknown) => JSON.stringify(x);
    await run('browser_navigate', { url: `${SITE}/login` });
    const hs = await run('browser_snapshot');
    const hsText = hs && hs.done ? hs.result.content.map((c: { text?: string }) => c.text ?? '').join('\n') : '';
    const hPw = refOf(hsText, /textbox "Password"/, 0);
    const hFramePw = refOf(hsText, /textbox "Password"/, 1);
    check('hands (third session): refs are frame-prefixed for the top page too', !!pre(hPw) && !!pre(hFramePw), { hPw, hFramePw });
    let h = await run('browser_act', { action: 'fill', ref: hPw, value: ph });
    check('hands: vault login into the top-page field with a prefixed ref works (was: "not typed into embedded frames")', !!h && h.done && !h.result.isError, txt(h));
    check('hands: the password is in the field', (await page().locator('#pw').inputValue()) === PW);
    h = await run('browser_act', { action: 'fill', ref: hFramePw, value: ph });
    check('hands: vault value into the iframe field is refused', !!h && h.done && !!h.result.isError && /embedded frames/.test(txt(h)), txt(h));
    check('hands: the iframe field stayed empty', (await page().frameLocator('iframe[title="Partner login"]').locator('#fpw').inputValue()) === '');

    // M2's second finding: the approval reaches the caller at once, not after the whole wait
    const hs2 = await run('browser_snapshot');
    const s2Text = hs2 && hs2.done ? hs2.result.content.map((c: { text?: string }) => c.text ?? '').join('\n') : '';
    const nameless = refOf(s2Text, /- button \[ref=/);
    const t0 = Date.now();
    const asked = await run('browser_act', { action: 'click', ref: nameless }, 20_000);
    const ms = Date.now() - t0;
    check(`hands: a call that asks the user returns at once with done: false (${ms} ms; was: the whole 20 s wait)`, !!nameless && !!asked && !asked.done && ms < 5000 && tm.get(st.task_id)?.state === 'needs_user', { nameless, ms, asked });
    await tm.cancel(st.task_id);
    await sleep(200);
    await s3.close();
  }

  // ---------------------------------------------------------------- wallet: card values into the right frames only
  {
    const redactor = createRedactor();
    await W.cardAdd(W.makeCard({ number: '4242 4242 4242 4242', exp: '12/34', name: 'Kari Test', zip: '0150', cvc: '123' }));
    W.savePolicy({ mode: 'card' });
    const task = { id: 'm4-pay', goal: 'buy', source: 'user', kind: 'delegated', state: 'running', createdAt: 0, domains: [] } as Task;
    const ctl = { task, setState() {}, ask: async () => '', finish() {}, fail() {}, addDomain() {}, approve: async () => ({ decision: 'approved' as const }), scopes: () => [], signal: new AbortController().signal } as unknown as TaskControl;
    const bus = { emit() {}, subscribe: () => () => {}, backlog: () => [] } as never;
    await s2.mcp('browser_navigate', { url: `${SHOP}/checkout` });
    P.observePageUrl(`${SHOP}/checkout`, task.id);
    const bought = await P.requestPurchase({ merchant: 'shop.localhost', items: [{ name: 'Mug', qty: 1, price: 189 }], shipping: 49, total: 238, currency: 'NOK', payment: 'card' }, { bus, getCtl: () => ctl, latestFrame: () => undefined, getDomain: () => 'shop.localhost' });
    check('wallet: purchase approved for shop.localhost', bought.ok, bought);
    const guard = W.createWalletGuard({ redactor, getCtl: () => ctl, getDomain: () => 'shop.localhost' });
    const wallet = guard.wrap(allow as never);
    const wcall = async (input: Record<string, unknown>) => (await wallet('mcp__playwright__browser_type', input, opts)) as PermissionResult;
    const snapC = await s2.mcp('browser_snapshot');
    const name = refOf(snapC, /textbox "Name on card"/);
    const cards = snapC.split('\n').filter((l) => /textbox "Card number"/.test(l)).map((l) => /\[ref=([a-z0-9]+)\]/.exec(l)?.[1] ?? '');
    // which card field is in which frame: ask the page, not the ref
    const frameOf = async (ref: string) => page().locator(`aria-ref=${ref}`).evaluate(() => location.hostname);
    const payRef = (await Promise.all(cards.map(async (c) => [c, await frameOf(c)] as const))).find(([, h]) => h === 'pay.localhost')?.[0] ?? '';
    const adsRef = (await Promise.all(cards.map(async (c) => [c, await frameOf(c)] as const))).find(([, h]) => h === 'ads.localhost')?.[0] ?? '';
    check('wallet: prefixed refs for the top page and both frames', !!pre(name) && !!payRef && !!adsRef, { name, payRef, adsRef });
    let w = await wcall({ element: 'Name on card', target: name, text: '{{card:default/name}}' });
    check('wallet: card name into the merchant\'s own top-page field (prefixed ref) is allowed', w.behavior === 'allow' && (w as unknown as { updatedInput: { text: string } }).updatedInput.text === 'Kari Test', w);
    w = await wcall({ element: 'Card number', target: payRef, text: '{{card:default/number}}' });
    check('wallet: card number into the payment provider\'s frame is allowed', w.behavior === 'allow', w);
    w = await wcall({ element: 'Card number', target: adsRef, text: '{{card:default/number}}' });
    check('wallet: card number into another site\'s iframe is refused (was: allowed)', w.behavior === 'deny' && /payment provider/.test(w.message), w);
    w = await wcall({ element: 'Card number', target: 'f99e9', text: '{{card:default/number}}' });
    check('wallet: a ref that is not on the page is refused (fail closed)', w.behavior === 'deny' && /could not be checked/.test(w.message), w);
  }

  await s2.close();
  await browser.close().catch(() => {});
}
srv.close();
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
