// P2 M3 tests: learned flows that replay to a pass.
// Plain script: npx tsx server/m3.test.ts
//   1. locators the operator writes: chains, hasText filters, plain-text regex names, role=A >> role=B, text targets
//   2. compile: a chained locator becomes target.within (prices/counts stripped, checked like a name); text targets
//      resolve against the before-snapshot; unsafe scopes stop
//   3. replay on a real page: the element inside its one scope; an ambiguous scope fails; a nameless element in a row
//   4. clean start: only exploring suite tasks on their own local site; clears cookies + storage + open tabs; a late or
//      missing clean start makes the run not complete
//   5. failed runs: segments before the first failed report, ids .f<n>, never complete, never replay-verified
//   6. suite hook: learnFresh for local flows without needs; a trusted incomplete segment is a prefix (judge model)
//   7. learning hint only for local exploring tasks; harmless echoes only for letters typed in a search field
//   8. privacy: no test value in any saved flow or draft
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-m3-'));
process.env.AUTOPILOT_HOME = HOME;
process.env.AUTOPILOT_WALLET_KEYSTORE = 'file';
process.env.AUTOPILOT_FLOWS_KEY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-m3-keys-'));
delete process.env.AUTOPILOT_MODEL; delete process.env.AUTOPILOT_MODEL_ROUTINE; delete process.env.AUTOPILOT_STEP_CACHE;
fs.writeFileSync(path.join(HOME, 'profile.md'), ['# Profile', '- Name: Test Person', '- City: Exampleville', ''].join('\n'));

