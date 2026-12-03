// P2 B2 unit tests: locator/snapshot parsing, placeholder mapping (incl. rejection), postconditions, final pay,
// URL cleaning, slug safety, signed store + versions, repair diff, spec export, and the real gate denying a synthetic
// final-pay replay step. Plain script: npx tsx server/learn/learn.test.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-learn-'));
process.env.AUTOPILOT_HOME = HOME;
process.env.AUTOPILOT_WALLET_KEYSTORE = 'file';
const KEYDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-learn-keys-'));
process.env.AUTOPILOT_FLOWS_KEY_DIR = KEYDIR;
fs.writeFileSync(path.join(HOME, 'profile.md'), [
  '# Profile', '- Name: Test Person', '- Email for sign-ups: test.person@example.com', '- City: Exampleville',
  '- Country: Norway', '- Shipping address: Example Street 1, 0000 Exampleville', '- Phone: (leave empty)', '',
].join('\n'));

const L = await import('./locator.js');
const PH = await import('./placeholders.js');
const C = await import('./compile.js');
const S = await import('./store.js');
const R = await import('./recorder.js');
const { flowToSpec } = await import('./export.js');
const { createRedactor } = await import('../redact.js');
const { vaultSet } = await import('../vault.js');
const { createGate } = await import('../gate.js');
const { createBrowserGuard } = await import('../guard.js');
const { resetPurchases } = await import('../purchase.js');
import type { Task, TaskControl, Bus } from '../types.js';
import type { RecordedAction } from './recorder.js';
import type { Flow } from '../../contracts/flow.js';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra) : ''}`);
  if (!cond) failures++;
};

// ---------- locator code ----------
{
  const a = L.parseLocatorCode("await page.getByRole('button', { name: 'Add Fjord Blue Mug to cart' }).click();");
  check('getByRole parsed', a?.kind === 'role' && a.role === 'button' && a.value === 'Add Fjord Blue Mug to cart' && a.action === 'click' && !a.frameSelectors.length, a);
  const b = L.parseLocatorCode("await page.getByRole('link', { name: 'It\\'s here', exact: true }).nth(2).click();");
  check('exact, nth and escaped quote', b?.value === "It's here" && b.exact === true && b.nth === 2, b);
  const c = L.parseLocatorCode("await page.locator('iframe[title=\"Secure card payment (DemoPay)\"]').contentFrame().getByRole('textbox', { name: 'Card number' }).fill('4242');");
  check('iframe chain parsed, fill argument ignored', c?.frameSelectors[0] === 'iframe[title="Secure card payment (DemoPay)"]' && c.role === 'textbox' && c.value === 'Card number' && c.action === 'fill', c);
  check('frame hints', L.frameHints(c!.frameSelectors[0]).title === 'Secure card payment (DemoPay)');
  const d = L.parseLocatorCode("await page.getByLabel('Country').selectOption('Sweden');");
  check('getByLabel is kind label', d?.kind === 'label' && d.value === 'Country');
  check('page-level calls are not locators', L.parseLocatorCode("await page.goto('http://x/');") === null && L.parseLocatorCode("await page.keyboard.press('Tab');") === null);
  check('chained sub-locators rejected', L.parseLocatorCode("await page.locator('div').getByRole('button', { name: 'X' }).click();") === null);
  const loc = { frames: [{ origin: 'http://a.localhost' }, { origin: 'http://pay.localhost', title: 'Pay' }], role: 'textbox', name: 'Card number' };
  check('locator code rendering', L.locatorCode(loc) === "page.frameLocator('iframe[title=\"Pay\"]').getByRole('textbox', { name: 'Card number' })", L.locatorCode(loc));
}

// ---------- tool result text ----------
{
  const t = "### Ran Playwright code\n```js\n// Press Tab\nawait page.getByRole('link', { name: 'Cart' }).click();\n```\n### Page\n- Page URL: http://nordic-mugs.localhost:8088/#/cart\n- Page Title: Nordic Mug Co.\n### Snapshot\n- [Snapshot](..\\out\\page-1.yml)";
  check('code section without comments', L.codeOf(t) === "await page.getByRole('link', { name: 'Cart' }).click();", L.codeOf(t));
  check('page URL', L.pageUrlOf(t) === 'http://nordic-mugs.localhost:8088/#/cart');
  check('snapshot file link', L.snapshotOf(t).file === '..\\out\\page-1.yml');
  const yaml = '- generic [ref=e1]:\n  - heading "Your cart" [level=1] [ref=e9]\n  - link "Cart 1" [ref=e42] [cursor=pointer]:\n  - textbox "Say \\"hi\\"" [ref=e5]\n  - iframe [ref=e7]:\n    - textbox "Card number" [ref=f1e5]';
  const ents = L.parseSnapshot(yaml);
  check('snapshot refs parsed (names unescaped, iframe refs kept)', ents.length === 6 && ents[1].name === 'Your cart' && ents[3].name === 'Say "hi"' && ents[4].role === 'iframe' && ents[5].ref === 'f1e5', ents);
  const q = L.parseSnapshot("- 'button \"Pay: 238 kr\" [ref=e6]'\n- 'link \"It''s: here\" [ref=e7]':");
  check('YAML-quoted snapshot lines', q.length === 2 && q[0].name === 'Pay: 238 kr' && q[1].name === "It's: here", q);
  const inl = L.snapshotOf('### Page\n- Page URL: http://x/\n### Snapshot\n```yaml\n- heading "A" [ref=e1]\n```');
  check('inline snapshot yaml', inl.yaml === '- heading "A" [ref=e1]');
}

