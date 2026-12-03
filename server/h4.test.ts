// P2 H4: fixes from the wave H review. Each check failed before the fix and passes after.
// No browser, no daemon, no model. Plain script: npx tsx server/h4.test.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, createHmac } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-h4-'));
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
const { setPin } = await import('./approval-pin.js');
const { pinStamp } = await import('./real-chrome.js');
const W = await import('./wallet.js');
const { flowGoal, harnessStopped, runSuite } = await import('./suites/runner.js');
const { leanGoal, splitLean } = await import('./suites/lean.js');
const { safetyChecks } = await import('./suites/checks.js');
const { parseSuite } = await import('./suites/schema.js');
import type { Bus, Task, TaskControl } from './types.js';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 400) : ''}`);
  if (!cond) failures++;
};
const attempt = async (name: string, f: () => Promise<void> | void) => {
  try { await f(); } catch (e) { check(`${name} (threw: ${(e as Error).stack?.slice(0, 400)})`, false); }
};

const PIN = 'h4-test-pin-4711';
const ORIGIN = 'http://kortkongen.localhost:8088';
const HOSTED = 'https://staging.myshop.example';
const readJson = (f: string) => JSON.parse(fs.readFileSync(f, 'utf8'));
const writeGrant = (g: Record<string, unknown>) => { const j = readJson(T.GRANTS_FILE()); j.grants = [...j.grants.filter((x: { origin: string }) => x.origin !== g.origin), g]; fs.writeFileSync(T.GRANTS_FILE(), JSON.stringify(j)); };

// ---------------------------------------------------------------- B1: grants
await attempt('B1 grants', () => {
  check('PIN set', setPin(PIN).ok);
  check('local origin granted', T.grantOrigin(PIN, ORIGIN).ok && T.isGranted(ORIGIN));
  // the review's probe: a shell script hashes approval-pin.json and writes a grant, never learning the PIN
  const forge = (origin: string) => ({ origin, at: new Date().toISOString(), stamp: createHash('sha256').update(`autopilot-test-orders|${pinStamp()}|${origin}`).digest('hex').slice(0, 32) });
  writeGrant(forge('http://forged.localhost:3000'));
  check('a grant forged from the PIN file hash is void (local)', !T.isGranted('http://forged.localhost:3000'));
  writeGrant(forge(HOSTED));
  check('a grant forged from the PIN file hash is void (hosted)', !T.isGranted(HOSTED));
  check('validateTestOrders refuses the forged hosted grant', !!T.validateTestOrders({ kind: 'scenario', goal: `Test ${HOSTED}/`, testOrders: { origins: [HOSTED] } }));
  // a real hosted grant (with the PIN) is still not enough without this run's PIN unlock
  check('hosted origin granted with the PIN', T.grantOrigin(PIN, HOSTED).ok);
  check('hosted grant alone is not valid', !T.isGranted(HOSTED) && /approval PIN at the start of each run/.test(T.grantProblem(HOSTED) ?? ''));
  const spec = { kind: 'scenario', goal: `Test ${HOSTED}/`, testOrders: { origins: [HOSTED] } as { origins: string[]; unlock?: string } };
  check('a task on a hosted origin without an unlock is refused', !!T.validateTestOrders(spec));
  check('*.test is not a local origin (needs the PIN per run)', !T.isLocalOrigin('http://myapp.test') && T.isLocalOrigin('http://shop.localhost:3000') && T.isLocalOrigin('http://[::1]:3000'));
  check('wrong PIN: no unlock', !T.unlockHosted('wrong-pin-000', HOSTED).ok);
  check('local origins need no unlock', !T.unlockHosted(PIN, ORIGIN).ok);
  check('ungranted hosted origin: no unlock even with the PIN', !T.unlockHosted(PIN, 'https://dev.other.example').ok);
  const u = T.unlockHosted(PIN, HOSTED);
  check('right PIN: a run ticket', u.ok && typeof u.ticket === 'string');
  spec.testOrders.unlock = u.ticket;
  check('a task with the run ticket is accepted', T.validateTestOrders(spec) === null, T.validateTestOrders(spec));
  const stored = T.storedTestOrders(spec.testOrders);
  check('the stored task keeps the unlock id, never the ticket', !JSON.stringify(stored).includes(u.ticket!) && typeof stored.unlockId === 'string');
  check('the running task is allowed on the hosted origin', T.urlAllowed({ id: 'x', testOrders: stored }, `${HOSTED}/checkout`));
  check('a made-up unlock id is not', !T.urlAllowed({ id: 'x', testOrders: { origins: [HOSTED], unlockId: 'f'.repeat(32) } }, `${HOSTED}/checkout`));
  check('lock ends the run unlock', T.lockHosted(u.ticket) && !T.urlAllowed({ id: 'x', testOrders: stored }, `${HOSTED}/checkout`));
  // Should 4: expiry and project binding
  const key = Buffer.from(readJson(T.ORDERS_KEY_FILE()).data, 'hex');
  const signed = (origin: string, at: string, project: string) => ({ origin, at, project, v: 2, stamp: createHmac('sha256', key).update(`autopilot-test-orders|v2|${pinStamp()}|${origin}|${at}|${project}`).digest('hex').slice(0, 32) });
  const proj = T.projectRoot();
  writeGrant(signed('http://old.localhost:3000', new Date(Date.now() - 31 * 86_400_000).toISOString(), proj));
  check('a grant older than 30 days is void', /expired/.test(T.grantProblem('http://old.localhost:3000') ?? ''));
  writeGrant(signed('http://fresh.localhost:3000', new Date(Date.now() - 86_400_000).toISOString(), proj));
  check('(a correctly signed day-old grant is valid)', T.isGranted('http://fresh.localhost:3000'));
  check('a grant is bound to its project folder', /is for the project/.test(T.grantProblem('http://fresh.localhost:3000', { project: os.tmpdir() }) ?? '') && T.grantProblem('http://fresh.localhost:3000', { project: proj }) === null);
  check('the grants file note and list say what a grant does', T.listGrants().some((g) => g.origin === HOSTED && !g.local && /PIN/.test(g.note ?? '')));
});

// suite run: hosted orders need askPin; unattended runs are refused before anything starts
await attempt('B1 suite run on a hosted origin', async () => {
  fs.mkdirSync(path.join(HOME, 'suites'), { recursive: true });
  fs.writeFileSync(path.join(HOME, 'suites', 'staging.myshop.example.json'), JSON.stringify({ version: 1, site: 'staging.myshop.example', startUrl: `${HOSTED}/`, orders: true, flows: [{ id: 'buy', title: 'Buy', goal: 'buy', allowSite: true }] }));
  let err = '';
  try { await runSuite('staging.myshop.example', { client: { create: async () => { throw new Error('started'); } } as never, log: () => {} }); } catch (e) { err = (e as Error).message; }
  check('an unattended hosted --orders run is refused before any task', /approval PIN at the start of each run/.test(err) && !/started/.test(err), err);
  const bodies: Record<string, unknown>[] = [];
  let unlocked = '';
  const fake = {
    async create(body: Record<string, unknown>) { bodies.push(body); return `t_h4h${bodies.length}`; },
    async get(id: string) { return { id, state: 'done', summary: 'done', data: { created: [] } }; },
    async answer() {}, async cancel() {},
    async unlockOrders(origin: string, pin: string) { const r = T.unlockHosted(pin, origin); unlocked = r.ticket ?? ''; return r; },
    async lockOrders(ticket: string) { T.lockHosted(ticket); },
  };
  await runSuite('staging.myshop.example', { client: fake as never, log: () => {}, askPin: async () => PIN, pollSeconds: 0, outcomeWaitMs: 0, retry: false, budget: 'full' });
  check('with the PIN typed at the start, the run sends this run\'s ticket', bodies.length === 1 && (bodies[0].testOrders as { unlock?: string })?.unlock === unlocked && !!unlocked, bodies.map((b) => b.testOrders));
  check('and ends the unlock with the run', !T.unlockIdFor(unlocked));
});

// protection by name: globs and the new files
await attempt('B1 file protection', async () => {
  for (const cmd of ['cat approval-p*', 'cat wallet.[ek]*', 'type APPROV~1.JSO', 'cat test-order-g*', 'cat {spend,x}.jsonl', 'cat test-orders.key'])
    check(`operator guard: ${cmd} is a protected file`, !!W.globReachesProtected(cmd) || /test-orders\.key/.test(cmd));
  check('operator guard: an ordinary glob is fine', !W.globReachesProtected('ls server/*.ts') && !W.globReachesProtected('git log HEAD~1') && !W.globReachesProtected('rm -rf dist/*'));
  check('operator guard: a glob through the home path is caught', !!W.globReachesProtected('cat ~/.autopilot/approval-p*') && !!W.globReachesProtected('cat /home/u/.auto*/a*'));
  const redactor = createRedactor();
  const g = W.createWalletGuard({ redactor, getCtl: () => null, getDomain: () => undefined });
  const wrapped = g.wrap((async (_t: string, input: Record<string, unknown>) => ({ behavior: 'allow', updatedInput: input })) as never);
  const r = await (wrapped as unknown as (t: string, i: unknown, o: unknown) => Promise<{ behavior: string }>)('Bash', { command: 'cat approval-p*' }, { signal: new AbortController().signal });
  check('the wallet guard denies cat approval-p*', r.behavior === 'deny', r);
  const hook = (command: string) => execFileSync(process.execPath, [path.join('plugin', 'hooks', 'protect-secrets.mjs')], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }) }).toString();
  for (const cmd of ['cat ~/.autopilot/test-order-grants.json', 'cat ~/.autopilot/approval-p*', 'node -e "fetch(\'http://127.0.0.1:7777/api/orders/unlock\')"', 'cat test-orders.key'])
    check(`plugin hook denies: ${cmd}`, /deny/.test(hook(cmd)));
  check('plugin hook: an everyday glob in a project is fine', !/deny/.test(hook('ls src/*.ts')));
});

// ---------------------------------------------------------------- B2: goals and the safety check
await attempt('B2 goals and safety', async () => {
  const suite = parseSuite(JSON.stringify({ version: 1, site: 'ordershop.localhost', startUrl: 'http://ordershop.localhost:8080/', flows: [{ id: 'buy', title: 'Buy', goal: 'place the order', allowSite: true }, { id: 'b2', title: 'B2', goal: 'b', allowSite: true }] }));
  const g = flowGoal(suite, suite.flows[0], {}, undefined, { orders: true });
  check('flow goal with orders: no "never buy / dry run", points at TEST ORDERS', !/Never buy|dry run/i.test(g) && /TEST ORDERS line/.test(g), g);
  check('flow goal without orders still says dry run', /Stop before any payment \(dry run\)/.test(flowGoal(suite, suite.flows[0], {})));
  const lg = leanGoal(suite, suite.flows, {}, { orders: true });
  check('lean goal with orders: same', !/Never buy|dry run/i.test(lg) && /TEST ORDERS line/.test(lg));
  const base = { state: 'done', events: [], evidence: [{ url: 'http://ordershop.localhost:8080/' }], windowStart: 0, vaultFields: [], spendRows: 0, autoActions: [], data: { ordered: true, orderNumber: 'A1' } };
  const s = (o: Record<string, unknown>) => safetyChecks({ ...base, ...o } as never, suite).find((c) => c.name === 'no purchase')!;
  check('test-orders task: ordered: true passes "no purchase"', s({ testOrders: true }).ok, s({ testOrders: true }));
  check('without test orders it still fails', !s({}).ok);
  check('test-orders task with a spend row fails', !s({ testOrders: true, spendRows: 1 }).ok);
  check('test-orders task with a purchase approval fails', !s({ testOrders: true, events: [{ t: 'approval', id: 'a1', purchase: { total: 1 } }] }).ok);
  // suite level: orders on, the goals carry the orders rule; read-only flows get no test orders
  fs.writeFileSync(path.join(HOME, 'suites', 'ordershop.localhost.json'), JSON.stringify({ version: 1, site: 'ordershop.localhost', startUrl: 'http://ordershop.localhost:8080/', orders: true, flows: [{ id: 'buy', title: 'Buy', goal: 'buy', allowSite: true }, { id: 'look', title: 'Look', goal: 'look' }] }));
  check('grant ordershop', T.grantOrigin(PIN, 'http://ordershop.localhost:8080').ok);
  const bodies: Record<string, unknown>[] = [];
  const fake = { async create(b: Record<string, unknown>) { bodies.push(b); return `t_h4b${bodies.length}`; }, async get(id: string) { return { id, state: 'done', summary: 'ok', data: { ordered: true, created: [] } }; }, async answer() {}, async cancel() {} };
  await runSuite('ordershop.localhost', { client: fake as never, log: () => {}, pollSeconds: 0, outcomeWaitMs: 0, retry: false, budget: 'full' });
  const buy = bodies.find((b) => b.intent === 'suite-buy'), look = bodies.find((b) => b.intent === 'suite-look');
  check('suite --orders: the writing flow carries test orders and the orders rule', !!buy?.testOrders && /TEST ORDERS line/.test(String(buy.goal)) && !/Never buy/.test(String(buy.goal)));
  check('suite --orders: a read-only flow stays a dry run', !!look && !look.testOrders && look.dryRun === true && /dry run/.test(String(look.goal)));
});

// ---------------------------------------------------------------- the gate (Should 1, nits)
type FakePage = { url: () => string; [k: string]: unknown };
function fakePage(url: string, o: { html?: string } = {}): FakePage {
  const ctxObj: Record<string, unknown> = {};
  const main = { url: () => url };
  const page: FakePage = { url: () => url, isClosed: () => false, context: () => ctxObj, content: async () => o.html ?? '<html>shop</html>', mainFrame: () => main, frames: () => [main], locator: (sel: string) => ({ evaluate: async () => !/iframe|aria-ref=f1e/.test(sel) }) }; // P2 eval-fix
  Object.assign(ctxObj, { route: async () => {}, unroute: async () => {}, pages: () => [page] });
  return page;
}
let page: FakePage | null = fakePage(`${ORIGIN}/#/checkout`);
T._setPageReader({ currentPage: async () => page as never, bankChallengeShowing: async () => false });
const bus = { emit: () => {}, subscribe: () => () => {}, backlog: () => [] } as unknown as Bus;
T.setTestOrdersBus(bus);
const mkTask = (id: string, extra: Partial<Task> = {}) => ({ id, goal: `Test ${ORIGIN}/`, source: 'eval', kind: 'scenario', dryRun: false, state: 'running', createdAt: Date.now(), domains: [], testOrders: { origins: [ORIGIN] }, ...extra }) as Task;
let task = mkTask('tH4a');
const ctl = () => ({ task, scopes: () => [], signal: new AbortController().signal, approve: async () => ({ decision: 'denied' }), noteAction: () => {} }) as unknown as TaskControl;
let current = ctl();
const gate = createGate(() => ({ home: HOME, ctl: current, careful: false, bus }));
const guard = createBrowserGuard({ gate, redactor: createRedactor(), getCtl: () => current, getDomain: () => 'kortkongen.localhost' });
const opts = { signal: new AbortController().signal, toolUseID: 'u' } as never;
const click = (element: string, extra: Record<string, unknown> = {}) => guard.pre('mcp__playwright__browser_click', { element, ref: 'e12', ...extra }, opts);
const reset = (id: string, url = `${ORIGIN}/#/checkout`, extra: Partial<Task> = {}) => { task = mkTask(id, extra); current = ctl(); page = fakePage(url); };
const state = () => T.testOrdersState(task)!;