const L = await import('./learn/locator.js');
const PH = await import('./learn/placeholders.js');
const C = await import('./learn/compile.js');
const S = await import('./learn/store.js');
const X = await import('./learn/explore.js');
const FX = await import('./learn/fixtures.js');
const K = await import('./learn/cache.js');
const R = await import('./learn/replay.js');
const F = await import('./learn/fresh.js');
const T = await import('./learn/tools.js');
import type { RecordedAction } from './learn/recorder.js';
import type { FlowStep } from '../contracts/flow.js';
import type { Task } from './types.js';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 900) : ''}`);
  if (!cond) failures++;
};
const allText = (x: unknown) => JSON.stringify(x);

// ---------- 1. locators ----------
{
  const P = (s: string) => L.parseLocatorCode(`await page.${s}.click();`);
  const a = P(`getByRole('row', { name: 'Trail Mug 249 kr' }).getByRole('button', { name: 'Remove' })`);
  check('chain: row > button', a?.kind === 'role' && a.role === 'button' && a.value === 'Remove' && a.within?.role === 'row' && a.within.name === 'Trail Mug 249 kr', a);
  const b = P(`getByRole('listitem').filter({ hasText: 'Trail Mug' }).getByRole('button', { name: 'Remove' })`);
  check('chain: listitem filtered by text > button', b?.within?.role === 'listitem' && b.within.text === 'Trail Mug' && !b.within.name && b.value === 'Remove', b);
  const c = P(`getByRole('button', { name: /remove/i })`);
  const d = P(`getByRole('button', { name: /^Remove$/ })`);
  check('regex names: plain text, ^..$ without i is exact', c?.value === 'remove' && !c.exact && d?.value === 'Remove' && d.exact === true, [c, d]);
  check('regex names with classes or quantifiers are not read', P(`getByRole('button', { name: /Rem.*ve/ })`) === null && P(`getByRole('button', { name: /\\d+ items/ })`) === null);
  const e = P(`locator('role=row[name="Trail Mug"] >> role=button[name="Remove"]')`);
  check('selector chain role=A >> role=B', e?.within?.role === 'row' && e.within.name === 'Trail Mug' && e.value === 'Remove' && e.role === 'button', e);
  const f = P(`locator('role=button[name=/apply/i]')`);
  check('role selector with a regex name', f?.role === 'button' && f.value === 'apply', f);
  const g = P(`locator('text=Remove')`);
  const h = P(`locator('button:has-text("Remove")')`);
  check('text= and :has-text() targets', g?.kind === 'text' && g.value === 'Remove' && h?.kind === 'role' && h.role === 'button' && h.value === 'Remove', [g, h]);
  check('three-level chains and a scope that is not a role are not representable', P(`getByRole('list').getByRole('listitem').getByRole('button', { name: 'X' })`) === null && P(`getByText('Trail Mug').getByRole('button', { name: 'X' })`) === null);
  const n = P(`locator('role=button[name="Remove"] >> nth=1')`);
  check('>> nth=N', n?.nth === 1 && n.value === 'Remove', n);
  const sp = L.parseLocatorCode(`await page.getByRole('row', { name: 'Trail Mug' }).getByRole('spinbutton').fill('2');`);
  check('a nameless element inside a scope', sp?.role === 'spinbutton' && sp.value === '' && sp.within?.name === 'Trail Mug' && sp.action === 'fill', sp);
  check('scoped locator code renders the scope', L.locatorCode({ frames: [], role: 'button', name: 'Remove', within: { role: 'row', name: 'Trail Mug' } } as never) === `page.getByRole('row', { name: 'Trail Mug' }).getByRole('button', { name: 'Remove' })`);
}

// ---------- 2. compile ----------
const BASE = 'http://shop.localhost:8090/';
let seq = 0;
const act = (short: string, input: Record<string, unknown>, o: Partial<RecordedAction> = {}): RecordedAction => ({
  taskId: 'task_a', toolUseId: `u${++seq}`, tool: `mcp__playwright__browser_${short}`, short, modelInput: input, ok: true, ms: 10, seq, ...o,
});
const cartPairs = [{ role: 'heading', name: 'Your cart' }, { role: 'row', name: 'Trail Mug 249 kr 2 498 kr' }, { role: 'row', name: 'Headlamp 399 kr 1 399 kr' }, { role: 'button', name: 'Remove' }, { role: 'button', name: 'Remove' }, { role: 'link', name: 'Go to checkout' }];
const ctx = () => ({ domain: 'shop.localhost', params: {}, profile: PH.readProfileEntries(), redact: (s: string) => s });
{
  const rm = act('click', { element: 'Remove', target: 'e40' }, { locatorCode: `await page.getByRole('row', { name: 'Trail Mug 249 kr 2 498 kr' }).getByRole('button', { name: 'Remove' }).click();`, urlBefore: BASE + '#/cart', urlAfter: BASE + '#/cart', before: cartPairs, after: cartPairs.filter((p) => !/Trail/.test(p.name)).concat([{ role: 'heading', name: 'Removed from your cart' }]) });
  const b = C.buildSteps([act('navigate', { url: BASE + '#/cart' }, { urlAfter: BASE + '#/cart', after: cartPairs }), rm], ctx());
  const st = b.ok ? b.steps[1] as FlowStep & { target: { within?: { role: string; name?: string } } } : undefined;
  check('a chained click compiles with its scope, prices and counts stripped', b.ok && st?.kind === 'click' && st.target.name === 'Remove' && st.target.within?.role === 'row' && st.target.within.name === 'Trail Mug', b);
  check('its label names the scope', b.ok && /Click button “Remove” in row “Trail Mug”/.test(C.finishSteps(b.steps)[1].label), b.ok ? C.finishSteps(b.steps)[1].label : b);
  const qty = act('type', { element: 'Qty', target: 'e41', text: '3' }, { locatorCode: `await page.getByRole('row', { name: 'Headlamp 399 kr' }).getByRole('spinbutton').fill('3');`, urlBefore: BASE + '#/cart', urlAfter: BASE + '#/cart', before: cartPairs });
  const b2 = C.buildSteps([qty], { ...ctx(), fixtures: FX.fixtureSink(BASE, 'task_q') });
  const s2 = b2.ok ? b2.steps[0] as FlowStep & { target: { name: string; within?: { name?: string } }; value: string } : undefined;
  check('a nameless spinbutton inside a row compiles (value as a fixture)', b2.ok && s2?.kind === 'fill' && s2.target.name === '' && s2.target.within?.name === 'Headlamp' && /^\{\{fixture:/.test(s2.value), b2);
  const pers = act('click', { element: 'x', target: 'e1' }, { locatorCode: `await page.getByRole('row', { name: 'Test Person order' }).getByRole('button', { name: 'Remove' }).click();`, urlBefore: BASE + '#/cart', urlAfter: BASE + '#/cart' });
  const b3 = C.buildSteps([pers], ctx());
  check('a scope holding profile data stops (personal_in_locator)', !b3.ok && b3.code === 'personal_in_locator', b3);
  const num = act('click', { element: 'x', target: 'e1' }, { locatorCode: `await page.getByRole('row', { name: '1234 kr' }).getByRole('button', { name: 'Remove' }).click();`, urlBefore: BASE + '#/cart', urlAfter: BASE + '#/cart' });
  const b4 = C.buildSteps([num], ctx());
  check('a scope that is only a price stops (locator_unstable)', !b4.ok && b4.code === 'locator_unstable', b4);
  const txt = act('click', { element: 'Go to checkout', target: 'text=Go to checkout' }, { locatorCode: `await page.locator('text=Go to checkout').click();`, urlBefore: BASE + '#/cart', urlAfter: BASE + '#/checkout', before: cartPairs });
  const b5 = C.buildSteps([txt], ctx());
  check('a text target is the one interactive element with that name in the before-snapshot', b5.ok && b5.steps[0].kind === 'click' && (b5.steps[0] as { target: { role: string; name: string } }).target.role === 'link', b5);
  const amb = act('click', { element: 'Remove', target: 'text=Remove' }, { locatorCode: `await page.getByText('Remove').click();`, urlBefore: BASE + '#/cart', urlAfter: BASE + '#/cart', before: cartPairs });
  const b6 = C.buildSteps([amb], ctx());
  check('…but not when two elements have that name', !b6.ok && b6.code === 'locator_unsupported', b6);
  const snap = L.parseSnapshot('- link "Wool Beanie 199 kr" [ref=e12] [cursor=pointer]:\n  - /url: "#/p/wool-beanie"\n- link "Cart (3)" [ref=e2]:\n  - /url: "#/cart"\n- link "Go to cart" [ref=e5]:\n  - /url: "#/cart"');
  check('snapshot: a link keeps its /url (memory only)', snap[0].url === '#/p/wool-beanie' && snap[1].url === '#/cart', snap);
  const pairs = snap.map(({ role, name, url }) => ({ role, name, url }));
  const hr = act('click', { element: 'Wool Beanie', target: 'a[href="#/p/wool-beanie"]' }, { locatorCode: `await page.locator('a[href="#/p/wool-beanie"]').click();`, urlBefore: BASE, urlAfter: BASE + '#/p/wool-beanie', before: pairs });
  const bh = C.buildSteps([hr], ctx());
  check('an a[href=..] click is the link with that url (price stripped)', bh.ok && (bh.steps[0] as { target: { role: string; name: string } }).target.name === 'Wool Beanie', bh);
  const hc = act('click', { element: 'Cart', target: 'header a[href="#/cart"]' }, { locatorCode: `await page.locator('header a[href="#/cart"]').click();`, urlBefore: BASE, urlAfter: BASE + '#/cart', before: pairs });
  check('…but not when two links with different names go there', !C.buildSteps([hc], ctx()).ok);
  const snap2 = L.parseSnapshot('- banner [ref=e1]:\n  - navigation [ref=e2]:\n    - link "Cart (3)" [ref=e3]:\n      - /url: "#/cart"\n- main [ref=e4]:\n  - link "Go to cart" [ref=e5]:\n    - /url: "#/cart"');
  check('snapshot: each element knows its landmark', snap2.find((x) => x.ref === 'e3')?.land === 'navigation' && snap2.find((x) => x.ref === 'e5')?.land === 'main', snap2);
  const navc = act('click', { element: 'Cart', target: 'nav a[href="#/cart"]' }, { locatorCode: `await page.locator('nav a[href="#/cart"]').click();`, urlBefore: BASE, urlAfter: BASE + '#/cart', before: snap2.map(({ role, name, url, land }) => ({ role, name, url, land })) });
  const bn = C.buildSteps([navc], ctx());
  const tn = bn.ok ? (bn.steps[0] as { target: { name: string; within?: { role: string }; counted?: boolean } }).target : undefined;
  check('nav a[href=..]: the link of that landmark, scoped to it', bn.ok && tn?.name === 'Cart' && tn.within?.role === 'navigation', bn);
  const rx = act('click', { element: 'Apply', target: 'e9' }, { locatorCode: `await page.getByRole('button', { name: /apply/i }).click();`, urlBefore: BASE + '#/cart', urlAfter: BASE + '#/cart' });
  const b7 = C.buildSteps([rx], ctx());
  check('a regex-named click compiles as a role + name', b7.ok && (b7.steps[0] as { target: { name: string } }).target.name === 'apply', b7);
}

// ---------- 3. replay on a real page ----------
{
  const { chromium } = await import('playwright-core');
  let browser: import('playwright-core').Browser | null = null;
  for (const ch of ['chrome', 'msedge']) { try { browser = await chromium.launch({ channel: ch, headless: true }); break; } catch { /* next */ } }
  if (!browser) console.log('SKIP  replay on a real page (no Chrome or Edge to launch)');
  else {
    const APP = `<!doctype html><title>Cart</title><main><h1>Your cart</h1><table>