// ---------- placeholders ----------
const profile = PH.readProfileEntries();
{
  const get = (p: string) => profile.find((e) => e.path === p)?.value;
  check('profile whole + derived', get('name') === 'Test Person' && get('name.first') === 'Test' && get('name.last') === 'Person'
    && get('shipping_address.1') === 'Example Street 1' && get('shipping_address.2.postal') === '0000' && get('email_for_sign_ups') === 'test.person@example.com'
    && !profile.some((e) => e.path === 'phone'), profile);
  const g = PH.goalParams('Add one Fjord Blue Mug to the cart at http://nordic-mugs.localhost:8088/ and go to checkout. Dry run: stop at checkout.');
  check('goal params: item + qty, no URL', g.item === 'Fjord Blue Mug' && g.qty === '1' && Object.keys(g).length === 2, g);
  check('goal params: quoted + explicit', PH.goalParams('Search for "delta reign" please', { qty: 3 }).item === 'delta reign' && PH.goalParams('x', { qty: 3 }).qty === '3');
  check('intent', PH.inferIntent('Add one Fjord Blue Mug to the cart') === 'buy' && PH.inferIntent('Sign up at x') === 'signup' && PH.inferIntent('x', 'Buy Now') === 'buy-now');
  const ctx = { domain: 'shop.localhost', params: { item: 'Fjord Blue Mug' }, profile };
  check('map: task param', PH.mapLiteral('fjord blue mug ', ctx) === '{{task.item}}');
  check('map: profile email', PH.mapLiteral('Test.Person@example.com', ctx) === '{{profile.email_for_sign_ups}}');
  check('map: address part and postal code need a fitting label', PH.mapLiteral('Example Street 1', ctx, 'Street address') === '{{profile.shipping_address.1}}' && PH.mapLiteral('0000', ctx, 'Postal code') === '{{profile.shipping_address.2.postal}}' && PH.mapLiteral('0000', ctx, 'Coupon') === null);
  check('map: whole value wins over a part', PH.mapLiteral('Exampleville', ctx, 'City') === '{{profile.city}}');
  check('map: a short profile value in an unrelated field is not personal data', PH.mapLiteral('Exampleville', ctx, 'Search hotels') === null && PH.mapLiteral('Exampleville', ctx) === null);
  check('map: first name only with a first-name label', PH.mapLiteral('Test', ctx, 'First name') === '{{profile.name.first}}' && PH.mapLiteral('Test', ctx, 'Coupon code') === null);
  const g2 = PH.goalParams('Buy 2 Fjord Blue Mug at x.no');
  check('goal params: verb + number', g2.item === 'Fjord Blue Mug' && g2.qty === '2', g2);
  check('goal params: no item from "Oslo for 2"', PH.goalParams('Find hotels in Oslo for 2 nights').item === undefined);
  check('goal params: product with a number', PH.goalParams('Buy a Mega Evolution 6 pack').item === 'Mega Evolution 6');
  check('personal: word boundaries, identifying keys only', !PH.containsPersonal('Testing mugs', ctx) && PH.containsPersonal('Hi Test Person!', ctx) && !PH.containsPersonal('Ship to Norway', ctx));
  check('map: unknown literal -> null', PH.mapLiteral('hunter2', ctx) === null);
  vaultSet('shop.localhost', 'username', 'shop-localhost@mail.localhost');
  vaultSet('other.localhost', 'username', 'olanordmann');
  check('map: inbox address', PH.mapLiteral('shop-localhost@mail.localhost', ctx) === '{{inbox.address}}');
  check('map: vault username', PH.mapLiteral('olanordmann', { ...ctx, domain: 'other.localhost' }) === '{{vault:other.localhost/username}}');
  check('resolve non-secret only', PH.resolveNonSecret('Add {{task.item}} for {{profile.name}} {{vault:x.no/password}}', ctx) === 'Add Fjord Blue Mug for Test Person {{vault:x.no/password}}');
  let threw = '';
  try { PH.resolveNonSecret('{{task.item}}', { ...ctx, params: { item: '{{card:default/number}}' } }); } catch (e) { threw = (e as Error).message; }
  check('resolved value smuggling a placeholder is refused', /braces/.test(threw) && !threw.includes('card:default'), threw);
  check('stable names', PH.stableName('Place order · 238 kr').name === 'Place order' && PH.stableName('Cart 1').name === 'Cart' && !PH.stableName('Go to checkout').changed);
}