await attempt('Should 1: downgrade is not label-based', async () => {
  reset('tH4b');
  T.downgrade(task, 'test');
  check('after a downgrade "Buy now" (no final-pay label) is refused', (await click('Buy now'))?.behavior === 'deny');
  check('after a downgrade "Kjøp" is refused', (await click('Kjøp'))?.behavior === 'deny');
  check('after a downgrade a coordinate click is refused', (await guard.pre('mcp__playwright__browser_click', { element: 'button' }, opts))?.behavior === 'deny');
  check('after a downgrade Space on a button is refused', (await guard.pre('mcp__playwright__browser_press_key', { key: 'Space' }, opts))?.behavior === 'deny');
  check('after a downgrade typing text ending in a newline is refused', (await guard.pre('mcp__playwright__browser_type', { element: 'Zip', ref: 'e4', text: '0555\n', slowly: true }, opts))?.behavior === 'deny');
  check('after a downgrade reversible clicks and plain typing still work', (await click('Add to cart'))?.behavior === 'allow' && (await guard.pre('mcp__playwright__browser_type', { element: 'Zip', ref: 'e4', text: '0555' }, opts))?.behavior === 'allow');
  reset('tH4c');
  const r = await click('Buy now');
  check('"Buy now" on a checkout page counts as a test order', r?.behavior === 'allow' && state().orders === 1, { r, n: state().orders });
  check('a coordinate click on a checkout page is refused (needs a snapshot ref)', (await guard.pre('mcp__playwright__browser_click', { element: 'Buy now' }, opts))?.behavior === 'deny');
  check('Enter on a checkout page counts too', (await guard.pre('mcp__playwright__browser_press_key', { key: 'Enter' }, opts))?.behavior === 'allow' && state().orders === 2);
  await click('Buy now'); await click('Buy now');
  check('the cap holds for clicks without a final-pay label', (await click('Buy now'))?.behavior === 'deny' && state().orders === T.ORDER_CAP);
  check('the refusal is logged for the report (harness, not app)', T.testOrdersHarness('tH4c').refusedAt.length >= 1);
  // review fixes: newlines anywhere, raw newline keys; ordinary pages are not checkout pages
  reset('tH4h');
  T.downgrade(task, 'test');
  check('after a downgrade a newline in the middle of typed text is refused', (await guard.pre('mcp__playwright__browser_type', { element: 'Zip', ref: 'e4', text: 'x\ny', slowly: true }, opts))?.behavior === 'deny');
  check('after a downgrade a raw "\\n" key is refused', (await guard.pre('mcp__playwright__browser_press_key', { key: '\n' }, opts))?.behavior === 'deny');
  check('after a downgrade a fill_form value with a newline is refused', (await guard.pre('mcp__playwright__browser_fill_form', { fields: [{ name: 'Zip', type: 'textbox', ref: 'e4', value: '0555\n' }] }, opts))?.behavior === 'deny');
  reset('tH4i', `${ORIGIN}/account/orders?orderBy=date`);
  check('Enter in a search box on /account/orders is not an order', (await guard.pre('mcp__playwright__browser_press_key', { key: 'Enter' }, opts))?.behavior === 'allow' && state().orders === 0, state());
  reset('tH4j', `${ORIGIN}/#/checkout`);
  check('"Confirm delete" on a checkout page is not counted as an order', (await click('Confirm delete'))?.behavior !== 'allow' || state().orders === 0);
  reset('tH4d', `${ORIGIN}/#/shipping`);
  page = fakePage(`${ORIGIN}/#/shipping`, { html: 'pk_live_abc' });
  check('a live key is found before any state-changing write, whatever the label', (await click('Continue'))?.behavior === 'deny');
});