<tr><td>Trail Mug 249 kr</td><td><input type="number" aria-label="Qty" value="2"></td><td><button>Remove</button></td></tr>
<tr><td>Headlamp 399 kr</td><td><input type="number" aria-label="Qty" value="1"></td><td><button>Remove</button></td></tr>
<tr><td>Headlamp case 99 kr</td><td><button>Remove</button></td></tr></table><div id="out"></div></main><script>
document.querySelectorAll('button').forEach((b)=>b.onclick=()=>{ const r=b.closest('tr'); document.getElementById('out').insertAdjacentHTML('beforeend','<h2>Removed '+r.cells[0].textContent.replace(/ \\d+ kr/,'')+'</h2>'); r.remove(); });
localStorage.setItem('cart','x'); document.cookie='sid=abc; path=/';</script>`;
    const server = http.createServer((q, res) => { res.writeHead(q.url === '/' ? 200 : 404, { 'content-type': 'text/html' }); res.end(q.url === '/' ? APP : 'no'); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as AddressInfo).port;
    const O = `http://m3shop.localhost:${port}`;
    const U = `${O}/`;
    const bctx = await browser.newContext();
    await bctx.newPage();
    const guard = { pre: async (_t: string, input: Record<string, unknown>) => ({ behavior: 'allow', updatedInput: input }), post: async (_t: string, _i: unknown, r: unknown) => r, suppressFrame: () => true };
    const deps = (taskId: string) => ({
      guard: guard as never, bus: { emit: () => {} } as never, context: async () => bctx, profile: [], redact: (s: string) => s,
      ctl: { task: { id: taskId, goal: 'test', state: 'running' }, signal: new AbortController().signal, addDomain: () => {} } as never,
    });
    const top = [{ origin: O }];
    const mk = (id: string, steps: FlowStep[]) => S.saveNewVersion({ id: `m3shop.localhost/${id}`, domain: 'm3shop.localhost', intent: id, params: [], steps, note: '', status: 'candidate', provenance: { taskIds: ['t'] } });
    const goto: FlowStep = { id: 's1', label: 'Open', kind: 'goto', url: U, post: {} };
    const rm = (scope: Record<string, unknown>) => ({ id: 's2', label: 'Remove', kind: 'click', target: { frames: top, role: 'button', name: 'Remove', within: scope }, post: {} }) as unknown as FlowStep;
    const f1 = mk('scoped', [goto, { ...rm({ role: 'row', name: 'Headlamp', exact: false }), post: { visible: { role: 'heading', name: 'Removed Headlamp' } } } as FlowStep]);
    const r1 = await R.runFlow(f1, {}, deps('t1'), 0);
    // "Headlamp" is a substring of two rows ("Headlamp" and "Headlamp case"): an ambiguous scope must fail, never pick one
    check('an ambiguous scope (two rows match) fails as ambiguous, nothing clicked', !r1.ok && /^ambiguous:/.test(r1.reason ?? '') && !r1.acted, r1.reason);
    const f2 = mk('scoped2', [goto, { ...rm({ role: 'row', name: 'Trail Mug' }), post: { visible: { role: 'heading', name: 'Removed Trail Mug' } } } as FlowStep]);
    const r2 = await R.runFlow(f2, {}, deps('t2'), 0);
    check('the Remove button inside the one matching row (the right line goes)', r2.ok && /Removed Trail Mug/.test(r2.excerpt) && !/Removed Headlamp/.test(r2.excerpt), r2.reason ?? r2.excerpt);
    const f3 = mk('qty', [goto, { id: 's2', label: 'Fill', kind: 'fill', target: { frames: top, role: 'spinbutton', name: '', within: { role: 'row', name: 'Trail Mug' } }, value: '{{task.q}}', post: {} } as unknown as FlowStep]);
    const r3 = await R.runFlow(f3, { q: '5' }, deps('t3'), 0);
    const page = bctx.pages()[bctx.pages().length - 1];
    check('a nameless spinbutton in its row gets the value', r3.ok && (await page.locator('tr').first().locator('input').inputValue()) === '5', r3.reason);
    // ---------- 4. clean start on the real context ----------
    await page.goto(U);
    const before = (await bctx.cookies()).length;
    await F.clearOriginIn(bctx, O);
    const after = (await bctx.cookies()).length;
    const parked = page.url();
    const ls = await (async () => { await page.goto(U.replace('/', '/') + '#x').catch(() => {}); return page.evaluate(() => localStorage.getItem('cart')); })();
    check('clean start: the origin\'s cookies are gone and its tabs were parked', before > 0 && after === 0 && parked === 'about:blank', { before, after, parked });
    check('clean start: the page reloads with only what it sets itself (fresh storage)', ls === 'x');
    await browser.close();
    server.close();
  }
}
{
  const task = (o: Partial<Task> & { params?: Record<string, unknown> }) => ({ id: 'tf', intent: 'suite-cart', site: 'shop.localhost', params: { learnFresh: 'http://shop.localhost:8090' }, ...o }) as never;
  check('clean start: an exploring suite task on its own local site', F.freshOrigin(task({})) === 'http://shop.localhost:8090');
  check('clean start: never another site, a real site, a cleanup, a lean session, or without the request',
    !F.freshOrigin(task({ site: 'other.localhost' })) && !F.freshOrigin(task({ site: 'shop.example.com', params: { learnFresh: 'https://shop.example.com' } }))
    && !F.freshOrigin(task({ intent: 'suite-cart-cleanup' })) && !F.freshOrigin(task({ params: { learnFresh: 'http://shop.localhost:8090', leanSections: ['a'] } }))
    && !F.freshOrigin(task({ params: {} })) && !F.freshOrigin(task({ intent: 'buy' })));
  process.env.AUTOPILOT_PORT = '8090';
  check('clean start: never the daemon\'s own origin', !F.freshOrigin(task({ site: 'localhost', params: { learnFresh: 'http://localhost:8090' } })));
  delete process.env.AUTOPILOT_PORT;
  let ran = false;
  const p = F.startFresh({ id: 'tf2', intent: 'suite-cart', site: 'shop.localhost', params: { learnFresh: 'http://shop.localhost:8090' } } as never, async () => { ran = true; return { pages: () => [], newPage: async () => { throw new Error('no browser'); } } as never; });
  await p;
  check('a failed clean start is recorded (the run is then not complete)', ran && F.freshBefore('tf2', Date.now()) === false);
  F.freshState('tf2')!.ok = true; F.freshState('tf2')!.doneAt = 1000;
  check('a clean start that finished after the first action does not count', F.freshBefore('tf2', 500) === false && F.freshBefore('tf2', 2000) === true && F.freshBefore('none', 1) === undefined);
}

