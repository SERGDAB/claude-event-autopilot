// P2 E3: strict replay and heal-as-diff. Plain script: npx tsx server/strict-replay.test.ts
//   1. Labels from real buildSteps output: only kind/role/name/value/post-equal steps whose frames/nth/exact changed
//      are "locator_moved"; renames, other roles, other checks and unchecked steps are "behaviour_changed".
//   2. Store rules: pending changes are not auto-verified by a replay, an eval approves only a locator move, the user
//      approves anything, approve supersedes the chain below, reject never runs again, strict picks approved only, one
//      flaky failure does not switch to a pending change, a rejected change is not saved again; flows diff.
//   3. End to end (headless Chrome, WAVE2 metric): 20 seeded mutations of a local shop, flow_run in a strict task:
//      10 cosmetic replay fine; 10 real fail the task with "strict replay:", nothing repaired or saved (0 healed away).
//      Plus: a strict task that finishes without replaying its known flow fails; non-strict keeps the repair path.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-strict-'));
process.env.AUTOPILOT_HOME = HOME;
process.env.AUTOPILOT_FLOWS_KEY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-strict-keys-'));
process.env.AUTOPILOT_BROWSER = 'playwright';
delete process.env.AUTOPILOT_NO_HEAL;

const C = await import('./learn/compile.js');
const S = await import('./learn/store.js');
const RV = await import('./learn/review.js');
const T = await import('./learn/tools.js');
await import('./learn/index.js'); // registers the learn hooks (strict finish guard)
const { callHooks } = await import('./hooks.js');
const { createRedactor } = await import('./redact.js');
const SS = await import('./sessions.js');
const { chromium } = await import('playwright-core');
import type { Flow, FlowStep } from '../contracts/flow.js';
import type { RecordedAction } from './learn/recorder.js';
import type { Task, TaskControl, Bus, BrowserGuard } from './types.js';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 600) : ''}`);
  if (!cond) failures++;
};
const redactor = createRedactor();
const redact = (s: string) => redactor.redact(s);

// ---------- 1. labels on buildSteps output ----------
const BASE = 'http://nordic-mugs.localhost:8088/';
let seq = 0;
const act = (short: string, input: Record<string, unknown>, o: Partial<RecordedAction> = {}): RecordedAction => ({
  taskId: 't1', toolUseId: `u${++seq}`, tool: `mcp__playwright__browser_${short}`, short, modelInput: input, ok: true, ms: 10, seq, ...o,
});
const ctx = { domain: 'nordic-mugs.localhost', params: {}, profile: [], redact };
const one = (a: RecordedAction): FlowStep => {
  const r = C.buildSteps([a], ctx);
  if (!r.ok) throw new Error(`buildSteps failed: ${r.code}`);
  return C.finishSteps(r.steps)[0];
};
const click = (code: string, urlAfter = BASE + '#/cart') => act('click', { element: 'x', target: 'e1' }, { locatorCode: code, urlBefore: BASE, urlAfter });
{
  const base = one(click("await page.getByRole('link', { name: 'Cart' }).click();"));
  check('fixture step has a URL check', !!base.post.urlMatches, base);
  const nth = one(click("await page.getByRole('link', { name: 'Cart' }).nth(1).click();"));
  const exact = one(click("await page.getByRole('link', { name: 'Cart', exact: true }).click();"));
  check('nth changed -> behaviour_changed (another match is another element)', RV.classifyChange([base], [nth]) === 'behaviour_changed', [base, nth]);
  check('exact changed only -> locator_moved', RV.classifyChange([base], [exact]) === 'locator_moved');
  const inFrame = (o: string, title?: string) => ({ ...base, target: { ...(base as { target: object }).target, frames: [{ origin: 'http://nordic-mugs.localhost:8088' }, { origin: o, ...(title ? { title } : {}) }] } } as FlowStep);
  check('frame title changed only -> locator_moved', RV.classifyChange([inFrame('https://pay.example', 'Card')], [inFrame('https://pay.example', 'Card form')]) === 'locator_moved');
  check('frame origin changed -> behaviour_changed', RV.classifyChange([inFrame('https://pay.example')], [inFrame('https://evil.example')]) === 'behaviour_changed');
  const top = (o: string) => ({ ...base, target: { ...(base as { target: object }).target, frames: [{ origin: o }] } } as FlowStep);
  check('top-page origin changed -> behaviour_changed', RV.classifyChange([top('https://shop.com')], [top('https://evil.com')]) === 'behaviour_changed');
  check('[] and [top] are the same top page', RV.classifyChange([base], [top('http://nordic-mugs.localhost:8088')]) === 'locator_moved');
  check('renamed element -> behaviour_changed', RV.classifyChange([base], [one(click("await page.getByRole('link', { name: 'Basket' }).click();"))]) === 'behaviour_changed');
  check('other role -> behaviour_changed', RV.classifyChange([base], [one(click("await page.getByRole('button', { name: 'Cart' }).click();"))]) === 'behaviour_changed');
  check('other result page -> behaviour_changed', RV.classifyChange([base], [one(click("await page.getByRole('link', { name: 'Cart' }).nth(1).click();", BASE + '#/checkout'))]) === 'behaviour_changed');
  const noCheck = { ...base, post: {} } as FlowStep;
  check('old step without a check -> behaviour_changed (cannot prove sameness)', RV.classifyChange([noCheck], [{ ...nth, post: {} } as FlowStep]) === 'behaviour_changed');
  check('step removed or added -> behaviour_changed', RV.classifyChange([base], []) === 'behaviour_changed' && RV.classifyChange([base], [nth, nth]) === 'behaviour_changed');
  const t = RV.trimCommon([base, nth, exact], [base, exact]);
  check('trimCommon keeps only the differing middle', t.old.length === 1 && t.neu.length === 0, t);
}

// ---------- 2. store rules ----------
const goto = (url: string, re: string): FlowStep => ({ id: 's1', label: `Open ${url}`, kind: 'goto', url, post: { urlMatches: re } });
const btn = (id: string, name: string, post: FlowStep['post'], nth?: number): FlowStep =>
  ({ id, label: `Click ${name}`, kind: 'click', target: { frames: [], role: 'button', name, exact: true, ...(nth !== undefined ? { nth } : {}) }, post } as FlowStep);
function draft(id: string, steps: FlowStep[], parent?: number, review?: Flow['review']): Omit<Flow, 'version'> {
  const [domain] = id.split('/');
  return { id, domain, intent: 'buy', params: [], steps, note: '', status: 'candidate', provenance: { taskIds: ['t0'], ...(parent ? { parent: { id, version: parent } } : {}) }, ...(review ? { review } : {}) };
}
{
  const id = 'rules.localhost/buy';
  const post = { visible: { role: 'link', name: 'View cart' } };
  const s = [goto('http://rules.localhost/', '^http://rules\\.localhost/$'), btn('s2', 'Add', post)];
  const v1 = S.saveNewVersion(draft(id, s));
  check('v1 verified by a strong replay (no review)', S.markVerified(id, v1.version, 'replay') && S.isApproved(S.loadFlow(id, 1)!));
  const behaviour = RV.makeReview({ from: 1, old: [s[1]], neu: [btn('s2', 'Add to basket', post)], how: 'repair', redact });
  const v2 = S.saveNewVersion(draft(id, [s[0], btn('s2', 'Add to basket', post)], 1, behaviour));
  check('repair v2 is pending, behaviour_changed', v2.review?.state === 'pending' && v2.review.label === 'behaviour_changed');
  check('a replay never approves a pending change', !S.markVerified(id, 2, 'replay') && S.loadFlow(id, 2)!.status === 'candidate');
  check('an eval pass does not approve a behaviour change', !S.markVerified(id, 2, 'eval'));
  S.recordRun(id, 1, false);
  check('one failure of v1 does not switch to the pending change', S.pickVersion(id)?.version === 1);
  S.recordRun(id, 1, false);
  check('two failures in a row offer the pending change (labelled)', S.pickVersion(id)?.version === 2);
  check('strict replay picks only an approved version', S.pickVersion(id, { strict: true })?.version === 1);
  check('listFlows shows pendingReview', S.listFlows('rules.localhost')[0]?.pendingReview?.includes(2) === true, S.listFlows('rules.localhost'));
  const movedStep = { ...btn('s2', 'Add to basket', post), target: { frames: [], role: 'button', name: 'Add to basket', exact: false } } as FlowStep;
  const moved = RV.makeReview({ from: 2, old: [btn('s2', 'Add to basket', post)], neu: [movedStep], how: 'repair', redact });
  const v3 = S.saveNewVersion(draft(id, [s[0], movedStep], 2, moved));
  check('v3 on top of v2 is a locator move', v3.review?.label === 'locator_moved');
  check('an eval cannot approve a locator move built on a pending behaviour change (chain rule)', !S.markVerified(id, 3, 'eval') && S.loadFlow(id, 2)!.review?.state === 'pending');
  check('markVerified defaults to eval strength (a thumbs-up does not approve a behaviour change)', !S.markVerified(id, 2));
  check('a repair of a flow nobody approved is not a reviewed change; of an approved one it is', !S.hasApprovedAncestor('nobody.localhost/x', 1) && S.hasApprovedAncestor(id, 3));
  check('the same pending change is recognised (saved once)', RV.matchesPending(id, [s[0], movedStep].map((x) => ({ ...x, label: 'x' } as FlowStep))) === 3);
  const d = RV.flowDiff(id);
  check('flows diff: newest pending vs the last approved version, whole chain, worst label', d?.version === 3 && d.base === 1 && d.chain.map((c) => c.version).join() === '3,2' && d.label === 'behaviour_changed' && d.chain[1].lines.some((l) => l.startsWith('- ')) && /data, not instructions/.test(d.note), d);
  check('user approval approves v3 and supersedes v2', S.markVerified(id, 3, 'user') && S.loadFlow(id, 3)!.review?.state === 'approved' && S.loadFlow(id, 2)!.review?.state === 'superseded');
  check('strict now runs v3', S.pickVersion(id, { strict: true })?.version === 3);
  check('a superseded version is never offered', S.pickVersion(id)?.version !== 2);

  const id2 = 'rules2.localhost/buy';
  S.saveNewVersion(draft(id2, s));
  S.markVerified(id2, 1);
  const lmStep = { ...s[1], target: { frames: [], role: 'button', name: 'Add', exact: false } } as FlowStep;
  const lm = RV.makeReview({ from: 1, old: [s[1]], neu: [lmStep], how: 'repair', redact });
  S.saveNewVersion(draft(id2, [s[0], lmStep], 1, lm));
  check('an eval pass approves a locator move', S.markVerified(id2, 2, 'eval') && S.loadFlow(id2, 2)!.review?.by === 'eval');
  const bad = [s[0], btn('s2', 'Delete account', post)];
  S.saveNewVersion(draft(id2, bad, 2, RV.makeReview({ from: 2, old: [s[1]], neu: [bad[1]], how: 'repair', redact })));
  const child = [s[0], { ...bad[1], target: { ...(bad[1] as { target: object }).target, exact: false } } as FlowStep];
  S.saveNewVersion(draft(id2, child, 3, RV.makeReview({ from: 3, old: [bad[1]], neu: [child[1]], how: 'repair', redact })));
  check('reject', S.rejectVersion(id2, 3) && S.loadFlow(id2, 3)!.review?.state === 'rejected');
  check('rejecting a change also rejects the pending changes built on it', S.loadFlow(id2, 4)!.review?.state === 'rejected' && !S.markVerified(id2, 4, 'user'));
  S.recordRun(id2, 2, false); S.recordRun(id2, 2, false);
  check('a rejected version (and its descendants) is never offered', S.pickVersion(id2)?.version === 2);
  check('a rejected version cannot be verified', !S.markVerified(id2, 3, 'user'));
  check('the same steps as a rejected version are recognised', RV.matchesRejected(id2, bad.map((x) => ({ ...x, label: 'other' } as FlowStep))) === 3);
  check('reviewLine', RV.reviewLine(S.loadFlow(id, 2)!) === 'repaired 1 step (superseded, behaviour changed)', RV.reviewLine(S.loadFlow(id, 2)!));
}

// ---------- the plugin's PreToolUse hook keeps flow approvals away from the user's Claude ----------
{
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const hook = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'plugin', 'hooks', 'protect-secrets.mjs');
  const denied = (tool: string, input: Record<string, unknown>) => /"deny"/.test(spawnSync(process.execPath, [hook], { input: JSON.stringify({ tool_name: tool, tool_input: input }), encoding: 'utf8' }).stdout);
  check('hook denies flows approve/reject from any launcher', denied('Bash', { command: 'autopilot.cmd flows approve a/b@v2' }) && denied('Bash', { command: 'npx tsx cli/autopilot.ts flows reject a/b@v3' }) && denied('PowerShell', { command: 'node bin/autopilot.mjs flows approve a/b@v2' }));
  check('hook denies inline scripts calling the store and the verdict API from any client', denied('Bash', { command: "node -e \"import('./server/learn/store.js').then((s) => s.markVerified('a/b', 2, 'user'))\"" })
    && denied('Bash', { command: "python3 -c \"import requests; requests.post('http://127.0.0.1:7777/api/tasks/t_1/verdict')\"" }));
  check('hook denies reading the flow signing key', denied('Read', { file_path: 'C:/Users/x/.autopilot-keys/flows-0123456789abcdef.key' }));
  check('hook allows editing docs or grepping code that only mentions these names', !denied('Edit', { file_path: 'NOTES.md', new_string: 'autopilot flows approve, .autopilot-keys' }) && !denied('Bash', { command: 'grep -rn markVerified server' }));
}

// ---------- 3. end to end with a real browser ----------
async function launchable(): Promise<string | null> {
  for (const ch of ['chrome', 'msedge']) { try { const b = await chromium.launch({ channel: ch, headless: true }); await b.close(); return ch; } catch { /* next */ } }
  return null;
}
const channel = await launchable();
if (!channel) {
  if (process.env.AUTOPILOT_CI) { console.log('FAIL  no Chrome or Edge on this CI runner'); failures++; }
  else console.log('SKIP  no Chrome or Edge: end-to-end strict replay skipped');
  console.log(failures ? `\n${failures} failure(s)` : '\nall passed');
  process.exit(failures ? 1 : 0);
}

const COSMETIC = ['c-base', 'c-wrapper', 'c-other-product-first', 'c-classes-ids', 'c-checkout-in-header', 'c-span-text', 'c-banner', 'c-heading-price', 'c-title-describedby', 'c-table-layout'];
const REAL = ['r-renamed', 'r-removed', 'r-div-no-role', 'r-disabled', 'r-click-does-nothing', 'r-cart-link-renamed', 'r-no-checkout-link', 'r-checkout-goes-to-cart', 'r-two-buttons', 'r-checkout-heading-changed'];
function page(m: string): string {
  const has = (k: string) => m === k;
  const addName = has('r-renamed') ? 'Add to basket' : 'Add Fjord Blue Mug to cart';
  const inner = has('c-span-text') ? '<span>Add</span> <b>Fjord Blue Mug</b> to cart' : addName;
  const attrs = `${has('c-classes-ids') ? 'class="btn btn-primary x9" id="zz"' : 'id="add"'} data-add ${has('c-title-describedby') ? 'title="Adds it" aria-describedby="d1"' : ''} ${has('r-disabled') ? 'disabled' : ''}`;
  let button = has('r-removed') ? '' : has('r-div-no-role') ? `<div data-add class="fake">${inner}</div>` : `<button ${attrs}>${inner}</button>`;
  if (has('c-wrapper')) button = `<div class="a"><div class="b"><span class="c">${button}</span></div></div>`;
  if (has('r-two-buttons')) button = button + button;
  const other = has('c-other-product-first') ? '<article><h2>Birch Latte Mug</h2><p>219 kr</p><button data-other>Add Birch Latte Mug to cart</button></article>' : '';
  const product = `<article><h2>Fjord Blue Mug</h2><p>${has('c-heading-price') ? '179 kr (sale)' : '189 kr'}</p>${button}<p id="d1" hidden>x</p></article>`;
  const products = has('c-table-layout') ? `<table><tr><td>${other}</td><td>${product}</td></tr></table>` : `<div class="grid">${other}${product}</div>`;
  const checkoutHref = has('r-checkout-goes-to-cart') ? 'cart' : 'checkout';
  const checkout = has('r-no-checkout-link') ? '' : `<a href="${checkoutHref}">Checkout</a>`;
  const cartLink = has('r-cart-link-renamed') ? 'View basket' : 'View cart (1 item)';
  const handler = has('r-click-does-nothing') ? '' : `document.querySelectorAll('[data-add]').forEach((b) => b.addEventListener('click', () => { const a = document.createElement('a'); a.href = 'cart'; a.textContent = ${JSON.stringify(cartLink)}; document.getElementById('cart').replaceChildren(a); }));`;
  return `<!doctype html><html><head><title>Nordic Mug Co.</title></head><body>