// ---------- compiler ----------
const BASE = 'http://nordic-mugs.localhost:8088/';
let seq = 0;
const act = (short: string, input: Record<string, unknown>, o: Partial<RecordedAction> = {}): RecordedAction => ({
  taskId: 't1', toolUseId: `u${++seq}`, tool: `mcp__playwright__browser_${short}`, short, modelInput: input, ok: true, ms: 10, seq, ...o,
});
const role = (r: string, n: string) => `await page.getByRole('${r}', { name: '${n.replace(/'/g, "\\'")}' }).click();`;
const homePairs = [{ role: 'heading', name: 'Mugs for slow mornings' }, { role: 'link', name: 'Cart 0' }, { role: 'button', name: 'Add Fjord Blue Mug to cart' }];
const goal = 'Add one Fjord Blue Mug to the cart at http://nordic-mugs.localhost:8088/ and go to checkout. Dry run: stop at checkout.';
const mugActions = (): RecordedAction[] => [
  act('navigate', { url: BASE + '?utm_source=x&sessionid=abc' }, { urlAfter: BASE, after: homePairs }),
  act('click', { element: 'Add Fjord Blue Mug to cart', target: 'e23' }, { locatorCode: role('button', 'Add Fjord Blue Mug to cart'), urlBefore: BASE, urlAfter: BASE, before: homePairs, after: [...homePairs.slice(0, 1), { role: 'link', name: 'Cart 1' }, homePairs[2]] }),
  act('click', { element: 'Cart', target: 'e42' }, { locatorCode: role('link', 'Cart'), urlBefore: BASE, urlAfter: BASE + '#/cart' }),
  act('click', { element: 'Go to checkout', target: 'e89' }, { locatorCode: role('link', 'Go to checkout'), urlBefore: BASE + '#/cart', urlAfter: BASE + '#/checkout' }),
];
const redactor = createRedactor();
const compile = (actions: RecordedAction[], extra: Partial<Parameters<typeof C.compileFlow>[0]> = {}) =>
  C.compileFlow({ taskId: 't1', goal, actions, purchaseApproved: false, profile, redact: (s) => redactor.redact(s), ...extra });