// ---------- 5. failed runs ----------
const GOAL = 'SITE SUITE shop.localhost, flow "cart" (Spec: Cart). Goal: Find the bugs in the "Cart" part.';
const home = [{ role: 'heading', name: 'Fjordline' }, { role: 'link', name: 'Trail Mug' }];
const prod = [{ role: 'heading', name: 'Trail Mug' }, { role: 'button', name: 'Add to cart' }];
const run = (): RecordedAction[] => {
  seq = 0;
  return [
    act('navigate', { url: BASE }, { urlAfter: BASE, after: home }),
    act('click', { element: 'Trail Mug', target: 'e3' }, { locatorCode: `await page.getByRole('link', { name: 'Trail Mug' }).click();`, urlBefore: BASE, urlAfter: BASE + '#/product/2', before: home, after: prod }),
    act('click', { element: 'Add', target: 'e9' }, { locatorCode: `await page.getByRole('button', { name: 'Add to cart' }).click();`, urlBefore: BASE + '#/product/2', urlAfter: BASE + '#/product/2', before: prod, after: [...prod, { role: 'heading', name: 'Added to your cart' }] }),
    act('click', { element: 'Cart', target: 'e2' }, { locatorCode: `await page.getByRole('link', { name: 'Cart' }).click();`, urlBefore: BASE + '#/product/2', urlAfter: BASE + '#/cart', before: prod, after: cartPairs }),
    act('click', { element: 'Checkout', target: 'e7' }, { locatorCode: `await page.getByRole('link', { name: 'Go to checkout' }).click();`, urlBefore: BASE + '#/cart', urlAfter: BASE + '#/checkout', before: cartPairs, after: [{ role: 'heading', name: 'Checkout' }] }),
  ];
};
{
  const inp = { taskId: 'task_f', goal: GOAL, intent: 'suite-cart', actions: run(), purchaseApproved: false, profile: PH.readProfileEntries(), fixtures: true };
  const r = X.compileExplore({ ...inp, failSeq: 4 });
  check('a run compiles both ways: as passed (whole) and as failed (up to its first failed report)', r.ok && r.file.drafts[0]?.steps.length === 5 && r.file.failDrafts?.[0]?.steps.length === 3, r.ok ? { d: r.file.drafts.map((d) => d.steps.length), f: r.file.failDrafts?.map((d) => d.steps.length) } : r);
  check('failed-run drafts are .f<n>, never complete', r.ok && r.file.failDrafts![0].id === 'shop.localhost/suite-cart.f1' && !(r.file.failDrafts![0] as { complete?: boolean }).complete && (r.file.drafts[0] as { complete?: boolean }).complete === true && X.fromFailedRun('shop.localhost/suite-cart.f1') && !X.fromFailedRun('shop.localhost/suite-cart.s2'));
  if (r.ok) S.saveDraft('task_f', r.file);
  const out = await X.onFlowPassed({ flows: [{ status: 'fail', attempts: [{ taskId: 'task_f', status: 'fail' }] }] }, { waitMs: 0, log: () => {} });
  check('a failed suite row learns its .f segment as a candidate, not the whole run', out.saved.length === 1 && /suite-cart\.f1 v1/.test(out.saved[0]) && !S.pickVersion('shop.localhost/suite-cart'), out);
  // promotion: a verify pass of a .f flow never verifies it
  fs.appendFileSync(path.join(HOME, 'tasks.jsonl'), JSON.stringify({ id: 'task_v', params: { verifyFresh: 'http://shop.localhost:8090' }, data: { verify: { flowId: 'shop.localhost/suite-cart.f1', version: 1, ok: true, done: 3, of: 3, strong: 3 } } }) + '\n');
  const pr = X.promoteReplay('task_v');
  check('a fresh passing replay of a failed-run flow does not verify it (but trusts it)', !pr.verified && /did not pass/.test(pr.skipped ?? '') && S.pickVersion('shop.localhost/suite-cart.f1')?.status === 'candidate', pr);
}

