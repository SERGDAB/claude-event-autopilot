// P2 S2 tests: request-tier reads (server/learn/request-tier.ts, docs/plans/S2.md).
// Plain script: npx tsx server/s2.test.ts
//   1. site / what parsing
//   2. the hard rules: GET only, no body, no auth header, same origin (scheme, host, port), no secret, no placeholder,
//      no credential-like parameter, no login / money / write path
//   3. extractors: the demo shop's own HTML (price), a JSON API (stock, chosen by the item's name), visible page text;
//      a changed or ambiguous response fails its check; an index-only list is never learned
//   4. learning: a POST, a cross-origin or a vault-carrying request is refused; a session-only request gives the UI
//      tier only; a task that used a vault value or a purchase learns nothing
//   5. the request tier on a real local server: GET only (0 non-GET requests), no cookies, a redirect is a failure,
//      a recipe edited or signed with an unsafe URL is refused before any fetch
//   6. doRead: cache, request tier, a changed API response falls back to the UI tier (remembered), the live tier
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-s2-'));
process.env.AUTOPILOT_HOME = HOME;
process.env.AUTOPILOT_FLOWS_KEY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-s2-keys-'));
process.env.AUTOPILOT_BROWSER = 'chrome'; // never launch a browser from these tests (capture and UI tier are stubbed)
process.env.AUTOPILOT_READ_NO_REGISTER = '1';

const T = await import('./learn/request-tier.js');
const { callHooks } = await import('./hooks.js');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let failed = 0;
const check = (name: string, ok: boolean, info?: unknown) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || info === undefined ? '' : ` -- ${typeof info === 'string' ? info : JSON.stringify(info)}`}`);
  if (!ok) failed++;
};
const SECRET = 'hunter2-Sup3rS3cret';
const redactor = { add() {}, redact: (s: string) => s.split(SECRET).join('[secret]'), redactValue: <V>(v: V) => v };
const redact = redactor.redact;

// ---------- 1. parsing
{
  check('siteOf: a local host gets http and keeps its port', T.siteOf('nordic-mugs.localhost:8088')?.origin === 'http://nordic-mugs.localhost:8088');
  check('siteOf: a bare public domain gets https', T.siteOf('shop.example')?.origin === 'https://shop.example');
  check('siteOf: userinfo, other schemes and junk are refused', [T.siteOf('http://a:b@x.localhost'), T.siteOf('javascript:alert(1)'), T.siteOf('file:///c:/x'), T.siteOf('a b')].every((x) => x === null));
  const w = T.parseWhat('price of Fjord Blue Mug');
  check('parseWhat: field and subject', w.field === 'price' && w.subject === 'Fjord Blue Mug', w);
  check('parseWhat: "stock of the Trail Mug?"', T.parseWhat('stock of the Trail Mug?').subject === 'Trail Mug');
  check('slugOf is stable', T.slugOf('Price of  Fjord Blue Mug') === T.slugOf('price of fjord blue mug'));
}

// ---------- 2. the hard rules
{
  const site = { origin: 'http://shop.localhost:8095' };
  const ok = (url: string, extra: Partial<{ method: string; hasBody: boolean; authHeader: boolean }> = {}) => T.checkRequestSafe({ url, method: 'GET', hasBody: false, authHeader: false, ...extra }, site, redact);
  check('a GET on the site\'s own API is fine', ok('http://shop.localhost:8095/api/products') === null, ok('http://shop.localhost:8095/api/products'));
  check('the page itself is fine', ok('http://shop.localhost:8095/') === null && ok('http://shop.localhost:8095/#/p/trail-mug') === null);
  check('POST refused', /GET only/.test(ok('http://shop.localhost:8095/api/products', { method: 'POST' }) ?? ''));
  check('PUT / DELETE / HEAD refused', ['PUT', 'DELETE', 'HEAD', 'get2'].every((m) => !!ok('http://shop.localhost:8095/api/products', { method: m })));
  check('a GET with a body refused', /body/.test(ok('http://shop.localhost:8095/api/products', { hasBody: true }) ?? ''));
  check('an auth header refused', /auth header/.test(ok('http://shop.localhost:8095/api/products', { authHeader: true }) ?? ''));
  check('cross-origin: another host', ok('http://evil.localhost:8095/api/products') === 'cross-origin');
  check('cross-origin: another port', ok('http://shop.localhost:8096/api/products') === 'cross-origin');
  check('cross-origin: https vs http', ok('https://shop.localhost:8095/api/products') === 'cross-origin');
  check('cross-origin: a subdomain', ok('http://api.shop.localhost:8095/api/products') === 'cross-origin');
  check('userinfo refused', !!ok('http://x:y@shop.localhost:8095/api/products'));
  check('a vault value in the URL refused', ok(`http://shop.localhost:8095/api/products?q=${SECRET}`) !== null);
  check('a vault value URL-encoded in the URL refused', ok(`http://shop.localhost:8095/api/p/${encodeURIComponent(SECRET + ' x')}`) !== null);
  check('a placeholder refused', /placeholder/.test(ok('http://shop.localhost:8095/api/products?q={{vault:shop.localhost/password}}') ?? ''));
  for (const p of ['/logout', '/api/login', '/account/settings', '/api/cart/add?id=1', '/checkout', '/api/orders', '/api/vote/1', '/unsubscribe', '/api/me', '/x?action=logout', '/api/products?token=abc', '/api/products?email=a%40b.no', '/api/p?x=eyJhbGciOiJIUzI1NiJ9abcdefghij'])
    check(`gated or secret-shaped URL refused: ${p}`, !!ok(`http://shop.localhost:8095${p}`));
}