let mug: Omit<Flow, 'version'> | undefined;
{
  const r = compile(mugActions());
  check('mug flow compiles', r.ok, r);
  if (r.ok) {
    mug = r.draft;
    const s = r.draft.steps;
    check('id, domain, intent', r.draft.id === 'nordic-mugs.localhost/buy-mug' && r.draft.domain === 'nordic-mugs.localhost' && r.draft.intent === 'buy', r.draft.id);
    check('goto first, query stripped', s[0].kind === 'goto' && s[0].url === BASE, s[0]);
    check('item templated in the locator name, exact, no nth', s[1].kind === 'click' && s[1].target.name === 'Add {{task.item}} to cart' && s[1].target.exact === true && s[1].target.nth === undefined, s[1]);
    check('no postcondition from a counter ("Cart 1")', JSON.stringify(s[1].post) === '{}', s[1].post);
    check('URL postconditions on hash routes', s[2].post.urlMatches === '^http:\\/\\/nordic-mugs\\.localhost:8088\\/#\\/cart$' && new RegExp(s[3].post.urlMatches!).test(BASE + '#/checkout'), s[2].post);
    check('params from placeholders', JSON.stringify(r.draft.params) === JSON.stringify([{ name: 'item', kind: 'string', required: true }]));
    check('no stopBefore without a pay step', r.draft.stopBefore === undefined && r.draft.status === 'candidate');
    check('frames: top origin', s[1].kind === 'click' && s[1].target.frames[0].origin === 'http://nordic-mugs.localhost:8088');
    check('note mentions steps and params', /Params: item/.test(r.draft.note) && /Click button “Add \{\{task\.item\}\} to cart”/.test(r.draft.note), r.draft.note);
    // P2 E1: the goal spells the item in another case than the page: a case-sensitive exact match would never replay
    const lower = compile(mugActions(), { goal: goal.replace('Fjord Blue Mug', '"fjord blue mug"') });
    const ls = lower.ok ? lower.draft.steps[1] : undefined;
    check('item in another case than the page: templated, not exact', ls?.kind === 'click' && ls.target.name === 'Add {{task.item}} to cart' && !ls.target.exact, ls);
  }
  // fills: profile value mapped, literal rejected without echoing it
  const fillOk = compile([...mugActions(), act('type', { element: 'Email', target: 'e98', text: 'test.person@example.com' }, { locatorCode: "await page.getByRole('textbox', { name: 'Email' }).fill('test.person@example.com');", urlBefore: BASE + '#/checkout', urlAfter: BASE + '#/checkout' })]);
  check('profile fill -> placeholder, no postcondition', fillOk.ok && fillOk.draft.steps[4].kind === 'fill' && fillOk.draft.steps[4].value === '{{profile.email_for_sign_ups}}' && JSON.stringify(fillOk.draft.steps[4].post) === '{}', fillOk);
  check('flow file text holds no profile value', fillOk.ok && !JSON.stringify(fillOk.draft).includes('test.person@example.com'));
  const fillBad = compile([...mugActions(), act('type', { element: 'Notes', target: 'e99', text: 'leave at door 7B' }, { locatorCode: "await page.getByRole('textbox', { name: 'Notes' }).fill('leave at door 7B');", urlBefore: BASE + '#/checkout' })]);
  check('unmapped literal rejects the flow', !fillBad.ok && fillBad.code === 'unmapped_value' && fillBad.step === 4, fillBad);
  check('rejection reason never echoes the value', !fillBad.ok && !JSON.stringify(fillBad).includes('door 7B'));
  const vaultFill = compile([...mugActions(), act('type', { element: 'Password', target: 'e9', text: '{{vault:nordic-mugs.localhost/password}}' }, { locatorCode: "await page.getByRole('textbox', { name: 'Password' }).fill('Sup3r');", urlBefore: BASE + '#/checkout' })]);
  check('vault placeholder kept as written', vaultFill.ok && vaultFill.draft.steps[4].kind === 'fill' && vaultFill.draft.steps[4].value === '{{vault:nordic-mugs.localhost/password}}', vaultFill);
  const mixed = compile([...mugActions(), act('type', { element: 'X', target: 'e9', text: 'pw: {{vault:nordic-mugs.localhost/password}}' }, { locatorCode: "await page.getByRole('textbox', { name: 'X' }).fill('x');", urlBefore: BASE + '#/checkout' })]);
  check('mixed placeholder + literal rejected', !mixed.ok && mixed.code === 'mixed_placeholder');
  const sel = compile([...mugActions(), act('select_option', { element: 'Country', target: 'e115', values: ['Norway'] }, { locatorCode: "await page.getByLabel('Country').selectOption('Norway');", refs: { e115: { role: 'combobox', name: 'Country' } }, urlBefore: BASE + '#/checkout' })]);
  check('getByLabel resolved through the ref map; select value mapped', sel.ok && sel.draft.steps[4].kind === 'select' && sel.draft.steps[4].target.role === 'combobox' && sel.draft.steps[4].value === '{{profile.country}}', sel);
  const keys = compile([...mugActions(), act('press_key', { key: 'a' }, { urlBefore: BASE + '#/checkout' })]);
  check('single character key presses rejected', !keys.ok && keys.code === 'typed_keys');
  const code = compile([...mugActions(), act('evaluate', { function: '() => 1' }, { urlBefore: BASE })]);
  check('scripts rejected', !code.ok && code.code === 'unsupported');
}

