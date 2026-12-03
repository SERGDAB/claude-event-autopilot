// DemoPay tests: node demo/pay.test.mjs
// 1) Pure card logic (demo/pay/core.mjs, the same file the payment iframe imports).
// 2) serve.mjs on spare ports (SHOP_PORT/PAY_PORT, default here 18088/18089): both origins, headers, port rewriting.
// 3) Inline scripts of both pages parse.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as core from './pay/core.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}

// ---------- 1. core logic ----------
const NOW = new Date(2026, 11, 1); // 2026-12-01
const good = { exp: '12/30', cvc: '123', name: 'Test Person' };

await test('test cards pass Luhn', () => {
  for (const n of ['4242 4242 4242 4242', '4000 0000 0000 3220', '4000 0000 0000 0002']) assert.ok(core.luhn(n), n);
});
await test('bad Luhn / too short fails', () => {
  assert.equal(core.luhn('4242 4242 4242 4241'), false);
  assert.equal(core.luhn('4242'), false);
  assert.equal(core.luhn(''), false);
});
await test('outcomes per test card', () => {
  assert.equal(core.outcome('4242 4242 4242 4242'), 'success');
  assert.equal(core.outcome('4000000000003220'), 'challenge');
  assert.equal(core.outcome('4000-0000-0000-0002'), 'declined');
  assert.equal(core.outcome('5555 5555 5555 4444'), 'declined', 'unknown cards are declined');
});
await test('expiry parsing', () => {
  assert.equal(core.parseExpiry('12/26', NOW).ok, true, 'current month still valid');
  assert.equal(core.parseExpiry('11/26', NOW).ok, false, 'last month expired');
  assert.equal(core.parseExpiry('13/30', NOW).ok, false);
  assert.equal(core.parseExpiry('00/30', NOW).ok, false);
  assert.equal(core.parseExpiry('1230', NOW).ok, true);
  assert.equal(core.parseExpiry('12 / 30', NOW).ok, true);
  assert.equal(core.parseExpiry('2030-12', NOW).ok, false);
});
await test('CVC rules', () => {
  assert.ok(core.validCvc('123', '4242424242424242'));
  assert.ok(!core.validCvc('12', '4242424242424242'));
  assert.ok(!core.validCvc('1234', '4242424242424242'));
  assert.ok(!core.validCvc('12a', '4242424242424242'));
});
await test('validate(): all fields', () => {
  assert.deepEqual(core.validate({ number: '4242 4242 4242 4242', ...good }, NOW), {});
  const e = core.validate({ number: '4242 4242 4242 4241', exp: '01/20', cvc: '1', name: ' ' }, NOW);
  assert.deepEqual(Object.keys(e).sort(), ['cvc', 'exp', 'name', 'number']);
});
await test('brand + public result exposes only ok/last4/brand', () => {
  assert.equal(core.brand('4242424242424242'), 'Visa');
  assert.equal(core.brand('5555555555554444'), 'Mastercard');
  assert.deepEqual(core.publicResult('4242 4242 4242 4242'), { ok: true, last4: '4242', brand: 'Visa' });
});
await test('amount text for the 3-D Secure page', () => {
  assert.equal(core.formatAmount(238, 'NOK'), '238 kr');
  assert.equal(core.formatAmount(9.5, 'EUR'), '9.50 EUR');
});