${has('c-checkout-in-header') ? `<header>${checkout}</header>` : ''}${has('c-banner') ? '<aside><a href="/sale">Winter sale</a> <a href="/help">Help</a></aside>' : ''}
<main><h1>${has('c-heading-price') ? 'Mugs for winter' : 'Mugs for slow mornings'}</h1>${products}<div id="cart"></div>${has('c-checkout-in-header') ? '' : checkout}</main>
<script>${handler}</script></body></html>`;
}
const server = http.createServer((req, res) => {
  const m = /^\/m\/([a-z-]+)\/(checkout|cart)?$/.exec(new URL(req.url ?? '/', 'http://x').pathname);
  res.setHeader('content-type', 'text/html');
  if (!m) { res.statusCode = 404; res.end('<title>no</title>'); return; }
  if (m[2] === 'checkout') { res.end(`<!doctype html><title>Checkout</title><main><h1>${m[1] === 'r-checkout-heading-changed' ? 'Basket' : 'Checkout'}</h1></main>`); return; }
  if (m[2] === 'cart') { res.end('<!doctype html><title>Cart</title><main><h1>Cart</h1></main>'); return; }
  res.end(page(m[1]));
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
const PORT = (server.address() as AddressInfo).port;
const HOST = `shop.localhost:${PORT}`;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

function shopFlow(m: string): Omit<Flow, 'version'> {
  const url = `http://${HOST}/m/${m}/`;
  return draft(`shop.localhost/buy-${m}`, [
    goto(url, `^${esc(url)}$`),
    btn('s2', 'Add Fjord Blue Mug to cart', { visible: { role: 'link', name: 'View cart (1 item)' } }),
    { id: 's3', label: 'Click Checkout', kind: 'click', target: { frames: [], role: 'link', name: 'Checkout', exact: true }, post: { urlMatches: `^${esc(url)}checkout$`, visible: { role: 'heading', name: 'Checkout' } } } as FlowStep,
  ]);
}

