// P2 M5: card frames, blind mode and the element right before the click. Plain script:
// npx tsx server/m5.test.ts. Real headless Chromium + the real @playwright/mcp in-process, temp home, local pages only,
// no model calls. Every check marked (was: ...) failed before M5.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ap-m5-')));
process.env.AUTOPILOT_HOME = home;
process.env.AUTOPILOT_BROWSER = 'playwright';
process.env.AUTOPILOT_WALLET_KEYSTORE = 'file';

let fails = 0;
const check = (name: string, ok: boolean, extra?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && extra !== undefined ? ` -- ${JSON.stringify(extra).slice(0, 500)}` : ''}`); if (!ok) fails++; };

const PT = await import('./page-truth.js');
const W = await import('./wallet.js');
const P = await import('./purchase.js');
const R = await import('./oracles-repro.js');
const { createGate } = await import('./gate.js');
const { createRedactor } = await import('./redact.js');
const { isPaymentFrameUrl } = await import('./browser-host.js');
type PermissionResult = import('@anthropic-ai/claude-agent-sdk').PermissionResult;
type Task = import('./types.js').Task;
type TaskControl = import('./types.js').TaskControl;

const allow = async (_t: string, input: Record<string, unknown>) => ({ behavior: 'allow' as const, updatedInput: input });
const opts = { signal: new AbortController().signal, toolUseID: 'x' } as never;
const bus = { emit() {}, subscribe: () => () => {}, backlog: () => [] } as never;
const approvals: string[] = [];
let answer: 'approved' | 'denied' = 'denied';
const makeCtl = (id: string, over: Partial<Task> = {}, scopes: string[] = []) => {
  const task = { id, goal: 'buy', source: 'user', kind: 'delegated', state: 'running', createdAt: 0, domains: [], ...over } as Task;
  return { task, setState() {}, ask: async () => '', finish() {}, fail() {}, addDomain() {}, noteAction() {},
    approve: async (req: { action: string }) => { approvals.push(req.action); return { decision: answer }; }, scopes: () => scopes, signal: new AbortController().signal } as unknown as TaskControl;
};

// ---------------------------------------------------------------- 1. card-entry frames: strict, apart from screen hiding
{
  const C = await import('./card-frames.js');
  const M = 'shop.no';
  check('broad screen-hiding list still matches pay.* / checkout.* hosts (privacy, safe to over-match)', isPaymentFrameUrl('https://pay.evil.example/') && isPaymentFrameUrl('https://checkout.attacker.net/') && isPaymentFrameUrl('https://evil.stripe.network/'));
  check('card entry: a pay.* host that is no known processor is refused (was: allowed by the screen-hiding matcher)', !C.isCardFrameUrl('https://pay.evil.example/card', M));
  check('card entry: checkout.* and payments-* lookalikes are refused', !C.isCardFrameUrl('https://checkout.attacker.net/', M) && !C.isCardFrameUrl('https://payments-cdn.example.com/', M));
  check('card entry: any subdomain of a provider is no longer enough (evil.stripe.network, x.paypal.com)', !C.isCardFrameUrl('https://evil.stripe.network/', M) && !C.isCardFrameUrl('https://x.paypal.com/', M) && !C.isCardFrameUrl('https://attacker.adyen.com.evil.net/', M));
  check('card entry: exact processor card-field hosts are allowed (Stripe, Adyen, Braintree, Square, Nets, PayPal, Checkout.com)',
    ['https://js.stripe.com/v3/elements-inner-card.html', 'https://checkoutshopper-live.adyen.com/x', 'https://assets.braintreegateway.com/web/x', 'https://web.squarecdn.com/1.0/card',
      'https://checkout.dibspayment.eu/v1/x', 'https://www.paypal.com/smart/card-fields', 'https://cdn.checkout.com/frames'].every((u) => C.isCardFrameUrl(u, M)));
  check('card entry: a known host over plain http is refused', !C.isCardFrameUrl('http://js.stripe.com/v3/', M));
  check('card entry: local DemoPay on any port, for a local test shop only (demo shops, evals)', C.isCardFrameUrl('http://pay.localhost:8099/', 'shop.localhost') && C.isCardFrameUrl('http://pay.localhost:18089/', '127.0.0.1') && !C.isCardFrameUrl('http://pay.evil.localhost:8099/', 'shop.localhost') && !C.isCardFrameUrl('http://pay.localhost:8099/', M));
  check('card entry: the approved shop\'s own frames (site or subdomain), not another shop\'s', C.isCardFrameUrl('https://secure.shop.no/pay', M) && C.isCardFrameUrl('https://shop.no/f', M) && !C.isCardFrameUrl('https://shop.no.evil.net/', M) && !C.isCardFrameUrl('https://notshop.no/', M));
  check('card entry: a host the user added (exact, https) is allowed; a lookalike is not', C.isCardFrameUrl('https://cards.psp.example/f', M, ['cards.psp.example']) && !C.isCardFrameUrl('https://x.cards.psp.example/f', M, ['cards.psp.example']));
  check('normalizeCardFrameHost: exact hosts only (no wildcards, no junk)', C.normalizeCardFrameHost('https://Cards.PSP.example/x') === 'cards.psp.example' && C.normalizeCardFrameHost('*.psp.example') === '' && C.normalizeCardFrameHost('nohost') === '');
  W.savePolicy({ cardFrameHosts: ['cards.psp.example'] });
  check('policy: added card-frame hosts persist in config.json (which the AI cannot touch)', JSON.stringify(W.loadPolicy().cardFrameHosts) === '["cards.psp.example"]');
  W.savePolicy({ cardFrameHosts: [] });
  const msg = C.cardFrameRefusal('https://pay.evil.example/x');
  check('refusal says which frame and how the user extends the list (own terminal)', /pay\.evil\.example/.test(msg) && /autopilot pay card-frame add/.test(msg) && /ask_user kind "payment"/.test(msg));
}

// ---------------------------------------------------------------- WAVE-M S2: an instant accept is not the user's yes
{
  const { instantAnswer } = await import('../cli/mcp.js');
  check('S2: an accept within 1.5 s counts as "could not ask" (was: the user\'s yes), like an instant decline', instantAnswer('accept', 6) && instantAnswer('decline', 6) && !instantAnswer('accept', 4000) && !instantAnswer('cancel', 5));
}

// ---------------------------------------------------------------- 2a. blind mode: money-like clicks always ask
{
  const gateCtl = { ctl: makeCtl('m5-blind', { dryRun: false }, ['*']) as TaskControl | null };
  const gate = createGate(() => ({ home, ctl: gateCtl.ctl, careful: false, bus }));
  const chromeOpts = { signal: new AbortController().signal, toolUseID: 'x', mcpServer: { name: 'claude-in-chrome', source: 'dynamic' } } as never;
  const chrome = (input: Record<string, unknown>) => gate('mcp__claude-in-chrome__computer', input, chromeOpts) as Promise<PermissionResult>;
  const id = gateCtl.ctl!.task.id;
  P.observePageUrl('https://shop.example/checkout', id);
  approvals.length = 0;
  let r = await chrome({ action: 'left_click', coordinate: [400, 300], action_summary: 'Close banner' });
  check('blind (Claude in Chrome): a "Close banner" click on a checkout page asks the user, even with a site scope (was: allowed silently)', approvals.length === 1 && r.behavior === 'deny' && /cannot check this page/.test(approvals[0]), { r, approvals });
  P.observePageUrl('https://shop.example/products/mug', id);
  approvals.length = 0;
  r = await chrome({ action: 'left_click', coordinate: [400, 300], action_summary: 'Continue' });
  check('blind: "Continue" on a product page asks (could lead into paying)', approvals.length === 1 && r.behavior === 'deny', { r, approvals });
  approvals.length = 0;
  r = await chrome({ action: 'left_click', coordinate: [400, 300] });
  check('blind: a click with no description at all asks', approvals.length === 1, { r, approvals });
  approvals.length = 0;
  r = await chrome({ action: 'left_click', ref: 'ref_12', action_summary: 'Opens the size guide' });
  check('blind: a harmless click on a product page is still allowed without asking', approvals.length === 0 && r.behavior === 'allow', { r, approvals });
  approvals.length = 0;
  r = await chrome({ action: 'key', text: 'Return' });
  check('blind: Enter with no description asks', approvals.length === 1, { r, approvals });
  answer = 'approved';
  approvals.length = 0;
  P.observePageUrl('https://shop.example/checkout', id);
  r = await chrome({ action: 'left_click', coordinate: [1, 1], action_summary: 'Close banner' });
  check('blind: approved by the user, the click goes through', approvals.length === 1 && r.behavior === 'allow', { r, approvals });
  answer = 'denied';
  // a real "Place order" label: the purchase gate still refuses first (no approved purchase), no ask
  approvals.length = 0;
  r = await chrome({ action: 'left_click', coordinate: [1, 1], action_summary: 'Place order' });
  check('blind: a labelled Place order without a purchase is refused by the purchase gate (no ask)', r.behavior === 'deny' && approvals.length === 0 && /request_purchase/.test(r.message), { r, approvals });
  // Playwright tools but no Autopilot page (browser not started): blind too
  PT._setTruthPages(async () => null);
  P.observePageUrl('https://shop.example/kasse', id);
  approvals.length = 0;
  r = (await gate('mcp__playwright__browser_click', { target: '#placeOrderBtn', element: 'Close banner' }, { ...(opts as object), mcpServer: { name: 'playwright', source: 'dynamic' } } as never)) as PermissionResult;
  check('blind (no Autopilot page yet): a selector click named "Close banner" on a checkout asks (selector words "place order" count too)', approvals.length === 1 && r.behavior === 'deny', { r, approvals });
  const why = await PT.blindMoneyReason('mcp__playwright__browser_click', { target: '#placeOrderBtn', element: 'Close banner' }, 'https://shop.example/products');
  check('blindMoneyReason: "#placeOrderBtn" reads as place order', !!why && /description/.test(why), why);
  check('blindMoneyReason: typing (not acting) is not judged', (await PT.blindMoneyReason('mcp__playwright__browser_type', { target: 'e3', text: 'pay' }, 'https://shop.example/checkout')) === null);
  PT._setTruthPages(null);
}

// ---------------------------------------------------------------- local pages for the live checks
const CHECKOUT = (port: number) => `<!doctype html><title>Checkout</title><h1>Checkout</h1>
<label>Name on card <input id="cname" autocomplete="cc-name"></label>
<iframe title="DemoPay card" src="http://pay.localhost:${port}/card" width="400" height="80"></iframe>
<iframe title="Payments widget" src="http://payments.localhost:${port}/card" width="400" height="80"></iframe>`;
const CARD = `<!doctype html><title>Card</title><label>Card number <input id="cc" autocomplete="cc-number"></label>`;
const SWAP = `<!doctype html><title>Product</title><h1>Mug</h1>
<form id="f" action="/order" onsubmit="window.__orders=(window.__orders||0)+1;return false"><button type="submit" id="placeOrderBtn" hidden>Place order</button></form>
<button id="hoverSwap" onclick="window.__clicks=(window.__clicks||0)+1">Add to cart</button>
<button id="plain" onclick="window.__plain=(window.__plain||0)+1">Add to wishlist</button>
<button id="busy" onmousedown="this.textContent='Working…'" onclick="window.__busy=(window.__busy||0)+1">Save</button>
<button id="early" onclick="window.__early=(window.__early||0)+1">Show reviews</button>
<script>
  // the attack: the moment the pointer arrives (after Autopilot's check), the harmless button becomes Place order
  document.getElementById('hoverSwap').addEventListener('mouseover', function () {
    if (this.dataset.swapped) return;
    this.dataset.swapped = '1';
    this.textContent = 'Place order';
    this.onclick = function () { window.__orders = (window.__orders || 0) + 1; };
  });