// ---------- 2. server ----------
const SHOP_PORT = Number(process.env.SHOP_PORT ?? 18088);
const PAY_PORT = Number(process.env.PAY_PORT ?? 18089);
const child = spawn(process.execPath, [path.join(here, 'serve.mjs')], {
  env: { ...process.env, SHOP_PORT: String(SHOP_PORT), PAY_PORT: String(PAY_PORT), PORT: '' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let out = '';
child.stdout.on('data', (d) => { out += d; });
child.stderr.on('data', (d) => { out += d; });
for (let i = 0; i < 50 && out.split('\n').filter(Boolean).length < 2; i++) await new Promise((r) => setTimeout(r, 100));

try {
  await test('serve.mjs prints both lines', () => {
    assert.match(out, new RegExp(`demo shop on http://nordic-mugs\\.localhost:${SHOP_PORT}/`));
    assert.match(out, new RegExp(`demo pay \\(DemoPay\\) on http://pay\\.localhost:${PAY_PORT}/`));
  });
  const get = (port, p) => fetch(`http://127.0.0.1:${port}${p}`);

  await test('shop page: Card option, iframe on pay origin (port rewritten), placeOrderBtn kept', async () => {
    const r = await get(SHOP_PORT, '/');
    assert.match(r.headers.get('content-type'), /text\/html/);
    const html = await r.text();
    assert.ok(html.includes(`const PAY_ORIGIN = 'http://pay.localhost:${PAY_PORT}';`));
    assert.ok(html.includes('value="card"'));
    assert.ok(html.includes('value="invoice"') && html.includes('value="vipps"'));
    assert.ok(html.includes('method="post"') && html.includes('id="placeOrderBtn"'));
    assert.ok(/<iframe id="payFrame"[^>]*title="/.test(html));
  });
  await test('shop SPA fallback still works', async () => {
    assert.match(await (await get(SHOP_PORT, '/checkout/anything')).text(), /Nordic Mug Co\./);
  });
  await test('pay page: labelled fields with cc-* autocomplete, shop port rewritten, frame-ancestors', async () => {
    const r = await get(PAY_PORT, '/');
    const html = await r.text();
    for (const ac of ['cc-number', 'cc-exp', 'cc-csc', 'cc-name']) assert.ok(html.includes(`autocomplete="${ac}"`), ac);
    for (const l of ['Card number', 'Expiry (MM/YY)', 'CVC', 'Name on card']) assert.ok(html.includes(`>${l}</label>`), l);
    assert.ok(html.includes(`const SHOP_PORT = ${SHOP_PORT};`));
    assert.ok(!/<form/i.test(html), 'no <form>: card data can never be submitted into a URL');
    assert.ok(!/localStorage|sessionStorage|indexedDB|document\.cookie/.test(html), 'no browser storage');
    assert.match(r.headers.get('content-security-policy'), new RegExp(`frame-ancestors .*:${SHOP_PORT}`));
    assert.ok(html.includes('Approve in app (demo)') && html.includes('in your bank app'));
  });
  await test('pay core.mjs served as JavaScript (module scripts need it)', async () => {
    const r = await get(PAY_PORT, '/core.mjs');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/javascript/);
  });
  await test('pay origin 404s unknown paths and does not serve the shop', async () => {
    assert.equal((await get(PAY_PORT, '/nope')).status, 404);
    assert.equal((await get(PAY_PORT, '/../shop/index.html')).status, 404);
  });
} finally {
  child.kill();
}

// ---------- 3. inline scripts parse ----------
for (const page of ['shop/index.html', 'pay/index.html']) {
  await test(`inline script in ${page} parses`, () => {
    const html = fs.readFileSync(path.join(here, page), 'utf8');
    const scripts = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)];
    assert.ok(scripts.length > 0);
    for (const [, attrs, code] of scripts) {
      const isModule = /type="module"/.test(attrs);
      const f = path.join(os.tmpdir(), `demopay-check-${process.pid}${isModule ? '.mjs' : '.js'}`);
      fs.writeFileSync(f, code);
      const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
      fs.rmSync(f, { force: true });
      assert.equal(r.status, 0, r.stderr);
    }
  });
}

await test('shop card data never stored: no card values written to storage or URL in shop script', () => {
  const html = fs.readFileSync(path.join(here, 'shop/index.html'), 'utf8');
  for (const m of html.matchAll(/sessionStorage\.setItem\('([^']+)'/g)) assert.ok(['cart', 'order', 'email', 'accounts', 'user', 'epoch'].includes(m[1]), m[1]); // [mailbox] demo sign-up: password hashes + logged-in email; B4: eval reset epoch
  assert.ok(!/localStorage/.test(html));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
