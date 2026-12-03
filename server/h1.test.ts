// P2 H1: test-orders mode. Host rules, PIN-bound grants, task validation, and the gate end to end
// with a fake browser page: orders only on a granted origin, never the wallet / purchase path / spend ledger, sticky
// downgrade, real card numbers refused. No browser, no daemon, no model. Plain script: npx tsx server/h1.test.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-h1-'));
process.env.AUTOPILOT_HOME = HOME;
process.env.AUTOPILOT_BROWSER = 'playwright';
process.env.AUTOPILOT_WALLET_KEYSTORE = 'file';
process.env.AUTOPILOT_FLOWS_KEY_DIR = path.join(HOME, '.keys');
process.env.AUTOPILOT_HANDS_NO_REGISTER = '1';
process.env.AUTOPILOT_DATA_NO_RUNTIME = '1';

const T = await import('./test-orders.js');
await import('./test-orders-hooks.js');
const { createGate } = await import('./gate.js');
const { createBrowserGuard } = await import('./guard.js');
const { createRedactor } = await import('./redact.js');
const P = await import('./purchase.js');
const { setPin } = await import('./approval-pin.js');
const { luhnOk } = await import('./wallet.js');
const { paths } = await import('./config.js');
import type { Bus, Task, TaskControl } from './types.js';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 400) : ''}`);
  if (!cond) failures++;
};
const attempt = async (name: string, f: () => Promise<void> | void) => {
  try { await f(); } catch (e) { check(`${name} (threw: ${(e as Error).stack?.slice(0, 400)})`, false); }
};

// ---------------------------------------------------------------- host rules
await attempt('hosts', () => {
  for (const h of ['localhost', '127.0.0.1', '[::1]', 'shop.localhost', 'a.b.localhost', 'myapp.test', 'localhost.'])
    check(`local test host: ${h}`, T.isLocalTestHost(h));
  for (const h of ['localhost.evil.com', '127.0.0.1.evil.com', 'evil-localhost', 'mylocalhost', '127.0.0.2', '0.0.0.0', '[::ffff:7f00:1]', 'evil.com', 'test', 'localhost.evil', 'shop.testing', 'x.test.evil.com', 'xn--localhost-.com', ''])
    check(`not a local test host: ${h || '(empty)'}`, !T.isLocalTestHost(h));
  // spoofs in the URL text: only the parsed hostname counts
  const spoof = ['http://evil.com/localhost', 'http://evil.com/?h=localhost', 'http://evil.com#.localhost', 'http://localhost@evil.com/', 'http://localhost:pw@evil.com/', 'http://localhost.evil.com/', 'http://evil.com\\@localhost/'];
  for (const u of spoof) check(`spoofed URL is not local: ${u}`, !T.isLocalTestHost(T.hostOf(u)), T.hostOf(u));
  check('integer IPv4 form canonicalises to 127.0.0.1', T.hostOf('http://2130706433/') === '127.0.0.1');
  check('non-http scheme has no host', T.hostOf('file:///C:/x') === undefined && T.hostOf('chrome-error://chromewebdata/') === undefined);
  for (const h of ['staging.example.com', 'dev.myapp.io', 'qa2.shop.co.uk', 'preview.app.example.no', 'sandbox.api.example.com'])
    check(`hosted test host: ${h}`, T.hostedLabelOk(h));
  for (const h of ['staging.com', 'dev.co.uk', 'example.staging', 'shop.example.com', 'test-anything.shop.com', 'staging-eu.shop.com', '10.0.0.1', 'www.dev.com'])
    check(`not a hosted test host: ${h}`, !T.hostedLabelOk(h));
  check('normalizeOrigin: bare host:port', T.normalizeOrigin('localhost:3000') === 'http://localhost:3000');
  check('normalizeOrigin: drops the path', T.normalizeOrigin('https://staging.example.com/a?b') === 'https://staging.example.com');
  check('normalizeOrigin: refuses user info', T.normalizeOrigin('http://localhost@evil.com') === undefined);
  check('normalizeOrigin: refuses other schemes', T.normalizeOrigin('ftp://localhost') === undefined && T.normalizeOrigin('javascript:alert(1)') === undefined);
  T.setDaemonPort(7801);
  check('originProblem: the daemon port is refused', !!T.originProblem('http://127.0.0.1:7801'));
  check('originProblem: a real shop is refused', !!T.originProblem('https://www.elkjop.no'));
  check('originProblem: a dev server is fine', T.originProblem('http://localhost:3000') === null);
});

// ---------------------------------------------------------------- card numbers
const withCheckDigit = (base: string) => { for (let d = 0; d < 10; d++) if (luhnOk(base + d)) return base + d; return ''; };
const REAL = withCheckDigit('453201511283036'); // a Luhn-valid number that is not a published test number
await attempt('cards', () => {
  check('the made-up real number is Luhn-valid', luhnOk(REAL) && !T.isTestCardNumber(REAL));
  check('published test numbers pass', T.realCardNumbersIn('4242 4242 4242 4242 and 5555-5555-5555-4444').length === 0);
  check('a real number is found (spaces)', T.realCardNumbersIn(REAL.replace(/(\d{4})/g, '$1 ')).includes(REAL));
  check('a real number is found (dots, slashes, a stray digit in front)', T.realCardNumbersIn(REAL.replace(/(\d{4})/g, '$1.')).includes(REAL) && T.realCardNumbersIn('1 ' + REAL).includes(REAL));
  check('a 13-digit timestamp is not a card', T.realCardNumbersIn('test+1733000000000@mail.localhost').length === 0);
  check('a real number glued to more digits is found (field maxlength keeps the prefix)', T.realCardNumbersIn(REAL + '0000').length >= 1);
  check('a phone number or postal code is not a card', T.realCardNumbersIn('+47 40000000, 0555 Oslo').length === 0);
  check('no 3-D Secure card among the test cards', !Object.values(T.TEST_CARDS).includes('4000000000003220'));
});

// ---------------------------------------------------------------- grants
const PIN = 'h1-test-pin-4711';
const ORIGIN = 'http://kortkongen.localhost:8088';
await attempt('grants', () => {
  check('no PIN: grant refused', !T.grantOrigin(PIN, ORIGIN).ok);
  check('PIN set', setPin(PIN).ok);
  check('wrong PIN: grant refused', !T.grantOrigin('wrong-pin-000', ORIGIN).ok);
  check('a real shop cannot be granted even with the PIN', !T.grantOrigin(PIN, 'https://www.komplett.no').ok);
  const g = T.grantOrigin(PIN, ORIGIN + '/some/path');
  check('right PIN: granted (normalised origin)', g.ok && g.origin === ORIGIN, g);
  check('isGranted', T.isGranted(ORIGIN) && !T.isGranted('http://kortkongen.localhost:9999'));
  // a hand-written grant (an agent editing the file) is not valid
  const file = T.GRANTS_FILE();
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  j.grants.push({ origin: 'http://other.localhost:3000', at: new Date().toISOString(), stamp: 'deadbeef'.repeat(4) });
  fs.writeFileSync(file, JSON.stringify(j));
  check('a forged grant is ignored', !T.isGranted('http://other.localhost:3000'));
  check('revoke', T.revokeOrigin('http://other.localhost:3000') && !T.listGrants().some((x) => x.origin === 'http://other.localhost:3000'));
  T.grantOrigin(PIN, 'http://changed.localhost:3000');
  check('PIN change voids grants', setPin('h1-new-pin-0815', PIN).ok && !T.isGranted('http://changed.localhost:3000'));
  check('PIN back', setPin(PIN, 'h1-new-pin-0815').ok && T.grantOrigin(PIN, ORIGIN).ok && T.isGranted(ORIGIN));
});

// ---------------------------------------------------------------- validation (POST /api/tasks)
await attempt('validate', () => {
  const base = { kind: 'scenario', source: 'claude_code', goal: `Test the order flow of ${ORIGIN}/ and check the confirmation.`, site: 'kortkongen.localhost', testOrders: { origins: [ORIGIN] } };
  check('valid spec', T.validateTestOrders(base) === null, T.validateTestOrders(base));
  check('no testOrders: nothing to check', T.validateTestOrders({ goal: 'x' }) === null);
  check('delegated task refused', !!T.validateTestOrders({ ...base, kind: 'delegated' }));
  check('hands refused', !!T.validateTestOrders({ ...base, intent: 'hands' }));
  check('pinned learned flow refused', !!T.validateTestOrders({ ...base, flowId: 'x' }));
  check('plugin MCP source refused', !!T.validateTestOrders({ ...base, source: 'mcp' }));
  check('ungranted origin refused', /not granted/.test(T.validateTestOrders({ ...base, goal: 'Test http://x.localhost:3000/', site: 'x.localhost', testOrders: { origins: ['http://x.localhost:3000'] } }) ?? ''));
  check('a goal naming another site refused', !!T.validateTestOrders({ ...base, goal: `${base.goal} Then compare with https://www.elkjop.no/.` }));
  check('another site refused', !!T.validateTestOrders({ ...base, site: 'elkjop.no' }));
  check('a real-shop origin refused even if listed', !!T.validateTestOrders({ ...base, testOrders: { origins: ['https://www.elkjop.no'] } }));
});