// ---------- 5b. review fixes: the runner really calls the hook; .f never verified; regex time; name + text; item scopes ----------
{
  const RN = await import('./suites/runner.js');
  const inp = { taskId: 'task_s', goal: GOAL.replace('"cart"', '"orders"'), intent: 'suite-orders', actions: run(), purchaseApproved: false, profile: PH.readProfileEntries(), fixtures: true };
  const r = X.compileExplore(inp);
  if (r.ok) S.saveDraft('task_s', r.file);
  const attempt = { taskId: 'task_s', state: 'done', status: 'pass', ms: 1, checks: [], steps: [], evidence: {} };
  const row = { id: 'orders', title: 'x', status: 'skipped', attempts: [], ms: 0, modelCalls: 0, costUsd: 0 } as never;
  await RN.settleFlow(row, { attempt, verdict: { status: 'pass', checks: [], steps: [], unverified: true, safetyOk: true } } as never, { state: 'done', view: { state: 'done' }, auto: [], ms: 1 } as never, { log: () => {} });
  check('settleFlow really runs the learning hook (a passing suite row learns its flow)', !!S.pickVersion('shop.localhost/suite-orders'));
  const r2 = X.compileExplore({ ...inp, taskId: 'task_s2', intent: 'suite-prices', failSeq: 5 });
  if (r2.ok) S.saveDraft('task_s2', r2.file);
  const row2 = { id: 'prices', title: 'x', status: 'skipped', attempts: [], ms: 0, modelCalls: 0, costUsd: 0 } as never;
  await RN.settleFlow(row2, { attempt: { ...attempt, taskId: 'task_s2', status: 'fail' }, verdict: { status: 'fail', checks: [], steps: [], unverified: true, safetyOk: true } } as never, { state: 'done', view: { state: 'done' }, auto: [], ms: 1 } as never, { log: () => {} });
  const ff = S.pickVersion('shop.localhost/suite-prices.f1');
  check('…and a safe failed row learns its .f segment (without the action the failed report was about)', !!ff && ff.steps.length === 4 && !S.pickVersion('shop.localhost/suite-prices'), ff?.steps.map((s) => s.label));
  check('a .f flow is never verified by a replay or an eval, only by the user', !!ff && !S.markVerified(ff.id, ff.version, 'replay') && !S.markVerified(ff.id, ff.version, 'eval') && S.markVerified(ff.id, ff.version, 'user'));
  const t0 = Date.now();
  const long = act('click', { element: 'x', target: 'css' }, { locatorCode: `await page.locator('div.product-card-list-item-wrapper-with-a-long-name > section.x > button[data-testid="add-to-cart-button"]').click();`, urlBefore: BASE, urlAfter: BASE, before: cartPairs });
  C.buildSteps([long], ctx());
  check('a long CSS selector is decided at once (no regex backtracking)', Date.now() - t0 < 500, Date.now() - t0);
  const nt = act('click', { element: 'x', target: 'e1' }, { locatorCode: `await page.getByRole('button', { name: 'Add' }).filter({ hasText: 'Mug' }).click();`, urlBefore: BASE, urlAfter: BASE, before: cartPairs });
  const bnt = C.buildSteps([nt], ctx());
  check('a named element filtered by text is not kept as just its name', !bnt.ok && bnt.code === 'locator_unsupported', bnt);
  const itemRow = act('click', { element: 'x', target: 'e1' }, { locatorCode: `await page.getByRole('row', { name: 'Trail Mug 249 kr' }).getByRole('button', { name: 'Add to cart' }).click();`, urlBefore: BASE, urlAfter: BASE, before: cartPairs });
  const bi = C.buildSteps([itemRow], { ...ctx(), params: { item: 'Trail Mug' }, item: 'Trail Mug' } as never);
  const ti = bi.ok ? (bi.steps[0] as { target: { within?: { name?: string } } }).target : undefined;
  check('the task item in a scope is templated (and counts as naming the item)', bi.ok && ti?.within?.name === '{{task.item}}', bi);
  const sctx = { profile: PH.readProfileEntries(), domain: 'shop.localhost', redact: (s: string) => s };
  check('a 5-digit value in a postal code field is a fixture (testing "exactly 4 digits"); elsewhere not', FX.fixtureProblem('12345', { label: 'Postal code', role: 'textbox', frames: 1 }, sctx) === null && FX.fixtureProblem('12345', { label: 'Note', role: 'textbox', frames: 1 }, sctx) === 'fixture_long_number' && FX.fixtureProblem('123456', { label: 'Postal code', role: 'textbox', frames: 1 }, sctx) === 'fixture_long_number');
  const noop = act('click', { element: 'page text', target: 'text=x' }, { locatorCode: `await page.getByText('Fjordline Outdoor Catalog Cart Your cart').click();`, urlBefore: BASE + '#/cart', urlAfter: BASE + '#/cart', before: cartPairs, after: cartPairs });
  const bno = C.buildSteps([act('navigate', { url: BASE + '#/cart' }, { urlAfter: BASE + '#/cart', after: cartPairs }), noop], ctx());
  check('a click on page text that changed nothing is left out (not a stop)', bno.ok && bno.steps.length === 1, bno);
  const chg = { ...noop, after: [...cartPairs, { role: 'heading', name: 'New' }] };
  check('…but one that changed the page still stops', !C.buildSteps([chg], ctx()).ok);
  const two = [{ role: 'link', name: 'Sign up', land: 'banner' }, { role: 'link', name: 'Sign up', land: 'main' }];
  const lk = act('click', { element: 'Sign up', target: 'e7' }, { locatorCode: `await page.getByRole('link', { name: 'Sign up' }).first().click();`, refs: { e7: { role: 'link', name: 'Sign up', land: 'main' } }, urlBefore: BASE, urlAfter: BASE + '#/signup', before: two });
  const blk = C.buildSteps([lk], ctx());
  const tlk = blk.ok ? (blk.steps[0] as { target: { within?: { role: string }; nth?: number } }).target : undefined;
  check('a name that is on the page twice: scoped to the landmark of the element the run clicked', blk.ok && tlk?.within?.role === 'main' && tlk.nth === undefined, blk);
  const late = F.startFresh({ id: 'tl', intent: 'suite-cart', site: 'shop.localhost', params: { learnFresh: 'http://shop.localhost:8090' } } as never, async () => { throw new Error('must not be reached'); }, () => true);
  await late;
  check('a clean start never clears under a run that has begun (and then the run is not complete)', F.freshBefore('tl', Date.now()) === false);
}

