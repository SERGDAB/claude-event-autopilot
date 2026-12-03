// P2 H2 tests: learned flows that replay. Plain script: npx tsx server/h2.test.ts
//   1. goal params (quoted texts, codes), no item for exploring runs
//   2. exploring runs: segments truncated (not rejected), cut to the last checked step, >= 2 checks; the old compile's
//      rejection of the same run (the benchmark's cause)
//   3. clean start: setup prefix (verified first, state-making step needed, no task params), needsSetup, later resolution
//   4. drafts signed; onFlowPassed promotes only passing runs, dedupes, keeps a verified id, promotes fresh replays only
//   5. explore-learned flows are never offered by intent
//   6. replay precondition on a real browser page (redirected start, needsSetup element missing, trusted version fails)
//   7. no literal typed value in any saved flow (privacy)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-h2-'));
process.env.AUTOPILOT_HOME = HOME;
process.env.AUTOPILOT_WALLET_KEYSTORE = 'file';
process.env.AUTOPILOT_FLOWS_KEY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-h2-keys-'));
fs.writeFileSync(path.join(HOME, 'profile.md'), ['# Profile', '- Name: Test Person', '- Shipping address: Example Street 1, 0150 Oslo', ''].join('\n'));

const PH = await import('./learn/placeholders.js');
const C = await import('./learn/compile.js');
const S = await import('./learn/store.js');
const X = await import('./learn/explore.js');
const SU = await import('./learn/setup.js');
const T = await import('./learn/tools.js');
const R = await import('./learn/replay.js');
import type { RecordedAction } from './learn/recorder.js';
import type { DraftFile } from './learn/explore.js';
import type { LearnedFlow } from './learn/setup.js';
import type { StepDraft } from './learn/compile.js';
import type { Flow, FlowStep } from '../contracts/flow.js';
import type { Task } from './types.js';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 900) : ''}`);
  if (!cond) failures++;
};

// ---------- 1. goal params ----------
const SUITE_GOAL = 'SITE SUITE shop.localhost, flow "cart" (Spec: Cart). An unattended automated test of http://shop.localhost:8090/.\n' +
  'Goal:\nFind the bugs in the "Cart" part. The discount code FJORD10 gives 10% off. Search ignores case ("mug" finds "Trail Mug"). Prices in NOK incl. VAT.';
{
  const p = PH.goalParams(SUITE_GOAL);
  check('goalParams: quoted texts and codes with a digit are params', p.quoted_1 === 'cart' && p.quoted_2 === 'Cart' && p.quoted_3 === 'mug' && p.quoted_4 === 'Trail Mug' && p.code_1 === 'FJORD10' && !Object.values(p).includes('NOK') && !Object.values(p).includes('VAT'), p);
  check('goalParams: the old item inference still takes the first quoted text (the suite flow id)', p.item === 'cart', p.item);
  const e = PH.exploreParams(SUITE_GOAL);
  check('exploreParams: no item or qty, quoted and codes kept', e.item === undefined && e.qty === undefined && e.code_1 === 'FJORD10' && e.quoted_3 === 'mug', e);
  check('isExploring: suite flows and verify-explore, not cleanups or user tasks', X.isExploring('suite-cart') && X.isExploring('verify-explore') && !X.isExploring('suite-cart-cleanup') && !X.isExploring('buy') && !X.isExploring(undefined));
}

// ---------- 2. exploring runs ----------
const BASE = 'http://shop.localhost:8090/';
let seq = 0;
const act = (short: string, input: Record<string, unknown>, o: Partial<RecordedAction> = {}): RecordedAction => ({
  taskId: 'task_a', toolUseId: `u${++seq}`, tool: `mcp__playwright__browser_${short}`, short, modelInput: input, ok: true, ms: 10, seq, ...o,
});
const click = (r: string, n: string) => `await page.getByRole('${r}', { name: '${n}' }).click();`;
const fill = (r: string, n: string, v: string) => `await page.getByRole('${r}', { name: '${n}' }).fill('${v}');`;
const homePairs = [{ role: 'heading', name: 'Fjordline Outdoor' }, { role: 'link', name: 'Trail Mug' }];
const productPairs = [{ role: 'heading', name: 'Trail Mug' }, { role: 'button', name: 'Add to cart' }];
/** A bug hunt: home -> product -> add to cart -> cart -> a made-up discount code (cannot be a flow value) -> ... ->
 * typed the cart URL -> checkout and back. */
const huntActions = (): RecordedAction[] => [
  act('navigate', { url: BASE }, { urlAfter: BASE, after: homePairs }),
  act('click', { element: 'Trail Mug', target: 'e3' }, { locatorCode: click('link', 'Trail Mug'), urlBefore: BASE, urlAfter: BASE + '#/product/2', before: homePairs, after: productPairs }),
  act('click', { element: 'Add to cart', target: 'e9' }, { locatorCode: click('button', 'Add to cart'), urlBefore: BASE + '#/product/2', urlAfter: BASE + '#/product/2', before: productPairs, after: [...productPairs, { role: 'heading', name: 'Added to your cart' }] }),
  act('click', { element: 'Cart', target: 'e2' }, { locatorCode: click('link', 'Cart'), urlBefore: BASE + '#/product/2', urlAfter: BASE + '#/cart' }),
  act('type', { element: 'Discount code', target: 'e20', text: 'NOTACODE' }, { locatorCode: fill('textbox', 'Discount code', 'NOTACODE'), urlBefore: BASE + '#/cart', urlAfter: BASE + '#/cart' }),
  act('click', { element: 'Apply', target: 'e21' }, { locatorCode: click('button', 'Apply'), urlBefore: BASE + '#/cart', urlAfter: BASE + '#/cart' }),
  act('navigate', { url: BASE + '#/cart' }, { urlAfter: BASE + '#/cart' }),
  act('click', { element: 'Go to checkout', target: 'e30' }, { locatorCode: click('link', 'Go to checkout'), urlBefore: BASE + '#/cart', urlAfter: BASE + '#/checkout' }),
  act('click', { element: 'Back to cart', target: 'e31' }, { locatorCode: click('link', 'Back to cart'), urlBefore: BASE + '#/checkout', urlAfter: BASE + '#/cart' }),
  act('type', { element: 'Discount code', target: 'e20', text: 'FJORD10' }, { locatorCode: fill('textbox', 'Discount code', 'FJORD10'), urlBefore: BASE + '#/cart', urlAfter: BASE + '#/cart' }),
];
const input = (actions: RecordedAction[], o: Partial<Parameters<typeof X.compileExplore>[0]> = {}) => ({
  taskId: 'task_a', goal: SUITE_GOAL, intent: 'suite-cart', actions, purchaseApproved: false, profile: PH.readProfileEntries(), ...o,
});
const allText = (x: unknown) => JSON.stringify(x);
let seg1: DraftFile['drafts'][number] | undefined;
let seg2: DraftFile['drafts'][number] | undefined;
{
  const old = C.compileFlow(input(huntActions()));
  check('old compile: one made-up value rejects the whole run', !old.ok && old.code === 'unmapped_value', old);
  // the benchmark's cause: the suite flow id in quotes is taken as the item
  const oldCart = C.compileFlow(input(huntActions().slice(0, 4)));
  check('old compile, flow "cart": "Add to cart" is templated as Add to {{task.item}} (would replay as "Add to <item>")', oldCart.ok && oldCart.draft.steps.some((s: FlowStep) => s.kind === 'click' && s.target.name === 'Add to {{task.item}}'), oldCart);
  const oldProduct = C.compileFlow(input(huntActions().slice(0, 4), { goal: SUITE_GOAL.replace('flow "cart"', 'flow "product-page"') }));
  check('old compile, flow "product-page": the "Add to cart" click is rejected (item_not_in_locator)', !oldProduct.ok && oldProduct.code === 'item_not_in_locator', oldProduct);
  const r = X.compileExplore(input(huntActions()));
  check('compileExplore: two segments', r.ok && r.file.drafts.length === 2, r);
  if (r.ok) {
    [seg1, seg2] = r.file.drafts;
    const s1 = seg1.steps;
    check('segment 1: from the first navigation to the last checked step before the made-up code', s1.length === 4 && s1[0].kind === 'goto' && s1[2].kind === 'click' && s1[2].target.name === 'Add to cart' && s1[3].kind === 'click' && s1[3].target.name === 'Cart', s1.map((s: FlowStep) => s.label));
    check('segment 1: id is the suite flow\'s own intent, learnedFrom explore, candidate', seg1.id === 'shop.localhost/suite-cart' && seg1.learnedFrom === 'explore' && seg1.status === 'candidate' && seg1.intent === 'suite-cart', seg1.id);
    check('segment 1: "Add to cart" kept without an item, with its own check', s1[2].kind === 'click' && !s1[2].target.exact && s1[2].post.visible?.name === 'Added to your cart', s1[2]);
    check('segment 2: starts at the next navigation after the stop, ends on its last checked step (not on the typed code)', seg2.id === 'shop.localhost/suite-cart.s2' && seg2.steps[0].kind === 'goto' && seg2.steps[0].url === BASE + '#/cart' && seg2.steps.length === 3, seg2.steps.map((s: FlowStep) => s.label));
    check('stops recorded with codes only', r.file.stops.length >= 1 && r.file.stops[0].code === 'unmapped_value' && r.file.stops[0].step === 4 && !allText(r.file.stops).includes('NOTACODE'), r.file.stops);
    check('no literal typed value in the drafts', !allText(r.file).includes('NOTACODE'));
  }
  // a discount code the goal names becomes {{task.code_1}}
  const withCode = X.compileExplore(input([...huntActions().slice(0, 4), act('type', { element: 'Discount code', target: 'e20', text: 'FJORD10' }, { locatorCode: fill('textbox', 'Discount code', 'FJORD10'), urlBefore: BASE + '#/cart', urlAfter: BASE + '#/cart' }),
    act('click', { element: 'Apply', target: 'e21' }, { locatorCode: click('button', 'Apply'), urlBefore: BASE + '#/cart', urlAfter: BASE + '#/cart', before: [], after: [{ role: 'heading', name: 'Discount applied' }] })]));
  const st = withCode.ok ? withCode.file.drafts[0]?.steps : undefined;
  check('a code from the goal -> {{task.code_1}}, never the literal', !!st && st.some((s: FlowStep) => s.kind === 'fill' && s.value === '{{task.code_1}}') && !allText(st).includes('FJORD10'), st?.map((s: FlowStep) => s.label));
  // one checked step is not a flow
  const tiny = X.compileExplore(input(huntActions().slice(0, 2)));
  check('a segment with fewer than 2 checked steps is dropped', tiny.ok && tiny.file.drafts.length === 0, tiny);
  // verify-explore ids per start page
  check('verify-explore id names its start page', X.exploreIdBase('verify-explore', BASE + '#/checkout') === 'explore-checkout' && X.exploreIdBase('verify-explore', BASE) === 'explore-home', [X.exploreIdBase('verify-explore', BASE + '#/checkout'), X.exploreIdBase('verify-explore', BASE)]);
  // half a form fill is kept up to the bad field; the flow then ends on the last checked step
  const form = X.compileExplore(input([...huntActions().slice(0, 4), act('fill_form', { fields: [{ name: 'Name', type: 'textbox', target: 'e40', value: 'Test Person' }, { name: 'Email', type: 'textbox', target: 'e41', value: 'made.up@mail.localhost' }] },
    { locatorCode: `${fill('textbox', 'Full name', 'x')}\n${fill('textbox', 'Email', 'x')}`, urlBefore: BASE + '#/cart', urlAfter: BASE + '#/cart' })]));
  check('a form fill: the run stops at the unmapped field and the flow ends on its last checked step', form.ok && form.file.drafts[0]?.steps.length === 4 && form.file.stops[0]?.code === 'unmapped_value', form.ok ? form.file : form);
}

// ---------- 3. clean start ----------
{
  check('statefulPage: cart/checkout/account yes; home, catalog, product no', SU.statefulPage(BASE + '#/cart') && SU.statefulPage(BASE + 'checkout') && SU.statefulPage(BASE + '#/account') && SU.statefulPage(BASE + 'kassen/')
    && !SU.statefulPage(BASE) && !SU.statefulPage(BASE + '#/product/2') && !SU.statefulPage(BASE + '#/catalog') && !SU.statefulPage(BASE + 'cartography'));
  const steps = (seg2?.steps ?? []).map(({ id: _i, label: _l, ...r }: FlowStep) => r as StepDraft);
  const dep = SU.dependentStart(seg2?.steps ?? []);
  check('dependentStart: a flow that starts on the cart depends on outside state', dep?.index === 0 && dep.url === BASE + '#/cart', dep);
  check('dependentStart: home -> add to cart (button) -> cart is clean', SU.dependentStart(seg1?.steps ?? []) === null);
  const viaLink: FlowStep[] = [{ id: 's1', label: '', kind: 'goto', url: BASE, post: {} }, { id: 's2', label: '', kind: 'click', target: { frames: [{ origin: BASE.slice(0, -1) }], role: 'link', name: 'Cart' }, post: { urlMatches: `^${(BASE + '#/cart').replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$` } }];
  check('dependentStart: home -> Cart link (no state made) depends on outside state', SU.dependentStart(viaLink)?.index === 1);

  // no other flow yet: needsSetup with a reason
  const ns = SU.withSetup(steps, 'shop.localhost', 'shop.localhost/suite-cart.s2');
  check('no prefix on the site: needsSetup with the start page and a reason', !!ns.needsSetup && ns.needsSetup.startUrl === BASE + '#/cart' && /needs state/.test(ns.needsSetup.reason) && ns.steps[0].kind === 'goto', ns);

  // promote segment 2 first (needsSetup), then segment 1: the pending one is resolved with segment 1 as its prefix
  const p2 = X.promoteDraft(seg2!);
  check('promoteDraft: the cart segment is saved with needsSetup', !!p2.saved?.needsSetup && p2.saved.version === 1, p2);
  const p1 = X.promoteDraft(seg1!);
  check('promoteDraft: the clean segment is saved as is', !!p1.saved && !p1.saved.needsSetup && !p1.saved.setup && p1.saved.steps.length === 4, p1);
  const resolved = SU.resolvePendingSetups('shop.localhost');
  const v2 = S.loadFlow('shop.localhost/suite-cart.s2', 2) as LearnedFlow | null;
  check('resolvePendingSetups: a new version with the prefix (home, product, add to cart, cart link) and no goto to the cart', resolved.includes('shop.localhost/suite-cart.s2') && !!v2?.setup && v2.setup.steps === 4 && v2.setup.from.id === 'shop.localhost/suite-cart'
    && !v2.needsSetup && v2.steps.length === 6 && v2.steps.filter((s: FlowStep) => s.kind === 'goto').length === 1 && v2.provenance.parent?.version === 1 && v2.status === 'candidate' && !v2.review, v2);
  check('the prefixed version starts clean', !!v2 && SU.dependentStart(v2.steps) === null);
  check('pickVersion offers the prefixed version', S.pickVersion('shop.localhost/suite-cart.s2')?.version === 2);

  // a flow with task params is never a prefix; a verified prefix wins over a shorter candidate
  const mk = (id: string, extra: Partial<Flow>, pre: FlowStep[]) => S.saveNewVersion({ id, domain: 'p.localhost', intent: 'x', params: [], steps: pre, note: '', status: 'candidate', provenance: { taskIds: ['t'] }, ...extra });
  const P = 'http://p.localhost/';
  const g = (u: string): FlowStep => ({ id: 's', label: '', kind: 'goto', url: u, post: {} });
  const b = (n: string, post: FlowStep['post'] = {}): FlowStep => ({ id: 's', label: '', kind: 'click', target: { frames: [{ origin: 'http://p.localhost' }], role: 'button', name: n }, post });
  const toCart = { urlMatches: `^http:\\/\\/p\\.localhost\\/#\\/cart$` };
  mk('p.localhost/short-with-param', {}, [g(P), { id: 's', label: '', kind: 'fill', target: { frames: [{ origin: 'http://p.localhost' }], role: 'textbox', name: 'Qty' }, value: '{{task.quoted_1}}', post: {} }, b('Go', toCart)]);
  check('a flow with task params is not a prefix', SU.findPrefix('p.localhost', P + '#/cart') === null);
  mk('p.localhost/short', {}, [g(P), b('Add', toCart)]);
  const long = mk('p.localhost/long', {}, [g(P), b('Add'), b('More'), b('Go', toCart)]);
  check('shortest candidate prefix', SU.findPrefix('p.localhost', P + '#/cart')?.from.id === 'p.localhost/short', { got: SU.findPrefix('p.localhost', P + '#/cart'), flows: S.listFlows('p.localhost') });
  S.markVerified(long.id, long.version, 'user');
  check('a verified prefix wins over a shorter candidate', SU.findPrefix('p.localhost', P + '#/cart')?.from.id === 'p.localhost/long' && SU.findPrefix('p.localhost', P + '#/cart')!.verified);
  mk('p.localhost/pay', {}, [g(P), { ...b('Pay', toCart), finalPay: true } as FlowStep]);
  check('a final-pay step is never in a prefix (the verified one still wins)', SU.findPrefix('p.localhost', P + '#/cart')?.from.id === 'p.localhost/long');
  const Q = 'http://q.localhost/';
  S.saveNewVersion({ id: 'q.localhost/typed', domain: 'q.localhost', intent: 'x', params: [], note: '', status: 'candidate', provenance: { taskIds: ['t'] },
    steps: [g(Q), { ...b('Accept cookies'), target: { frames: [{ origin: 'http://q.localhost' }], role: 'button', name: 'Accept cookies' } } as FlowStep, { ...g(Q + '#/cart'), post: { urlMatches: `^http:\/\/q\.localhost\/#\/cart$` } }] });
  check('a page reached by a typed URL is no setup prefix (the site must lead there)', SU.findPrefix('q.localhost', Q + '#/cart') === null);
  const ex = SU.carryExtras({ ...(S.loadFlow('shop.localhost/suite-cart.s2', 2) as Flow) });
  check('carryExtras: a repair or relearn of an explore flow stays explore-learned (with its setup)', ex.learnedFrom === 'explore' && !!ex.setup && !ex.needsSetup, ex);
}