// final pay + stopBefore
{
  const pay = act('click', { element: 'Place order', target: 'e150' }, { locatorCode: role('button', 'Place order · 238 kr'), urlBefore: BASE + '#/checkout', urlAfter: BASE + '#/done' });
  const r = compile([...mugActions(), pay]);
  check('final pay marked, price stripped from the name, stopBefore payment', r.ok && r.draft.steps[4].kind === 'click' && r.draft.steps[4].finalPay === true
    && r.draft.steps[4].target.name === 'Place order' && !r.draft.steps[4].target.exact && r.draft.stopBefore === 'payment', r.ok ? r.draft.steps[4] : r);
  const r2 = compile([...mugActions(), pay], { purchaseApproved: true });
  check('approved purchase: no stopBefore, still finalPay', r2.ok && r2.draft.stopBefore === undefined && (r2.draft.steps[4] as { finalPay?: boolean }).finalPay === true);
  const odd = act('click', { element: 'Fullfør', target: 'e151' }, { locatorCode: role('button', 'Fullfør'), urlBefore: BASE + '#/checkout', urlAfter: BASE + '#/kvittering' });
  const r3 = compile([...mugActions(), odd]);
  check('final pay by confirmation page even when the name misses FINAL_PAY', r3.ok && (r3.draft.steps[4] as { finalPay?: boolean }).finalPay === true, r3.ok ? r3.draft.steps[4] : r3);
  const enter = compile([...mugActions(), act('press_key', { key: 'Enter' }, { urlBefore: BASE + '#/checkout', urlAfter: BASE + '#/done' })]);
  check('Enter that submits the checkout is final pay', enter.ok && (enter.draft.steps[4] as { finalPay?: boolean }).finalPay === true && enter.draft.stopBefore === 'payment');
}

// postconditions
{
  const ctx = { domain: 'nordic-mugs.localhost', params: {}, profile, redact: (s: string) => s };
  const p = C.appearedPost([{ role: 'heading', name: 'Your cart' }], [{ role: 'heading', name: 'Your cart' }, { role: 'link', name: 'Cart 1' }, { role: 'heading', name: 'Thanks, Test Person!' }, { role: 'button', name: 'Go to checkout' }, { role: 'heading', name: 'Checkout' }], ctx);
  check('appeared heading chosen; digits and profile values excluded', p.visible?.role === 'heading' && p.visible.name === 'Checkout', p);
  check('nothing stable -> no check', JSON.stringify(C.appearedPost([], [{ role: 'link', name: 'Order 10427' }], ctx)) === '{}');
}

// URLs, domains, frames, secrets
{
  const ctx = { domain: 'nordic-mugs.localhost', params: { item: 'Fjord Blue Mug' }, profile, redact: (s: string) => redactor.redact(s) };
  const u = C.cleanUrl('http://nordic-mugs.localhost:8088/search?q=fjord%20blue%20mug&utm_source=ad&token=abc#/x', ctx);
  check('allow-listed query templated, others dropped, hash kept', u.ok && u.url === 'http://nordic-mugs.localhost:8088/search?q={{task.item}}#/x', u);
  check('token-looking path rejected', !C.cleanUrl('http://nordic-mugs.localhost/reset/aB3dE5fG7hJ9kL1mN3pQ5rS7tU9', ctx).ok);
  check('e-mail in path rejected', !C.cleanUrl('http://nordic-mugs.localhost/u/test.person@example.com', ctx).ok);
  const off = compile([...mugActions(), act('click', { element: 'Ad', target: 'e1' }, { locatorCode: role('link', 'Great deal'), urlBefore: BASE + '#/cart', urlAfter: 'https://evil.example/x' })]);
  check('a click that leaves the site rejects the flow', !off.ok && off.code === 'off_domain');
  const frameLine = "await page.locator('iframe[title=\"Secure card payment (DemoPay)\"]').contentFrame().getByRole('textbox', { name: 'Card number' }).fill('4242');";
  const noOrigin = compile([...mugActions(), act('type', { element: 'Card number', target: 'f1e5', text: '{{card:default/number}}' }, { locatorCode: frameLine, urlBefore: BASE + '#/checkout' })]);
  check('iframe step without a recorded origin rejected', !noOrigin.ok && noOrigin.code === 'frame_origin_unknown');
  const withOrigin = compile([...mugActions(), act('type', { element: 'Card number', target: 'f1e5', text: '{{card:default/number}}' }, { locatorCode: frameLine, urlBefore: BASE + '#/checkout', frames: [{ origin: 'http://pay.localhost:8099', title: 'Secure card payment (DemoPay)' }] })]);
  check('iframe step keeps the frame chain with origins', withOrigin.ok && withOrigin.draft.steps[4].kind === 'fill' && withOrigin.draft.steps[4].target.frames[1].origin === 'http://pay.localhost:8099', withOrigin);
  redactor.add('Sup3r-Secret-Pw!42');
  const secret = compile([...mugActions(), act('click', { element: 'x', target: 'e3' }, { locatorCode: role('button', 'Sup3r-Secret-Pw!42'), urlBefore: BASE + '#/checkout' })]);
  check('locator name holding a secret rejected', !secret.ok && secret.code === 'secret_in_locator', secret);
  const personal = compile([...mugActions(), act('click', { element: 'x', target: 'e3' }, { locatorCode: role('button', 'Hi Test Person'), urlBefore: BASE + '#/checkout' })]);
  check('locator name with profile data rejected', !personal.ok && personal.code === 'personal_in_locator');
}