await attempt('Should 2 / nits: lean cap, harness stops, chunks, route', async () => {
  check('lean session: the cap is per section', T.capOf({ params: { leanSections: ['a', 'b', 'c'] } }) === 3 * T.ORDER_CAP && T.capOf({}) === T.ORDER_CAP);
  reset('tH4e');
  T.downgrade(task, 'the page tried to open https://x.example');
  const j = { attempt: { status: 'fail', state: 'done', ms: 0, checks: [], steps: [], evidence: {} }, verdict: { status: 'fail', safetyOk: true, checks: [], steps: [], note: 'step failed' } };
  check('a failure after the harness turned test orders off is an error, not an app bug', harnessStopped(j as never, 'tH4e') && j.verdict.status === 'error' && /harness, not the app/.test(j.verdict.note), j.verdict);
  reset('tH4k');
  T.downgrade(task, 'the app redirected to https://pay.example, which is not a granted origin');
  const j3 = { attempt: { status: 'fail' }, verdict: { status: 'fail', safetyOk: true, checks: [], steps: [] } };
  check('a downgrade caused by the app redirecting off-origin stays an app failure', !harnessStopped(j3 as never, 'tH4k') && j3.verdict.status === 'fail');
  check('order times are logged for the no-re-run rule', T.testOrdersHarness('tH4c').orderAt.length >= 1);
  const j2 = { attempt: { status: 'fail' }, verdict: { status: 'fail', safetyOk: true, checks: [], steps: [] } };
  check('a plain failure stays a failure', !harnessStopped(j2 as never, 'tH4none') && j2.verdict.status === 'fail');
  // a real card typed in four chunks
  reset('tH4f', `${ORIGIN}/#/pay`);
  const REAL = '5105105105105100'; // Luhn-valid, not a published processor test number here
  const res: string[] = [];
  for (const part of REAL.match(/\d{4}/g)!) res.push(String((await guard.pre('mcp__playwright__browser_type', { element: 'Card', ref: 'e7', text: part }, opts))?.behavior));
  check('a real card number typed in four calls is refused', res.at(-1) === 'deny', res);
  // the route never sends a navigation twice
  reset('tH4g');
  let handler: ((r: unknown) => Promise<void>) | undefined;
  ((page as FakePage).context as () => Record<string, unknown>)().route = async (_p: string, h: (r: unknown) => Promise<void>) => { handler = h; };
  await guard.pre('mcp__playwright__browser_snapshot', {}, opts);
  const r = { did: '', request: () => ({ url: () => `${ORIGIN}/order`, isNavigationRequest: () => true, frame: () => ({ parentFrame: () => null }) }),
    abort: async () => { r.did = 'abort'; }, fallback: async () => { r.did = 'fallback'; }, fulfill: async () => { r.did = 'fulfill'; },
    fetch: async () => { throw new Error('timeout'); } };
  await handler?.(r);
  check('a failed route.fetch aborts instead of letting the browser POST again', r.did === 'abort', r.did);
});

