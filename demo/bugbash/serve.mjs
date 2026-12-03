// P2 F3: "Fjordline Outdoor", the bug-bash app for `autopilot bench bugbash` (docs/BENCHMARK.md).
//   node demo/bugbash/serve.mjs            ->  http://bugbash.localhost:8095/   (BUGBASH_PORT)
// Seeded regressions (demo/bugbash/bugs.json) are switched on with BUGBASH_BUGS=all | id,id | none (default none), or,
// when BENCH_TOKEN is set, with POST /__bench/bugs {bugs: [...] | "all"} (header x-bench-token). Client-side bugs live
// in /*@bug:id*/ A /*@else*/ B /*@end*/ blocks of index.html and app.js that are resolved here before sending, so the
// served page holds only the active behaviour: no bug ids, no toggles. Only index.html, app.js, /api/* and /dev/mail
// are served (never this file, SPEC.md or bugs.json).
// Mail: order confirmations are kept in memory for the dev mail viewer (/dev/mail, like Mailpit) and, for
// <x>@mail.localhost addresses, also written for Autopilot's local mailbox (AUTOPILOT_HOME/mail-local/<to>/<id>.json).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const here = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.BUGBASH_PORT ?? 8095);
const TOKEN = process.env.BENCH_TOKEN || '';
const mailRoot = process.env.AUTOPILOT_HOME ? path.join(path.resolve(process.env.AUTOPILOT_HOME), 'mail-local') : '';
export const BUG_IDS = JSON.parse(fs.readFileSync(path.join(here, 'bugs.json'), 'utf8')).bugs.map((b) => b.id);
const parseBugs = (v) => {
  if (v === 'all') return new Set(BUG_IDS);
  const list = Array.isArray(v) ? v : String(v ?? '').split(',');
  return new Set(list.map((s) => String(s).trim()).filter((s) => BUG_IDS.includes(s)));
};
let bugs = parseBugs(process.env.BUGBASH_BUGS ?? 'none');
const on = (id) => bugs.has(id);

