// P2 I3 tests: test values as fixtures, the verified step cache, model routing.
// Plain script: npx tsx server/i3.test.ts
//   1. fixture safety rules (never profile/vault/inbox/card/TOTP/password/long numbers/real mail domains)
//   2. exploring compile on a local host: made-up values -> {{fixture:name}}, values held (never in drafts), names
//      reused / suffixed, real sites unchanged, the pure API unchanged without the option
//   3. onFlowPassed commits held values; append-only; resolve at replay (local only); export env vars
//   4. expectChange from the learning run
//   5. step cache: verified only by a later strong check, stale on a miss, cleared by a hit, gates are no miss
//   6. replay on a real page: a cached click that changes nothing is a mismatch; a fixture fill types its value
//   7. routing: routine only for cached re-runs and strict replay on local hosts; config; escalation
//   8. suite hook: off by default; on, only trusted, unbroken, non-stale flows; outcome rows carry the model
//   9. privacy: no fixture value in any flow, draft, cache or note file
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-i3-'));
process.env.AUTOPILOT_HOME = HOME;
process.env.AUTOPILOT_WALLET_KEYSTORE = 'file';
process.env.AUTOPILOT_FLOWS_KEY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-i3-keys-'));
delete process.env.AUTOPILOT_MODEL; delete process.env.AUTOPILOT_MODEL_ROUTINE; delete process.env.AUTOPILOT_MODEL_JUDGE; delete process.env.AUTOPILOT_STEP_CACHE;
fs.writeFileSync(path.join(HOME, 'profile.md'), ['# Profile', '- Name: Test Person', '- City: Exampleville', '- Shipping address: Example Street 1, 0150 Oslo', ''].join('\n'));