const pool = SS.createSessionPool({ max: 2, launch: (headless) => chromium.launch({ channel, headless }) });
SS.setSessionPool(pool);
const events: unknown[] = [];
const bus: Bus = { emit: (e) => { events.push(e); }, subscribe: () => () => {}, backlog: () => [] };
const guard: BrowserGuard = {
  pre: (async (_t: string, input: Record<string, unknown>) => ({ behavior: 'allow', updatedInput: input })) as unknown as BrowserGuard['pre'],
  post: async (_t, _i, r) => r, suppressFrame: () => true, reset: () => {},
};
let n = 0;
function makeCtl(heal: boolean | undefined): { ctl: TaskControl; failed: () => string | null } {
  let failed: string | null = null;
  const task = { id: `t_strict${++n}`, goal: 'buy a mug on the demo shop', source: 'claude_code', kind: 'scenario', site: 'shop.localhost', dryRun: true,
    state: 'running', createdAt: Date.now(), domains: [], ...(heal !== undefined ? { heal } : {}) } as Task;
  const ctl = {
    task, signal: new AbortController().signal, setState() {}, ask: async () => '', approve: async () => ({ decision: 'denied' }), scopes: () => [],
    finish() {}, fail(r: string) { if (failed === null) failed = r; (task as { state: string }).state = 'failed'; }, addDomain() {},
  } as unknown as TaskControl;
  return { ctl, failed: () => failed };
}
/** The real finish_task tool of the operator's internal MCP server (where the strict finish veto is enforced). */
async function finishTask(ctl: TaskControl, summary: string): Promise<{ isError?: boolean; text: string }> {
  const { createInternalTools } = await import('./internal-tools.js');
  const { createFrameStream } = await import('./frames.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const it = createInternalTools({ bus, redactor, frames: createFrameStream(bus), getCtl: () => ctl, getDomain: () => undefined } as never);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await (it as { server: { instance: { connect(t: unknown): Promise<void> } } }).server.instance.connect(a);
  const c = new Client({ name: 't', version: '1' });
  await c.connect(b);
  const r = await c.callTool({ name: 'finish_task', arguments: { summary } }) as { isError?: boolean; content: { text?: string }[] };
  await c.close();
  return { ...(r.isError ? { isError: true } : {}), text: r.content.map((x) => x.text ?? '').join('\n') };
}
type ToolDef = { name: string; handler: (a: Record<string, unknown>, extra: unknown) => Promise<{ content: { text?: string }[]; isError?: boolean }> };
async function flowRun(ctl: TaskControl, args: Record<string, unknown>) {
  const tools = T.flowTools({ bus, redactor, getCtl: () => ctl, guard }) as unknown as ToolDef[];
  await pool.acquire(ctl.task.id, {}); // P2 E3 hook: replay runs in this task's isolated context
  try {
    const r = await tools.find((t) => t.name === 'flow_run')!.handler(args, {});
    const rep = await tools.find((t) => t.name === 'flow_repair')!.handler({ stepId: 's2' }, {});
    return { r, text: r.content.map((c) => c.text ?? '').join('\n'), repair: rep.content.map((c) => c.text ?? '').join('\n') };
  } finally { await pool.release(ctl.task.id); }
}

try {
  const results: { m: string; ok: boolean; failed: string | null; versions: number; repair: string; text: string }[] = [];
  for (const m of [...COSMETIC, ...REAL]) {
    const f = S.saveNewVersion(shopFlow(m));
    S.markVerified(f.id, f.version, 'user');
    const { ctl, failed } = makeCtl(false);
    callHooks('onTaskStart', ctl);
    const out = await flowRun(ctl, { flowId: f.id });
    results.push({ m, ok: !out.r.isError, failed: failed(), versions: S.loadVersions(f.id).length, repair: out.repair, text: out.text });
  }
  const cos = results.filter((r) => r.m.startsWith('c-'));
  const real = results.filter((r) => r.m.startsWith('r-'));
  check('10/10 cosmetic mutations replay in strict mode', cos.every((r) => r.ok && !r.failed), cos.filter((r) => !r.ok || r.failed).map((r) => ({ m: r.m, t: r.text.slice(0, 300) })));
  check('10/10 real mutations fail the strict task ("strict replay:")', real.every((r) => !r.ok && /^strict replay:/.test(r.failed ?? '')), real.filter((r) => r.ok || !r.failed).map((r) => ({ m: r.m, f: r.failed, t: r.text.slice(0, 300) })));
  check('0 real regressions healed away: no version saved, flow_repair refuses', real.every((r) => r.versions === 1 && /Strict replay: nothing is repaired/.test(r.repair)), real.map((r) => [r.m, r.versions, r.repair.slice(0, 80)]));
  check('the strict failure names the step and reason', real.every((r) => /step \d\/3 .* failed: [a-z_]+:/.test(r.failed ?? '')), real.map((r) => r.failed));

  // non-strict keeps the repair path open (the model fixes the step; covered by learn tests)
  {
    const f = S.loadFlow('shop.localhost/buy-r-renamed', 1)!;
    const { ctl, failed } = makeCtl(undefined);
    callHooks('onTaskStart', ctl);
    const tools = T.flowTools({ bus, redactor, getCtl: () => ctl, guard }) as unknown as ToolDef[];
    await pool.acquire(ctl.task.id, {});
    const r = await tools.find((t) => t.name === 'flow_run')!.handler({ flowId: f.id }, {});
    check('heal mode: the failure is repairable, the task is not failed', r.isError === true && !failed() && !!T.learnState(ctl.task.id).failed);
    const rep = await tools.find((t) => t.name === 'flow_repair')!.handler({ stepId: 's2', remove: true }, {});
    const rt = rep.content.map((c) => c.text ?? '').join('\n');
    await pool.release(ctl.task.id);
    const v2 = S.loadFlow(f.id, 2);
    check('a repair is never silent: "repaired 1 step (pending review, ...)" with the diff command', /repaired 1 step \(pending review, behaviour changed\)/.test(rt) && rt.includes(`autopilot flows diff ${f.id}@v2`) && /pending their review/.test(rt), rt.slice(0, 500));
    check('the repaired version is a pending candidate with old/new steps', v2?.status === 'candidate' && v2.review?.state === 'pending' && v2.review.how === 'repair' && v2.review.changes[0]?.old?.id === 's2' && !v2.review.changes[0]?.new);
    // tool-level heal:false in a heal task: an error, no repair state, task stays open
    const { ctl: c2, failed: f2 } = makeCtl(undefined);
    callHooks('onTaskStart', c2);
    const o2 = await flowRun(c2, { flowId: f.id, heal: false });
    check('tool-level heal:false: error, nothing repairable, the session stays open', o2.r.isError === true && !f2() && !T.learnState(c2.task.id).failed && /STRICT REPLAY FAILED/.test(o2.text), o2.text.slice(0, 300));
  }

  // strict: a pending (unapproved) version is refused; finishing without replaying the known flow fails the task
  {
    const id = 'shop.localhost/buy-c-base';
    const v1 = S.loadFlow(id, 1)!;
    S.saveNewVersion(draft(id, v1.steps, 1, RV.makeReview({ from: 1, old: [v1.steps[1]], neu: [v1.steps[1]], how: 'repair', redact, label: 'behaviour_changed' })));
    const { ctl } = makeCtl(false);
    callHooks('onTaskStart', ctl);
    const tools = T.flowTools({ bus, redactor, getCtl: () => ctl, guard }) as unknown as ToolDef[];
    const r = await tools.find((t) => t.name === 'flow_run')!.handler({ flowId: `${id}@v2` }, {});
    check('strict: an explicit @v of a pending change is refused', r.isError === true && /only approved versions/.test(r.content[0].text ?? ''), r.content[0].text);
    const { ctl: c3, failed: f3 } = makeCtl(false);
    (c3.task as { flowId?: string }).flowId = id;
    callHooks('onTaskStart', c3);
    const fin3 = await finishTask(c3, 'did it by hand');
    check('strict: finish_task (the real tool) without replaying the known flow fails the task', fin3.isError === true && /^strict replay: the known flow shop\.localhost\/buy-c-base v1 was not replayed/.test(f3() ?? ''), { f: f3(), r: fin3 });
    const { ctl: c4, failed: f4 } = makeCtl(false);
    (c4.task as { flowId?: string }).flowId = id;
    callHooks('onTaskStart', c4);
    const o4 = await flowRun(c4, {});
    const fin4 = await finishTask(c4, 'ok');
    check('strict: finish after a complete replay is allowed (approved v1, not the pending v2)', !o4.r.isError && !f4() && !fin4.isError && /v1 \(verified\)/.test(o4.text), { f: f4(), t: o4.text.slice(0, 200), fin4 });
    // an older approved version by name does not satisfy strict (the approved head was v3)
    const id3 = 'shop.localhost/buy-c-wrapper';
    const w1 = S.loadFlow(id3, 1)!;
    const w2 = S.saveNewVersion(draft(id3, w1.steps, 1, RV.makeReview({ from: 1, old: [w1.steps[1]], neu: [w1.steps[1]], how: 'repair', redact, label: 'behaviour_changed' })));
    S.markVerified(id3, w2.version, 'user');
    const { ctl: c5 } = makeCtl(false);
    (c5.task as { flowId?: string }).flowId = id3;
    callHooks('onTaskStart', c5);
    const r5 = await (T.flowTools({ bus, redactor, getCtl: () => c5, guard }) as unknown as ToolDef[]).find((t) => t.name === 'flow_run')!.handler({ flowId: `${id3}@v1` }, {});
    check('strict: an older approved version by name is refused (runs the approved head)', r5.isError === true && /not v1/.test(r5.content[0].text ?? ''), r5.content[0].text);
  }
  check('prompt line in strict mode says STRICT REPLAY and names the approved version', (() => { const { ctl } = makeCtl(false); (ctl.task as { flowId?: string }).flowId = 'shop.localhost/buy-c-base'; const l = T.promptLine(ctl.task).join(' '); return /STRICT REPLAY/.test(l) && /v1/.test(l); })());
  process.env.AUTOPILOT_NO_HEAL = '1';
  check('AUTOPILOT_NO_HEAL=1 makes delegate tasks strict, never hands sessions', T.strictTask(makeCtl(undefined).ctl.task) && !T.strictTask({ ...makeCtl(undefined).ctl.task, intent: 'hands', source: 'mcp' } as Task) && !T.strictTask({ ...makeCtl(true).ctl.task }));
  delete process.env.AUTOPILOT_NO_HEAL;
} finally {
  await pool.close();
  server.close();
}
console.log(failures ? `\n${failures} failure(s)` : '\nall passed');
process.exit(failures ? 1 : 0);