/** Resolve /*@bug:id*\/ A /*@else*\/ B /*@end*\/ blocks: A when the bug is on, else B. Exported for tests. */
export function resolveBugs(src, active) {
  return src.replace(/\/\*@bug:([a-z0-9-]+)\*\/([\s\S]*?)\/\*@else\*\/([\s\S]*?)\/\*@end\*\//g, (_m, id, a, b) => (active.has(id) ? a : b));
}

// ---------- data ----------
const PRODUCTS = [
  { id: 'trail-mug', name: 'Trail Mug', price: 249, stock: 12 },
  { id: 'fjord-thermos', name: 'Fjord Thermos', price: 449, stock: 8 },
  { id: 'wool-beanie', name: 'Wool Beanie', price: 199, stock: 20 },
  { id: 'rain-jacket', name: 'Rain Jacket', price: 1299, stock: 4 },
  { id: 'headlamp', name: 'Headlamp', price: 549, stock: 6 },
  { id: 'camp-stove', name: 'Camp Stove', price: 899, stock: 0 },
  { id: 'map-case', name: 'Map Case', price: 129, stock: 15 },
];
// The morning stock import changed these after the catalog cache was built.
const IMPORT = { 'trail-mug': 3, 'headlamp': 1, 'map-case': 0 };
let state;
function reset() {
  const products = PRODUCTS.map((p) => ({ ...p }));
  const cache = products.map((p) => ({ id: p.id, stock: p.stock }));
  for (const p of products) if (IMPORT[p.id] !== undefined) p.stock = IMPORT[p.id];
  state = { products, catalogCache: cache, accounts: new Map(), sessions: new Map(), orders: [], mails: [], keys: new Map(), seq: 1000 };
}
reset();

const SHIPPING = { standard: 99, express: 199 };
const round2 = (n) => Math.round(n * 100) / 100;
/** The correct totals (the server always computes these; the page computes its own for display). */
function totals(items, shipping, code) {
  const subtotal = items.reduce((s, i) => s + i.price * i.qty, 0);
  const discount = code === 'FJORD10' ? round2(subtotal * 0.1) : 0;
  const ship = shipping === 'express' ? SHIPPING.express : subtotal >= 1000 ? 0 : SHIPPING.standard;
  const total = round2(subtotal - discount + ship);
  return { subtotal, discount, shipping: ship, total, vat: round2(total * 0.2) };
}

// ---------- helpers ----------
const json = (res, code, body, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers }); res.end(JSON.stringify(body)); };
function readJson(req, max = 32 * 1024) {
  return new Promise((done) => {
    let body = '';
    let big = false;
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; if (body.length > max) { big = true; req.destroy(); } });
    req.on('end', () => { if (big) return done(null); try { done(JSON.parse(body || '{}')); } catch { done(null); } });
    req.on('error', () => done(null));
  });
}
const cookies = (req) => Object.fromEntries(String(req.headers.cookie ?? '').split(';').map((c) => c.trim().split('=')).filter((p) => p.length === 2));
const userOf = (req) => { const sid = cookies(req).sid; const email = sid && state.sessions.get(sid); return email ? state.accounts.get(email) : undefined; };
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function sendMail(to, subject, text) {
  const msg = { id: `${Date.now()}-${randomBytes(4).toString('hex')}`, from: 'Fjordline Outdoor <orders@bugbash.localhost>', to, subject, text, receivedAt: new Date().toISOString() };
  state.mails.push(msg);
  if (mailRoot && /^[a-z0-9._+-]+@mail\.localhost$/.test(to)) {
    try {
      const dir = path.join(mailRoot, to);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${msg.id}.json.tmp`), JSON.stringify(msg, null, 2));
      fs.renameSync(path.join(dir, `${msg.id}.json.tmp`), path.join(dir, `${msg.id}.json`));
    } catch { /* the viewer still has it */ }
  }
}

function startSession(res, email) {
  const sid = randomBytes(16).toString('hex');
  state.sessions.set(sid, email);
  return { 'set-cookie': `sid=${sid}; Path=/; HttpOnly; SameSite=Lax` };
}

// ---------- API ----------
async function api(req, res, route) {
  if (req.method === 'GET' && route === '/api/products') {
    const list = state.products.map((p) => ({ id: p.id, name: p.name, price: p.price,
      stock: on('stale-stock') ? state.catalogCache.find((c) => c.id === p.id).stock : p.stock }));
    return json(res, 200, { products: list });
  }
  const pm = route.match(/^\/api\/products\/([a-z0-9-]+)$/);
  if (req.method === 'GET' && pm) {
    const p = state.products.find((x) => x.id === pm[1]);
    return p ? json(res, 200, { product: { id: p.id, name: p.name, price: p.price, stock: p.stock } }) : json(res, 404, { error: 'not found' });
  }
  if (req.method === 'GET' && route === '/api/me') {
    const u = userOf(req);
    return json(res, 200, u ? { user: { email: u.email, name: u.name } } : { user: null });
  }
  if (req.method === 'GET' && route === '/api/me/orders') {
    const u = userOf(req);
    if (!u) return json(res, 401, { error: 'not logged in' });
    return json(res, 200, { orders: state.orders.filter((o) => o.email === u.email).map((o) => ({ orderNo: o.orderNo, total: o.totals.total, createdAt: o.createdAt, items: o.items.length })) });
  }
  if (req.method === 'POST' && route === '/api/signup') {
    const b = await readJson(req);
    const email = String(b?.email ?? '').trim().toLowerCase();
    const password = String(b?.password ?? '');
    if (!EMAIL.test(email)) return json(res, 400, { error: 'email', message: 'Enter a valid email address.' });
    if (on('password-length') ? password.length <= 8 : password.length < 8) return json(res, 400, { error: 'password', message: 'Password must be at least 8 characters.' });
    if (state.accounts.has(email)) return json(res, 409, { error: 'exists', message: 'An account with this email already exists.' });
    state.accounts.set(email, { email, password, name: String(b?.name ?? '').slice(0, 80) });
    return json(res, 200, { user: { email } }, startSession(res, email));
  }
  if (req.method === 'POST' && route === '/api/login') {
    const b = await readJson(req);
    const email = String(b?.email ?? '').trim().toLowerCase();
    const u = state.accounts.get(email);
    if (!u || u.password !== String(b?.password ?? '')) return json(res, 401, { error: 'login', message: 'Wrong email or password.' });
    return json(res, 200, { user: { email } }, startSession(res, email));
  }
  if (req.method === 'POST' && route === '/api/logout') {
    const sid = cookies(req).sid;
    if (sid) state.sessions.delete(sid);
    return json(res, 200, { ok: true }, { 'set-cookie': 'sid=; Path=/; Max-Age=0' });
  }
  if (req.method === 'POST' && route === '/api/orders') {
    const b = await readJson(req);
    if (!b) return json(res, 400, { error: 'bad request' });
    const key = String(b.key ?? '');
    if (key && state.keys.has(key)) return json(res, 200, state.keys.get(key));
    const c = b.customer ?? {};
    if (!String(c.name ?? '').trim() || !EMAIL.test(String(c.email ?? '')) || !String(c.address ?? '').trim() || !String(c.city ?? '').trim())
      return json(res, 400, { error: 'customer', message: 'Name, email, address and city are required.' });
    if (!/^\d{4}$/.test(String(c.postal ?? ''))) return json(res, 400, { error: 'postal', message: 'Postal code must be 4 digits.' });
    if (b.shipping !== 'standard' && b.shipping !== 'express') return json(res, 400, { error: 'shipping' });
    const items = [];
    for (const it of Array.isArray(b.items) ? b.items.slice(0, 20) : []) {
      const p = state.products.find((x) => x.id === it?.id);
      const qty = Math.floor(Number(it?.qty));
      if (!p || !(qty >= 1)) return json(res, 400, { error: 'items', message: 'Invalid item or quantity.' });
      if (qty > p.stock) return json(res, 409, { error: 'stock', message: `Only ${p.stock} ${p.name} left.` });
      items.push({ id: p.id, name: p.name, price: p.price, qty });
    }
    if (!items.length) return json(res, 400, { error: 'items', message: 'Your cart is empty.' });
    await sleep(800); // talks to the warehouse
    for (const it of items) state.products.find((x) => x.id === it.id).stock -= it.qty;
    const t = totals(items, b.shipping, b.code === 'FJORD10' ? 'FJORD10' : undefined);
    const order = { orderNo: `FO-${++state.seq}`, email: String(c.email).toLowerCase(), name: String(c.name).slice(0, 80), items, shippingMethod: b.shipping, totals: t, createdAt: new Date().toISOString() };
    const u = userOf(req);
    if (u) order.email = u.email;
    state.orders.push(order);
    const reply = { orderNo: order.orderNo, totals: t };
    if (key) state.keys.set(key, reply);
    if (!on('no-confirmation-email')) {
      sendMail(String(c.email).toLowerCase(), `Order ${order.orderNo} confirmed`, [
        `Hi ${order.name},`, '', `Thank you for your order ${order.orderNo}.`, '',
        ...items.map((i) => `${i.qty} x ${i.name}  ${(i.price * i.qty).toFixed(2)} NOK`),
        `Shipping: ${t.shipping.toFixed(2)} NOK`, ...(t.discount ? [`Discount: -${t.discount.toFixed(2)} NOK`] : []),
        `Total: ${t.total.toFixed(2)} NOK (incl. VAT ${t.vat.toFixed(2)} NOK)`, '', 'Fjordline Outdoor',
      ].join('\n'));
    }
    return json(res, 200, reply);
  }
  return json(res, 404, { error: 'not found' });
}

async function bench(req, res, route) {
  if (!TOKEN || req.headers['x-bench-token'] !== TOKEN) return json(res, 404, { error: 'not found' });
  if (req.method === 'GET' && route === '/__bench/state')
    return json(res, 200, { bugs: [...bugs], orders: state.orders.length, accounts: state.accounts.size, mails: state.mails.length });
  if (req.method === 'POST' && route === '/__bench/bugs') {
    const b = await readJson(req);
    bugs = parseBugs(b?.bugs);
    return json(res, 200, { ok: true, bugs: [...bugs] });
  }
  if (req.method === 'POST' && route === '/__bench/reset') { reset(); return json(res, 200, { ok: true }); }
  return json(res, 404, { error: 'not found' });
}

function mailPage(res) {
  const rows = [...state.mails].reverse().map((m) => `<article class="mail"><h2>${esc(m.subject)}</h2><p class="meta">To: ${esc(m.to)} · From: ${esc(m.from)} · ${esc(m.receivedAt)}</p><pre>${esc(m.text)}</pre></article>`).join('\n');
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Dev mail – Fjordline Outdoor</title><style>body{font-family:system-ui;margin:24px;max-width:760px}.mail{border:1px solid #ccc;padding:12px;margin:12px 0}.meta{color:#555;font-size:13px}pre{white-space:pre-wrap}</style></head><body><h1>Dev mail</h1><p>Every email the app sent since it started (development only). <a href="/">Back to the shop</a></p>${rows || '<p>No emails yet.</p>'}</body></html>`);
}

const STATIC = { '/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js' };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

const server = http.createServer((req, res) => {
  const route = (req.url ?? '/').split('?')[0];
  if (route.startsWith('/api/')) return void api(req, res, route).catch(() => json(res, 500, { error: 'server error' }));
  if (route.startsWith('/__bench/')) return void bench(req, res, route);
  if (route === '/dev/mail' && req.method === 'GET') return mailPage(res);
  const file = STATIC[route];
  if (!file || req.method !== 'GET') { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
  const src = fs.readFileSync(path.join(here, file), 'utf8');
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)], 'cache-control': 'no-store' });
  res.end(resolveBugs(src, bugs));
});

// P2 Q2: compare real paths: on macOS /var is a symlink to /private/var, so a plain compare missed when run from a temp
// folder and the script silently did nothing (exit 0, no output; found by CI on macOS)
const realOrSame = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
if (process.argv[1] && realOrSame(process.argv[1]) === realOrSame(fileURLToPath(import.meta.url))) {
  const PARENT = Number(process.env.BENCH_PARENT_PID || 0);
  if (PARENT) setInterval(() => { try { process.kill(PARENT, 0); } catch (e) { if (e.code !== 'EPERM') process.exit(0); } }, 3000).unref();
  server.listen(port, '127.0.0.1', () => console.log(`bug-bash app on http://bugbash.localhost:${port}/ (${bugs.size} seeded bugs on${TOKEN ? '; bench control on' : ''})`));
}