const PH = await import('./learn/placeholders.js');
const C = await import('./learn/compile.js');
const S = await import('./learn/store.js');
const X = await import('./learn/explore.js');
const FX = await import('./learn/fixtures.js');
const FS = await import('./learn/fixture-store.js');
const K = await import('./learn/cache.js');
const RT = await import('./learn/route.js');
const R = await import('./learn/replay.js');
const E = await import('./learn/export.js');
const { vaultSet } = await import('./vault.js');
const { buildRow } = await import('./outcomes.js');
import type { RecordedAction } from './learn/recorder.js';
import type { Flow, FlowStep } from '../contracts/flow.js';
import type { Task } from './types.js';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 900) : ''}`);
  if (!cond) failures++;
};
const allText = (x: unknown) => JSON.stringify(x);

// ---------- 1. fixture safety ----------
vaultSet('other.localhost', 'username', 'olanordmann');
vaultSet('shop.localhost', 'username', 'shop-localhost@mail.localhost');
{
  const profile = PH.readProfileEntries();
  const ctx = { profile, domain: 'shop.localhost', redact: (s: string) => s.replace(/S3cretTotp|123456/g, '***') };
  const f = (label: string, o: Partial<{ role: string; frames: number; url: string }> = {}) => ({ label, role: o.role ?? 'textbox', frames: o.frames ?? 1, ...(o.url ? { url: o.url } : {}) });
  const P = (v: string, label: string, o = {}) => FX.fixtureProblem(v, f(label, o), ctx);
  check('ok: a quantity, a made-up name, a reserved-domain e-mail, a 4-digit postal code, a made-up coupon', P('2', 'Quantity') === null && P('Kari Tester', 'Full name') === null && P('kari@example.com', 'Email') === null && P('qa@demo.localhost', 'E-mail') === null && P('0151', 'Postal code') === null && P('NOTACODE', 'Discount code') === null, ['2|Quantity', 'Kari Tester|Full name', 'kari@example.com|Email', 'qa@demo.localhost|E-mail', '0151|Postal code', 'NOTACODE|Discount code'].map((x) => P(x.split('|')[0], x.split('|')[1])));
  check('never: a profile value, whatever the label (city in a search box)', P('Exampleville', 'Search') === 'fixture_profile_value' && P('0150', 'Postal code') === 'fixture_profile_value' && P('Test', 'Search') === 'fixture_profile_value', [P('Exampleville', 'Search'), P('0150', 'Postal code')]);
  check('never: text containing an identifying profile value', P('Hello Test Person here', 'Message') === 'fixture_personal');
  check('never: any site\'s vault username, an inbox address', P('olanordmann', 'Username x') === 'fixture_vault_value' && P('made.up@mail.localhost', 'Email') === 'fixture_inbox_address');
  check('never: a real-looking mail domain', P('someone@gmail.com', 'Email') === 'fixture_real_mail_domain');
  check('never: a secret the redactor knows (vault secret, TOTP code)', P('S3cretTotp', 'Note') === 'fixture_secret' && P('123456', 'Code x') !== null);
  check('never: password, card, CVC, expiry, one-time code, phone fields', ['Password', 'Passord', 'Card number', 'CVC', 'Expiry date', 'One-time code', 'Verification code', 'Phone', 'Mobilnummer', 'Date of birth'].every((l) => P('abc', l) === 'fixture_field_denied'));
  check('never: a card number by Luhn, long digit runs, 4 digits outside a postal field, an expiry, a token', P('4242 4242 4242 4242', 'Gift') === 'fixture_card_number' && P('7654321', 'Order') === 'fixture_long_number' && P('1234', 'Coupon') === 'fixture_long_number' && P('12/27', 'Valid') === 'fixture_expiry' && P('abcdefghijklmnopqrstuvwxyz012', 'Ref') === 'fixture_token', [P('4242 4242 4242 4242', 'Gift'), P('1234567', 'Order'), P('1234', 'Coupon'), P('12/27', 'Valid'), P('abcdefghijklmnopqrstuvwxyz012', 'Ref')]);
  check('never: inside an iframe, on a sign-up page', P('2', 'Quantity', { frames: 2 }) === 'fixture_in_frame' && P('Kari', 'Name', { url: 'http://shop.localhost:1/#/signup' }) === 'fixture_signup_page');
  check('never: braces, line breaks, over 500 chars; an empty value (a cleared field) and a long test string are fine', P('{{task.x}}', 'A') === 'fixture_shape' && P('a\nb', 'A') === 'fixture_shape' && P('', 'Quantity') === null && P('', 'Password') === 'fixture_field_denied' && P('Long name '.repeat(30), 'Name') === null && P('x'.repeat(501), 'A') === 'fixture_shape');
  check('local test hosts only', FS.isLocalTestHost('localhost') && FS.isLocalTestHost('127.0.0.1') && FS.isLocalTestHost('[::1]') && FS.isLocalTestHost('app.localhost') && FS.isLocalTestHost('shop.test') && !FS.isLocalTestHost('shop.example.com') && !FS.isLocalTestHost('localhost.evil.com') && !FS.isLocalTestHost('test.com'));
  check('a sink only for a local start page', !!FX.fixtureSink('http://shop.localhost:8090/', 't') && !FX.fixtureSink('https://shop.example.com/', 't') && !FX.fixtureSink(undefined, 't'));
}

// ---------- 2. exploring compile with fixtures ----------
const BASE = 'http://shop.localhost:8090/';
const ORIGIN = 'http://shop.localhost:8090';
let seq = 0;
const act = (short: string, input: Record<string, unknown>, o: Partial<RecordedAction> = {}): RecordedAction => ({
  taskId: 'task_a', toolUseId: `u${++seq}`, tool: `mcp__playwright__browser_${short}`, short, modelInput: input, ok: true, ms: 10, seq, ...o,
});
const click = (r: string, n: string) => `await page.getByRole('${r}', { name: '${n}' }).click();`;
const fill = (r: string, n: string, v: string) => `await page.getByRole('${r}', { name: '${n}' }).fill('${v}');`;
const homePairs = [{ role: 'heading', name: 'Fjordline Outdoor' }, { role: 'link', name: 'Trail Mug' }];
const productPairs = [{ role: 'heading', name: 'Trail Mug' }, { role: 'button', name: 'Add to cart' }];
const SUITE_GOAL = 'SITE SUITE shop.localhost, flow "cart" (Spec: Cart). An unattended automated test of http://shop.localhost:8090/.\nGoal:\nFind the bugs in the "Cart" part.';
const hunt = (base = BASE): RecordedAction[] => [
  act('navigate', { url: base }, { urlAfter: base, after: homePairs }),
  act('click', { element: 'Trail Mug', target: 'e3' }, { locatorCode: click('link', 'Trail Mug'), urlBefore: base, urlAfter: base + '#/product/2', before: homePairs, after: productPairs }),
  act('type', { element: 'Quantity', target: 'e8', text: '3' }, { locatorCode: fill('spinbutton', 'Quantity', '3'), urlBefore: base + '#/product/2', urlAfter: base + '#/product/2' }),
  act('click', { element: 'Add to cart', target: 'e9' }, { locatorCode: click('button', 'Add to cart'), urlBefore: base + '#/product/2', urlAfter: base + '#/product/2', before: productPairs, after: [...productPairs, { role: 'heading', name: 'Added to your cart' }] }),
  act('click', { element: 'Cart', target: 'e2' }, { locatorCode: click('link', 'Cart'), urlBefore: base + '#/product/2', urlAfter: base + '#/cart' }),
  act('type', { element: 'Discount code', target: 'e20', text: 'NOTACODE' }, { locatorCode: fill('textbox', 'Discount code', 'NOTACODE'), urlBefore: base + '#/cart', urlAfter: base + '#/cart' }),
  act('click', { element: 'Apply', target: 'e21' }, { locatorCode: click('button', 'Apply'), urlBefore: base + '#/cart', urlAfter: base + '#/cart', before: [{ role: 'button', name: 'Apply' }], after: [{ role: 'button', name: 'Apply' }, { role: 'alert', name: 'Unknown code' }, { role: 'heading', name: 'Code refused' }] }),
  act('press_key', { key: 'Tab' }, { urlBefore: base + '#/cart', urlAfter: base + '#/cart', before: [], after: [{ role: 'heading', name: 'Moved' }] }),
];
const input = (actions: RecordedAction[], o: Partial<Parameters<typeof X.compileExplore>[0]> = {}) => ({
  taskId: 'task_a', goal: SUITE_GOAL, intent: 'suite-cart', actions, purchaseApproved: false, profile: PH.readProfileEntries(), ...o,
});
let draftFlow: import('./learn/setup.js').LearnedDraft | undefined;
{
  const old = X.compileExplore(input(hunt()));
  check('without the option (pure API, H2 tests): the made-up quantity still stops the segment', old.ok && old.file.stops[0]?.code === 'unmapped_value' && !old.fixtures, old.ok ? old.file.stops : old);
  const r = X.compileExplore(input(hunt(), { fixtures: true }));
  check('with fixtures on a local host: one segment over the whole run, no stop', r.ok && r.file.drafts.length === 1 && r.file.stops.length === 0, r.ok ? { stops: r.file.stops, n: r.file.drafts.length } : r);
  if (r.ok) {
    draftFlow = r.file.drafts[0];
    const st = draftFlow.steps;
    const vals = st.filter((s: FlowStep) => s.kind === 'fill').map((s: FlowStep) => (s as { value: string }).value);
    check('values -> {{fixture:quantity}} and {{fixture:discount_code}}', vals.join(',') === '{{fixture:quantity}},{{fixture:discount_code}}', vals);
    check('the values live only in the sink (held), never in the draft', !allText(r.file).includes('NOTACODE') && r.fixtures?.added.quantity === '3' && r.fixtures?.added.discount_code === 'NOTACODE');
    check('labels show the placeholder, not the value', st.some((s: FlowStep) => /\{\{fixture:discount_code\}\}/.test(s.label)) && !st.some((s: FlowStep) => /NOTACODE/.test(s.label)));
    const apply = st.find((s: FlowStep) => s.kind === 'click' && s.target.name === 'Apply') as FlowStep & { expectChange?: boolean };
    const add = st.find((s: FlowStep) => s.kind === 'click' && s.target.name === 'Add to cart') as FlowStep & { expectChange?: boolean };
    const tab = st.find((s: FlowStep) => s.kind === 'press') as (FlowStep & { expectChange?: boolean }) | undefined;
    check('expectChange: set where the learning run saw the page change (new pairs or a new URL)', apply?.expectChange === true && add?.expectChange === true);
    check('expectChange: never on a navigation key', !!tab && !tab.expectChange, tab);
    FX.holdFixtures(r.fixtures);
    check('held values wait in a signed pending file, not in the origin file', !!FS.readPending('task_a') && Object.keys(FS.readFixtures(ORIGIN)).length === 0);
  }
  // a real site: unchanged (no fixtures)
  const real = X.compileExplore(input(hunt('https://shop.example.com/'), { fixtures: true, goal: SUITE_GOAL.replace(/shop\.localhost:8090/g, 'shop.example.com') }));
  check('a real site gets no fixtures: the made-up quantity stops the segment', real.ok && real.file.stops[0]?.code === 'unmapped_value' && !real.fixtures, real.ok ? real.file.stops : real);
  // an unsafe value stops the segment with its code
  const pw = X.compileExplore(input([...hunt().slice(0, 2), act('type', { element: 'Password', target: 'e8', text: 'hunter22' }, { locatorCode: fill('textbox', 'Password', 'x'), urlBefore: BASE + '#/product/2', urlAfter: BASE + '#/product/2' })], { fixtures: true, taskId: 'task_pw' }));
  check('a password field: never a fixture (stops with fixture_field_denied, value nowhere)', pw.ok && pw.file.stops[0]?.code === 'fixture_field_denied' && !allText(pw).includes('hunter22'), pw.ok ? pw.file.stops : pw);
  // a model that types a fixture placeholder itself
  const forged = X.compileExplore(input([...hunt().slice(0, 2), act('type', { element: 'Quantity', target: 'e8', text: '{{fixture:quantity}}' }, { locatorCode: fill('spinbutton', 'Quantity', 'x'), urlBefore: BASE + '#/product/2', urlAfter: BASE + '#/product/2' })], { fixtures: true, taskId: 'task_forged' }));
  check('a fixture placeholder typed by the model is rejected (only the compiler makes them)', forged.ok && forged.file.stops[0]?.code === 'mixed_placeholder', forged.ok ? forged.file.stops : forged);
  const echo = X.compileExplore(input([...hunt().slice(0, 6), act('click', { element: 'Remove NOTACODE', target: 'e22' }, { locatorCode: click('button', 'Remove NOTACODE'), urlBefore: BASE + '#/cart', urlAfter: BASE + '#/cart', before: [], after: [{ role: 'heading', name: 'Code NOTACODE applied' }, { role: 'heading', name: 'Applied' }] })], { fixtures: true, taskId: 'task_echo' }));
  check('a page that echoes a test value: no locator or check name holds it', echo.ok && !allText(echo.file).includes('NOTACODE') && echo.file.stops.some((s) => s.code === 'fixture_in_locator'), echo.ok ? echo.file.stops : echo);
  const realX = C.buildSteps(hunt('https://shop.example.com/').slice(0, 4).filter((a) => a.short !== 'type'), { domain: 'shop.example.com', params: {}, profile: [], redact: (s) => s });
  check('anti-masking evidence is only recorded on local test sites', realX.ok && !realX.steps.some((s) => (s as { expectChange?: boolean }).expectChange), realX);
  // name reuse and suffix
  const sink = FX.fixtureSink(BASE, 'task_b')!;
  const n1 = FX.claimName(sink, 'Quantity', '3');
  const n2 = FX.claimName(sink, 'Quantity', '5');
  check('the same value under the same label reuses another run\'s pending name; another value gets _2', n1 === 'quantity' && n2 === 'quantity_2' && sink.added.quantity === '3', sink.added);
}

{ // P2 I3: role selectors in locator() (what the live runs produced)
  const L = await import('./learn/locator.js');
  const a = L.parseLocatorCode(`await page.locator('role=button[name="Apply"]').click();`);
  const b = L.parseLocatorCode(`await page.locator('role=spinbutton[name="Quantity Fjord Thermos"]').fill('1');`);
  const c = L.parseLocatorCode(`await page.locator('role=row[name=/Headlamp/]').locator('role=button[name="Remove"]').click();`);
  check('locator(role=...[name=...]) parses as role + name; chained or regex names do not', a?.kind === 'role' && a.role === 'button' && a.value === 'Apply' && !a.exact && b?.role === 'spinbutton' && b.value === 'Quantity Fjord Thermos' && b.action === 'fill' && c?.within?.role === 'row' && c.within.name === 'Headlamp' && c.value === 'Remove', [a, b, c]); // P2 M3: chained and plain-text regex names are now read (within)
}

{ // P2 I3: a check must be new on the page (never one that was already there)
  const ctx = { domain: 'shop.localhost', params: {}, profile: [], redact: (s: string) => s };
  const P1 = BASE + '#/p/mug'; const P2 = BASE + '#/p/hat';
  const a1 = act('click', { element: 'Add to cart', target: 'e9' }, { locatorCode: click('button', 'Add to cart'), urlBefore: P1, urlAfter: P1,
    before: [{ role: 'link', name: 'Cart 1' }, { role: 'heading', name: 'Trail Mug' }, { role: 'button', name: 'Add to cart' }],
    after: [{ role: 'link', name: 'Cart' }, { role: 'heading', name: 'Trail Mug' }, { role: 'heading', name: 'Added to your cart' }] });
  const r1 = C.buildSteps([act('navigate', { url: P1 }, { urlAfter: P1, after: a1.before }), a1], { ...ctx });
  const post1 = r1.ok ? r1.steps[1].post : undefined;
  check('a check already on the page (the Cart link, counts stripped; the product heading) is never chosen; a new heading is', post1?.visible?.name === 'Added to your cart', post1);
  const only = act('click', { element: 'Add to cart', target: 'e9' }, { locatorCode: click('button', 'Add to cart'), urlBefore: P1, urlAfter: P1,
    before: [{ role: 'link', name: 'Cart 2' }], after: [{ role: 'link', name: 'Cart' }, { role: 'heading', name: 'Trail Mug' }] });
  const r2 = C.buildSteps([act('navigate', { url: P1 }, { urlAfter: P1, after: [{ role: 'heading', name: 'Trail Mug' }, { role: 'link', name: 'Cart 2' }] }), only], { ...ctx });
  check('nothing new after the step: no check at all (the step stays unverified, no invented check)', r2.ok && JSON.stringify(r2.steps[1].post) === '{}', r2.ok ? r2.steps[1].post : r2);
  const nav = (u: string, after: { role: string; name: string }[]) => act('navigate', { url: u }, { urlAfter: u, after });
  const chrome = [{ role: 'button', name: 'Close newsletter bar' }];
  const third = act('click', { element: 'x', target: 'e1' }, { locatorCode: click('button', 'Open menu'), urlBefore: BASE + '#/cart', urlAfter: BASE + '#/cart', before: [], after: [{ role: 'button', name: 'Close newsletter bar' }] });
  const r3 = C.buildSteps([nav(P1, chrome), nav(P2, chrome), nav(BASE + '#/cart', []), third], { ...ctx });
  const cnt = C.buildSteps([act('click', { element: 'Cart', target: 'e2' }, { locatorCode: click('link', 'Cart (2)'), urlBefore: P1, urlAfter: P1 })], { ...ctx });
  check('a name with a count is stored without it, marked counted', cnt.ok && cnt.steps[0].kind === 'click' && cnt.steps[0].target.name === 'Cart' && (cnt.steps[0].target as { counted?: boolean }).counted === true, cnt.ok ? cnt.steps[0] : cnt);
  const css = (before: { role: string; name: string }[]) => C.buildSteps([act('type', { element: 'quantity input', target: 'x', text: '2' }, { locatorCode: `await page.locator('input[type=number]').fill('2');`, urlBefore: P1, urlAfter: P1, before })], { ...ctx, fixtures: FX.fixtureSink(BASE, 'task_css')! });
  const c1 = css([{ role: 'spinbutton', name: 'Quantity' }, { role: 'button', name: 'Add to cart' }]);
  const c2 = css([{ role: 'spinbutton', name: 'Quantity' }, { role: 'spinbutton', name: 'Quantity Wool Beanie' }]);
  check('a CSS-addressed field maps to role + name only when it is the one such field on the page', c1.ok && c1.steps[0].kind === 'fill' && c1.steps[0].target.role === 'spinbutton' && c1.steps[0].target.name === 'Quantity' && !c2.ok && c2.code === 'locator_unsupported', [c1, c2]);
  check('site chrome seen on 2+ pages is never a check', r3.ok && JSON.stringify(r3.steps[r3.steps.length - 1].post) === '{}', r3.ok ? r3.steps.map((s) => s.post) : r3);
}
// ---------- 3. commit, append-only, resolve, export ----------
{
  check('a run that never passed commits nothing', Object.keys(FS.readFixtures(ORIGIN)).length === 0);
  check('commitPending: the passing run\'s values become the origin\'s fixtures', FX.commitPending('task_a') && FS.readFixtures(ORIGIN).discount_code === 'NOTACODE' && !FS.readPending('task_a'));
  const c = FS.commitFixtures(ORIGIN, { discount_code: 'OTHER', city_x: 'Nowhere' });
  check('append-only: an existing name keeps its value (a conflict is reported)', c.conflicts.join() === 'discount_code' && FS.readFixtures(ORIGIN).discount_code === 'NOTACODE' && FS.readFixtures(ORIGIN).city_x === 'Nowhere');
  check('one file per origin (another port is another app)', Object.keys(FS.readFixtures('http://shop.localhost:5173')).length === 0 && FS.originKey(ORIGIN) === 'shop.localhost-8090');
  const ctx = { params: {}, profile: [], domain: 'shop.localhost' };
  check('resolve: {{fixture:x}} for the flow\'s local start origin', PH.resolveNonSecret('{{fixture:discount_code}}', { ...ctx, origin: BASE }) === 'NOTACODE');
  let e1 = ''; try { PH.resolveNonSecret('{{fixture:nope}}', { ...ctx, origin: BASE }); } catch (e) { e1 = (e as Error).message; }
  check('resolve: a missing fixture fails with the name only', /missing value for \{\{fixture\.nope\}\}/.test(e1), e1);
  let e2 = ''; try { PH.resolveNonSecret('{{fixture:discount_code}}', { ...ctx, origin: 'https://shop.example.com/' }); } catch (e) { e2 = (e as Error).message; }
  check('resolve: never on a non-local origin (and never without one)', /local test site/.test(e2) && (() => { try { PH.resolveNonSecret('{{fixture:discount_code}}', ctx); return false; } catch { return true; } })(), e2);
  // a signed file edited by hand is ignored
  const file = path.join(FS.FIXTURES_DIR(), `${FS.originKey(ORIGIN)}.json`);
  const raw = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, raw.replace('NOTACODE', 'HACKED'));
  check('a fixture file edited outside Autopilot is ignored (signed)', FS.readFixtures(ORIGIN).discount_code === undefined);
  fs.writeFileSync(file, raw);
  if (draftFlow) {
    const spec = E.flowToSpec({ ...draftFlow, version: 1 } as Flow);
    check('export: fixtures are read from FIXTURE_<NAME> env vars', spec.env.includes('FIXTURE_DISCOUNT_CODE') && spec.env.includes('FIXTURE_QUANTITY') && !spec.code.includes('NOTACODE'), spec.env);
  }
  check('placeholdersIn lists fixtures', PH.placeholdersIn('{{fixture:quantity}}').join() === 'fixture.quantity');
}

// ---------- 4/5. step cache ----------
{
  const steps: FlowStep[] = [
    { id: 's1', label: 'Open', kind: 'goto', url: BASE, post: { urlMatches: 'x' } },
    { id: 's2', label: 'Fill', kind: 'fill', target: { frames: [{ origin: ORIGIN }], role: 'textbox', name: 'Q' }, value: '{{fixture:quantity}}', post: {} },
    { id: 's3', label: 'Click', kind: 'click', target: { frames: [{ origin: ORIGIN }], role: 'button', name: 'Add' }, post: { visible: { role: 'heading', name: 'Added' } } },
    { id: 's4', label: 'Open cart', kind: 'goto', url: BASE + '#/cart', post: { urlMatches: 'y' } },
    { id: 's5', label: 'Click', kind: 'click', target: { frames: [{ origin: ORIGIN }], role: 'button', name: 'More' }, post: {} },
  ];
  const flow = { id: 'shop.localhost/cache-test', version: 1, steps };
  const ok = (id: string, strong = false) => ({ id, ok: true, strong });
  const c1 = K.recordReplay(flow, [ok('s1'), ok('s2'), ok('s3', true), ok('s4'), ok('s5')]);
  const sum1 = K.cacheSummary(flow);
  check('verified only up to a strong check, never across a navigation; later steps stay pending', sum1.verified === 3 && sum1.pending === 2 && c1.hits === 5 && c1.misses === 0, [sum1, c1.line]);
  check('the cache line: HIT / MISS / pending / calls saved (an estimate)', /^cache: 5 HIT, 0 MISS, 2 not yet confirmed; about 5 model call\(s\) saved \(estimate/.test(c1.line), c1.line);
  const c2 = K.recordReplay(flow, [ok('s1'), ok('s2'), { id: 's3', ok: false, strong: false }], 'no_change');
  check('a miss marks the step stale with its code', c2.misses === 1 && c2.missAt === 's3' && K.staleSteps(flow.id, 1).join() === 's3' && /1 MISS \(no_change at s3\)/.test(c2.line));
  K.recordReplay(flow, [ok('s1'), { id: 's2', ok: false, strong: false }], 'precondition');
  check('a gate / start-state / browser stop is no miss', K.staleSteps(flow.id, 1).join() === 's3');
  K.recordReplay(flow, [ok('s1'), ok('s2'), ok('s3', true)]);
  check('a later confirmed hit clears stale', K.staleSteps(flow.id, 1).length === 0 && K.cacheSummary(flow).stale === 0);
  const raw = fs.readFileSync(path.join(S.FLOWS_DIR(), '_cache', 'shop.localhost-cache-test.json'), 'utf8');
  check('the cache file holds codes and counts, no values', !/NOTACODE|\b3\b"/.test(raw) && /no_change/.test(raw));
}

// ---------- 6. replay on a real page ----------
{
  const { chromium } = await import('playwright-core');
  let browser: import('playwright-core').Browser | null = null;
  for (const ch of ['chrome', 'msedge']) { try { browser = await chromium.launch({ channel: ch, headless: true }); break; } catch { /* next */ } }
  if (!browser) console.log('SKIP  replay on a real page (no Chrome or Edge to launch)');
  else {
    const APP = `<!doctype html><title>Shop</title><main><h1>Shop</h1><label>Quantity <input id="q" type="number" value="1"></label>