// ---------------------------------------------------------------- the gate with a fake page
type FakePage = { url: () => string; [k: string]: unknown };
function fakePage(url: string, o: { others?: string[]; html?: string; frames?: string[] } = {}): FakePage {
  const ctxObj: Record<string, unknown> = {};
  const main = { url: () => url };
  const page: FakePage = {
    url: () => url, isClosed: () => false, context: () => ctxObj, content: async () => o.html ?? '<html><body>shop</body></html>',
    mainFrame: () => main, frames: () => [main, ...(o.frames ?? []).map((u) => ({ url: () => u }))],
    // P2 eval-fix: refs resolve in the top frame unless they say "iframe" or use the older f1e iframe convention
    locator: (sel: string) => ({ evaluate: async () => !/iframe|aria-ref=f1e/.test(sel) }),
  };
  Object.assign(ctxObj, { route: async () => {}, unroute: async () => {}, pages: () => [page, ...(o.others ?? []).map((u) => ({ url: () => u, isClosed: () => false }))] });
  return page;
}
let page: FakePage | null = fakePage(`${ORIGIN}/#/checkout`);
let bankShowing = false;
T._setPageReader({ currentPage: async () => page as never, bankChallengeShowing: async () => bankShowing });

const backlog: never[] = [];
const toasts: string[] = [];
const bus: Bus = { emit: (e: { t: string; text?: string }) => { if (e.t === 'toast' && e.text) toasts.push(e.text); }, subscribe: () => () => {}, backlog: () => backlog } as unknown as Bus;
T.setTestOrdersBus(bus);
let approvals = 0;
const mkTask = (id: string, extra: Partial<Task> = {}) => ({ id, goal: `Test ${ORIGIN}/`, source: 'eval', kind: 'scenario', dryRun: false, state: 'running', createdAt: Date.now(), domains: [], testOrders: { origins: [ORIGIN] }, ...extra }) as Task;
let task = mkTask('tH1a');
const ctl = () => ({ task, scopes: () => [], signal: new AbortController().signal, approve: async () => { approvals++; return { decision: 'denied' }; }, noteAction: () => {} }) as unknown as TaskControl;
let current = ctl();
const gate = createGate(() => ({ home: HOME, ctl: current, careful: false, bus }));
const redactor = createRedactor();
const guard = createBrowserGuard({ gate, redactor, getCtl: () => current, getDomain: () => 'kortkongen.localhost' });
const opts = { signal: new AbortController().signal, toolUseID: 'u' } as never;
const click = (element: string, extra: Record<string, unknown> = {}) => guard.pre('mcp__playwright__browser_click', { element, ref: 'e12', ...extra }, opts);
const type = (text: string, element = 'Card number') => guard.pre('mcp__playwright__browser_type', { element, ref: 'e7', text }, opts);
const state = () => T.testOrdersState(task)!;
const spend = () => path.join(paths.home, 'spend.jsonl');
const logRows = () => { try { return fs.readFileSync(T.TEST_ORDERS_LOG(), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
const reset = (id: string, url = `${ORIGIN}/#/checkout`, extra: Partial<Task> = {}) => { task = mkTask(id, extra); current = ctl(); page = fakePage(url); bankShowing = false; };

await attempt('gate: a test order on the granted origin', async () => {
  reset('tH1a');
  const r = await click('Place order · 128 kr');
  check('the final click is allowed without request_purchase', r?.behavior === 'allow', r);
  check('one test order counted and logged', state().orders === 1 && logRows().some((x) => x.taskId === 'tH1a' && x.kind === 'order'));
  check('no approved purchase was opened', P.approvedPurchases('tH1a').length === 0);
  check('no spend ledger row (real money) was written', !fs.existsSync(spend()));
  check('no approval card was raised', approvals === 0);
  const r2 = await click('Place order · 128 kr');
  check('a second click (double-submit test) is allowed when no bank dialog shows', r2?.behavior === 'allow');
  bankShowing = true;
  const r3 = await click('Place order · 128 kr');
  check('a repeat click while a bank / 3-D Secure dialog shows is refused', r3?.behavior === 'deny');
  bankShowing = false;
  const r4 = await click('Approve payment');
  check('an approve click after a test order is refused (bank step)', r4?.behavior === 'deny', r4);
  await click('Place order'); await click('Place order');
  const r5 = await click('Place order');
  check(`the cap (${T.ORDER_CAP}) holds`, r5?.behavior === 'deny' && state().orders === T.ORDER_CAP, { r5, n: state().orders });
});

await attempt('gate: final click shapes', async () => {
  reset('tH1b');
  check('an iframe ref is refused', (await click('Place order', { ref: 'f1e3' }))?.behavior === 'deny');
  check('no ref (coordinates) is refused', (await guard.pre('mcp__playwright__browser_click', { element: 'Place order' }, opts))?.behavior === 'deny');
  check('doubleClick is refused', (await click('Place order', { doubleClick: true }))?.behavior === 'deny');
  check('modifiers are refused', (await click('Place order', { modifiers: ['Shift'] }))?.behavior === 'deny');
  const batch = await guard.pre('mcp__playwright__browser_batch', { actions: [{ name: 'browser_click', input: { element: 'Place order', ref: 'e12' } }] }, opts);
  check('a final click inside a batch is refused', batch?.behavior === 'deny');
  check('scripts are refused', (await guard.pre('mcp__playwright__browser_evaluate', { function: '() => document.querySelector("#placeOrderBtn").click()' }, opts))?.behavior === 'deny');
  check('run_code is refused', (await guard.pre('mcp__playwright__browser_run_code', { code: 'await page.goto("https://shop.example")' }, opts))?.behavior === 'deny');
  check('replay / direct purchaseGate call without the page check is refused', P.purchaseGate(task, 'browser_click', { element: 'Place order', ref: 'e12' }, 'kortkongen.localhost')?.behavior === 'deny');
  check('no orders counted', state().orders === 0);
  page = fakePage(`${ORIGIN}/#/checkout`, { html: '<script>Stripe("pk_live_51Habc")</script>' });
  check('a live payment key on the page refuses the click', (await click('Place order'))?.behavior === 'deny');
  page = fakePage(`${ORIGIN}/#/checkout`, { frames: ['https://js.stripe.com/v3/elements-inner-card.html#apiKey=pk_live_x'] });
  check('a live-key payment frame refuses the click', (await click('Place order'))?.behavior === 'deny');
  page = fakePage(`${ORIGIN}/#/checkout`, { frames: ['https://js.stripe.com/v3/elements-inner-card.html'] });
  check('a processor frame with no test marker refuses the click', (await click('Place order'))?.behavior === 'deny');
  page = fakePage(`${ORIGIN}/#/checkout`, { frames: ['https://js.stripe.com/v3/elements-inner-card.html#apiKey=pk_test_abc'] });
  check('a processor frame in test mode is fine', (await click('Place order'))?.behavior === 'allow');
  page = fakePage(`${ORIGIN}/#/checkout`, { frames: ['http://pay.localhost:8099/'] });
  check('a local payment frame (DemoPay) is fine', (await click('Place order'))?.behavior === 'allow');
});

await attempt('gate: origin lock and sticky downgrade', async () => {
  reset('tH1c');
  page = fakePage('http://kortkongen.localhost:9999/#/checkout');
  check('another port of the same host is not the granted origin', (await click('Add to cart'))?.behavior === 'deny');
  reset('tH1d');
  page = fakePage(`${ORIGIN}/`, { others: ['https://www.elkjop.no/'] });
  check('a stray tab on another site blocks writes', (await click('Add to cart'))?.behavior === 'deny');
  reset('tH1e');
  // the real page is off-origin while the model-visible header (page text) claims the granted origin
  await guard.post('mcp__playwright__browser_snapshot', {}, [{ type: 'text', text: `- Page URL: ${ORIGIN}/#/checkout` }], 'h1e1');
  page = fakePage('https://kortkongen.localhost.example/#/checkout');
  check('a spoofed "Page URL" line does not help: the real page decides', (await click('Place order'))?.behavior === 'deny');
  check('and the task is a dry run from now on', !!state().downgraded);
  page = fakePage(`${ORIGIN}/#/checkout`);
  const back = await click('Place order');
  check('back on the granted origin the final click stays refused (sticky)', back?.behavior === 'deny' && /dry run|turned off/i.test(JSON.stringify(back)), back);
  check('other writes on the granted origin still work', (await click('Add to cart'))?.behavior === 'allow');
  check('a downgrade toast was shown', toasts.some((t) => /turned off/.test(t)));
  reset('tH1f');
  const out = await guard.post('mcp__playwright__browser_click', { element: 'Go to checkout' }, [{ type: 'text', text: '### Ran Playwright code\n- Page URL: http://kortkongen.localhost.example:8088/#/checkout' }], 'h1f1');
  check('a result on another origin downgrades', !!state().downgraded);
  check('and tells the model', /dry run/.test(JSON.stringify(out)));
  reset('tH1g');
  await guard.pre('mcp__playwright__browser_navigate', { url: 'https://www.elkjop.no/' }, opts);
  check('navigating to another site downgrades', !!state().downgraded);
  reset('tH1h');
  await guard.pre('mcp__playwright__browser_navigate', { url: 'localhost.evil.com/checkout' }, opts);
  check('a scheme-less spoofed navigation downgrades', !!state().downgraded);
  reset('tH1i');
  page = null;
  check('no page to check: writes are refused', (await click('Add to cart'))?.behavior === 'deny');
});

await attempt('gate: values', async () => {
  reset('tH1j');
  const ok = await type('{{testcard:visa}}');
  check('{{testcard:visa}} is typed as the published test number', ok?.behavior === 'allow' && (ok as { updatedInput?: { text?: string } }).updatedInput?.text === T.TEST_CARDS.visa, ok);
  const exp = await type('{{testcard:amex/cvc}}', 'CVC');
  check('{{testcard:amex/cvc}} is 4 digits', (exp as { updatedInput?: { text?: string } }).updatedInput?.text === '1234');
  check('an unknown test card is refused', (await type('{{testcard:gold}}'))?.behavior === 'deny');
  check('test card values never go into URLs', (await guard.pre('mcp__playwright__browser_navigate', { url: `${ORIGIN}/?c={{testcard:visa}}` }, opts))?.behavior === 'deny');
  check('a literal published test number is fine', (await type('4242 4242 4242 4242'))?.behavior === 'allow');
  const real = await type(REAL);
  check('a real card number is refused', real?.behavior === 'deny');
  check('(a refused number does not end test orders: it was never typed)', !state().downgraded);
  check('split card fields are scanned together', (await guard.pre('mcp__playwright__browser_fill_form', { fields: REAL.match(/\d{4}/g)!.map((v, n) => ({ name: `Card ${n}`, type: 'textbox', ref: `e${n}`, value: v })) }, opts))?.behavior === 'deny');
  reset('tH1k');
  const keyRes: string[] = [];
  for (const d of REAL) keyRes.push(String((await guard.pre('mcp__playwright__browser_press_key', { key: `Digit${d}` }, opts))?.behavior));
  check('a real number typed key by key is refused (from the first card-shaped prefix on)', keyRes.at(-1) === 'deny' && keyRes.slice(0, 12).every((b) => b === 'allow'), keyRes);
  reset('tH1k2');
  const testKeys: string[] = [];
  for (const d of T.TEST_CARDS.visa) testKeys.push(String((await guard.pre('mcp__playwright__browser_press_key', { key: d }, opts))?.behavior));
  check('a published test number typed key by key is fine', testKeys.every((b) => b === 'allow'), testKeys);
  reset('tH1l');
  const w = await type('{{card:default/number}}');
  check('a wallet placeholder is refused', w?.behavior === 'deny' && /wallet/i.test(JSON.stringify(w)));
  check('and turns test orders off', !!state().downgraded);
  reset('tH1m');
  const wb = await guard.pre('mcp__playwright__browser_fill_form', { fields: [{ name: 'Card', type: 'textbox', ref: 'e3', value: '{{ card : default/number }}' }] }, opts);
  check('a wallet placeholder in fill_form fields (odd spacing) is refused', wb?.behavior === 'deny');
  reset('tH1n');
  fs.writeFileSync(paths.profile, '# Profile\n- Name: Kari Nordmann\n- Mobile: 98765432\n- Street: Storgata 99\n');
  check('the profile\'s real name is refused on a local test host too', (await type('Kari Nordmann', 'Full name'))?.behavior === 'deny');
  check('the fake test identity is fine', (await type('Test Testesen', 'Full name'))?.behavior === 'allow');
  check('the fake test street is fine', (await type('Testveien 1', 'Street address'))?.behavior === 'allow');
});

await attempt('code review fixes', async () => {
  reset('tH1q');
  // a label that becomes a final click only after {{testcard}} substitution still gets the final-click checks
  const sneaky = await guard.pre('mcp__playwright__browser_click', { element: 'Pay with{{testcard:visa/number}}', ref: 'f1e3' }, opts);
  check('a final click hidden behind a placeholder is judged after substitution (iframe ref refused)', sneaky?.behavior === 'deny' && state().orders === 0, sneaky);
  // Enter after a downgrade
  T.downgrade(task, 'test');
  check('Enter is refused in a dry run (downgraded)', (await guard.pre('mcp__playwright__browser_press_key', { key: 'Enter' }, opts))?.behavior === 'deny');
  check('submit: true is refused in a dry run', (await guard.pre('mcp__playwright__browser_type', { element: 'Postal code', ref: 'e5', text: '0555', submit: true }, opts))?.behavior === 'deny');
  reset('tH1r');
  page = fakePage(`${ORIGIN}/#/checkout`, { html: 'pk_live_abc' });
  check('Enter on a page with a live key is refused', (await guard.pre('mcp__playwright__browser_press_key', { key: 'Enter' }, opts))?.behavior === 'deny');
  reset('tH1s');
  check('navigation off the granted origin is refused', (await guard.pre('mcp__playwright__browser_navigate', { url: 'https://www.elkjop.no/' }, opts))?.behavior === 'deny' && !!state().downgraded);
  reset('tH1t');
  check('a scheme-less navigation to the granted origin is fine', (await guard.pre('mcp__playwright__browser_navigate', { url: 'kortkongen.localhost:8088/#/cart' }, opts))?.behavior === 'allow' && !state().downgraded);
  reset('tH1u');
  await guard.post('mcp__playwright__browser_navigate', { url: ORIGIN }, [{ type: 'text', text: '- Page URL: chrome-error://chromewebdata/' }], 'h1u1');
  check('a dev-server error page does not end test orders', !state().downgraded);
  page = fakePage('chrome-error://chromewebdata/');
  check('but nothing is written on it', (await click('Add to cart'))?.behavior === 'deny');
  reset('tH1v');
  const tab = await guard.pre('mcp__playwright__browser_type', { element: 'Card', ref: 'e3', text: '{{\tcard:default/number}}' }, opts);
  check('a wallet placeholder with a tab inside is refused and ends test orders', tab?.behavior === 'deny' && !!state().downgraded);
  // P2 eval-fix: Playwright 1.66 frame-prefixed refs on the top page count; a ref that resolves inside an iframe does not
  reset('tH1pf');
  const pf = await click('Place order', { ref: 'f43e141' });
  check('a frame-prefixed ref on the top page is accepted for the final click', pf?.behavior === 'allow' && state().orders === 1, pf);
  reset('tH1if');
  const ifr = await click('Place order', { ref: 'iframe-f2e9' });
  check('a ref that does not resolve to the top frame is refused', ifr?.behavior === 'deny' && state().orders === 0, ifr);
  check('inTopFrame fails closed on a prefixed ref when the page cannot be checked', (await T.inTopFrame({} as never, 'f9e1', 'Place order')) === false);
  // name fallback: the page cannot resolve the MCP's ref, so the button's name must be in the top frame and nowhere else
  const frameWith = (n: number) => ({ getByRole: () => ({ count: async () => n }) });
  const fallbackPage = (mainN: number, childN: number[]) => {
    const main = frameWith(mainN);
    return { locator: () => ({ evaluate: async () => { throw new Error('unknown ref'); } }), mainFrame: () => main, frames: () => [main, ...childN.map(frameWith)] } as never;
  };
  check('name fallback: button only in the top frame is accepted', (await T.inTopFrame(fallbackPage(1, []), 'f47e119', 'Place order · 128 kr')) === true);
  check('name fallback: the same name inside an iframe is refused', (await T.inTopFrame(fallbackPage(1, [1]), 'f47e119', 'Place order · 128 kr')) === false);
  check('name fallback: not in the top frame is refused', (await T.inTopFrame(fallbackPage(0, []), 'f47e119', 'Place order · 128 kr')) === false);
  check('name fallback: no element name is refused', (await T.inTopFrame(fallbackPage(1, []), 'f47e119', '')) === false);
  // P2 eval-fix (root cause, seen live): @playwright/mcp 0.0.86 sends the element as "target", not "ref"
  const tclick = (input: Record<string, unknown>) => guard.pre('mcp__playwright__browser_click', { element: 'Place order · 128 kr', ...input }, opts);
  reset('tH1t');
  const tg = await tclick({ target: 'e141' });
  check('MCP 0.0.86: a top-page "target" ref is accepted for the final click', tg?.behavior === 'allow' && state().orders === 1, tg);
  reset('tH1ti');
  check('MCP 0.0.86: an iframe "target" ref is refused', (await tclick({ target: 'f1e3' }))?.behavior === 'deny' && state().orders === 0);
  check('MCP 0.0.86: a selector "target" (not a snapshot ref) is refused', (await tclick({ target: 'iframe >> internal:control=enter-frame >> #pay' }))?.behavior === 'deny' && state().orders === 0);
  check('MCP 0.0.86: a CSS selector "target" is refused', (await tclick({ target: '#placeOrderBtn' }))?.behavior === 'deny' && state().orders === 0);
  check('"ref" and "target" that disagree are refused', (await tclick({ ref: 'e12', target: 'f1e3' }))?.behavior === 'deny' && state().orders === 0);
  check('snapshotRefOf: target, else ref; disagreement -> empty', T.snapshotRefOf({ target: 'e5' }) === 'e5' && T.snapshotRefOf({ ref: 'e6' }) === 'e6' && T.snapshotRefOf({ ref: 'e6', target: 'e6' }) === 'e6' && T.snapshotRefOf({ ref: 'e6', target: 'e7' }) === '' && T.snapshotRefOf({}) === '');
  // careful (Strict) mode: no test order (it would be counted before the ask)
  reset('tH1w');
  const strict = createGate(() => ({ home: HOME, ctl: current, careful: true, bus }));
  const sg = createBrowserGuard({ gate: strict, redactor, getCtl: () => current, getDomain: () => 'kortkongen.localhost' });
  const sr = await sg.pre('mcp__playwright__browser_click', { element: 'Place order', ref: 'e12' }, opts);
  check('Strict mode: the test order is refused, nothing counted', sr?.behavior === 'deny' && state().orders === 0, sr);
  // revoking the grant stops a running task
  reset('tH1x');
  T.revokeOrigin(ORIGIN);
  check('after a revoke the running task cannot write', (await click('Add to cart'))?.behavior === 'deny');
  T.grantOrigin(PIN, ORIGIN);
  // the browser route: off-origin navigations and redirects are aborted
  reset('tH1y');
  let handler: ((r: unknown) => Promise<void>) | undefined;
  const ctxObj = (page as FakePage).context as () => Record<string, unknown>;
  ctxObj().route = async (_p: string, h: (r: unknown) => Promise<void>) => { handler = h; };
  await guard.pre('mcp__playwright__browser_snapshot', {}, opts);
  const mkRoute = (url: string, status = 200, location?: string) => {
    const r = { did: '', request: () => ({ url: () => url, isNavigationRequest: () => true, frame: () => ({ parentFrame: () => null }) }),
      abort: async () => { r.did = 'abort'; }, fallback: async () => { r.did = 'fallback'; }, fulfill: async () => { r.did = 'fulfill'; },
      fetch: async () => ({ status: () => status, headers: () => (location ? { location } : {}) }) };
    return r;
  };
  check('the route was installed', !!handler);
  const r1 = mkRoute(`${ORIGIN}/#/done`);
  await handler?.(r1);
  check('a navigation on the granted origin goes through', r1.did === 'fulfill' && !state().downgraded, r1.did);
  const r2 = mkRoute(`${ORIGIN}/pay`, 302, 'https://pay.example.com/checkout');
  await handler?.(r2);
  check('a redirect to another origin is aborted and ends test orders', r2.did === 'abort' && !!state().downgraded, r2.did);
  reset('tH1z');
  ((page as FakePage).context as () => Record<string, unknown>)().route = async (_p: string, h: (r: unknown) => Promise<void>) => { handler = h; };
  await guard.pre('mcp__playwright__browser_snapshot', {}, opts);
  const r3 = mkRoute('http://kortkongen.localhost.example:8088/#/checkout');
  await handler?.(r3);
  check('a navigation to a fake "localhost" subdomain is aborted', r3.did === 'abort' && !!state().downgraded, r3.did);
});

await attempt('purchase path', async () => {
  reset('tH1o');
  const r = await P.requestPurchase({ merchant: 'kortkongen.localhost', items: [{ name: 'x', qty: 1, price: 1 }], total: 1, currency: 'NOK', payment: 'card' },
    { bus, getCtl: () => current, latestFrame: () => undefined, getDomain: () => 'kortkongen.localhost' });
  check('request_purchase is refused in a test-orders task', !r.ok && /test-orders/.test(r.text), r);
  check('recordIfOrdered writes nothing', P.recordIfOrdered('tH1o', { ordered: true }) === 0 && !fs.existsSync(spend()));
  check('ask kinds setup / payment / bank_approval are refused', ['setup', 'payment', 'bank_approval'].every((k) => !!T.testOrdersAskRefusal(task, k)) && !T.testOrdersAskRefusal(task, 'question'));
  check('prompt line names the origin and the rules', /TEST ORDERS ON http:\/\/kortkongen\.localhost:8088/.test(T.testOrdersPromptLine(task) ?? '') && /never the wallet/i.test(T.testOrdersPromptLine(task) ?? ''));
  // a task without testOrders is unchanged: the final click still needs request_purchase
  task = { ...mkTask('tH1p'), testOrders: undefined } as Task; current = ctl(); page = fakePage(`${ORIGIN}/#/checkout`);
  const plain = await click('Place order');
  check('a normal task still needs request_purchase for the final click', plain?.behavior === 'deny' && /request_purchase/.test(JSON.stringify(plain)), plain);
  check('summary from the log', T.testOrdersSummary(['tH1a']).placed >= 2 && T.testOrdersSummary(['tH1e']).downgraded.length === 1);
});

await attempt('suite runner refuses an ungranted origin', async () => {
  const { runSuite } = await import('./suites/runner.js');
  fs.mkdirSync(path.join(HOME, 'suites'), { recursive: true });
  fs.writeFileSync(path.join(HOME, 'suites', 'nogrant.localhost.json'), JSON.stringify({ version: 1, site: 'nogrant.localhost', startUrl: 'http://nogrant.localhost:3000/', orders: true, flows: [{ id: 'buy', title: 'Buy', goal: 'Buy one thing' }] }));
  let err = '';
  try { await runSuite('nogrant.localhost', { client: {} as never, log: () => {} }); } catch (e) { err = (e as Error).message; }
  check('suite orders: true on an ungranted origin is refused before anything runs', /not allowed yet/.test(err), err);
});

await attempt('lean (single-session) suites honour test orders (merge with H3)', async () => {
  const { runSuite } = await import('./suites/runner.js');
  const { runMarkdown } = await import('./suites/report.js');
  const OS = 'http://ordershop.localhost:8080';
  check('grant the lean-suite origin', T.grantOrigin(PIN, OS).ok);
  fs.writeFileSync(path.join(HOME, 'suites', 'ordershop.localhost.json'), JSON.stringify({ version: 1, site: 'ordershop.localhost', startUrl: `${OS}/`, orders: true, flows: [
    { id: 'cart', title: 'Cart', goal: 'cart', allowSite: true }, { id: 'checkout', title: 'Checkout', goal: 'checkout and place the order', allowSite: true }, { id: 'confirm', title: 'Confirmation', goal: 'confirmation page', allowSite: true },
  ] }));
  const bodies: Record<string, unknown>[] = [];
  let n = 0;
  const fake = {
    async create(body: Record<string, unknown>) {
      bodies.push(body);
      const id = `t_h1lean${++n}`;
      fs.appendFileSync(T.TEST_ORDERS_LOG(), JSON.stringify({ ts: Date.now(), taskId: id, kind: 'order', n: 1 }) + '\n');
      return id;
    },
    async get(id: string) { return { id, state: 'done', summary: 'done', data: { created: [] } }; },
    async answer() {}, async cancel() {},
  };
  const run = await runSuite('ordershop.localhost', { client: fake as never, log: () => {}, pollSeconds: 0, outcomeWaitMs: 0, budget: 'lean', retry: false });
  const lean = bodies.filter((b) => b.diet === 'lean' && (b.params as { leanSections?: unknown })?.leanSections);
  check('a lean session ran', lean.length >= 1, bodies.map((b) => [b.intent, b.diet]));
  check('every task (lean session included) carries the test-orders lock and is not a dry run',
    bodies.length > 0 && bodies.every((b) => JSON.stringify(b.testOrders) === JSON.stringify({ origins: [OS] }) && b.dryRun === false), bodies.map((b) => [b.intent, b.testOrders, b.dryRun]));
  check('the run report counts the lean session\'s test orders', !!run.testOrders && run.testOrders.origin === OS && run.testOrders.placed >= 1, run.testOrders);
  check('the lean report shows the test-orders line', /Test orders on http:\/\/ordershop\.localhost:8080/.test(runMarkdown(run)));
  T.revokeOrigin(OS);
  let err = '';
  try { await runSuite('ordershop.localhost', { client: fake as never, log: () => {}, pollSeconds: 0, outcomeWaitMs: 0, budget: 'lean' }); } catch (e) { err = (e as Error).message; }
  check('a lean run on a revoked origin is refused before anything runs', /not allowed yet/.test(err), err);
});

T._resetTestOrders();
try { fs.rmSync(HOME, { recursive: true, force: true }); } catch { /* windows */ }
console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