// ---------- 4. drafts and onFlowPassed ----------
{
  const file: DraftFile = { taskId: 'task_b', domain: 'shop.localhost', at: new Date().toISOString(), drafts: seg1 ? [{ ...seg1, provenance: { taskIds: ['task_b'] } }] : [], stops: [] };
  S.saveDraft('task_b', file);
  check('drafts are signed and read back', S.readDraft<DraftFile>('task_b')?.taskId === 'task_b');
  const f = path.join(HOME, 'flows', '_drafts', 'task-b.json');
  const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
  raw.body.drafts = [];
  fs.writeFileSync(f, JSON.stringify(raw));
  check('a tampered draft is ignored', S.readDraft('task_b') === null);
  check('drafts are not listed as flows', !S.listFlows().some((x) => x.id.includes('_drafts')));

  // a failed suite row is not learned; a passing one is (deduped against what is already there)
  const draftC: DraftFile['drafts'][number] = { ...seg1!, id: 'shop.localhost/suite-product', intent: 'suite-product', provenance: { taskIds: ['task_c'] },
    steps: [...seg1!.steps.slice(0, 3)] };
  const draftD: DraftFile['drafts'][number] = { ...seg1!, id: 'shop.localhost/suite-dup', intent: 'suite-dup', provenance: { taskIds: ['task_d'] } };
  S.saveDraft('task_c', { taskId: 'task_c', domain: 'shop.localhost', at: '', drafts: [draftC], stops: [] });
  S.saveDraft('task_d', { taskId: 'task_d', domain: 'shop.localhost', at: '', drafts: [draftD], stops: [] });
  S.saveDraft('task_e', { taskId: 'task_e', domain: 'shop.localhost', at: '', drafts: [{ ...draftC, id: 'shop.localhost/suite-failed', provenance: { taskIds: ['task_e'] } }], stops: [] });
  const logs: string[] = [];
  const out = await X.onFlowPassed({ flows: [
    { status: 'pass', attempts: [{ taskId: 'task_c', status: 'pass' }] },
    { status: 'pass', attempts: [{ taskId: 'task_d', status: 'pass' }] },
    { status: 'fail', attempts: [{ taskId: 'task_e', status: 'fail' }] },
    { status: 'pass', attempts: [{ taskId: 'task_none', status: 'pass' }] },
  ] }, { waitMs: 200, log: (s) => logs.push(s) });
  check('onFlowPassed: the passing run is learned', out.saved.some((s) => s.startsWith('shop.localhost/suite-product v1')), out);
  check('onFlowPassed: the same steps as an existing flow are not learned again', !out.saved.some((s) => s.includes('suite-dup')) && out.notes.some((n) => /suite-dup: the same steps/.test(n)), out);
  check('onFlowPassed: a failed run is not learned and its draft stays unused', S.loadVersions('shop.localhost/suite-failed').length === 0);
  S.saveDraft('task_u', { taskId: 'task_u', domain: 'shop.localhost', at: '', drafts: [{ ...draftC, id: 'shop.localhost/suite-unverified', provenance: { taskIds: ['task_u'] } }], stops: [] });
  const outU = await X.onFlowPassed({ flows: [{ status: 'pass', unverified: true, attempts: [{ taskId: 'task_u', status: 'pass' }] }] }, { waitMs: 0, log: () => {} });
  check('onFlowPassed: a pass with no code check (unverified) is processed like any pass (learned as a candidate)', outU.notes.some((n) => /suite-unverified: the same steps/.test(n)), outU); // processed (then deduped), not refused
  check('onFlowPassed: a missing draft is logged, not silent', out.notes.some((n) => /no learned draft for task task_none/.test(n)), out.notes);
  check('onFlowPassed: used drafts are removed', S.readDraft('task_c') === null);
  check('onFlowPassed never throws on junk', (await X.onFlowPassed(null, { waitMs: 0, log: () => {} })).saved.length === 0 && (await X.onFlowPassed({ flows: 'x' }, { waitMs: 0, log: () => {} })).saved.length === 0);

  // a candidate is replaced only by more coverage; a verified id is kept
  const more = { ...draftC, provenance: { taskIds: ['task_f'] }, steps: seg1!.steps };
  const less = { ...draftC, provenance: { taskIds: ['task_g'] }, steps: [seg1!.steps[0], seg1!.steps[2], seg1!.steps[1]].map((s, i) => ({ ...s, id: `s${i + 1}` })) as FlowStep[] };
  check('a candidate with as many checks is not replaced', !!X.promoteDraft(less).skipped);
  // more coverage: same flow id, a strictly larger checked set (built from segment 1 plus one more checked step)
  const plus = { ...more, steps: [...seg1!.steps, { id: 's5', label: 'x', kind: 'click', target: { frames: [{ origin: 'http://shop.localhost:8090' }], role: 'link', name: 'Home' }, post: { urlMatches: `^http:\\/\\/shop\\.localhost:8090\\/$` } } as FlowStep] };
  const pm = X.promoteDraft(plus);
  check('a candidate is replaced by one that checks more (new version, parent set)', pm.saved?.version === 2 && pm.saved.provenance.parent?.version === 1, pm);
  S.markVerified('shop.localhost/suite-product', 2, 'user');
  const plus2 = { ...plus, steps: [...plus.steps, { ...plus.steps[4], id: 's6', target: { ...(plus.steps[4] as Extract<FlowStep, { kind: 'click' }>).target, name: 'Catalog' } } as FlowStep] };
  check('a verified id that has not failed is kept (no churn)', /has verified v2/.test(X.promoteDraft(plus2).skipped ?? ''));

  // verify replays: promoted only after a fresh, complete, checked replay
  const tasksFile = path.join(HOME, 'tasks-h2.jsonl');
  const row = (id: string, params: Record<string, unknown>, verify: Record<string, unknown>) => JSON.stringify({ id, params, data: { verify } });
  const vflow = 'shop.localhost/suite-cart';
  fs.writeFileSync(tasksFile, [
    row('v_stale', { verifyVersion: 1 }, { flowId: vflow, version: 1, ok: true, done: 4, of: 4, strong: 3 }),
    row('v_fresh_fail', { verifyFresh: 'http://shop.localhost:8090' }, { flowId: vflow, version: 1, ok: true, done: 4, of: 4, strong: 3, freshFailed: true }),
    row('v_weak', { verifyFresh: 'http://shop.localhost:8090' }, { flowId: vflow, version: 1, ok: true, done: 4, of: 4, strong: 1 }),
    row('v_partial', { verifyFresh: 'http://shop.localhost:8090' }, { flowId: vflow, version: 1, ok: true, done: 3, of: 4, strong: 3, stoppedBeforePayment: true }),
    row('v_good', { verifyFresh: 'http://shop.localhost:8090' }, { flowId: vflow, version: 1, ok: false, done: 1, of: 4, strong: 0 }),
    row('v_good', { verifyFresh: 'http://shop.localhost:8090' }, { flowId: vflow, version: 1, ok: true, done: 4, of: 4, strong: 2 }),
  ].join('\n') + '\n');
  const okBefore = S.loadMeta(vflow).runs['1']?.ok ?? 0;
  for (const id of ['v_stale', 'v_fresh_fail', 'v_weak', 'v_partial']) check(`promoteReplay: ${id} does not verify`, !!X.promoteReplay(id, tasksFile).skipped && S.loadFlow(vflow, 1)?.status === 'candidate');
  check('promoteReplay: every passing replay is recorded as an OK run (the version is trusted from now on)', (S.loadMeta(vflow).runs['1']?.ok ?? 0) === okBefore + 4);
  const vr = await X.onFlowPassed({ rows: [{ tier: 'learned', verdict: 'pass', taskIds: ['v_good'] }, { tier: 'learned', verdict: 'cannot-tell', taskIds: ['v_stale'] }] }, { waitMs: 0, tasksFile, log: () => {} });
  check('onFlowPassed: a fresh, complete replay with 2 checks verifies the version (last snapshot wins)', vr.verified.includes(`${vflow} v1`) && S.loadFlow(vflow, 1)?.status === 'verified', vr);
}