<a href="#c">Cart (2)</a> <a href="#g">Go to cart</a> <a href="#n">Cart</a> <button id="noop">Nothing</button> <button id="add">Add</button> <button id="done">Done</button> <div id="out"></div></main><script>
document.getElementById('done').onclick=()=>{ document.getElementById('out').insertAdjacentHTML('beforeend','<h2>All done</h2>'); };
document.getElementById('add').onclick=()=>{ document.getElementById('out').insertAdjacentHTML('beforeend','<p>Added '+document.getElementById('q').value+'</p>'); };
document.getElementById('noop').onclick=()=>{};</script>`;
    const server = http.createServer((q, res) => { res.writeHead(q.url === '/' ? 200 : 404, { 'content-type': 'text/html' }); res.end(q.url === '/' ? APP : 'no'); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as AddressInfo).port;
    const O = `http://i3shop.localhost:${port}`;
    const U = `${O}/`;
    FS.commitFixtures(O, { quantity: '4' });
    const ctx = await browser.newContext();
    await ctx.newPage();
    const guard = { pre: async (_t: string, input: Record<string, unknown>) => ({ behavior: 'allow', updatedInput: input }), post: async (_t: string, _i: unknown, r: unknown) => r, suppressFrame: () => true };
    const deps = (taskId: string, strict = false) => ({
      guard: guard as never, bus: { emit: () => {} } as never, context: async () => ctx, profile: [], redact: (s: string) => s, ...(strict ? { strict: true } : {}),
      ctl: { task: { id: taskId, goal: 'test', state: 'running' }, signal: new AbortController().signal, addDomain: () => {} } as never,
    });
    const top = [{ origin: O }];
    const mk = (id: string, steps: FlowStep[]) => S.saveNewVersion({ id: `i3shop.localhost/${id}`, domain: 'i3shop.localhost', intent: id, params: [], steps, note: '', status: 'candidate', provenance: { taskIds: ['t'] } });
    const goto: FlowStep = { id: 's1', label: 'Open', kind: 'goto', url: U, post: {} };
    const qty: FlowStep = { id: 's2', label: 'Fill', kind: 'fill', target: { frames: top, role: 'spinbutton', name: 'Quantity' }, value: '{{fixture:quantity}}', post: {} };
    const add = { id: 's3', label: 'Click Add', kind: 'click', target: { frames: top, role: 'button', name: 'Add' }, post: {}, expectChange: true } as FlowStep;
    const noop = { id: 's3', label: 'Click Nothing', kind: 'click', target: { frames: top, role: 'button', name: 'Nothing' }, post: {}, expectChange: true } as FlowStep;
    const good = mk('good', [goto, qty, add, { id: 's4', label: 'Click Done', kind: 'click', target: { frames: top, role: 'button', name: 'Done' }, post: { visible: { role: 'heading', name: 'All done' } } }]);
    const r1 = await R.runFlow(good, {}, deps('t1'), 0);
    check('a fixture fill types its value from the origin file; a click that changes the page passes', r1.ok && r1.done === 4 && /Added 4/.test(r1.excerpt), r1);
    check('the replay result carries the cache line', /^cache: 4 HIT, 0 MISS/.test(r1.cache ?? ''), r1.cache);
    const bad = mk('bad', [goto, qty, noop]);
    const t0 = Date.now();
    const r2 = await R.runFlow(bad, {}, deps('t2'), 0);
    check('a cached click that changes nothing is a mismatch (no_change), acted, not a pass', !r2.ok && /^no_change:/.test(r2.reason ?? '') && r2.acted === true && r2.failedIndex === 2, r2);
    check('…decided within a few seconds', Date.now() - t0 < 12_000);
    check('…and the step is stale in the cache', K.staleSteps(bad.id, bad.version).join() === 's3');
    const r3 = await R.runFlow(bad, {}, deps('t3', true), 0);
    check('strict replay: the miss is REPLAY_STALE (r.stale)', !r3.ok && r3.stale === true, r3);
    const old = mk('old', [goto, qty, { ...(noop as object), expectChange: undefined } as unknown as FlowStep]);
    const r4 = await R.runFlow(old, {}, deps('t4'), 0);
    check('a step learned without evidence of a change (older flows) is not held to it', r4.ok, r4);
    const amb = mk('amb', [goto, { id: 's2', label: 'Click Cart', kind: 'click', target: { frames: top, role: 'link', name: 'Cart', counted: true }, post: { urlMatches: '#c$' } } as unknown as FlowStep]);
    const r6 = await R.runFlow(amb, {}, deps('t6'), 0);
    check('ambiguous name learned from "Cart (2)" (counted): the link with a count, not Go to cart or the plain Cart', r6.ok, r6.reason);
    const amb2 = mk('amb2', [goto, { id: 's2', label: 'Click Cart', kind: 'click', target: { frames: top, role: 'link', name: 'Cart' }, post: { urlMatches: '#n$' } } as FlowStep]);
    const r7 = await R.runFlow(amb2, {}, deps('t7'), 0);
    check('ambiguous plain name: the link named exactly that', r7.ok, r7.reason);
    const miss = mk('miss', [goto, { ...qty, value: '{{fixture:nope}}' } as FlowStep]);
    const r5 = await R.runFlow(miss, {}, deps('t5'), 0);
    check('a missing test value stops as missing_fixture, denied (cannot-tell), not a miss', !r5.ok && /^missing_fixture:/.test(r5.reason ?? '') && r5.denied === true && K.staleSteps(miss.id, miss.version).length === 0, r5.reason);
    const { learnedVerdict } = await import('./verify/run.js');
    const v = learnedVerdict({ flowId: r2.flowId, version: r2.version, status: 'candidate', ok: false, done: r2.done, of: r2.of, strong: 0, failedIndex: r2.failedIndex, reason: r2.reason, code: 'no_change', acted: true, write: R.writeOutcomeOf(r2), url: r2.url, screens: [], ms: 0 }, { state: 'done' });
    check('verify reads no_change as a fail (a mismatch is never a pass)', v.verdict === 'fail', v);
    await browser.close();
    server.close();
  }
}