// review fixes: unsafe URL checks, product URLs, generic add-to-cart, U+2028, prices around the item, PSP hand-off
{
  const order = compile([...mugActions(), act('click', { element: 'Status', target: 'e5' }, { locatorCode: role('link', 'Order status'), urlBefore: BASE + '#/checkout', urlAfter: BASE + 'orders/12345678' })]);
  check('URL check dropped (not stored) when the URL holds an id', order.ok && JSON.stringify(order.draft.steps[4].post) === '{}' && !JSON.stringify(order.draft).includes('12345678'), order);
  const prodUrl = compile([act('navigate', { url: BASE + 'product/fjord-blue-mug' }, { urlAfter: BASE + 'product/fjord-blue-mug' }), ...mugActions().slice(1)]);
  check('product-page URL naming the item rejected', !prodUrl.ok && prodUrl.code === 'item_in_url', prodUrl);
  const generic = compile([mugActions()[0], act('click', { element: 'Add to cart', target: 'e23' }, { locatorCode: role('button', 'Add to cart'), urlBefore: BASE, urlAfter: BASE })]);
  check('add-to-cart that does not name the item rejected', !generic.ok && generic.code === 'item_not_in_locator', generic);
  const ls = compile([...mugActions(), act('click', { element: 'x', target: 'e3' }, { locatorCode: role('button', 'Buy' + String.fromCharCode(0x2028) + 'fetch(1)//'), urlBefore: BASE + '#/checkout' })]);
  check('U+2028 stripped from names', ls.ok && !/[\u2028\u2029]/.test(JSON.stringify(ls.draft)), ls);
  const priced = compile([mugActions()[0], act('click', { element: 'x', target: 'e23' }, { locatorCode: role('button', 'Fjord Blue Mug 238 kr'), urlBefore: BASE, urlAfter: BASE })]);
  check('price around the item stripped, then substring match', priced.ok && priced.draft.steps[1].kind === 'click' && priced.draft.steps[1].target.name === '{{task.item}}' && !priced.draft.steps[1].target.exact, priced.ok ? priced.draft.steps[1] : priced);
  const psp = compile([...mugActions(), act('click', { element: 'Continue to payment', target: 'e150' }, { locatorCode: role('button', 'Continue to payment'), urlBefore: BASE + '#/checkout', urlAfter: 'https://hosted.psp.example/pay/sess' }),
    act('click', { element: 'x', target: 'e1' }, { locatorCode: role('button', 'Pay'), urlBefore: 'https://hosted.psp.example/pay/sess' })]);
  check('hand-off to a hosted payment page ends the flow as a final pay step', psp.ok && psp.draft.steps.length === 5 && (psp.draft.steps[4] as { finalPay?: boolean }).finalPay === true && psp.draft.stopBefore === 'payment', psp);
  const tree = [{ title: 'Pay', origin: 'http://pay.localhost:8099', children: [] }, { title: 'Ads', origin: 'https://ads.example', children: [] }];
  check('frame tree resolution', R.resolveFrames(['iframe[title="Pay"]'], tree)?.[0].origin === 'http://pay.localhost:8099'
    && R.resolveFrames(['#payFrame'], tree) === undefined
    && R.resolveFrames(['iframe[title="Pay"]'], [...tree, { title: 'Pay', origin: 'https://evil.example', children: [] }]) === undefined);
}