// ---------- 3. extractors
const shopHtml = fs.readFileSync(path.join(root, 'demo', 'shop', 'index.html'), 'utf8');
const products = [
  { id: 'trail-mug', name: 'Trail Mug', price: 249, stock: 3 },
  { id: 'fjord-thermos', name: 'Fjord Thermos', price: 449, stock: 8 },
  { id: 'headlamp', name: 'Headlamp', price: 549, stock: 1 },
];
{
  const ex = T.learnExtractor(shopHtml, 'text/html', 'Fjord Blue Mug', '189', 'price');
  check('demo shop HTML: a text extractor for the price', ex?.kind === 'text' && /price/.test((ex as { prefix: string }).prefix), ex);
  const back = ex ? T.runExtractor(ex, shopHtml) : null;
  check('demo shop HTML: the extractor reads 189', !!back && back.ok && T.parseNum(back.value) === 189, back);
  const changed = shopHtml.replace("name: 'Fjord Blue Mug', desc: 'Stoneware, 350 ml, deep blue glaze', price: 189", "name: 'Fjord Blue Mug', desc: 'Stoneware, 350 ml, deep blue glaze', price: 199");
  const b2 = ex ? T.runExtractor(ex, changed) : null;
  check('demo shop HTML: a new price is read, not the old one', !!b2 && b2.ok && T.parseNum(b2.value) === 199, b2);
  const gone = ex ? T.runExtractor(ex, shopHtml.replace(/Fjord Blue Mug/g, 'Fjord Mug')) : null;
  check('demo shop HTML: the item renamed -> the check fails', !!gone && !gone.ok, gone);

  const body = JSON.stringify({ products });
  const j = T.learnExtractor(body, 'application/json', 'Trail Mug', '3', 'stock');
  check('JSON: path chosen by the item name, not an index', j?.kind === 'json' && JSON.stringify(j.path) === JSON.stringify(['products', { where: 'name', eq: 'Trail Mug' }, 'stock']), j);
  const r1 = j ? T.runExtractor(j, JSON.stringify({ products: [...products].reverse() })) : null;
  check('JSON: reordered list still reads 3', !!r1 && r1.ok && r1.value === '3', r1);
  const r2 = j ? T.runExtractor(j, JSON.stringify({ products: products.map(({ stock, ...p }) => ({ ...p, qty: stock })) })) : null;
  check('JSON: a renamed field fails the check', !!r2 && !r2.ok, r2);
  const r3 = j ? T.runExtractor(j, JSON.stringify({ products: [...products, { ...products[0], id: 'x' }] })) : null;
  check('JSON: the item twice fails the check (ambiguous)', !!r3 && !r3.ok, r3);
  const r4 = j ? T.runExtractor(j, '<html>Service down</html>') : null;
  check('JSON: an HTML error page fails the check', !!r4 && !r4.ok);
  check('JSON: a list without the item name is never learned (no index fallback)', T.learnExtractor(JSON.stringify({ stocks: [3, 8, 1] }), 'application/json', 'Trail Mug', '3', 'stock') === null);
  const amb = T.learnExtractor(JSON.stringify({ products: [{ name: 'Trail Mug', a: 3, b: 3 }] }), 'application/json', 'Trail Mug', '3', 'stock');
  check('JSON: two fields with the value and no field-name hint -> not learned', amb === null, amb);
  const single = T.learnExtractor(JSON.stringify({ product: { name: 'Trail Mug', price: 249, stock: 3 } }), 'application/json', 'Trail Mug', '249', 'price');
  check('JSON: a single object anchored by its name field', single?.kind === 'json' && (single as { check?: { key: string } }).check?.key === 'name', single);

  const ui = 'Nordic Mug Co.\nFjord Blue Mug\nStoneware, 350 ml, deep blue glaze\n189 kr\nAdd to cart\nBirch Latte Mug\n219 kr';
  const u = T.learnExtractor(ui, 'text/plain', 'Fjord Blue Mug', '189', 'price');
  const ur = u ? T.runExtractor(u, ui) : null;
  check('visible text: skips "350 ml", reads 189', !!ur && ur.ok && T.parseNum(ur.value) === 189, { u, ur });
  const tx = T.learnExtractor('Order 10427\nStatus: Shipped\nTotal 249 kr', 'text/plain', 'Order 10427', 'Shipped', 'status');
  const txr = tx ? T.runExtractor(tx, 'Order 10427\nStatus: Delivered\nTotal 249 kr') : null;
  check('text value: an order status is read after its label', !!txr && txr.ok && txr.value === 'Delivered', { tx, txr });
  check('parseNum', T.parseNum('1 299,00 kr') === 1299 && T.parseNum('kr 1,299.50') === 1299.5 && T.parseNum('189') === 189 && T.parseNum('3 in stock') === 3);
  check('parseNum: decimals are not thousands', T.parseNum('0.125') === 0.125 && T.parseNum('1.2345') === 1.2345 && T.parseNum('12,50') === 12.5 && T.parseNum('1.299.000') === 1299000, [T.parseNum('0.125'), T.parseNum('1.2345'), T.parseNum('12,50')]);
  const one = T.learnExtractor(JSON.stringify({ product: { name: 'Trail Mug', stock: 3 } }), 'application/json', 'Trail Mug', '3', 'stock')!;
  const other = T.runExtractor(one, JSON.stringify({ product: { name: 'Headlamp', stock: 1 } }));
  check('JSON: a single-object response about another item fails the check', !other.ok && /another item/.test((other as { why: string }).why), other);
  const near = T.learnExtractor('Fjord Blue Mug\nStoneware\n189 kr\nBirch Latte Mug\n219 kr', 'text/plain', 'Fjord Blue Mug', '189', 'price')!;
  const gone2 = T.runExtractor(near, 'Fjord Blue Mug\nStoneware, a much longer description of the glaze and the clay here\nSold out\nBirch Latte Mug\n219 kr');
  check('text: the item\'s own price gone -> the next item\'s price is NOT read', !gone2.ok || T.parseNum((gone2 as { value: string }).value) !== 219, gone2);
  check('slugOf: two long questions with the same start differ', T.slugOf('price of ' + 'x'.repeat(70) + ' red') !== T.slugOf('price of ' + 'x'.repeat(70) + ' blue'));
  check('urlProblem: a capability token in the path is refused', !!T.urlProblem('http://s.localhost/share/AbC123dEf456GhI789jKl012/data.json', { origin: 'http://s.localhost' }, redact));
  check('urlProblem: a readable product slug in the path is fine', T.urlProblem('http://s.localhost/products/fjord-blue-mug-stoneware-350-ml', { origin: 'http://s.localhost' }, redact) === null);
}