// ---------- 6. suite hook ----------
{
  const r0 = K.suiteTaskExtras('shop.localhost', 'cart', undefined, { startUrl: BASE });
  check('cache off: a local flow still gets its clean start; with needs or on a real site it does not', r0.params?.learnFresh === 'http://shop.localhost:8090' && !r0.flowId
    && !K.suiteTaskExtras('shop.localhost', 'cart', undefined, { startUrl: BASE, needs: true }).params && !K.suiteTaskExtras('shop.example.com', 'cart', undefined, { startUrl: 'https://shop.example.com/' }).params, r0);
  process.env.AUTOPILOT_STEP_CACHE = '1';
  const mkf = (id: string, complete: boolean) => S.saveNewVersion({ id, domain: 'shop.localhost', intent: 'x', params: [], steps: [{ id: 's1', label: 'Open', kind: 'goto', url: BASE, post: {} }], note: '', status: 'candidate', provenance: { taskIds: ['t'] }, learnedFrom: 'explore', ...(complete ? { complete: true } : {}) } as never);
  const inc = mkf('shop.localhost/suite-checkout', false);
  S.recordRun(inc.id, inc.version, true);
  check('a trusted segment that is not the whole run: nothing by default (the prefix is opt-in)', !K.suiteTaskExtras('shop.localhost', 'checkout', undefined, { startUrl: BASE }).flowId);
  process.env.AUTOPILOT_STEP_CACHE_PREFIX = '1';
  const p = K.suiteTaskExtras('shop.localhost', 'checkout', undefined, { startUrl: BASE });
  check('a trusted segment that is not the whole run is a prefix (judge model), never a cached re-run', p.flowId === inc.id && p.params?.stepCachePrefix === true && p.params?.stepCache !== true && p.params?.learnFresh === 'http://shop.localhost:8090', p);
  check('strict suite runs get no prefix', !K.suiteTaskExtras('shop.localhost', 'checkout', false, { startUrl: BASE }).flowId);
  const whole = mkf('shop.localhost/suite-orders', true);
  S.recordRun(whole.id, whole.version, true);
  const w = K.suiteTaskExtras('shop.localhost', 'orders', undefined, { startUrl: BASE });
  check('a trusted whole-run flow is a cached re-run with a clean start', w.flowId === whole.id && w.params?.stepCache === true && w.params?.learnFresh === 'http://shop.localhost:8090', w);
  const RT = await import('./learn/route.js');
  process.env.AUTOPILOT_MODEL_ROUTINE = 'haiku';
  const tk = (params: Record<string, unknown>, flowId: string) => ({ id: 'x', goal: 'g', site: 'shop.localhost', domains: [], intent: 'suite-checkout', flowId, params, source: 'claude_code', kind: 'scenario' }) as unknown as Task;
  check('routing: the prefix stays on the judge model', RT.routeModel(tk({ stepCachePrefix: true }, inc.id)).role === 'judge');
  const line = T.promptLine(tk({ stepCachePrefix: true }, inc.id)).join('\n');
  check('the prefix prompt: flow_run first, then test the whole goal', /CACHED START/.test(line) && /test the WHOLE goal yourself/.test(line), line);
  delete process.env.AUTOPILOT_STEP_CACHE; delete process.env.AUTOPILOT_MODEL_ROUTINE;
}