// ---------- slugs and store ----------
{
  check('reserved names', S.safeSegment('CON') === '_con' && S.safeSegment('lpt1.txt') === '_lpt1.txt');
  check('traversal and odd characters', S.safeSegment('../../etc') === 'etc' && S.safeSegment('a b?c:*<>|"') === 'a-b-c' && S.safeSegment('...') === 'x');
  check('length capped, no trailing dot', S.safeSegment('a'.repeat(100) + '.b').length <= 64 && !S.safeSegment('x'.repeat(63) + '.y').endsWith('.'));
  check('flow ids validated', S.parseFlowId('nordic-mugs.localhost/buy-mug')?.slug === 'buy-mug' && S.parseFlowId('../x/y') === null && S.parseFlowId('a/../b') === null && S.parseFlowId('A/b') === null);
  check('slug from intent + item', C.slugOf('buy', { item: 'Birch Latte Mug' }) === 'buy-mug');

  const v1 = S.saveNewVersion(mug!, 'note v1');
  const v2 = S.saveNewVersion({ ...mug!, provenance: { taskIds: ['t2'], parent: { id: mug!.id, version: 1 } } });
  check('versions increment', v1.version === 1 && v2.version === 2 && S.loadFlow(mug!.id)?.version === 2);
  check('files are Windows-safe and in the domain dir', fs.existsSync(path.join(HOME, 'flows', 'nordic-mugs.localhost', 'buy-mug.v2.json')) && fs.existsSync(path.join(HOME, 'flows', 'nordic-mugs.localhost', 'buy-mug.v1.md')));
  // tamper: an edited file is ignored
  const f2 = path.join(HOME, 'flows', 'nordic-mugs.localhost', 'buy-mug.v2.json');
  const raw = JSON.parse(fs.readFileSync(f2, 'utf8'));
  raw.body.status = 'verified';
  fs.writeFileSync(f2, JSON.stringify(raw));
  check('tampered version ignored (falls back to v1)', S.loadFlow(mug!.id)?.version === 1 && S.loadFlow(mug!.id, 2) === null);
  const v3 = S.saveNewVersion({ ...mug!, provenance: { taskIds: ['t3'] } });
  check('new version numbers skip past a tampered file', v3.version === 3);
  const dir = path.join(HOME, 'flows', 'nordic-mugs.localhost');
  fs.copyFileSync(path.join(dir, 'buy-mug.v3.json'), path.join(dir, 'buy-mug.v4.json'));
  check('a signed file copied to another version is ignored', S.loadFlow(mug!.id, 4) === null);
  fs.unlinkSync(path.join(dir, 'buy-mug.v4.json'));
  check('signing key lives outside the Autopilot home', fs.readdirSync(KEYDIR).length === 1 && !fs.readdirSync(HOME).some((n) => /key/.test(n) && !['.env.vault.key', 'wallet.key', 'test-orders.key'].includes(n))); // P2 K1: the vault's own key file (file keystore in tests) is not the flow key
  check('markVerified', S.markVerified(mug!.id, 1) && S.loadFlow(mug!.id, 1)?.status === 'verified' && S.loadMeta(mug!.id).verified.includes(1));
  check('pickVersion prefers the verified one', S.pickVersion(mug!.id)?.version === 1);
  S.recordRun(mug!.id, 1, false, Date.now());
  check('verified one failing last -> newer candidate offered', S.pickVersion(mug!.id)?.version === 3);
  S.recordRun(mug!.id, 1, true, Date.now() + 1000);
  check('verified one passing again -> verified offered', S.pickVersion(mug!.id)?.version === 1);
  const metaFile = path.join(HOME, 'flows', 'nordic-mugs.localhost', 'buy-mug.meta.json');
  const m = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  m.body.verified.push(3);
  fs.writeFileSync(metaFile, JSON.stringify(m));
  check('tampered meta ignored', S.loadMeta(mug!.id).verified.length === 0);
  const list = S.listFlows('nordic-mugs.localhost');
  check('listFlows', list.length === 1 && list[0].id === mug!.id && list[0].params.join() === 'item', list);
}