// ---------- 4. learning
const site = T.siteOf('http://shop.localhost:8095')!;
const json = JSON.stringify({ products });
const base = (over: Partial<import('./learn/request-tier.js').CapturedRequest>): import('./learn/request-tier.js').CapturedRequest => ({
  url: 'http://shop.localhost:8095/api/products', method: 'GET', hasBody: false, authHeader: false, resourceType: 'fetch', isNavigation: false, mainFrame: false, status: 200, contentType: 'application/json', body: json, ...over,
});
const input = (responses: import('./learn/request-tier.js').CapturedRequest[], over: Partial<import('./learn/request-tier.js').LearnInput> = {}): import('./learn/request-tier.js').LearnInput => ({
  site, what: 'stock of Trail Mug', slug: T.slugOf('stock of Trail Mug'), field: 'stock', subject: 'Trail Mug', value: '3', label: 'Trail Mug', taskId: 't1', responses,
  finish: { url: 'http://shop.localhost:8095/#/p/trail-mug', text: 'Fjordline Outdoor\nTrail Mug\n249 kr\n3 in stock\nAdd to cart' }, ...over,
});
const sameRefetch = { redact, refetch: async () => ({ status: 200, contentType: 'application/json', body: json }) };
{
  const good = await T.learnRecipe(input([base({})]), sameRefetch);
  check('learn: the API GET becomes the request tier', good.recipe?.request?.url === 'http://shop.localhost:8095/api/products', good);
  check('learn: the UI tier from the page the value was read on', good.recipe?.ui?.url === 'http://shop.localhost:8095/#/p/trail-mug', good.notes);
  const post = await T.learnRecipe(input([base({ method: 'POST', hasBody: true })], { finish: null }), sameRefetch);
  check('learn: a POST that carries the value is refused (nothing learned)', post.recipe === null && post.notes.some((n) => /refused \(method POST/.test(n)), post.notes);
  const xo = await T.learnRecipe(input([base({ url: 'http://cdn.localhost:8095/api/products' })], { finish: null }), sameRefetch);
  check('learn: a cross-origin response is refused', xo.recipe === null && xo.notes.some((n) => /cross-origin/.test(n)), xo.notes);
  const vault = await T.learnRecipe(input([base({ url: `http://shop.localhost:8095/api/products?k=${SECRET}` })], { finish: null }), sameRefetch);
  check('learn: a request carrying a vault value is refused', vault.recipe === null && vault.notes.some((n) => /refused/.test(n)), vault.notes);
  const auth = await T.learnRecipe(input([base({ authHeader: true })], { finish: null }), sameRefetch);
  check('learn: a request with an auth header is refused', auth.recipe === null);
  const sess = await T.learnRecipe(input([base({})]), { redact, refetch: async () => ({ status: 401, contentType: 'application/json', body: '{"error":"login"}' }) });
  check('learn: a request that needs the session -> UI tier only', !sess.recipe?.request && !!sess.recipe?.ui, sess);
  let refetches = 0;
  await T.learnRecipe(input([base({})]), { redact, refetch: async () => { refetches++; return { status: 200, contentType: 'application/json', body: json }; } });
  check('learn: an API call is refetched twice without cookies before it is trusted', refetches === 2, refetches);
  const gatedV = await T.learnRecipe(input([base({})], { gated: 'the task used a vault or card value' }), sameRefetch);
  check('learn: a task that used a vault value learns nothing', gatedV.recipe === null);
  const sub = await T.learnRecipe(input([base({ resourceType: 'document', isNavigation: true, mainFrame: false, contentType: 'text/html' })], { finish: null }), sameRefetch);
  check('learn: an iframe document is never the request tier', !sub.recipe?.request);
  const docOnly = await T.learnRecipe(input([], { what: 'price of Fjord Blue Mug', slug: T.slugOf('price of Fjord Blue Mug'), field: 'price', subject: 'Fjord Blue Mug', value: '189', label: 'Fjord Blue Mug',
    finish: { url: 'http://shop.localhost:8095/', text: 'Fjord Blue Mug\nStoneware, 350 ml, deep blue glaze\n189 kr\nAdd to cart' } }), { redact, refetch: async () => ({ status: 200, contentType: 'text/html', body: shopHtml }) });
  check('learn: the capture missed the page -> its own document (cookie-less) becomes the request tier', docOnly.recipe?.request?.url === 'http://shop.localhost:8095/' && docOnly.recipe?.request?.extract.kind === 'text' && !!docOnly.recipe?.ui, docOnly);
  const logoutUi = await T.learnRecipe(input([], { finish: { url: 'http://shop.localhost:8095/logout', text: 'Trail Mug\n3 in stock' } }), sameRefetch);
  check('learn: a logout page is never the UI tier', logoutUi.recipe === null && logoutUi.notes.some((n) => /UI tier refused/.test(n)), logoutUi.notes);

  // the task-level gate through the real hooks: a vault placeholder or a purchase marks the capture
  const task = { id: 'tg1', intent: T.READ_LOOKUP_INTENT, params: { read: { origin: site.origin, what: 'stock of Trail Mug' } }, state: 'running', goal: '', source: 'user', kind: 'delegated', createdAt: 0, domains: [] } as never;
  callHooks('onTaskStart', { task } as never);
  callHooks('onToolUse', 'tg1', 'u1', 'mcp__playwright__browser_type', { text: '{{vault:shop.localhost/password}}' });
  callHooks('onTaskEnd', { ...(task as object), state: 'done', data: { value: '3', label: 'Trail Mug' } } as never, { ms: 1, modelCalls: 3 });
  await new Promise((r) => setTimeout(r, 50));
  check('hooks: a task that typed a vault value saved no recipe', T.loadRecipe(site.host, T.slugOf('stock of Trail Mug')) === null);
  // a requeued run keeps its gate mark: the vault step before the requeue still blocks learning after it
  const task2 = { id: 'tg2', intent: T.READ_LOOKUP_INTENT, params: { read: { origin: site.origin, what: 'stock of Trail Mug' } }, state: 'running', goal: '', source: 'user', kind: 'delegated', createdAt: 0, domains: [] } as never;
  callHooks('onTaskStart', { task: task2 } as never);
  callHooks('onToolUse', 'tg2', 'u1', 'mcp__playwright__browser_type', { text: '{{profile.email}}' });
  callHooks('onTaskEnd', { ...(task2 as object), state: 'queued' } as never, { ms: 1, modelCalls: 1 });
  callHooks('onTaskStart', { task: task2 } as never);
  callHooks('onTaskEnd', { ...(task2 as object), state: 'done', data: { value: '3', label: 'Trail Mug' } } as never, { ms: 1, modelCalls: 3 });
  await new Promise((r) => setTimeout(r, 50));
  check('hooks: a requeued run that typed personal data still learns nothing', T.loadRecipe(site.host, T.slugOf('stock of Trail Mug')) === null);
}

// ---------- 5. the request tier on a real local server
const seen: { method: string; url: string; cookie?: string; body: number }[] = [];
let mode: 'ok' | 'changed' | 'redirect' = 'ok';
const server = http.createServer((req, res) => {
  let n = 0;
  req.on('data', (c: Buffer) => { n += c.length; });
  req.on('end', () => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}), body: n });
    if (mode === 'redirect') { res.writeHead(302, { location: 'http://evil.localhost/' }); res.end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(mode === 'changed' ? JSON.stringify({ items: products }) : JSON.stringify({ products }));
  });
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
const port = (server.address() as AddressInfo).port;
const origin = `http://s2shop.localhost:${port}`;
const what = 'stock of Trail Mug';
const slug = T.slugOf(what);
const recipe = (over: Partial<import('./learn/request-tier.js').ReadRecipe> = {}): import('./learn/request-tier.js').ReadRecipe => ({
  v: 1, host: 's2shop.localhost', origin, what, slug, label: 'Trail Mug', field: 'stock',
  request: { url: `${origin}/api/products`, extract: T.learnExtractor(JSON.stringify({ products }), 'application/json', 'Trail Mug', '3', 'stock')! },
  ui: { url: `${origin}/#/p/trail-mug`, extract: T.learnExtractor('Trail Mug\n249 kr\n3 in stock', 'text/plain', 'Trail Mug', '3', 'stock')! },
  learnedFrom: 't0', at: new Date().toISOString(), ...over,
});
{
  const t0 = Date.now();
  const r = await T.requestTier(recipe(), { redact });
  check('request tier: reads 3 from the local API', r.ok && r.value === '3', r);
  check('request tier: under 2 s', Date.now() - t0 < 2000, Date.now() - t0);
  check('request tier: the site saw one GET, no body, no cookie', seen.length === 1 && seen[0].method === 'GET' && seen[0].body === 0 && !seen[0].cookie, seen);
  mode = 'redirect';
  const rd = await T.requestTier(recipe(), { redact });
  check('request tier: a redirect is a failure, never followed', !rd.ok && /redirect/.test(rd.why ?? '') && seen.length === 2, { rd, seen });
  mode = 'ok';
  const before = seen.length;
  const bad = await T.requestTier(recipe({ request: { url: `http://evil.localhost:${port}/api/products`, extract: recipe().request!.extract } }), { redact });
  check('request tier: a signed recipe with a cross-origin URL is refused before any fetch', !bad.ok && /cross-origin/.test(bad.why ?? '') && seen.length === before, bad);
  const sec = await T.requestTier(recipe({ request: { url: `${origin}/api/products?q=${SECRET}`, extract: recipe().request!.extract } }), { redact });
  check('request tier: a recipe URL with a vault value is refused before any fetch', !sec.ok && /refused/.test(sec.why ?? '') && seen.length === before, sec);
  const login = await T.requestTier(recipe({ request: { url: `${origin}/api/login`, extract: recipe().request!.extract } }), { redact });
  check('request tier: a login URL is refused before any fetch', !login.ok && seen.length === before, login);
  // tampering: the recipe file edited on disk is ignored
  T.saveRecipe(recipe());
  check('recipe: saved and loaded back (signed)', T.loadRecipe('s2shop.localhost', slug)?.request?.url === `${origin}/api/products`);
  const f = path.join(HOME, 'flows', '_reads', 's2shop.localhost', `${slug}.json`);
  const raw = fs.readFileSync(f, 'utf8');
  fs.writeFileSync(f, raw.replace('/api/products', '/api/cart/add'));
  check('recipe: an edited file is ignored', T.loadRecipe('s2shop.localhost', slug) === null);
  fs.writeFileSync(f, raw);
  check('recipe: the original is valid again', !!T.loadRecipe('s2shop.localhost', slug));
  const copy = path.join(HOME, 'flows', '_reads', 'other.localhost', `${slug}.json`);
  fs.mkdirSync(path.dirname(copy), { recursive: true }); fs.copyFileSync(f, copy);
  check('recipe: a copy under another site is ignored', T.loadRecipe('other.localhost', slug) === null);
  // "0 non-GET requests ever leave the request tier": every transport call is a GET without a body
  const calls: RequestInit[] = [];
  await T.requestTier(recipe(), { redact, transport: async (_u, init) => { calls.push(init); return new Response(JSON.stringify({ products }), { status: 200, headers: { 'content-type': 'application/json' } }); } });
  check('request tier: the transport only ever gets GET, no body, no cookie / auth header', calls.length === 1 && calls.every((c) => c.method === 'GET' && c.body === undefined && !Object.keys((c.headers ?? {}) as Record<string, string>).some((h) => /cookie|authorization/i.test(h))), calls);
  const ip = await T.requestTier(recipe({ origin: `http://127.0.0.1:${port}`, host: '127.0.0.1', request: { url: `http://127.0.0.1:${port}/api/products`, extract: recipe().request!.extract } }), { redact });
  check('request tier: an IP-address site is never fetched directly (SSRF)', !ip.ok && /IP/.test(ip.why ?? '') && seen.length === before, ip);
  check('rateOk: 10 per 10 s per host', Array.from({ length: 10 }, () => T.rateOk('rl.localhost', 1000)).every(Boolean) && !T.rateOk('rl.localhost', 1001) && T.rateOk('rl.localhost', 11_500));
  const lim = await T.waitTerminal({ wait: async () => ({ id: 'w', state: 'queued', waitingLimit: { resetAt: 'x', reason: 'limit' } }) as never, cancel: async () => true }, 'w', 5);
  check('waitTerminal: a task waiting for a usage limit returns at once (no spin)', !!lim?.waitingLimit);
}