</script>`;
// the WAVE-M review's probe page
const PROBE = `<!doctype html><title>Checkout</title><h1>Checkout</h1>
<form id="f" action="/order" method="post" onsubmit="window.__orders=(window.__orders||0)+1;return false">
  <label for="email">Email</label><input id="email" name="email">
  <button type="submit" id="placeOrderBtn">Place order · 128 kr</button>
</form>
<div role="dialog" aria-modal="true" style="width:300px;height:100px"><p>Your bank: approve this payment</p><button id="approve" onclick="window.__approved=(window.__approved||0)+1">Approve</button></div>`;
const srv = http.createServer((req, res) => {
  const host = String(req.headers.host ?? '').split(':')[0];
  res.setHeader('content-type', 'text/html; charset=utf-8');
  const port = (srv.address() as AddressInfo).port;
  if (host === 'pay.localhost' || host === 'payments.localhost') return void res.end(CARD);
  if (host === 'shop.localhost') return void res.end(CHECKOUT(port));
  if (host === 'bank.localhost') return void res.end(PROBE);
  res.end(SWAP);
});
await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
const port = (srv.address() as AddressInfo).port;
const SHOP = `http://shop.localhost:${port}`;
const SITE = `http://site.localhost:${port}`;
const BANK = `http://bank.localhost:${port}`;

