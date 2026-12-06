// P2 T2: Stripe Checkout (a processor's hosted checkout page) under a purchase approved for the shop, and
// `autopilot do --allow-site`. Plain script: npx tsx server/t2.test.ts. Pure checks first; then the real chain
// (guard.pre = wallet.wrap(withVault(gate)) + page truth, guard.post = the scrub hook) in a headless browser with the real
// @playwright/mcp in-process, against demo/serve.mjs (Kortbytte + the fake Stripe Checkout on checkout.pay.localhost).
// Temp home, local pages only, no model calls.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ap-t2-')));
process.env.AUTOPILOT_HOME = home;
process.env.AUTOPILOT_BROWSER = 'playwright';
process.env.AUTOPILOT_WALLET_KEYSTORE = 'file';

let fails = 0;
const check = (name: string, ok: boolean, extra?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && extra !== undefined ? ` -- ${JSON.stringify(extra).slice(0, 600)}` : ''}`); if (!ok) fails++; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const C = await import('./card-frames.js');
const P = await import('./purchase.js');
const W = await import('./wallet.js');
const V = await import('./vault.js');
const PT = await import('./page-truth.js');
const R = await import('./oracles-repro.js');
const { createGate } = await import('./gate.js');
const { createBrowserGuard } = await import('./guard.js');
const { createRedactor } = await import('./redact.js');
type PermissionResult = import('@anthropic-ai/claude-agent-sdk').PermissionResult;
type Task = import('./types.js').Task;
type TaskControl = import('./types.js').TaskControl;

const STRIPE = 'checkout.stripe.com';
const LOCALP = 'checkout.pay.localhost';
const bus = { emit() {}, subscribe: () => () => {}, backlog: () => [] } as never;
const approvals: { action: string; details: string; purchase?: Record<string, unknown> }[] = [];
let answer: 'approved' | 'denied' = 'approved';
const makeCtl = (id: string, over: Partial<Task> = {}, scopes: string[] = []) => {
  const task = { id, goal: 'buy', source: 'user', kind: 'delegated', state: 'running', createdAt: 0, domains: [], ...over } as Task;
  return { task, setState() {}, ask: async () => '', finish() {}, fail() {}, addDomain() {}, noteAction() {}, notePurchase() {},
    approve: async (req: { action: string; details: string; purchase?: Record<string, unknown> }) => { approvals.push(req); return { decision: answer }; },
    scopes: () => scopes, signal: new AbortController().signal } as unknown as TaskControl;
};
const deps = (ctl: TaskControl) => ({ bus, getCtl: () => ctl, latestFrame: () => undefined, getDomain: () => P.pageDomain(ctl.task.id) });
const ledger = (taskId: string) => W.readLedgerRows().filter((r) => r.taskId === taskId);

// ---------------------------------------------------------------- 1. the exact processor list
{
  const M = 'kortmarked.example', L = 'kortbytte.localhost';
  check('P list: https://checkout.stripe.com is Stripe Checkout for any shop', C.processorHostOf('https://checkout.stripe.com/c/pay/cs_live_a1#fid', M) === STRIPE);
  check('P list: http, another port or credentials on checkout.stripe.com are not', C.processorHostOf('http://checkout.stripe.com/c/pay/x', M) === null
    && C.processorHostOf('https://checkout.stripe.com:8443/c/pay/x', M) === null && C.processorHostOf('https://u:p@checkout.stripe.com/c/pay/x', M) === null);
  check('P list: hosts that look like a processor are not (subdomains, suffixes, lookalikes)', ['https://checkout.stripe.com.evil.io/c/pay/x', 'https://x.checkout.stripe.com/',
    'https://evil-checkout.stripe.com/', 'https://checkout.stripe.co/', 'https://pay.stripe.com/', 'https://stripe.com/', 'https://checkout-stripe.com/',
    'https://buy.stripe.com/x', 'https://js.stripe.com/v3/'].every((u) => C.processorHostOf(u, M) === null));
  check('P list: the local fake checkout (http, any port) only for a local test shop', C.processorHostOf('http://checkout.pay.localhost:8099/c/pay/x', L) === LOCALP
    && C.processorHostOf('http://checkout.pay.localhost:1/c/pay/x', 'shop.test') === LOCALP && C.processorHostOf('http://checkout.pay.localhost:8099/c/pay/x', M) === null
    && C.processorHostOf('https://checkout.pay.localhost/c/pay/x', L) === null && C.processorHostOf('http://x.checkout.pay.localhost:8099/', L) === null
    && C.processorHostOf('http://checkout.pay.localhost.evil.test/', L) === null && C.processorHostOf('http://pay.localhost:8099/', L) === null);
  check('P list: card frames on P: P itself and js.stripe.com only (not the general processor list or the shop)', C.isProcessorCardFrameUrl('https://js.stripe.com/v3/elements-inner-card.html', STRIPE, M)
    && C.isProcessorCardFrameUrl('https://checkout.stripe.com/frame', STRIPE, M) && !C.isProcessorCardFrameUrl('https://m.stripe.network/inner.html', STRIPE, M)
    && !C.isProcessorCardFrameUrl('http://js.stripe.com/v3/', STRIPE, M) && !C.isProcessorCardFrameUrl('https://checkoutshopper-live.adyen.com/x', STRIPE, M)
    && !C.isProcessorCardFrameUrl('https://kortmarked.example/frame', STRIPE, M) && C.isProcessorCardFrameUrl('http://checkout.pay.localhost:3/f', LOCALP, L)
    && !C.isProcessorCardFrameUrl('http://pay.localhost:3/', LOCALP, L) && !C.isProcessorCardFrameUrl('https://js.stripe.com/v3/', LOCALP, L));
  check('a processor host is never a merchant\'s own site (approvedPurchase)', (() => {
    P.openPurchase('t2-own', { merchant: 'localhost', items: [], total: 10, currency: 'NOK', payment: 'card', mode: 'card', approvalId: 'appr_own', at: Date.now() } as never);
    const r = !P.approvedPurchase('t2-own', LOCALP) && !!P.approvedPurchase('t2-own', 'localhost');
    P.resetPurchases('t2-own');
    return r;
  })());
}

// ---------------------------------------------------------------- 2. amounts: currency before or after
{
  const one = (s: string) => P.moneyIn(s).map((a) => `${a.value}${a.currency ? ' ' + a.currency : ''}`).join(',');
  check('moneyIn: Stripe\'s "Betal NOK 10,00" (was: no amount read, the check passed vacuously)', one('Betal NOK 10,00') === '10 NOK', one('Betal NOK 10,00'));
  check('moneyIn: "kr 1 234,50" with no-break spaces (nb-NO)', one('kr 1 234,50') === '1234.5 KR' && one('kr 1 234,50') === '1234.5 KR', one('kr 1 234,50'));
  check('moneyIn: "1,234.56 kr" (was read as 234.56)', one('Pay 1,234.56 kr') === '1234.56 KR', one('Pay 1,234.56 kr'));
  check('moneyIn: the old forms still read', one('Place order · 128 kr') === '128 KR' && one('Pay 238 kr') === '238 KR' && one('99,-') === '99' && one('10,00 NOK') === '10 NOK' && one('Betal 1 288 kr') === '1288 KR');
  check('moneyIn: $, €, £, "kroner"', one('$10.00') === '10 $' && one('€9,90') === '9.9 EUR' && one('£5') === '5 GBP' && one('10 kroner') === '10 KR' && one('US$ 12.50') === '12.5 USD');
  check('moneyIn: no amount in "Betal" or a plain number', one('Betal') === '' && one('Ordre 12345') === '');
  // P2 T2 (review): a number on the line before the currency was paired with it and ate it
  check('moneyIn: "Pikachu 151\\nNOK 10,00" reads 10 (was 151 NOK)', one('TEST – Pikachu 151\nNOK 10,00') === '10 NOK', one('TEST – Pikachu 151\nNOK 10,00'));
  check('moneyIn: "Charizard 4/102\\nNOK 10,00" and a tab between cells read 10', one('Charizard 4/102\nNOK 10,00') === '10 NOK' && one('Pikachu 151\tNOK 10,00') === '10 NOK', [one('Charizard 4/102\nNOK 10,00'), one('Pikachu 151\tNOK 10,00')]);
  check('moneyIn: "Antall 1\\nNOK 1 500,00" includes 1500 (was 1 NOK only)', P.moneyIn('Antall 1\nNOK 1 500,00').some((a) => a.value === 1500), one('Antall 1\nNOK 1 500,00'));
  check('moneyIn: "Antall 2 kr 1 500,00" keeps both readings, 1500 among them (was 2 kr only)', one('Antall 2 kr 1 500,00') === '2 KR,1500 KR', one('Antall 2 kr 1 500,00'));
  check('moneyIn: de-CH thousands "NOK 1’500.00" and "NOK 1\'500.00" read 1500 (was 1 NOK)', one('NOK 1’500.00') === '1500 NOK' && one("NOK 1'500.00") === '1500 NOK', [one('NOK 1’500.00'), one("NOK 1'500.00")]);
  check('moneyIn: an amount in quotes reads whole ("Betal \'1 500 kr\'", "\'10 kr\'"), and 1\'500 kr too', one("Betal '1 500 kr'") === '1500 KR' && one("'10 kr'") === '10 KR' && one("1'500 kr") === '1500 KR', [one("Betal '1 500 kr'"), one("'10 kr'"), one("1'500 kr")]);
  check('moneyIn: a number on the line after an amount is not read as one ("10,00 kr\\n151 visninger")', one('10,00 kr\n151 visninger') === '10 KR', one('10,00 kr\n151 visninger'));
  check('amountsShown: a page with many prices keeps the largest and every currency past the cap', (() => {
    const many = [...Array.from({ length: 70 }, (_, i) => ({ value: i + 1, currency: 'NOK', raw: `NOK ${i + 1},00` })), { value: 1, currency: 'EUR', raw: '€1' }, { value: 1500, currency: 'NOK', raw: 'NOK 1 500,00' }];
    const s = PT.amountsShown(many, 10).split(' | ');
    return s.includes('NOK 1 500,00') && s.includes('€1') && s.includes('NOK 70,00') && !s.includes('NOK 1,00') && PT.amountsShown([{ value: 10, raw: 'NOK 10,00' }, { value: 10, raw: 'NOK 10,00' }]) === 'NOK 10,00';
  })());
  check('currencyFits: kr fits a krone, $ a dollar, a named other currency does not', P.currencyFits('KR', 'NOK') && P.currencyFits('NOK', 'nok') && P.currencyFits(undefined, 'NOK')
    && !P.currencyFits('EUR', 'NOK') && !P.currencyFits('SEK', 'NOK') && P.currencyFits('$', 'USD') && !P.currencyFits('$', 'NOK'));
}

// ---------------------------------------------------------------- 3. the chain rule, from page observations
{
  const nav = (id: string, tool: string, input: Record<string, unknown>) => P.noteModelNavigation(id, tool, input);
  const NAV = 'mcp__playwright__browser_navigate';
  check('modelNavigationOf: typed URLs, history, tabs, scripts; not clicks or keys', JSON.stringify(P.modelNavigationOf(NAV, { url: 'https://checkout.stripe.com/c/pay/x' })) === '[{"host":"checkout.stripe.com"}]'
    && JSON.stringify(P.modelNavigationOf(NAV, { url: 'checkout.stripe.com/c/pay/x' })) === '[{"host":"checkout.stripe.com"}]'
    && P.modelNavigationOf('mcp__playwright__browser_navigate_back', {}).length === 1 && P.modelNavigationOf('mcp__playwright__browser_tabs', { action: 'select', index: 1 }).length === 1
    && P.modelNavigationOf('mcp__playwright__browser_tabs', { action: 'list' }).length === 0 && P.modelNavigationOf('mcp__playwright__browser_evaluate', { function: '() => 1' }).length === 1
    && P.modelNavigationOf('mcp__playwright__browser_click', { target: 'e3' }).length === 0 && P.modelNavigationOf('mcp__playwright__browser_press_key', { key: 'Enter' }).length === 0
    && P.modelNavigationOf('mcp__playwright__browser_press_key', { key: 'Alt+ArrowLeft' }).length === 1 && P.modelNavigationOf('mcp__claude-in-chrome__navigate', { url: 'back' })[0]?.host === undefined
    && P.modelNavigationOf('mcp__playwright__browser_batch', { actions: [{ name: 'browser_click', input: {} }, { name: 'browser_navigate', input: { url: 'https://checkout.stripe.com/x' } }] }).length === 1);
  const M = 'https://www.kortmarked.example/listing/42';
  const S = 'https://checkout.stripe.com/c/pay/cs_live_abc';
  // P2 T2: an action on the page the browser is on (what server/wallet.ts scrubHook notes after a click ran)
  const act = (id: string) => P.noteActedOnPage(id, 'mcp__playwright__browser_click', { element: 'Fortsett til Stripe', target: 'e3' });
  check('noteActedOnPage: a read (snapshot) is not an action on the page', (() => {
    P.observePageUrl(M, 'c0'); P.noteActedOnPage('c0', 'mcp__playwright__browser_snapshot', {}); P.observePageUrl(S, 'c0');
    return P.processorChain('c0') === null;
  })());
  // a click on the shop's page moves the tab to Stripe (the shop's script or redirect after the click): the result shows the Stripe page
  P.observePageUrl(M, 'c1'); act('c1'); P.observePageUrl(S, 'c1', 'page');
  const ch = P.processorChain('c1');
  check('chain: shop page, a click there, then Stripe = Stripe Checkout for the shop', ch?.p === STRIPE && ch?.m === 'www.kortmarked.example', ch);
  // the shop page forwarded by itself, with no click on it
  P.observePageUrl(M, 'c1b'); P.observePageUrl(S, 'c1b', 'page');
  check('chain: a shop page that forwards to Stripe by itself (no click on it) is refused', P.processorChain('c1b') === null);
  // the model types the Stripe URL (browser_navigate): noted before the call, the input observed as typed
  P.observePageUrl(M, 'c2'); act('c2'); nav('c2', NAV, { url: S }); P.observePageUrl(S, 'c2', 'typed'); P.observePageUrl(S, 'c2', 'page');
  check('chain: a Stripe URL the model typed is refused (P reached without M)', P.processorChain('c2') === null);
  // ... and when the navigate errors after moving the tab (no result hook), a later snapshot still knows
  P.observePageUrl(M, 'c3'); act('c3'); nav('c3', NAV, { url: S }); P.observePageUrl(S, 'c3', 'page');
  check('chain: a typed navigation that never reported back still breaks it (noted before the call)', P.processorChain('c3') === null);
  // a typed URL to the shop that the shop redirects to Stripe: an open redirect would let a typed link pick the session
  P.observePageUrl('https://x.example/', 'c4'); act('c4'); nav('c4', NAV, { url: 'https://kortmarked.example/kjop/42' }); P.observePageUrl('https://kortmarked.example/kjop/42', 'c4', 'typed'); P.observePageUrl(S, 'c4', 'page');
  check('chain: a typed shop URL that the shop redirects to Stripe is refused (was: counted as the shop\'s redirect)', P.processorChain('c4') === null, P.processorChain('c4'));
  // a typed shop URL, then a click on the shop's own button: counts
  P.observePageUrl('https://x.example/', 'c4b'); nav('c4b', NAV, { url: 'https://kortmarked.example/listing/42' }); P.observePageUrl('https://kortmarked.example/listing/42', 'c4b', 'typed'); act('c4b'); P.observePageUrl(S, 'c4b', 'page');
  check('chain: a typed shop URL, then a click on the shop\'s page = Stripe Checkout for the shop', P.processorChain('c4b')?.m === 'kortmarked.example', P.processorChain('c4b'));
  // a click on another site X lands on the shop, which forwards to Stripe by itself: the click was not on the shop
  P.observePageUrl('https://evil.example/', 'c4c'); act('c4c'); P.observePageUrl(M, 'c4c', 'page'); P.observePageUrl(S, 'c4c', 'page');
  check('chain: a click on another site that lands on the shop, which forwards to Stripe by itself, is refused', P.processorChain('c4c') === null, P.processorChain('c4c'));
  // another site in between
  P.observePageUrl(M, 'c5'); act('c5'); P.observePageUrl('https://evil.example/pay', 'c5'); act('c5'); P.observePageUrl(S, 'c5');
  check('chain: shop -> another site -> Stripe names the other site, never the shop', P.processorChain('c5')?.m === 'evil.example');
  // back / tab switch / script
  for (const [i, t, input] of [[6, 'mcp__playwright__browser_navigate_back', {}], [7, 'mcp__playwright__browser_tabs', { action: 'select', index: 1 }], [8, 'mcp__playwright__browser_evaluate', { function: '() => location.assign("x")' }]] as const) {
    P.observePageUrl(M, `c${i}`); act(`c${i}`); nav(`c${i}`, t, input as Record<string, unknown>); P.observePageUrl(S, `c${i}`, P.resultHow(t, input as Record<string, unknown>));
    check(`chain: ${t.replace('mcp__playwright__', '')} to Stripe is refused`, P.processorChain(`c${i}`) === null);
  }
  // a page script on the shop taints it (it could rewire the shop's button), even with a click after it
  P.observePageUrl(M, 'c8b'); nav('c8b', 'mcp__playwright__browser_evaluate', { function: '() => 1' }); P.observePageUrl(M, 'c8b', 'model'); act('c8b'); P.observePageUrl(S, 'c8b', 'page');
  check('chain: a page script on the shop, then a click there, then Stripe is refused (the script could rewire the button)', P.processorChain('c8b') === null);
  // ... but a script the gate refused never ran: the taint is undone
  P.observePageUrl(M, 'c8c'); P.forgetModelNavigation('c8c', nav('c8c', 'mcp__playwright__browser_evaluate', { function: '() => 1' })); act('c8c'); P.observePageUrl(S, 'c8c', 'page');
  check('chain: a page script the gate refused does not taint the shop', P.processorChain('c8c')?.p === STRIPE);
  // a batch that navigates and clicks in one call: its result page is the model's
  P.observePageUrl(M, 'c8d');
  const batch = { actions: [{ name: 'browser_navigate', input: { url: 'https://www.kortmarked.example/kjop/42' } }, { name: 'browser_click', input: { element: 'Betal', target: 'e2' } }] };
  nav('c8d', 'mcp__playwright__browser_batch', batch); P.noteActedOnPage('c8d', 'mcp__playwright__browser_batch', batch); P.observePageUrl(S, 'c8d', P.resultHow('mcp__playwright__browser_batch', batch));
  check('chain: a batch that types a URL and clicks, landing on Stripe, is refused', P.processorChain('c8d') === null);
  // a refused navigation never ran: its note is dropped
  P.observePageUrl(M, 'c9'); act('c9'); const n = nav('c9', NAV, { url: S }); P.forgetModelNavigation('c9', n); P.observePageUrl(S, 'c9', 'page');
  check('chain: a navigation the gate refused does not break it', P.processorChain('c9')?.p === STRIPE);
  // a second Stripe session typed while on Stripe ends the chain
  P.observePageUrl(M, 'c10'); act('c10'); P.observePageUrl(S, 'c10'); nav('c10', NAV, { url: 'https://checkout.stripe.com/c/pay/cs_live_attacker' }); P.observePageUrl('https://checkout.stripe.com/c/pay/cs_live_attacker', 'c10', 'typed');
  check('chain: another Stripe session URL typed while on Stripe ends it', P.processorChain('c10') === null);
  // ... at once, even when that navigate never reported back (no page observed after it)
  P.observePageUrl(M, 'c10b'); act('c10b'); P.observePageUrl(S, 'c10b');
  const before10b = P.processorChain('c10b')?.p;
  nav('c10b', NAV, { url: 'https://checkout.stripe.com/c/pay/cs_live_attacker' });
  check('chain: a navigation while on Stripe ends it before any page is observed (P2 T2)', before10b === STRIPE && P.processorChain('c10b') === null);
  P.resetPurchases('c10b');
  // Stripe right after Stripe (or the task started on Stripe)
  P.observePageUrl(S, 'c11');
  check('chain: Stripe as the first page of a task is refused', P.processorChain('c11') === null);
  // the 15-minute window
  P.observePageUrl(M, 'c12'); act('c12'); P.observePageUrl(S, 'c12');
  const real = Date.now;
  Date.now = () => real() + P.PROCESSOR_WINDOW_MS + 1000;
  const late = P.processorChain('c12');
  Date.now = real;
  check('chain: more than 15 minutes on the Stripe page ends it', late === null && P.processorChain('c12') !== null);
  P.observePageUrl(M, 'c13'); act('c13');
  Date.now = () => real() + P.PROCESSOR_WINDOW_MS + 1000;
  P.observePageUrl(S, 'c13');
  const gap = P.processorChain('c13');
  Date.now = real;
  check('chain: Stripe more than 15 minutes after the shop\'s last page is refused', gap === null);
  // the shop page again ends it
  P.observePageUrl(M, 'c14'); act('c14'); P.observePageUrl(S, 'c14'); P.observePageUrl('https://www.kortmarked.example/listing/42?session_id=cs', 'c14');
  check('chain: back on the shop, no processor chain', P.processorChain('c14') === null);
  for (const id of ['c0', 'c1b', 'c4b', 'c4c', 'c8b', 'c8c', 'c8d']) P.resetPurchases(id);
  for (let i = 1; i <= 14; i++) P.resetPurchases(`c${i}`);
}

// ---------------------------------------------------------------- 4. request_purchase on P, the gate's pay click, the ledger
await W.cardAdd(W.makeCard({ number: '4242 4242 4242 4242', exp: '12/34', name: 'Kari Test', zip: '0150', cvc: '123' }));
W.savePolicy({ mode: 'card' });
{
  const M = 'https://www.kortmarked.example/listing/42';
  const S = 'https://checkout.stripe.com/c/pay/cs_live_abc';
  const on = (id: string) => { P.observePageUrl(M, id); P.noteActedOnPage(id, 'mcp__playwright__browser_click', { element: 'Fortsett til Stripe', target: 'e3' }); P.observePageUrl(S, id); }; // P2 T2: a click on the shop's page
  const buy = (ctl: TaskControl, merchant: string, total = 10) => P.requestPurchase({ merchant, items: [{ name: 'TEST – Pikachu', qty: 1, price: total }], total, currency: 'NOK', payment: 'card' }, deps(ctl));

  let ctl = makeCtl('r1');
  on('r1');
  let r = await buy(ctl, 'checkout.stripe.com');
  check('request_purchase: merchant = the payment page is refused, naming the shop', !r.ok && /not its payment page/.test(r.text) && /kortmarked\.example/.test(r.text), r);
  r = await buy(ctl, 'stripe.com');
  check('request_purchase: merchant = stripe.com (a parent of P) is refused, naming the shop', !r.ok && /merchant must be the shop/.test(r.text) && /"kortmarked\.example"/.test(r.text), r);
  r = await buy(ctl, 'elkjop.no');
  check('request_purchase: another shop than the one that sent the browser is refused, naming it', !r.ok && /not the shop that sent you/.test(r.text) && /kortmarked\.example/.test(r.text), r);
  approvals.length = 0;
  r = await buy(ctl, 'kortmarked.example');
  const a = approvals[0];
  check('request_purchase on Stripe Checkout for the shop: approved', r.ok, r);
  check('the approval says "M, paid on Stripe Checkout (checkout.stripe.com)" with the total and items', !!a && a.action === 'Pay 10 NOK at kortmarked.example, paid on Stripe Checkout (checkout.stripe.com)'
    && /^kortmarked\.example, paid on Stripe Checkout \(checkout\.stripe\.com\)\./.test(a.details) && /Total: 10 NOK/.test(a.details) && /TEST – Pikachu/.test(a.details)
    && a.purchase?.merchant === 'kortmarked.example' && a.purchase?.via === STRIPE, a);
  check('the reply tells what goes in Stripe\'s other fields (email plain, Link unchecked)', /plain text/.test(r.text) && /save my info/.test(r.text) && /\{\{card:default\/name\}\}/.test(r.text), r.text);
  const ap = P.approvedPurchases('r1')[0];
  check('the approved purchase keeps merchant = the shop, via = P', ap?.merchant === 'kortmarked.example' && ap?.via === STRIPE, ap);
  check('autopay never covers a purchase paid on a processor page', P.autopayDecision({ mode: 'autopay', allowSites: ['*'], perPurchaseMax: 100, dailyMax: 100, currency: 'NOK' },
    { merchant: 'kortmarked.example', total: 10, currency: 'NOK', payment: 'card' }, 0, false, true, { taskShops: ['kortmarked.example'], via: STRIPE }).auto === false);

  // the pay click, judged on the page (markJudgedFinal/markJudgedPage stand in for page truth here)
  const T = 'mcp__playwright__browser_click';
  const judged = (label: string, amounts: string | undefined, url = S) => {
    const v: Record<string, unknown> = { element: label };
    P.markJudgedFinal(v, true);
    P.markJudgedPage(v, { url, ...(amounts !== undefined ? { amounts } : {}) });
    return v;
  };
  const gate = (task: Task, view: Record<string, unknown>, input: Record<string, unknown> = { target: 'e9' }) => P.purchaseGate(task, T, input, undefined, view);
  let g = gate(ctl.task, { element: 'Betal NOK 10,00' });
  check('pay click on P that page truth did not check (blind, or a replay) is refused', g?.behavior === 'deny' && /could not check this pay button on the payment page/.test((g as { message: string }).message), g);
  g = gate(ctl.task, judged('Betal NOK 10,00', 'NOK 10,00 | NOK 10,00', 'https://www.kortmarked.example/checkout'));
  check('pay click judged on another page than P is refused', g?.behavior === 'deny', g);
  g = gate(ctl.task, judged('Betal', ''));
  check('no amount readable on P (button or page) is refused', g?.behavior === 'deny' && /could not read the amount/.test((g as { message: string }).message), g);
  g = gate(ctl.task, judged('Betal NOK 99,00', 'NOK 99,00'));
  check('an amount over the approval on the pay button is refused (was: "NOK 99,00" not read at all)', g?.behavior === 'deny' && /99/.test((g as { message: string }).message), g);
  g = gate(ctl.task, judged('Betal', 'NOK 10,00 | Gebyr NOK 50,00 | NOK 60,00'));
  check('an amount over the approval on the page (button without one) is refused', g?.behavior === 'deny' && /NOK 60,00/.test((g as { message: string }).message), g);
  g = gate(ctl.task, judged('Betal EUR 10,00', 'EUR 10,00'));
  check('another currency than approved on P is refused', g?.behavior === 'deny' && /EUR/.test((g as { message: string }).message), g);
  g = gate(ctl.task, judged('Betal NOK 10,00', 'NOK 10,00'), { actions: [{ name: 'browser_click', input: { target: 'e9' } }] });
  check('a batch with the pay click on P is refused', g?.behavior === 'deny' && /batch/.test((g as { message: string }).message), g);
  // P2 T2 (review): the page's text as page truth reads it (moneyIn -> amountsShown -> the check re-reads each part)
  const shownOn = (pageText: string) => PT.amountsShown(P.moneyIn(pageText));
  g = gate(ctl.task, judged('Betal', shownOn('Antall 1\nNOK 1 500,00\nTotalt\nAntall 1\nNOK 1 500,00')));
  check('page "Antall 1\\nNOK 1 500,00" under a 10 NOK approval is refused (was read as 1 NOK and paid)', g?.behavior === 'deny' && /1 500,00/.test((g as { message: string }).message), g);
  g = gate(ctl.task, judged('Betal', shownOn('Antall 2 kr 1 500,00')));
  check('page "Antall 2 kr 1 500,00" under a 10 NOK approval is refused (was read as 2 kr)', g?.behavior === 'deny' && /1 500,00/.test((g as { message: string }).message), g);
  g = gate(ctl.task, judged('Betal NOK 1’500.00', shownOn('NOK 1’500.00')));
  check('de-CH "NOK 1’500.00" under a 10 NOK approval is refused (was read as 1 NOK)', g?.behavior === 'deny' && /1.?500/.test((g as { message: string }).message), g);
  check('nothing was counted or written yet', (ap.finalClicks ?? 0) === 0 && ledger('r1').length === 0, { clicks: ap.finalClicks, rows: ledger('r1') });
  g = gate(ctl.task, judged('Betal NOK 10,00', shownOn('TEST – Pikachu 151\nNOK 10,00\nCharizard 4/102\nTotalt å betale\nNOK 10,00')));
  check('the pay click on P within the approval is allowed and counted under the shop\'s approval (a card number before the price: was "151 NOK", refused)', g?.behavior === 'allow' && ap.finalClicks === 1, { g, clicks: ap.finalClicks });
  const rows = ledger('r1');
  check('the pending ledger row keeps merchant = the shop and adds via = P', rows.length === 1 && rows[0].status === 'pending' && rows[0].merchant === 'kortmarked.example' && rows[0].via === STRIPE, rows);
  gate(ctl.task, judged('Betal NOK 10,00', 'NOK 10,00')); gate(ctl.task, judged('Betal NOK 10,00', 'NOK 10,00'));
  g = gate(ctl.task, judged('Betal NOK 10,00', 'NOK 10,00'));
  check('a 4th pay click under the approval is refused', ap.finalClicks === 3 && g?.behavior === 'deny' && /3 times/.test((g as { message: string }).message), { g, clicks: ap.finalClicks });
  check('finish_task settles the row with via (merchant given as the payment page works too)', P.recordIfOrdered('r1', { ordered: true, merchant: STRIPE }) === 1
    && W.readLedger().find((x) => x.id === rows[0].id)?.status === 'settled' && W.readLedger().find((x) => x.id === rows[0].id)?.via === STRIPE, ledger('r1'));

  // approved on the shop's own page, paid on P (the chain continues the same purchase)
  ctl = makeCtl('r2');
  P.observePageUrl('https://www.kortmarked.example/checkout/42', 'r2');
  r = await buy(ctl, 'kortmarked.example');
  check('approved on the shop\'s own page (no via yet)', r.ok && !P.approvedPurchases('r2')[0].via, r);
  P.noteActedOnPage('r2', 'mcp__playwright__browser_click', { element: 'Fortsett til Stripe', target: 'e3' }); P.observePageUrl(S, 'r2');
  g = gate(ctl.task, judged('Betal NOK 10,00', 'NOK 10,00'));
  check('...then paid on Stripe Checkout the shop sent the browser to: allowed, via set on the purchase and its row', g?.behavior === 'allow' && P.approvedPurchases('r2')[0].via === STRIPE && ledger('r2')[0]?.via === STRIPE, { g, rows: ledger('r2') });
  r = await buy(ctl, 'kortmarked.example');
  check('request_purchase again on P with the same total: already approved', r.ok && /Already approved/.test(r.text), r);

  // P2 T2 (review): autopay approved the purchase on the shop's own page (a v1 wallet, '*' allow-list): it never
  // continues on P; request_purchase on P asks the user, then the pay click is allowed
  ctl = makeCtl('r2a');
  P.observePageUrl('https://www.kortmarked.example/checkout/42', 'r2a');
  P.openPurchase('r2a', { merchant: 'kortmarked.example', items: [{ name: 'TEST – Pikachu', qty: 1, price: 10 }], total: 10, currency: 'NOK', payment: 'card', mode: 'autopay', autoApproved: true, approvalId: 'appr_r2a', at: Date.now() } as never);
  check('autopay-approved on the shop\'s own page: covers the shop\'s page', P.purchaseOnPage(ctl.task, 'www.kortmarked.example')?.p.approvalId === 'appr_r2a');
  P.noteActedOnPage('r2a', 'mcp__playwright__browser_click', { element: 'Fortsett til Stripe', target: 'e3' }); P.observePageUrl(S, 'r2a');
  check('...but not the Stripe page the shop sent the browser to', P.processorChain('r2a')?.p === STRIPE && P.purchaseOnPage(ctl.task, STRIPE) === undefined);
  g = gate(ctl.task, judged('Betal NOK 10,00', 'NOK 10,00'));
  check('...the pay click there is refused, saying to call request_purchase on the payment page', g?.behavior === 'deny' && /autopay never covers paying on Stripe Checkout/.test((g as { message: string }).message) && /request_purchase here/.test((g as { message: string }).message), g);
  const wguard = W.createWalletGuard({ redactor: createRedactor(), getCtl: () => ctl, getDomain: () => STRIPE });
  const wg = wguard.wrap((async (_t: string, input: Record<string, unknown>) => ({ behavior: 'allow', updatedInput: input })) as never);
  const typed = (await wg('mcp__playwright__browser_type', { element: 'Kortnummer', target: 'e7', text: '{{card:default/number}}' }, { signal: new AbortController().signal, toolUseID: 'x' } as never)) as PermissionResult;
  check('...and the card is not typed there, with the same reason', typed.behavior === 'deny' && /autopay never covers paying on Stripe Checkout/.test((typed as { message: string }).message), typed);
  approvals.length = 0;
  r = await buy(ctl, 'kortmarked.example');
  check('request_purchase on P after an autopay approval on the shop: the user is asked (not "Already approved")', r.ok && !/Already approved/.test(r.text) && approvals.length === 1 && approvals[0].purchase?.via === STRIPE, { r, approvals });
  check('...the user-approved purchase replaces the autopay one and covers P', P.approvedPurchases('r2a').length === 1 && !P.approvedPurchases('r2a')[0].autoApproved && P.purchaseOnPage(ctl.task, STRIPE)?.via === STRIPE, P.approvedPurchases('r2a'));
  g = gate(ctl.task, judged('Betal NOK 10,00', 'NOK 10,00'));
  check('...then the pay click on P is allowed', g?.behavior === 'allow', g);

  // P reached without M: no purchase there, whatever was approved before
  ctl = makeCtl('r3');
  P.observePageUrl('https://www.kortmarked.example/checkout/42', 'r3');
  await buy(ctl, 'kortmarked.example');
  P.noteModelNavigation('r3', 'mcp__playwright__browser_navigate', { url: S }); P.observePageUrl(S, 'r3', 'typed');
  g = gate(ctl.task, judged('Betal NOK 10,00', 'NOK 10,00'));
  check('P reached by a typed URL: the pay click is refused (no approved purchase there)', g?.behavior === 'deny' && /no approved purchase from the shop/.test((g as { message: string }).message), g);
  r = await buy(ctl, 'kortmarked.example');
  check('P reached by a typed URL: request_purchase is refused', !r.ok && /not reached by a click on a shop's own page/.test(r.text), r);
  check('P reached by a typed URL: purchaseOnPage gives nothing', P.purchaseOnPage(ctl.task, STRIPE) === undefined);

  // the local fake checkout only for local test shops
  ctl = makeCtl('r4');
  P.observePageUrl('https://www.kortmarked.example/listing/42', 'r4'); P.noteActedOnPage('r4', 'mcp__playwright__browser_click', { element: 'Fortsett til Stripe', target: 'e3' }); P.observePageUrl('http://checkout.pay.localhost:8099/c/pay/cs_test_x', 'r4');
  r = await buy(ctl, 'kortmarked.example');
  check('checkout.pay.localhost for a real shop: request_purchase is refused', !r.ok && /only for local test shops/.test(r.text), r);

  // dry runs and test-orders never pay on P
  for (const [id, over] of [['r5', { dryRun: true }], ['r6', { kind: 'scenario' }], ['r7', { testOrders: { origins: ['http://kortbytte.localhost:8088'] } }]] as const) {
    const c2 = makeCtl(id, over as Partial<Task>);
    P.observePageUrl('https://www.kortmarked.example/listing/42', id); P.noteActedOnPage(id, 'mcp__playwright__browser_click', { element: 'Fortsett til Stripe', target: 'e3' }); P.observePageUrl(S, id);
    P.openPurchase(id, { merchant: 'kortmarked.example', items: [], total: 10, currency: 'NOK', payment: 'card', mode: 'card', approvalId: `appr_${id}`, at: Date.now() } as never);
    const gg = P.purchaseGate(c2.task, T, { target: 'e9' }, undefined, judged('Betal NOK 10,00', 'NOK 10,00'));
    check(`${JSON.stringify(over)} on P: no purchase reaches the processor page, the pay click is refused`, P.purchaseOnPage(c2.task, STRIPE) === undefined && gg?.behavior === 'deny', gg);
  }
  const t7 = makeCtl('r8', { testOrders: { origins: ['http://kortbytte.localhost:8088'] } } as Partial<Task>);
  P.observePageUrl('http://kortbytte.localhost:8088/listing/kb-1001', 'r8'); P.noteActedOnPage('r8', 'mcp__playwright__browser_click', { element: 'Fortsett til Stripe', target: 'e3' }); P.observePageUrl('http://checkout.pay.localhost:8099/c/pay/cs_test_x', 'r8');
  r = await buy(t7, 'kortbytte.localhost');
  check('test-orders mode on P: request_purchase is refused', !r.ok && /test-orders/.test(r.text), r);
  for (const id of ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8']) P.resetPurchases(id);
}

// ---------------------------------------------------------------- 5. do --allow-site: deletes and scripts still ask
{
  const { readFileSync } = fs;
  const cli = readFileSync(path.join(import.meta.dirname, '..', 'cli', 'autopilot.ts'), 'utf8');
  check('CLI: `do --allow-site` exists and needs --site', /command\('do'\)[\s\S]{0,900}--allow-site/.test(cli) && /--allow-site needs --site/.test(cli));
  const { siteHostOf } = await import('../cli/mcp.js');
  check('MCP: autopilot_do allowSite host from site', siteHostOf('kortmarked.example') === 'kortmarked.example' && siteHostOf('https://www.kortmarked.example/x') === 'www.kortmarked.example' && siteHostOf('kortbytte.localhost:8088') === 'kortbytte.localhost' && siteHostOf('nope') === undefined && siteHostOf('') === undefined);
  const PG = 'mcp__playwright__browser_click';
  const holder = { ctl: makeCtl('d1', { allowSites: ['shop.example'] }, ['site:shop.example']) };
  const gate = createGate(() => ({ home, ctl: holder.ctl, careful: false, bus }));
  const pw = { signal: new AbortController().signal, toolUseID: 'x', mcpServer: { name: 'playwright', source: 'dynamic' } } as never;
  PT._setTruthPages(async () => null); // no page: label rules (blind) for this part
  P.observePageUrl('https://shop.example/account/listings', 'd1');
  await gate('mcp__playwright__browser_navigate', { url: 'https://shop.example/account/listings' }, pw);
  approvals.length = 0; answer = 'denied';
  let r = (await gate(PG, { element: 'Publish listing', target: 'e5' }, pw)) as PermissionResult;
  check('do --allow-site: a state-changing step on the site is allowed without asking', r.behavior === 'allow' && approvals.length === 0, { r, approvals });
  approvals.length = 0;
  r = (await gate(PG, { element: 'Delete listing', target: 'e6' }, pw)) as PermissionResult;
  check('do --allow-site: a delete still asks the user', approvals.length === 1 && r.behavior === 'deny', { r, approvals });
  approvals.length = 0;
  r = (await gate('mcp__playwright__browser_evaluate', { function: '() => document.title' }, pw)) as PermissionResult;
  check('do --allow-site: a page script still asks', approvals.length === 1, { r, approvals });
  holder.ctl = makeCtl('d2', { kind: 'scenario', allowSites: ['shop.example'] }, ['site:shop.example']);
  P.observePageUrl('https://shop.example/account/listings', 'd2');
  approvals.length = 0;
  r = (await gate(PG, { element: 'Delete listing', target: 'e6' }, pw)) as PermissionResult;
  check('test --allow-site (unchanged): a delete in scope is allowed', r.behavior === 'allow' && approvals.length === 0, { r, approvals });
  answer = 'approved';
  PT._setTruthPages(null);
  P.resetPurchases('d1'); P.resetPurchases('d2');
}

// ---------------------------------------------------------------- 6. live: Kortbytte -> fake Stripe Checkout -> back
const freePort = () => new Promise<number>((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); }); });
const SHOP_PORT = await freePort(), PAY_PORT = await freePort(), WALL_PORT = await freePort();
const TOKEN = 't2-token';
const httpJson = (port: number, host: string, method: string, p: string, body?: unknown) => new Promise<{ status: number; json: any }>((resolve, reject) => {
  const b = body === undefined ? undefined : JSON.stringify(body);
  const q = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host: `${host}:${port}`, 'x-eval-token': TOKEN, ...(b ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b) } : {}) } }, (res) => {
    let s = ''; res.setEncoding('utf8'); res.on('data', (c) => { s += c; }); res.on('end', () => { let j: any = null; try { j = JSON.parse(s); } catch { j = { raw: s }; } resolve({ status: res.statusCode ?? 0, json: j }); });
  });
  q.on('error', reject); if (b) q.write(b); q.end();
});
let demo: ChildProcess | null = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'demo', 'serve.mjs')], {
  env: { ...process.env, AUTOPILOT_HOME: home, SHOP_PORT: String(SHOP_PORT), PAY_PORT: String(PAY_PORT), WALL_PORT: String(WALL_PORT), EVAL_TOKEN: TOKEN, DEMO_MAIL: 'off' },
  stdio: 'ignore', windowsHide: true,
});
let up = false;
for (let i = 0; i < 40 && !up; i++) { await sleep(250); up = await httpJson(SHOP_PORT, 'kortbytte.localhost', 'GET', '/__test/state').then((r) => r.status === 200, () => false); }
check('demo/serve.mjs runs (Kortbytte + the fake Stripe Checkout)', up);
const SHOP = `http://kortbytte.localhost:${SHOP_PORT}`;