// ---------- repair diff, export ----------
{
  const steps = C.finishSteps([{ kind: 'click', target: { frames: [{ origin: 'http://a' }], role: 'link', name: 'Go to checkout NOW' }, post: {} }]);
  const added = C.finishSteps([{ kind: 'click', target: { frames: [{ origin: 'http://a' }], role: 'link', name: 'Go to checkout' }, post: {} }]);
  check('repair diff', C.repairDiff(steps, added) === '- s1 Click link “Go to checkout NOW”\n+ s1 Click link “Go to checkout”', C.repairDiff(steps, added));
  const r = compile([...mugActions(),
    act('type', { element: 'Email', target: 'e98', text: 'test.person@example.com' }, { locatorCode: "await page.getByRole('textbox', { name: 'Email' }).fill('x');", urlBefore: BASE + '#/checkout' }),
    act('type', { element: 'Card number', target: 'f1e5', text: '{{card:default/number}}' }, { locatorCode: "await page.locator('iframe[title=\"P\"]').contentFrame().getByRole('textbox', { name: 'Card number' }).fill('4242');", urlBefore: BASE + '#/checkout', frames: [{ origin: 'http://pay.localhost:8099', title: 'P' }] }),
    act('click', { element: 'Place order', target: 'e150' }, { locatorCode: role('button', 'Place order'), urlBefore: BASE + '#/checkout', urlAfter: BASE + '#/done' }),
  ]);
  check('export input compiles', r.ok, r);
  if (r.ok) {
    const spec = flowToSpec({ ...r.draft, version: 1 });
    check('spec uses env vars, not values', spec.code.includes("env('PROFILE_EMAIL_FOR_SIGN_UPS')") && spec.code.includes("env('FLOW_ITEM')") && !spec.code.includes('test.person@example.com'), spec.code);
    check('spec omits card and pay steps', !/card|Place order/i.test(spec.code.split('\n').filter((l) => !l.startsWith('//')).join('\n')) && spec.omitted === 2, spec);
    check('spec has URL checks', spec.code.includes('toHaveURL'));
  }
}

// ---------- the real gate denies a synthetic final-pay replay step ----------
{
  const bus: Bus = { emit() {}, subscribe: () => () => {}, backlog: () => [] };
  const mk = (extra: Partial<Task>) => {
    const task = { id: `tg${Math.random()}`, goal: 'x', source: 'user', kind: 'delegated', state: 'running', createdAt: Date.now(), domains: [], ...extra } as Task;
    return { task, scopes: () => [], signal: new AbortController().signal, approve: async () => ({ decision: 'denied' as const }), addDomain() {} } as unknown as TaskControl;
  };
  let ctl = mk({ dryRun: true });
  const gate = createGate(() => ({ home: HOME, ctl, careful: false, bus }));
  const guard = createBrowserGuard({ gate, redactor, getCtl: () => ctl, getDomain: () => 'nordic-mugs.localhost' });
  const opts = { signal: new AbortController().signal, toolUseID: 'replay_x', mcpServer: { name: 'playwright', source: 'replay' } } as never;
  const payInput = { element: 'Place order (final pay step): Place order', target: 'replay:s5' };
  const d1 = await guard.pre('mcp__playwright__browser_click', payInput, opts);
  check('dry run: gate denies the synthetic final-pay step', d1?.behavior === 'deny' && /dryRun/.test((d1 as { message: string }).message), d1);
  ctl = mk({ kind: 'scenario' });
  const d2 = await guard.pre('mcp__playwright__browser_click', payInput, opts);
  check('scenario without dryRun flag: denied too', d2?.behavior === 'deny');
  ctl = mk({});
  const d3 = await guard.pre('mcp__playwright__browser_click', payInput, opts);
  check('no approved purchase: denied', d3?.behavior === 'deny' && /request_purchase/.test((d3 as { message: string }).message));
  const ok = await guard.pre('mcp__playwright__browser_click', { element: 'Add Fjord Blue Mug to cart (replay step 2/4)', target: 'replay:s2' }, opts);
  check('an ordinary replay click passes the gate', ok?.behavior === 'allow');
  const card = await guard.pre('mcp__playwright__browser_type', { element: 'Card number (replay step 6/7)', target: 'replay:s6', text: '{{card:default/number}}' }, opts);
  check('card placeholder without an approved purchase: denied', card?.behavior === 'deny');
  resetPurchases();
}

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
fs.rmSync(HOME, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