// ---------- 7. routing ----------
{
  const task = (o: Partial<Task>): Task => ({ id: 't', source: 'claude_code', kind: 'scenario', goal: 'x', state: 'running', domains: [], createdAt: 0, ...o } as Task);
  const flow = S.saveNewVersion({ id: 'shop.localhost/suite-cart', domain: 'shop.localhost', intent: 'suite-cart', params: [], steps: [{ id: 's1', label: 'Open', kind: 'goto', url: BASE, post: {} }], note: '', status: 'candidate', provenance: { taskIds: ['t'] }, complete: true } as never);
  const cached = task({ site: 'shop.localhost', flowId: flow.id, params: { stepCache: true } });
  check('routine: a cached suite re-run of a known flow on a local host (default haiku)', RT.routeModel(cached).role === 'routine' && RT.routeModel(cached).model === 'haiku', RT.routeModel(cached));
  check('judge: strict replay with no approved flow to replay (a by-hand run needs judgement)', RT.routeModel(task({ site: 'shop.localhost', heal: false, flowId: flow.id })).role === 'judge');
  const appr = S.saveNewVersion({ id: 'shop.localhost/buy-x', domain: 'shop.localhost', intent: 'buy', params: [], steps: [{ id: 's1', label: 'Open', kind: 'goto', url: BASE, post: {} }], note: '', status: 'candidate', provenance: { taskIds: ['t'] } });
  S.markVerified(appr.id, appr.version, 'user');
  check('routine: strict replay of an approved flow on a local host', RT.routeModel(task({ site: 'shop.localhost', heal: false, flowId: appr.id })).role === 'routine', RT.routeModel(task({ site: 'shop.localhost', heal: false, flowId: appr.id })));
  check('judge: strict replay on a real site, a bug hunt, a normal task, hands mode', ['shop.example.com'].every((s) => RT.routeModel(task({ site: s, heal: false })).role === 'judge')
    && RT.routeModel(task({ site: 'shop.localhost', intent: 'suite-cart' })).role === 'judge' && RT.routeModel(task({ site: 'shop.localhost', intent: 'hands', heal: false })).role === 'judge'
    && RT.routeModel(task({ site: 'shop.localhost', params: { stepCache: true } })).role === 'judge');
  check('judge: a cached flag naming a flow that does not exist', RT.routeModel(task({ site: 'shop.localhost', flowId: 'shop.localhost/nope', params: { stepCache: true } })).role === 'judge');
  process.env.AUTOPILOT_MODEL = 'sonnet';
  check('a pinned AUTOPILOT_MODEL turns routing off unless a routine model is set', RT.routeModel(cached).role === 'judge');
  fs.writeFileSync(path.join(HOME, 'settings.json'), JSON.stringify({ models: { routine: 'claude-haiku-4-5', judge: 'opus' } }));
  check('settings.json models.routine / models.judge', RT.routeModel(cached).model === 'claude-haiku-4-5' && RT.routeModel(task({ site: 'shop.localhost' })).model === 'opus');
  process.env.AUTOPILOT_MODEL_ROUTINE = 'off';
  check('AUTOPILOT_MODEL_ROUTINE=off wins over settings', RT.routeModel(cached).role === 'judge');
  delete process.env.AUTOPILOT_MODEL_ROUTINE; delete process.env.AUTOPILOT_MODEL;
  fs.rmSync(path.join(HOME, 'settings.json'));
  let switched = '';
  RT.onEscalate('tx', async (why) => { switched = why; });
  await RT.escalate('tx', 'a replay step failed');
  await RT.escalate('tx', 'again');
  check('escalation switches once, then is a no-op', switched === 'a replay step failed');
  const row = buildRow(task({ id: 'tr', state: 'done', site: 'shop.localhost' }), { ms: 1, modelCalls: 3, costUsd: 0.01, model: 'claude-haiku-4-5', modelRole: 'routine' }, []);
  check('outcome rows (cost reports) carry the model and its role', row.model === 'claude-haiku-4-5' && row.modelRole === 'routine' && row.costUsd === 0.01);
}