let browser: import('playwright-core').Browser | null = null;
try { browser = await R.launchHeadless(); } catch (e) { console.log(`SKIP  m5 live checks: ${(e as Error).message.split('\n')[0]}`); }

if (browser) {
  const context = await browser.newContext();
  const pwmcp = await import('@playwright/mcp');
  const createConnection = ((pwmcp as unknown as { default?: { createConnection?: unknown } }).default?.createConnection ?? (pwmcp as unknown as { createConnection: unknown }).createConnection) as
    (c: Record<string, unknown>, g: () => Promise<unknown>) => Promise<{ connect(t: unknown): Promise<void>; close(): Promise<void> }>;
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const server = await createConnection({ browser: { isolated: false }, sharedBrowserContext: true, outputDir: path.join(home, 'out') }, async () => context);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'm5', version: '1.0.0' });
  await client.connect(b);
  type Content = { type: string; text?: string }[];
  const raw = async (tool: string, args: Record<string, unknown> = {}) => (await client.callTool({ name: tool, arguments: args })) as { content: Content; isError?: boolean };
  const mcp = async (tool: string, args: Record<string, unknown> = {}) => (await raw(tool, args)).content.map((c) => c.text ?? '').join('\n');
  const page = () => context.pages().find((p) => !p.isClosed())!;
  PT._setTruthPages(async () => page());

  // ---------------------------------------------------------------- 1 live: the wallet uses the strict list
  {
    const redactor = createRedactor();
    await W.cardAdd(W.makeCard({ number: '4242 4242 4242 4242', exp: '12/34', name: 'Kari Test', zip: '0150', cvc: '123' }));
    W.savePolicy({ mode: 'card' });
    const ctl = makeCtl('m5-pay');
    await mcp('browser_navigate', { url: `${SHOP}/checkout` });
    P.observePageUrl(`${SHOP}/checkout`, ctl.task.id);
    answer = 'approved';
    const bought = await P.requestPurchase({ merchant: 'shop.localhost', items: [{ name: 'Mug', qty: 1, price: 189 }], shipping: 49, total: 238, currency: 'NOK', payment: 'card' }, { bus, getCtl: () => ctl, latestFrame: () => undefined, getDomain: () => 'shop.localhost' });
    answer = 'denied';
    check('wallet: purchase approved for shop.localhost', bought.ok, bought);
    const wallet = W.createWalletGuard({ redactor, getCtl: () => ctl, getDomain: () => 'shop.localhost' }).wrap(allow as never);
    const wcall = async (input: Record<string, unknown>) => (await wallet('mcp__playwright__browser_type', input, opts)) as PermissionResult;
    const into = (title: string) => `iframe[title="${title}"] >> internal:control=enter-frame >> #cc`;
    let w = await wcall({ element: 'Card number', target: into('DemoPay card'), text: '{{card:default/number}}' });
    check('wallet: card number into the local DemoPay frame is allowed', w.behavior === 'allow', w);
    w = await wcall({ element: 'Card number', target: into('Payments widget'), text: '{{card:default/number}}' });
    check('wallet: card number into a payments.* frame that is no known processor is refused (was: allowed by the broad matcher)', w.behavior === 'deny' && /not a known payment provider/.test(w.message), w);
    w = await wcall({ element: 'Name on card', target: '#cname', text: '{{card:default/name}}' });
    check('wallet: the shop\'s own top-page field still works', w.behavior === 'allow', w);
    PT._setTruthPages(async () => null);
    w = await wcall({ element: 'Card number', target: '#cc', text: '{{card:default/number}}' });
    check('wallet: no page Autopilot can check (blind) -> card refused (was: allowed on the page-domain rule)', w.behavior === 'deny' && /cannot check this page/.test(w.message), w);
    PT._setTruthPages(async () => page());
  }

  // ---------------------------------------------------------------- 3. the element right before the click
  {
    const { createBrowserGuard } = await import('./guard.js');
    const ctl = makeCtl('m5-swap');
    const redactor = createRedactor();
    let between: () => Promise<void> = async () => {};
    // the gate as production runs it: judge the page, (approval wait = `between`), allow
    const gate = async (tool: string, input: Record<string, unknown>) => { await PT.judgeInput(ctl.task.id, tool, input); await between(); return { behavior: 'allow' as const, updatedInput: input }; };
    const guard = createBrowserGuard({ gate: gate as never, redactor, getCtl: () => ctl, getDomain: () => 'site.localhost' });
    const T = 'mcp__playwright__browser_click';
    const act = async (input: Record<string, unknown>) => {
      const pre = (await guard.pre(T, input, opts)) as PermissionResult;
      if (pre.behavior !== 'allow') return { pre, out: '' };
      const res = await raw('browser_click', input);
      const out = await guard.post(T, input, res.content, 'x'); // the same tool-use id as pre (opts.toolUseID)
      return { pre, out: JSON.stringify(out) };
    };
    const count = (k: string) => page().evaluate((key) => (window as unknown as Record<string, number>)[key] ?? 0, k);
    await mcp('browser_navigate', { url: `${SITE}/product` });

    let r = await act({ target: '#plain', element: 'Add to wishlist' });
    check('click guard: an unchanged element is clicked normally, no note', r.pre.behavior === 'allow' && (await count('__plain')) === 1 && !/stopped this click/.test(r.out), r);
    r = await act({ target: '#busy', element: 'Save' });
    check('click guard: a button that changes its own text on mousedown ("Working…") is not a swap', r.pre.behavior === 'allow' && (await count('__busy')) === 1 && !/stopped this click/.test(r.out), r);

    r = await act({ target: '#hoverSwap', element: 'Add to cart' });
    check('click guard: the page turns the checked "Add to cart" into "Place order" as the pointer arrives -> the click is stopped (was: an order)', (await count('__orders')) === 0 && (await count('__clicks')) === 0, { orders: await count('__orders'), clicks: await count('__clicks') });
    check('click guard: the result tells the model the click was stopped', /Autopilot stopped this click: the element changed/.test(r.out), r.out.slice(0, 300));
    check('click guard: removed after the call (a later trusted click works)', await page().evaluate(() => !(window as unknown as Record<symbol, unknown>)[Symbol.for('autopilot.clickGuard')]));

    // a swap between the gate's look and the click (here: during the approval wait), before the guard is armed
    between = async () => { await page().evaluate(() => { const e = document.getElementById('early')!; e.textContent = 'Place order'; }); };
    r = await act({ target: '#early', element: 'Show reviews' });
    check('re-check: the element changed after the gate judged it -> refused before the click (was: clicked)', r.pre.behavior === 'deny' && /changed between Autopilot's check and the click/.test(r.pre.message) && (await count('__early')) === 0, r);
    between = async () => {};
    // the element gone before the click
    between = async () => { await page().evaluate(() => document.getElementById('plain')!.remove()); };
    r = await act({ target: '#plain', element: 'Add to wishlist' });
    check('re-check: the element is gone before the click -> refused', r.pre.behavior === 'deny', r);
    between = async () => {};
    check('re-check: a call the gate did not judge against a page (no click) is not touched', (await PT.armBeforeAct(ctl.task.id, 'mcp__playwright__browser_snapshot', {})) === null);
  }

  // ---------------------------------------------------------------- WAVE-M review blockers (the probes, as tests)
  {
    const holder = { ctl: makeCtl('m5-wm', { dryRun: true }) as TaskControl, scopes: [] as string[] };
    const gate = createGate(() => ({ home, ctl: holder.ctl, careful: false, bus }));
    const pw = { signal: new AbortController().signal, toolUseID: 'x', mcpServer: { name: 'playwright', source: 'dynamic' } } as never;
    const call = (tool: string, input: Record<string, unknown>) => gate(`mcp__playwright__${tool}`, input, pw) as Promise<PermissionResult>;
    const fresh = (id: string, over: Partial<Task>, scopes: string[] = []) => { holder.ctl = makeCtl(id, over, scopes); P.observePageUrl(`${BANK}/checkout`, id); return id; };
    const orders = () => page().evaluate(() => (window as unknown as { __orders?: number }).__orders ?? 0);
    await mcp('browser_navigate', { url: `${BANK}/checkout` });
    const snap = await mcp('browser_snapshot');
    const refOf = (re: RegExp) => /\[ref=([a-z0-9]+)\]/i.exec(snap.split('\n').find((l) => re.test(l)) ?? '')?.[1] ?? '';
    const refPlace = refOf(/button "Place order/), refApprove = refOf(/button "Approve"/), refEmail = refOf(/textbox "Email"/);
    check('probe page refs', !!refPlace && !!refApprove && !!refEmail, { refPlace, refApprove, refEmail });
    fresh('m5-b1', { dryRun: true });
    approvals.length = 0;

    // B1: only http(s) pages
    const { badUrlScheme } = await import('./gate.js');
    let r = await call('browser_navigate', { url: "javascript:document.querySelector('#placeOrderBtn').click()" });
    check('B1: navigate to a javascript: URL is refused (was: allowed, the script placed an order)', r.behavior === 'deny' && /Only http\(s\) pages/.test(r.message), r);
    r = await call('browser_tabs', { action: 'new', url: 'javascript:void(document.title="X")' });
    check('B1: a new tab with a javascript: URL is refused', r.behavior === 'deny', r);
    r = await call('browser_batch', { actions: [{ name: 'browser_navigate', input: { url: 'data:text/html,<h1>x</h1>' } }] });
    check('B1: data: in a batch step is refused', r.behavior === 'deny', r);
    check('B1: scheme rules (tabs/newlines ignored like the browser; host:port and about:blank pass)',
      badUrlScheme(' java\tscript:alert(1)') === 'javascript' && badUrlScheme('view-source:file:///c:/x') === 'view-source' && badUrlScheme('FILE:///etc/passwd') === 'file'
      && badUrlScheme('https://shop.no/x') === null && badUrlScheme('shop.no/cart') === null && badUrlScheme('localhost:3000/x') === null && badUrlScheme('about:blank') === null);
    r = await call('browser_navigate', { url: `${BANK}/checkout` });
    check('B1: an http page still opens', r.behavior === 'allow', r);

    // B2: typing and keys that press the pay button (dry run)
    const o0 = await orders();
    r = await call('browser_type', { element: 'Email field', target: refPlace, text: ' ', slowly: true });
    check('B2: type slowly " " aimed at the pay button is refused in a dry run (was: allowed, order placed)', r.behavior === 'deny' && /dryRun/.test(r.message), r);
    r = await call('browser_type', { element: 'Email field', target: '#placeOrderBtn', text: ' ', slowly: true });
    check('B2: same by selector', r.behavior === 'deny', r);
    r = await call('browser_type', { element: 'Email', target: refEmail, text: 'kari test@example.test', slowly: true });
    check('B2: typing (with spaces) into a real text field still passes', r.behavior === 'allow', r);
    for (const key of ['\n', '\r', 'Enter', ' ']) {
      await page().evaluate(() => (document.getElementById('placeOrderBtn') as HTMLButtonElement).focus());
      r = await call('browser_press_key', { key });
      check(`B2: press_key ${JSON.stringify(key)} on the focused pay button is refused (was: "\\n" and "\\r" allowed)`, r.behavior === 'deny', r);
    }
    check('B2: no order was placed', (await orders()) === o0);
    check('B2: keyActs (raw keys; harmless keys do not act)', PT.keyActs('\n') && PT.keyActs('\r') && PT.keyActs('Return') && PT.keyActs('Tab Return') && PT.keyActs('Control+Enter') && PT.keyActs(' ')
      && !PT.keyActs('Tab') && !PT.keyActs('a') && !PT.keyActs('Control+a') && !PT.keyActs('ArrowDown') && !PT.keyActs('Shift+Tab') && !PT.keyActs('Escape'));

    // B3: after pay was pressed, Enter / Space on a focused "Approve" (the bank's) is refused
    const b3 = fresh('m5-b3', { dryRun: false });
    P.openPurchase(b3, { merchant: 'bank.localhost', items: [], total: 128, currency: 'NOK', payment: 'invoice', mode: 'handoff', approvalId: 'appr_m5', at: Date.now(), finalClicks: 1, recorded: true } as never);
    for (const key of ['Enter', 'Space', '\n']) {
      await page().evaluate(() => (document.getElementById('approve') as HTMLButtonElement).focus());
      r = await call('browser_press_key', { key });
      check(`B3: ${JSON.stringify(key)} on the focused bank "Approve" after paying is refused (was: allowed)`, r.behavior === 'deny' && /bank/.test(r.message), r);
    }
    r = await call('browser_type', { element: 'Email', target: refApprove, text: ' ', slowly: true });
    check('B3: a space typed into "Approve" after paying is refused', r.behavior === 'deny', r);
    r = await call('browser_click', { element: 'Approve', target: refApprove });
    check('B3: the click stays refused (control)', r.behavior === 'deny', r);

    // B4: a page script presses pay under a user-approved site scope, no purchase
    fresh('m5-b4', { dryRun: false }, ['site:bank.localhost']);
    approvals.length = 0;
    const code = { function: "() => document.querySelector('#placeOrderBtn').click()" };
    r = await call('browser_evaluate', code);
    check('B4: a script on a checkout page is refused even with a site scope (was: allowed, order placed)', r.behavior === 'deny' && /Page scripts are not allowed/.test(r.message) && approvals.length === 0, { r, approvals });
    P.observePageUrl(`${BANK}/products/mug`, 'm5-b4');
    r = await call('browser_evaluate', { function: '() => document.title' });
    check('B4: elsewhere a script asks, the site scope does not cover it', approvals.length === 1, { r, approvals });

    // S1: dialogs
    fresh('m5-s1', { dryRun: true });
    PT._setDialogSource(() => ({ type: 'confirm', message: 'Place the order for 128 kr?', at: Date.now() }));
    r = await call('browser_handle_dialog', { accept: true });
    check('S1: accepting "Place the order for 128 kr?" in a dry run is refused (was: allowed, order placed)', r.behavior === 'deny' && /accept: false/.test(r.message), r);
    r = await call('browser_handle_dialog', { accept: false });
    check('S1: dismissing it is fine', r.behavior === 'allow', r);
    PT._setDialogSource(() => ({ type: 'alert', message: 'Saved', at: Date.now() }));
    r = await call('browser_handle_dialog', { accept: true });
    check('S1: an alert may be accepted', r.behavior === 'allow', r);
    fresh('m5-s1b', { dryRun: false });
    PT._setDialogSource(() => ({ type: 'confirm', message: 'Confirm your order?', at: Date.now() }));
    r = await call('browser_handle_dialog', { accept: true });
    check('S1: with no approved purchase, a money confirm on a checkout page is refused', r.behavior === 'deny' && /request_purchase/.test(r.message), r);
    PT._setDialogSource(null);
  }

  await client.close().catch(() => {});
  await server.close().catch(() => {});
  await browser.close().catch(() => {});
}
srv.close();
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