// ---------- 7. hint and echoes ----------
{
  const tk = (o: Partial<Task>) => ({ id: 'h', goal: 'g', site: 'shop.localhost', domains: [], intent: 'suite-cart', params: {}, source: 'claude_code', kind: 'scenario', ...o }) as unknown as Task;
  check('learning hint: local exploring tasks only', T.learnHint(tk({})).length === 1 && /snapshot refs/.test(T.learnHint(tk({}))[0])
    && !T.learnHint(tk({ site: 'shop.example.com' })).length && !T.learnHint(tk({ intent: 'buy' })).length && !T.learnHint(tk({ intent: 'suite-cart-cleanup' })).length
    && !T.learnHint(tk({ params: { stepCache: true } })).length && T.learnHint(tk({ intent: 'verify-explore' })).length === 1);
  const sink = FX.fixtureSink(BASE, 'task_e')!;
  sink.added.search_products = 'mug';
  sink.added.full_name = 'Kari Tester';
  sink.added.search_2 = 'Kari 12';
  check('a search term may appear in a product name; a name typed elsewhere may not', !FX.echoesFixture(sink, 'Trail Mug') && FX.echoesFixture(sink, 'Welcome Kari Tester') && FX.echoesFixture(sink, 'Result Kari 12'));
}

// ---------- 8. privacy ----------
{
  const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  const files = walk(path.join(HOME, 'flows')).filter((f) => !/fixtures/.test(f));
  const leak = files.filter((f) => /Kari Tester|"3"/.test(fs.readFileSync(f, 'utf8')));
  check('no test value in any saved flow, draft or cache file', files.length > 0 && leak.length === 0, leak);
}

console.log(failures ? `${failures} check(s) failed` : 'all passed');
process.exit(failures ? 1 : 0);