// ---------- 8. suite hook ----------
{
  const id = 'shop.localhost/suite-cart';
  check('the hook is off by default (no flowId, no behaviour change)', Object.keys(K.suiteTaskExtras('shop.localhost', 'cart')).length === 0);
  process.env.AUTOPILOT_STEP_CACHE = '1';
  check('on: an untrusted candidate is not handed over', !K.suiteTaskExtras('shop.localhost', 'cart').flowId);
  const v = S.pickVersion(id)!;
  S.recordRun(id, v.version, true);
  const on = K.suiteTaskExtras('shop.localhost', 'cart');
  check('on: a trusted flow (replayed OK) is named, marked a cached re-run', on.flowId === id && on.params?.stepCache === true, on);
  S.recordRun(id, v.version, false, Date.now() + 1000);
  const incomplete = S.saveNewVersion({ id: 'shop.localhost/suite-checkout', domain: 'shop.localhost', intent: 'suite-checkout', params: [], steps: [{ id: 's1', label: 'Open', kind: 'goto', url: BASE, post: {} }], note: '', status: 'verified', provenance: { taskIds: ['t'] } });
  check('on: a truncated segment (not the whole run) is never handed over as a cached re-run (P2 M3: only as a prefix on the judge model)', !!incomplete && K.suiteTaskExtras('shop.localhost', 'checkout').params?.stepCache !== true && !K.suiteTaskExtras('shop.localhost', 'checkout').flowId);
  check('on: not after its last run failed', !K.suiteTaskExtras('shop.localhost', 'cart').flowId);
  S.recordRun(id, v.version, true, Date.now() + 2000);
  K.recordReplay(v, [{ id: 's1', ok: false, strong: false }], 'not_found');
  check('on: not while a step is stale', !K.suiteTaskExtras('shop.localhost', 'cart').flowId);
  check('on: a strict run gets only an approved version', !K.suiteTaskExtras('shop.localhost', 'cart', false).flowId);
  delete process.env.AUTOPILOT_STEP_CACHE;
}

// ---------- 9. privacy ----------
{
  const files: string[] = [];
  const walk = (d: string) => { if (!fs.existsSync(d)) return; for (const n of fs.readdirSync(d)) { const p = path.join(d, n); if (fs.statSync(p).isDirectory()) walk(p); else files.push(p); } };
  walk(path.join(HOME, 'flows'));
  const text = files.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  check('no fixture value (made-up code, password) in any flow, draft, cache or note file', files.length > 0 && !/NOTACODE|hunter22/.test(text));
  check('no profile value in any flow file', !/Test Person|Example Street|Exampleville/.test(text));
}

console.log(failures ? `${failures} failure(s)` : 'all passed');
process.exit(failures ? 1 : 0);
