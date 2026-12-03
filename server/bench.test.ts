// P2 F3: bug-bash benchmark — the app's bug toggles, no leakage in what it serves, the matcher, the suite generator and
// --plan. No model, no browser. Plain script: npx tsx server/bench.test.ts
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { REPO_ROOT } from './config.js';
import { loadBugs, scoreFindings, bugHits, stability, parseBugList } from './bench/score.js';
import { makeSuite, specSections, specText, startApp, killTree, setBugs, leakHits, baselinePrompt, USAGE_LIMIT } from './bench/arms.js';
import { benchPlan, summarize, benchMarkdown } from './bench/bugbash.js';
import { SuiteSchema } from './suites/schema.js';

let failed = 0;
const check = (name: string, ok: unknown, info?: unknown) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` ${JSON.stringify(info)?.slice(0, 400)}`}`);
  if (!ok) failed++;
};
const get = (port: number, p: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; text: string; headers: http.IncomingHttpHeaders }> => new Promise((resolve, reject) => {
  const data = body === undefined ? undefined : JSON.stringify(body);
  const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { host: `bugbash.localhost:${port}`, ...(data ? { 'content-type': 'application/json' } : {}), ...headers } }, (res) => {
    let s = ''; res.setEncoding('utf8'); res.on('data', (c) => { s += c; }); res.on('end', () => resolve({ status: res.statusCode ?? 0, text: s, headers: res.headers }));
  });
  req.on('error', reject);
  if (data) req.write(data);
  req.end();
});

const bugs = loadBugs();
const ids = bugs.map((b) => b.id);
check('at least 15 seeded bugs, unique ids', bugs.length >= 15 && new Set(ids).size === ids.length, ids);
check('every bug has match groups that compile', bugs.every((b) => b.match.length && b.match.every((g) => g.length && g.every((r) => { try { new RegExp(r, 'i'); return true; } catch { return false; } }))));

// every bug id is used in the app source or server (no dead ground truth)
const src = ['index.html', 'app.js', 'serve.mjs'].map((f) => fs.readFileSync(path.join(REPO_ROOT, 'demo', 'bugbash', f), 'utf8')).join('\n');
const unused = ids.filter((id) => !src.includes(`@bug:${id}*/`) && !src.includes(`'${id}'`));
check('every bug is wired into the app', unused.length === 0, unused);

// ---------- the app: clean vs all bugs, nothing leaks ----------
const log = () => {};
const app = await startApp({ bugs: [], log });
try {
  const cleanJs = (await get(app.port, '/app.js')).text;
  const cleanHtml = (await get(app.port, '/')).text;
  await setBugs(app, ids);
  const bugJs = (await get(app.port, '/app.js')).text;
  const bugHtml = (await get(app.port, '/')).text;
  const served = [cleanJs, cleanHtml, bugJs, bugHtml].join('\n');
  check('served page has no bug markers or ids', !/@bug|@else|@end/.test(served) && !ids.some((id) => served.includes(id)), ids.filter((id) => served.includes(id)));
  check('bugs change the served code', cleanJs !== bugJs && cleanHtml !== bugHtml);
  for (const p of ['/bugs.json', '/SPEC.md', '/serve.mjs', '/README.md', '/../bugs.json', '/__bench/state'])
    check(`not served: ${p}`, (await get(app.port, p)).status === 404);
  const tok = { 'x-bench-token': app.token };
  check('control endpoint needs the token', (await get(app.port, '/__bench/state')).status === 404 && (await get(app.port, '/__bench/state', 'GET', undefined, tok)).status === 200);
  // server-side bugs
  const list = JSON.parse((await get(app.port, '/api/products')).text).products;
  const one = JSON.parse((await get(app.port, '/api/products/trail-mug')).text).product;
  check('stale-stock: catalog differs from product page', list.find((p: any) => p.id === 'trail-mug').stock !== one.stock, { list: list[0], one });
  const su = await get(app.port, '/api/signup', 'POST', { email: 'a@mail.localhost', password: '12345678', name: 'A' });
  check('password-length: 8 characters refused', su.status === 400, su.text);
  const su2 = await get(app.port, '/api/signup', 'POST', { email: 'b@mail.localhost', password: '123456789', name: 'B' });
  const sid = String(su2.headers['set-cookie']).split(';')[0];
  check('login session works server-side (all bugs on)', /Path=\//.test(String(su2.headers['set-cookie'])) && JSON.parse((await get(app.port, '/api/me', 'GET', undefined, { cookie: sid })).text).user?.email === 'b@mail.localhost');
  check('session-reload: the page skips asking who is logged in on load', !bugJs.includes('loadUser().then(route)') && cleanJs.includes('loadUser().then(route)'));
  const order = { items: [{ id: 'wool-beanie', qty: 1 }], shipping: 'standard', customer: { name: 'T', email: 't@mail.localhost', address: 'X 1', postal: '5003', city: 'Bergen' } };
  await get(app.port, '/api/orders', 'POST', order);
  check('no-confirmation-email: nothing on /dev/mail', /No emails yet/.test((await get(app.port, '/dev/mail')).text));
  // clean build
  await setBugs(app, []);
  const list2 = JSON.parse((await get(app.port, '/api/products')).text).products;
  const one2 = JSON.parse((await get(app.port, '/api/products/trail-mug')).text).product;
  check('clean: catalog stock = product page stock', list2.find((p: any) => p.id === 'trail-mug').stock === one2.stock);
  check('clean: 8-character password accepted', (await get(app.port, '/api/signup', 'POST', { email: 'c@mail.localhost', password: '12345678' })).status === 200);
  const k = { ...order, key: 'k1' };
  await get(app.port, '/api/orders', 'POST', k); await get(app.port, '/api/orders', 'POST', k);
  const st = JSON.parse((await get(app.port, '/__bench/state', 'GET', undefined, tok)).text);
  check('clean: same key = one order; confirmation email sent', st.orders === 1 && st.mails === 1, st);
  const cleanJs2 = (await get(app.port, '/app.js')).text;
  check('clean: correct math in served code', cleanJs2.includes('l.price * l.qty') && cleanJs2.includes('>= 1000') && cleanJs2.includes('total * 0.2'));
} finally { killTree(app.child); }

// ---------- matcher ----------
const f = (title: string, text = '') => ({ source: 'baseline' as const, title, text });
const s1 = scoreFindings([
  f('Cart subtotal ignores quantity', 'expected: 2 x 249 = 498; actual: subtotal 249'),
  f('Subtotal wrong when quantity is 2'),
  f('VAT line shows 25% of the total', 'expected total x 0.2'),
  f('The logo is slightly blurry'),
], bugs, ids);
check('matcher: credit, duplicate, unconfirmed', s1.found.includes('qty-subtotal') && s1.found.includes('vat-line') && s1.duplicates === 1 && s1.unconfirmed === 1 && s1.precision === 0.75, s1);
check('matcher: a control run (no bugs on) credits nothing', scoreFindings([f('Cart subtotal ignores quantity')], bugs, []).truePositives === 0);
check('matcher: one vague finding credits at most one bug', scoreFindings([f('checkout total is wrong', 'shipping and discount and VAT and subtotal')], bugs, ids).truePositives <= 1);
check('matcher: double submit', bugHits(bugs.find((b) => b.id === 'double-submit')!, 'Double-clicking Place order created two orders') > 0);
// seen in the first published run (matcher v1 credited it to stale-stock: more groups, more hits)
check('matcher v2: double submit wording with stock/quantity words', scoreFindings([f('Place order is not disabled while placing, so a double click creates two orders', 'page: Checkout steps: Fill in a valid checkout with a quantity of 1 and double-click. expected: The button is disabled and one order is made. actual: Two orders; stock went down twice.')], bugs, ids).found[0] === 'double-submit');
check('matcher v2: an untranslated newsletter bar is not the checkout i18n bug', scoreFindings([f('Newsletter bar is not fully translated', 'Switch to Norsk and look at the bar labels.')], bugs, ids).found[0] !== 'i18n-missing');
check('matcher: overlap', scoreFindings([f('Go to checkout button is covered by the newsletter bar')], bugs, ids).found[0] === 'cart-overlap');
check('matcher: leading zero postal', scoreFindings([f('Place order stays disabled with postal code 0150')], bugs, ids).found[0] === 'postal-leading-zero');
check('stability', JSON.stringify(stability([['a', 'b'], ['b', 'c']])) === JSON.stringify({ every: ['b'], any: ['a', 'b', 'c'] }));
check('parseBugList: fenced json and object', parseBugList('here:\n```json\n{"bugs":[{"title":"X","expected":"a","actual":"b"}]}\n```').length === 1 && parseBugList('[{"title":"Y"}]')[0].title === 'Y');
check('usage-limit answers are recognised (not a 0-bug run)', USAGE_LIMIT.test("You've hit your 5-hour limit · resets 11:40pm") && !USAGE_LIMIT.test('Free shipping limit is wrong'));
check('leak markers', leakHits('{"url":"file:///C:/x/demo/bugbash/bugs.json"}').length >= 2 && leakHits('{"url":"http://bugbash.localhost:1/#/cart"}').length === 0);

// ---------- suite generator, prompt, plan ----------
const spec = specText();
const sec = specSections(spec);
check('spec has 8 sections', sec.sections.length === 8, sec.sections.map((s) => s.id));
const suite = makeSuite('http://bugbash.localhost:8095/', spec, 4);
const parsed = SuiteSchema.safeParse(suite);
check('generated suite is a valid site suite', parsed.success, parsed.success ? '' : parsed.error.issues);
check('suite: only the accounts flow creates the account', suite.flows.filter((fl: any) => fl.createsAccount).map((fl) => fl.id).join() === 'accounts-and-sessions');
check('suite goals hold the spec text and no bug ids', suite.flows.every((fl) => fl.goal.length <= 4000) && !suite.flows.some((fl) => ids.some((id) => fl.goal.includes(id))));
const prompt = baselinePrompt('http://bugbash.localhost:1/', spec, 30);
check('baseline prompt: spec verbatim, no bug ids', prompt.includes(spec.trim()) && !ids.some((id) => prompt.includes(`\`${id}\``)));
const plan = benchPlan({ arms: ['autopilot', 'baseline'], runs: 1, maxCostUsd: 8, model: 'sonnet', minutes: 30, budget: 'full' }); // P2 H3: full = the learn pass counts
check('plan: counts and budget', plan.seededBugs === bugs.length && plan.armRuns === 3 && plan.reachableInDryRun === bugs.filter((b) => b.dryRun).length, plan);