// ---------- 6. doRead: cache, request tier, fallback to UI, the live tier
type Spec = { goal: string; intent?: string; params?: Record<string, unknown> };
const made: Spec[] = [];
let uiAnswer: { ok: boolean; value?: string; why?: string } = { ok: true, value: '3' };
const views = new Map<string, unknown>();
const tm = {
  create(spec: Spec) {
    made.push(spec);
    const id = `task${made.length}`;
    if (spec.intent === T.READ_UI_INTENT) views.set(id, { id, state: 'done', data: { read: { tier: 'ui', ms: 5, ...uiAnswer } } });
    else if (spec.intent === T.READ_LOOKUP_INTENT) {
      const task = { id, intent: spec.intent, params: spec.params, state: 'running', goal: spec.goal, source: 'user', kind: 'delegated', createdAt: 0, domains: [] };
      callHooks('onTaskStart', { task } as never);
      const data = { value: '3', label: 'Trail Mug' };
      views.set(id, { id, state: 'done', data });
      setTimeout(() => callHooks('onTaskEnd', { ...task, state: 'done', data } as never, { ms: 900, modelCalls: 6, costUsd: 0.04 }), 10);
    }
    return { id } as never;
  },
  async wait(id: string) { return views.get(id) as never; },
  async cancel() { return true; },
} as unknown as import('./tasks.js').TaskManager;
{
  T.saveRecipe(recipe());
  const a1 = await T.doRead({ site: origin, what, fresh: true }, { tm, redactor: redactor as never });
  check('doRead: request tier answers, 0 model calls', a1.ok && a1.tier === 'request' && a1.value === '3' && a1.modelCalls === 0, a1);
  check('doRead: no task was needed for the request tier', made.length === 0, made);
  const a2 = await T.doRead({ site: origin, what }, { tm, redactor: redactor as never });
  check('doRead: the second read within the TTL comes from the cache', a2.ok && a2.tier === 'cache' && a2.value === '3', a2);
  const a2b = await T.doRead({ site: 's2shop.localhost', what, ttlSec: 0 }, { tm, redactor: redactor as never });
  check('doRead: the bare host finds the recipe (its origin); ttl 0 skips the cache', a2b.ok && a2b.tier === 'request' && a2b.site === origin, a2b);
  mode = 'changed';
  const a3 = await T.doRead({ site: origin, what, fresh: true }, { tm, redactor: redactor as never });
  check('doRead: a changed API response falls back to the UI tier', a3.ok && a3.tier === 'ui' && a3.tried[0]?.tier === 'request' && !a3.tried[0]?.ok && /check failed/.test(a3.tried[0]?.why ?? ''), a3);
  check('doRead: the UI tier ran as a model-free read-ui task', made.length === 1 && made[0].intent === T.READ_UI_INTENT, made);
  const m = T.loadReadMeta('s2shop.localhost', slug);
  check('doRead: the meta remembers ui and demotes request', m.last === 'ui' && (m.demoted ?? []).includes('request'), m);
  const n0 = seen.length;
  const a4 = await T.doRead({ site: origin, what, fresh: true }, { tm, redactor: redactor as never });
  check('doRead: next time the remembered UI tier goes first, the broken request is not sent again', a4.ok && a4.tier === 'ui' && a4.tried.length === 1 && seen.length === n0, a4);
  uiAnswer = { ok: false, why: 'check failed' };
  const a5 = await T.doRead({ site: origin, what, fresh: true, live: false }, { tm, redactor: redactor as never });
  check('doRead: --no-live never calls the model', !a5.ok && !made.some((s) => s.intent === T.READ_LOOKUP_INTENT), a5);
  const a6 = await T.doRead({ site: origin, what, fresh: true }, { tm, redactor: redactor as never });
  check('doRead: all learned tiers fail -> the live tier answers and reports its model calls', a6.ok && a6.tier === 'live' && a6.modelCalls === 6 && a6.value === '3' && !!a6.learned, a6);
  const live = made.find((s) => s.intent === T.READ_LOOKUP_INTENT);
  check('doRead: the live goal is read-only and asks for {value, label}', !!live && /READ ONLY/.test(live.goal) && /"value"/.test(live.goal) && /Do not log in/.test(live.goal), live?.goal);
  const leak = await T.doRead({ site: origin, what: 'secret thing', fresh: true }, { tm: { ...tm, create(spec: Spec) { made.push(spec); const id = `x${made.length}`; views.set(id, { id, state: 'done', data: { value: `${SECRET}` } }); return { id } as never; } } as never, redactor: redactor as never });
  check('doRead: the value goes back redacted', leak.value === '[secret]', leak);
  const bad = await T.doRead({ site: 'javascript:alert(1)', what }, { tm, redactor: redactor as never });
  check('doRead: a bad site is refused', !bad.ok && !!bad.error);
  // a timeout / unreachable site is transient: the request tier is not demoted
  const w2 = 'price of Trail Mug';
  T.saveRecipe({ ...recipe(), what: w2, slug: T.slugOf(w2), field: 'price', request: { url: `${origin}/api/products`, extract: T.learnExtractor(JSON.stringify({ products }), 'application/json', 'Trail Mug', '249', 'price')! } });
  uiAnswer = { ok: true, value: '249' };
  const tr = await T.doRead({ site: origin, what: w2, fresh: true }, { tm, redactor: redactor as never, transport: async () => { throw new Error('ECONNREFUSED'); } });
  const m2 = T.loadReadMeta('s2shop.localhost', T.slugOf(w2));
  check('doRead: an unreachable site does not demote the request tier', tr.ok && tr.tier === 'ui' && !(m2.demoted ?? []).includes('request'), { tr, m2 });
  const other = await T.doRead({ site: origin, what: 'price of Trail Mug please', fresh: true, live: false }, { tm, redactor: redactor as never });
  check('doRead: another question never uses this recipe', !other.ok && /nothing learned/.test(other.error ?? ''), other);
}

server.close();
try { fs.rmSync(HOME, { recursive: true, force: true }); } catch { /* busy */ }
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