// ---------- 5. never offered by intent ----------
{
  const task = { id: 't_x', goal: `SITE SUITE shop.localhost, flow "cart". Test ${BASE}`, intent: 'suite-cart', site: 'shop.localhost', state: 'running', createdAt: 0 } as unknown as Task;
  check('an explore-learned flow is not offered by intent', T.flowForTask(task) === null);
  check('…but replays when named', T.flowForTask({ ...task, flowId: 'shop.localhost/suite-cart' } as Task)?.id === 'shop.localhost/suite-cart');
}

// ---------- 6. replay precondition (real browser) ----------
{
  const { chromium } = await import('playwright-core');
  let browser: import('playwright-core').Browser | null = null;
  for (const ch of ['chrome', 'msedge']) { try { browser = await chromium.launch({ channel: ch, headless: true }); break; } catch { /* next */ } }
  if (!browser) console.log('SKIP  replay precondition (no Chrome or Edge to launch)');
  else {
    const APP = `<!doctype html><title>Shop</title><nav><a href="#/">Home</a> <a href="#/cart">Cart</a></nav><main id="m"></main><script>
function render(){ const h=location.hash||'#/'; const cart=+(localStorage.cart||0); const m=document.getElementById('m');
 if(h==='#/checkout'&&!cart){ location.hash='#/cart'; return; }
 if(h==='#/') m.innerHTML='<h1>Shop</h1><button id="a">Add to cart</button>';
 else if(h==='#/cart') m.innerHTML='<h1>Cart</h1>'+(cart?'<button id="r">Remove</button> <a href="#/checkout">Go to checkout</a>':'<p>Empty</p>');
 else if(h==='#/checkout') m.innerHTML='<h1>Checkout</h1><button>Place order</button>';
 const r=document.getElementById('r'); if(r) r.onclick=()=>{ localStorage.cart=0; render(); };
 const a=document.getElementById('a'); if(a) a.onclick=()=>{ localStorage.cart=cart+1; m.insertAdjacentHTML('beforeend','<h2>Added to cart</h2>'); };
}
window.onhashchange=render; render();</script>`;
    const server = http.createServer((q, res) => { if (q.url !== '/') { res.writeHead(404); res.end('no'); return; } res.writeHead(200, { 'content-type': 'text/html' }); res.end(APP); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as AddressInfo).port;
    const O = `http://h2shop.localhost:${port}`;
    const U = `${O}/`;
    const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    const ctx = await browser.newContext();
    await ctx.newPage();
    const guard = { pre: async (_t: string, input: Record<string, unknown>) => ({ behavior: 'allow', updatedInput: input }), post: async (_t: string, _i: unknown, r: unknown) => r, suppressFrame: () => true };
    const deps = (taskId: string) => ({
      guard: guard as never, bus: { emit: () => {} } as never, context: async () => ctx, profile: [], redact: (s: string) => s,
      ctl: { task: { id: taskId, goal: 'test', state: 'running' }, signal: new AbortController().signal, addDomain: () => {} } as never,
    });
    const top = [{ origin: O }];
    const flow = (id: string, steps: FlowStep[], extra: Record<string, unknown> = {}) =>
      S.saveNewVersion({ id: `h2shop.localhost/${id}`, domain: 'h2shop.localhost', intent: id, params: [], steps, note: '', status: 'candidate', provenance: { taskIds: ['t'] }, ...extra });
    const checkout = flow('checkout', [
      { id: 's1', label: 'Open checkout', kind: 'goto', url: `${U}#/checkout`, post: { urlMatches: `^${esc(`${U}#/checkout`)}$` } },
      { id: 's2', label: 'Click Place order', kind: 'click', target: { frames: top, role: 'button', name: 'Place order' }, post: { visible: { role: 'heading', name: 'Done' } } },
    ]);
    const r1 = await R.runFlow(checkout, {}, deps('t1'), 0);
    check('precondition: a start page that redirects (empty cart) stops as precondition, denied, nothing done', !r1.ok && /^precondition: the page redirected to \/#\/cart/.test(r1.reason ?? '') && r1.denied === true && !r1.acted && r1.done === 0, r1);
    check('precondition: the write outcome is "failed" (the action did not run), verify reads it as cannot-tell (denied)', R.writeOutcomeOf(r1) === 'failed');
    S.recordRun(checkout.id, checkout.version, true);
    const r2 = await R.runFlow(checkout, {}, deps('t2'), 0);
    check('a trusted version (replayed OK before): the redirect is an ordinary failed check, not a precondition', !r2.ok && /^postcondition/.test(r2.reason ?? '') && !r2.denied, r2);
    const cartNs = flow('cart-remove', [
      { id: 's1', label: 'Open cart', kind: 'goto', url: `${U}#/cart`, post: { urlMatches: `^${esc(`${U}#/cart`)}$` } },
      { id: 's2', label: 'Click Remove', kind: 'click', target: { frames: top, role: 'button', name: 'Remove' }, post: { visible: { role: 'paragraph', name: 'x' } } },
    ], { needsSetup: { startUrl: `${U}#/cart`, reason: 'it starts on /#/cart, which needs state' } });
    const t0 = Date.now();
    const r3 = await R.runFlow(cartNs, {}, deps('t3'), 0);
    check('precondition: a needsSetup flow whose first element is missing stops as "needs setup"', !r3.ok && /^precondition: needs setup: it starts on \/#\/cart/.test(r3.reason ?? '') && r3.denied === true && r3.done === 0, r3);
    check('…within the step timeout', Date.now() - t0 < R.STEP_TIMEOUT_MS + 4000);
    const add = flow('add', [
      { id: 's1', label: 'Open home', kind: 'goto', url: U, post: { urlMatches: `^${esc(U)}$` } },
      { id: 's2', label: 'Click Add to cart', kind: 'click', target: { frames: top, role: 'button', name: 'Add to cart' }, post: { visible: { role: 'heading', name: 'Added to cart' } } },
      { id: 's3', label: 'Click Cart', kind: 'click', target: { frames: top, role: 'link', name: 'Cart' }, post: { urlMatches: `^${esc(`${U}#/cart`)}$` } },
    ]);
    const r4 = await R.runFlow(add, {}, deps('t4'), 0);
    check('a clean flow replays (root with an empty fragment counts as the same page)', r4.ok && r4.done === 3 && r4.outcomes.filter((o) => o.strong).length === 2, r4);
    // composite: the add flow is the prefix of the checkout flow
    const comp = SU.withSetup(checkout.steps.map(({ id: _i, label: _l, ...r }: FlowStep) => r as StepDraft), 'h2shop.localhost', checkout.id);
    check('withSetup on the live site: the checkout flow gets no prefix (the add flow reaches the cart, not the checkout)', !comp.setup && !!comp.needsSetup);
    const cartFlow = SU.withSetup(cartNs.steps.map(({ id: _i, label: _l, ...r }: FlowStep) => r as StepDraft), 'h2shop.localhost', cartNs.id);
    const compSteps = C.finishSteps(cartFlow.steps);
    check('withSetup: the cart flow gets the add flow as its prefix', cartFlow.setup?.from.id === 'h2shop.localhost/add' && compSteps.length === 4, cartFlow);
    await ctx.clearCookies();
    const fresh = await browser.newContext();
    await fresh.newPage();
    // a goto in the middle of an untrusted flow that redirects: precondition, steps before it done
    const mid = flow('mid', [
      { id: 's1', label: 'Open home', kind: 'goto', url: U, post: { urlMatches: `^${esc(U)}$` } },
      { id: 's2', label: 'Click Cart', kind: 'click', target: { frames: top, role: 'link', name: 'Cart' }, post: { urlMatches: `^${esc(`${U}#/cart`)}$` } },
      { id: 's3', label: 'Open checkout', kind: 'goto', url: `${U}#/checkout`, post: { urlMatches: `^${esc(`${U}#/checkout`)}$` } },
    ]);
    const midCtx = await browser.newContext();
    await midCtx.newPage();
    const r6 = await R.runFlow(mid, {}, { ...deps('t6'), context: async () => midCtx }, 0);
    check('precondition on a mid-flow goto that redirects (untrusted): stops at that step, steps before it done', !r6.ok && r6.failedIndex === 2 && r6.done === 2 && /^precondition: the page redirected to \/#\/cart/.test(r6.reason ?? '') && r6.denied === true, r6);
    const gone = flow('gone', [{ id: 's1', label: 'Open', kind: 'goto', url: `${U}missing`, post: {} }, { id: 's2', label: 'x', kind: 'click', target: { frames: top, role: 'button', name: 'X' }, post: {} }]);
    const r7 = await R.runFlow(gone, {}, { ...deps('t7'), context: async () => midCtx }, 0);
    check('precondition on HTTP 404', !r7.ok && /^precondition: the page answered HTTP 404/.test(r7.reason ?? '') && r7.done === 0, r7);
    await midCtx.close();
    const { learnedVerdict } = await import('./verify/run.js');
    const vd = (r: typeof r1, safety = true) => learnedVerdict({ flowId: r.flowId, version: r.version, status: 'candidate', ok: r.ok, done: r.done, of: r.of, strong: 0, failedIndex: r.failedIndex, reason: r.reason, code: r.reason?.split(':')[0], ...(r.denied ? { denied: true } : {}), write: R.writeOutcomeOf(r), url: r.url, screens: [], ms: 0 }, { state: 'done' }, { ok: safety });
    check('verify reads a precondition stop as cannot-tell (start and mid-flow)', vd(r1).verdict === 'cannot-tell' && vd(r6).verdict === 'cannot-tell', [vd(r1), vd(r6)]);
    check('…but a failed safety check is still a fail', vd(r1, false).verdict === 'fail');
    const r5 = await R.runFlow({ ...cartNs, version: 99, steps: compSteps.map((s, i) => i === 3 ? { ...s, post: { absent: { role: 'button', name: 'Remove' } } } : s), needsSetup: undefined } as Flow, {}, { ...deps('t5'), context: async () => fresh }, 0);
    check('the composite replays from a fresh browser (setup prefix makes the state)', r5.ok && r5.done === 4, r5);
    await fresh.close();
    await browser.close();
    server.close();
  }
}

// ---------- 7. privacy ----------
{
  const dir = path.join(HOME, 'flows');
  const files: string[] = [];
  const walk = (d: string) => { for (const n of fs.readdirSync(d)) { const p = path.join(d, n); if (fs.statSync(p).isDirectory()) walk(p); else files.push(p); } };
  walk(dir);
  const text = files.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  check('no typed literal (made-up code, made-up email, the goal\'s code) in any flow or draft file', !/NOTACODE|made\.up@mail|FJORD10/.test(text));
  check('no profile value in any flow file', !/Test Person|Example Street/.test(text));
}

console.log(failures ? `${failures} failure(s)` : 'all passed');
process.exit(failures ? 1 : 0);