// ---------- summary ----------
const run = (arm: 'autopilot' | 'baseline', phase: 'learn' | 'test', found: string[], cost: number) => ({
  arm, run: phase === 'test' ? 1 : 0, phase, bugs: phase === 'test' ? ids : [], findings: [], ms: 60000, modelCalls: 10, costUsd: cost, leak: [], notes: [],
  score: { findings: found.map((b) => ({ ...f(b), bug: b })), found, truePositives: found.length, duplicates: 0, unconfirmed: 0, precision: 1 },
});
const sum = summarize(['autopilot', 'baseline'], [run('autopilot', 'learn', [], 2), run('autopilot', 'test', ['vat-line', 'double-submit'], 1), run('baseline', 'test', ['vat-line'], 3)], bugs);
check('summary: cost per bug and reachable', sum[0].costPerBug === 0.5 && sum[0].foundReachableMean === 1 && sum[1].costPerBug === 3 && sum[0].setup?.costUsd === 2, sum);
const md = benchMarkdown({ startedAt: new Date().toISOString(), finishedAt: '', app: 'x', model: 'm', minutes: 30, maxCostUsd: 8, spentUsd: 6, bugs: ids, runs: [], summary: sum, notes: [] }, bugs);
check('markdown has the table and a per-bug section', md.includes('| autopilot | 1 | 2/') && md.includes('## Per bug'));

console.log(failed ? `\n${failed} check(s) failed` : '\nall bench checks passed');
process.exit(failed ? 1 : 0);