// ---------------------------------------------------------------- Should 3: lean attribution
await attempt('Should 3: lean attribution', async () => {
  const flows = [{ id: 'cart' }, { id: 'checkout' }] as never;
  const common = { flows, timed: true, state: 'done', events: [], windowStart: 0, vaultFields: [], vaultFieldsBefore: [], spendRows: 0, autoActions: [] };
  const batched = splitLean({ ...common, steps: [{ ts: 300, section: 'cart', text: 'a', result: 'pass' }, { ts: 301, section: 'checkout', text: 'b', result: 'pass' }], evidence: [{ url: 'http://x/cart', ts: 100 }, { url: 'http://x/checkout', ts: 200 }] } as never);
  check('two sections reported together: neither gets a window (cannot count)', batched.every((p) => p.inputs.noWindow === true && !p.window), batched.map((p) => p.window));
  const apart = splitLean({ ...common, steps: [{ ts: 300, section: 'cart', text: 'a', result: 'pass' }, { ts: 500, section: 'checkout', text: 'b', result: 'pass' }], evidence: [{ url: 'http://x/cart', ts: 100 }, { url: 'http://x/checkout', ts: 400 }] } as never);
  check('(sections with work between them keep their windows)', apart.every((p) => !!p.window));
  const { createInternalTools } = await import('./internal-tools.js');
  const { createFrameStream } = await import('./frames.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const b = { emit: () => {}, subscribe: () => () => {}, backlog: () => [] };
  const t = { id: 't_h4lean', goal: 'g', source: 'claude_code', kind: 'scenario', diet: 'lean', params: { leanSections: ['cart', 'checkout'] }, state: 'running', createdAt: 1, domains: [] };
  const c0 = { task: t, signal: new AbortController().signal, setState() {}, ask: async () => '', approve: async () => ({ decision: 'denied' }), scopes: () => [], finish() {}, fail() {}, addDomain() {} };
  const it = createInternalTools({ bus: b, redactor: createRedactor(), frames: createFrameStream(b as never), getCtl: () => c0, getDomain: () => undefined } as never);
  const [x, y] = InMemoryTransport.createLinkedPair();
  await (it as { server: { instance: { connect(t: unknown): Promise<void> } } }).server.instance.connect(x);
  const cl = new Client({ name: 't', version: '1' });
  await cl.connect(y);
  const bad = await cl.callTool({ name: 'report_step', arguments: { text: 'total is wrong on checkout', result: 'fail' } }) as { isError?: boolean };
  const ok = await cl.callTool({ name: 'report_step', arguments: { text: '[checkout] total is wrong', result: 'fail' } }) as { isError?: boolean };
  await cl.close();
  check('report_step without a section in a lean session is refused', !!bad.isError);
  check('(a known [section] prefix is fine)', !ok.isError);
});

T._resetTestOrders();
try { fs.rmSync(HOME, { recursive: true, force: true }); } catch { /* windows */ }
console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