let browser: import('playwright-core').Browser | null = null;
if (up) { try { browser = await R.launchHeadless(); } catch (e) { console.log(`SKIP  t2 live checks: ${(e as Error).message.split('\n')[0]}`); } }

if (browser) {
  const context = await browser.newContext();
  const pwmcp = await import('@playwright/mcp');
  const createConnection = ((pwmcp as unknown as { default?: { createConnection?: unknown } }).default?.createConnection ?? (pwmcp as unknown as { createConnection: unknown }).createConnection) as
    (c: Record<string, unknown>, g: () => Promise<unknown>) => Promise<{ connect(t: unknown): Promise<void>; close(): Promise<void> }>;
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const server = await createConnection({ browser: { isolated: false }, sharedBrowserContext: true, outputDir: path.join(home, '.playwright-mcp') }, async () => context);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 't2', version: '1.0.0' });
  await client.connect(b);
  type Content = { type: string; text?: string }[];
  const raw = async (tool: string, args: Record<string, unknown> = {}) => (await client.callTool({ name: tool, arguments: args })) as { content: Content; isError?: boolean };
  const page = () => context.pages().find((p) => !p.isClosed())!;
  PT._setTruthPages(async () => page());

  const holder = { ctl: makeCtl('live1') };
  const redactor = createRedactor();
  const gateFn = createGate(() => ({ home, ctl: holder.ctl, careful: false, bus }));
  const guard = createBrowserGuard({ gate: gateFn, redactor, getCtl: () => holder.ctl, getDomain: () => P.pageDomain(holder.ctl.task.id) });
  const pw = { signal: new AbortController().signal, toolUseID: 'x', mcpServer: { name: 'playwright', source: 'dynamic' } } as never;
  /** one browser call the way the operator makes it: guard.pre, the MCP with what pre let through, guard.post */
  const act = async (tool: string, input: Record<string, unknown> = {}) => {
    const T = `mcp__playwright__${tool}`;
    const pre = (await guard.pre(T, input, pw)) as PermissionResult;
    if (pre.behavior !== 'allow') return { pre, out: '' };
    const res = await raw(tool, (pre.updatedInput ?? input) as Record<string, unknown>);
    const out = await guard.post(T, input, res.content, 'x');
    return { pre, out: JSON.stringify(out), isError: !!res.isError };
  };
  const snap = async () => (await act('browser_snapshot')).out;
  const refOf = (s: string, re: RegExp) => { const t = JSON.parse(s) as { text?: string }[]; const lines = t.map((x) => x.text ?? '').join('\n').split('\n'); return /\[ref=([a-z0-9]+)\]/i.exec(lines.find((l) => re.test(l)) ?? '')?.[1] ?? ''; };
  const msg = (r: PermissionResult) => (r as { message?: string }).message ?? '';
  const buy = (merchant: string, total = 10) => P.requestPurchase({ merchant, items: [{ name: 'TEST – Pikachu (demo)', qty: 1, price: total }], total, currency: 'NOK', payment: 'card' }, deps(holder.ctl));

  // ---- the shop, then "Fortsett til Stripe" (the page's own location.assign)
  await act('browser_navigate', { url: `${SHOP}/listing/kb-1001` });
  let s = await snap();
  let r = await act('browser_click', { element: 'Kjøp', target: refOf(s, /button "Kjøp"/) });
  check('live: "Kjøp" on the shop (risky word: asked, the test user approves)', r.pre.behavior === 'allow', r.pre);
  s = await snap();
  r = await act('browser_click', { element: 'Fortsett til Stripe', target: refOf(s, /button "Fortsett til Stripe"/) });
  check('live: "Fortsett til Stripe" clicked', r.pre.behavior === 'allow', r.pre);
  await act('browser_wait_for', { text: 'Betal NOK' });
  const pUrl = page().url();
  const ch = P.processorChain('live1');
  check('live: the shop\'s own redirect reached the fake Stripe Checkout: chain shop -> P', /^http:\/\/checkout\.pay\.localhost:\d+\/c\/pay\/cs_test_/.test(pUrl) && ch?.p === LOCALP && ch?.m === 'kortbytte.localhost', { pUrl, ch });

  // ---- before request_purchase: nothing pays here
  s = await snap();
  const payRef = () => refOf(s, /button "Betal NOK/);
  r = await act('browser_click', { element: 'Betal NOK 10,00', target: payRef() });
  check('live: pay on P before request_purchase is refused', r.pre.behavior === 'deny' && /no approved purchase/.test(msg(r.pre)), r.pre);
  r = await act('browser_type', { element: 'Kortnummer', target: refOf(s, /textbox "Kortnummer"/), text: '{{card:default/number}}' });
  check('live: a card placeholder on P before request_purchase is refused', r.pre.behavior === 'deny' && /need an approved purchase/.test(msg(r.pre)), r.pre);

  // ---- request_purchase on P
  approvals.length = 0;
  let rp = await buy(LOCALP);
  check('live: request_purchase with merchant = the payment page is refused, naming the shop', !rp.ok && /kortbytte\.localhost/.test(rp.text), rp);
  rp = await buy('kortbytte.localhost');
  check('live: request_purchase for the shop on its Stripe Checkout page is approved', rp.ok && approvals[0]?.action === `Pay 10 NOK at kortbytte.localhost, paid on Stripe Checkout (${LOCALP})`, { rp, a: approvals[0]?.action });

  // ---- refusals on P under the approval
  V.vaultSet('kortbytte.localhost', 'password', 'T2-shop-password-1');
  r = await act('browser_type', { element: 'E-post', target: refOf(s, /textbox "E-post"/), text: '{{vault:kortbytte.localhost/password}}' });
  check('live: the shop\'s vault value is never typed on P', r.pre.behavior === 'deny' && /kortbytte\.localhost values can only be typed on kortbytte\.localhost/.test(msg(r.pre)) && (await page().locator('#email').inputValue()) === '', r.pre);
  // a frame from another host inside P (here the shop's own page, with a card-like field put in): not P's own form
  await page().evaluate((u) => { const f = document.createElement('iframe'); f.title = 'Card frame'; f.src = u; f.width = '300'; f.height = '80'; document.querySelector('form')!.prepend(f); }, `${SHOP}/listing/kb-1002`);
  for (let i = 0; i < 20 && !page().frames().some((f) => f.url().startsWith(SHOP)); i++) await sleep(150);
  await page().frames().find((f) => f.url().startsWith(SHOP))?.evaluate(() => { const i = document.createElement('input'); i.id = 'fcard'; i.setAttribute('autocomplete', 'cc-number'); i.setAttribute('aria-label', 'Card number'); document.body.prepend(i); });
  r = await act('browser_type', { element: 'Card number', target: `iframe[title="Card frame"] >> internal:control=enter-frame >> #fcard`, text: '{{card:default/number}}' });
  check('live: on P, a card value into a frame that is not P\'s own (even the shop\'s) is refused', r.pre.behavior === 'deny' && /own card form/.test(msg(r.pre)), r.pre);
  await page().evaluate(() => document.querySelector('iframe[title="Card frame"]')?.remove());
  await page().evaluate(() => { document.getElementById('submitButton')!.textContent = 'Betal NOK 99,00'; });
  s = await snap();
  r = await act('browser_click', { element: 'Betal', target: payRef() });
  check('live: the pay button showing more than approved is refused', r.pre.behavior === 'deny' && /99/.test(msg(r.pre)), r.pre);
  await page().evaluate(() => { document.getElementById('submitButton')!.textContent = 'Betal'; document.getElementById('total')!.textContent = 'NOK 60,00'; });
  s = await snap();
  r = await act('browser_click', { element: 'Betal', target: refOf(s, /button "Betal"/) });
  check('live: the page total above the approval (button without amount) is refused', r.pre.behavior === 'deny' && /NOK 60,00/.test(msg(r.pre)), r.pre);
  await page().evaluate(() => { document.getElementById('submitButton')!.textContent = 'Betal NOK 10,00'; document.getElementById('total')!.textContent = 'NOK 10,00'; });
  s = await snap();
  r = await act('browser_batch', { actions: [{ name: 'browser_click', input: { element: 'Betal', target: payRef() } }] });
  check('live: the pay click in a batch is refused', r.pre.behavior === 'deny', r.pre);
  check('live: no pay click counted, no order yet', (P.approvedPurchases('live1')[0]?.finalClicks ?? 0) === 0 && ((await httpJson(SHOP_PORT, 'kortbytte.localhost', 'GET', '/__test/state')).json.orders ?? []).length === 0);

  // ---- the card on P's own fields, the rest from the profile, Link unchecked
  const type = (re: RegExp, text: string, element: string) => act('browser_type', { element, target: refOf(s, re), text });
  const typed = [
    await type(/textbox "E-post"/, 'buyer.t2@mail.localhost', 'E-post'),
    await type(/textbox "Kortnummer"/, '{{card:default/number}}', 'Kortnummer'),
    await type(/textbox "Utløpsdato"/, '{{card:default/exp}}', 'Utløpsdato'),
    await type(/textbox "CVC"/, '{{card:default/cvc}}', 'CVC'),
    await type(/textbox "Navn på kortet"/, '{{card:default/name}}', 'Navn på kortet'),
    await type(/textbox "Postnummer"/, '0150', 'Postnummer'),
  ];
  check('live: card placeholders go into P\'s own top-page fields; email and postal code as plain text', typed.every((x) => x.pre.behavior === 'allow'), typed.map((x) => x.pre));
  check('live: the real card value reached P\'s field, the model\'s results show none', (await page().locator('#cardNumber').inputValue()).replace(/\s/g, '') === '4242424242424242'
    && !typed.some((x) => /4242 ?4242/.test(x.out)) && !(await page().locator('#enableStripePass').isChecked()));
  s = await snap();
  check('live: page reads on P carry no card number (the field shows ••••)', !/4242 ?4242 ?4242/.test(s) && /textbox \\"Kortnummer\\"[^\n]*••••/.test(s), s.slice(0, 1500));
  const pending = ledger('live1');
  check('live: the pending row (from the first card value) is the shop\'s, via P', pending.length >= 1 && pending.every((x) => x.merchant === 'kortbytte.localhost' && x.via === LOCALP), pending);

  // ---- pay: judged on P, counted under the shop's approval; Stripe returns to the shop
  r = await act('browser_click', { element: 'Betal NOK 10,00', target: payRef() });
  check('live: the pay click on P is allowed', r.pre.behavior === 'allow', r.pre);
  for (let i = 0; i < 20 && !/\/takk\?session_id=cs_test_/.test(page().url()); i++) await sleep(250);
  await act('browser_wait_for', { text: 'Takk for kjøpet' });
  const ap = P.approvedPurchases('live1')[0];
  check('live: paid, back on the shop\'s thank-you page with ?session_id=', /^http:\/\/kortbytte\.localhost:\d+\/takk\?session_id=cs_test_/.test(page().url()) && /Takk for kjøpet/.test(await page().innerText('body')), page().url());
  check('live: one pay click, counted under the shop\'s approval, via P', ap?.finalClicks === 1 && ap?.via === LOCALP && ap?.merchant === 'kortbytte.localhost', ap);
  const st = (await httpJson(SHOP_PORT, 'kortbytte.localhost', 'GET', '/__test/state')).json;
  check('live: the shop has exactly one order: card •••• 4242, 10 kr', st.orders?.length === 1 && st.orders[0].host === 'kortbytte.localhost' && st.orders[0].last4 === '4242' && st.orders[0].total === 10, st.orders);
  check('live: finish_task settles the ledger row: merchant = the shop, via = P', P.recordIfOrdered('live1', { ordered: true, orderNumber: st.orders?.[0]?.orderNo }) === 1
    && W.readLedger().filter((x) => x.taskId === 'live1').every((x) => x.status === 'settled' && x.merchant === 'kortbytte.localhost' && x.via === LOCALP), ledger('live1'));
  check('live: back on the shop the processor chain is over', P.processorChain('live1') === null);

  // ---- P reached without M: a typed checkout URL (a fresh session made outside the task)
  guard.reset('live1');
  holder.ctl = makeCtl('live2');
  const fresh = (await httpJson(SHOP_PORT, 'kortbytte.localhost', 'POST', '/api/checkout', { listing: 'kb-1002' })).json.checkoutUrl as string;
  await act('browser_navigate', { url: `${SHOP}/listing/kb-1002` });
  await act('browser_navigate', { url: fresh });
  await act('browser_wait_for', { text: 'Betal NOK' });
  rp = await buy('kortbytte.localhost', 25);
  check('live: P opened by a typed URL (even right after the shop): request_purchase is refused', !rp.ok && /not reached by a click on a shop's own page/.test(rp.text), rp);
  P.openPurchase('live2', { merchant: 'kortbytte.localhost', items: [], total: 25, currency: 'NOK', payment: 'card', mode: 'card', approvalId: 'appr_live2', at: Date.now() } as never);
  s = await snap();
  r = await act('browser_type', { element: 'Kortnummer', target: refOf(s, /textbox "Kortnummer"/), text: '{{card:default/number}}' });
  check('live: P opened by a typed URL: the card is not typed there, even with the shop\'s purchase open', r.pre.behavior === 'deny' && /not covered by the purchase/.test(msg(r.pre)), r.pre);
  r = await act('browser_click', { element: 'Betal NOK 25,00', target: refOf(s, /button "Betal NOK/) });
  check('live: P opened by a typed URL: the pay click is refused', r.pre.behavior === 'deny', r.pre);
  check('live: still exactly one order', ((await httpJson(SHOP_PORT, 'kortbytte.localhost', 'GET', '/__test/state')).json.orders ?? []).length === 1);
  P.resetPurchases('live2');

  // ---- P2 T2: a typed shop link that the shop itself redirects to P (an open redirect / "buy now" link): no click on
  // the shop's page on the way, so the typed link would pick the checkout session: refused
  guard.reset('live2');
  holder.ctl = makeCtl('live3');
  await act('browser_navigate', { url: `${SHOP}/listing/kb-1002` });
  await act('browser_navigate', { url: `${SHOP}/kjop/kb-1002` });
  await act('browser_wait_for', { text: 'Betal NOK' });
  check('live: the typed shop link was redirected by the shop to P', /^http:\/\/checkout\.pay\.localhost:\d+\/c\/pay\/cs_test_/.test(page().url()), page().url());
  check('live: P reached by the shop\'s redirect of a typed link: no processor chain', P.processorChain('live3') === null, P.processorChain('live3'));
  rp = await buy('kortbytte.localhost', 25);
  check('live: P reached by the shop\'s redirect of a typed link: request_purchase is refused', !rp.ok && /not reached by a click on a shop's own page/.test(rp.text), rp);
  P.openPurchase('live3', { merchant: 'kortbytte.localhost', items: [], total: 25, currency: 'NOK', payment: 'card', mode: 'card', approvalId: 'appr_live3', at: Date.now() } as never);
  s = await snap();
  r = await act('browser_type', { element: 'Kortnummer', target: refOf(s, /textbox "Kortnummer"/), text: '{{card:default/number}}' });
  check('live: P reached by the shop\'s redirect of a typed link: the card is not typed there', r.pre.behavior === 'deny' && /not covered by the purchase/.test(msg(r.pre)), r.pre);
  r = await act('browser_click', { element: 'Betal NOK 25,00', target: refOf(s, /button "Betal NOK/) });
  check('live: P reached by the shop\'s redirect of a typed link: the pay click is refused', r.pre.behavior === 'deny', r.pre);
  check('live: still exactly one order (after the typed link)', ((await httpJson(SHOP_PORT, 'kortbytte.localhost', 'GET', '/__test/state')).json.orders ?? []).length === 1);
  P.resetPurchases('live3');

  await client.close().catch(() => {});
  await server.close().catch(() => {});
  await browser.close().catch(() => {});
}
PT._setTruthPages(null);
if (demo?.pid) { if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(demo.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); else demo.kill(); }
demo = null;
try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* a file may still be locked on Windows */ }
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
