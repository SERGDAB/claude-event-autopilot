// Plain script: npx tsx server/setup.test.ts  (one-time setup form, POST /api/wallet/setup, autopay '*' scope)
// Published test card numbers only; temp AUTOPILOT_HOME with the file keystore.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-setup-'));
process.env.AUTOPILOT_HOME = home;
process.env.AUTOPILOT_BROWSER = 'playwright';
process.env.AUTOPILOT_WALLET_KEYSTORE = 'file';
const { default: express } = await import('express');
const W = await import('./wallet.js');
const P = await import('./purchase.js');
const S = await import('./setup.js');
const { createRedactor } = await import('./redact.js');
const { createTaskManager } = await import('./tasks.js');
import type { Bus, Operator, Task, TaskControl, ApprovalRequest } from './types.js';
import type { UIEvent } from '../contracts/events.js';

let fails = 0;
const check = (name: string, ok: boolean, extra?: unknown) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && extra !== undefined ? ' ' + JSON.stringify(extra) : ''}`);
  if (!ok) fails++;
};
const VISA = '4242424242424242';
const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const demoProfile = fs.readFileSync(path.join(REPO, 'demo', 'profile.md'), 'utf8');
const profileFile = path.join(home, 'profile.md');

// ---------- profile: template values count as empty ----------
check('no profile -> name, mobile needed', JSON.stringify(S.profileNeeds(undefined)) === '["name","mobile"]');
check('demo template (marker) -> name, mobile needed', JSON.stringify(S.profileNeeds(demoProfile)) === '["name","mobile"]');
const noMark = demoProfile.replace(S.TEMPLATE_MARK, 'x');
check('"Test Person" and "(leave empty …)" phone count as empty even without the marker', JSON.stringify(S.profileNeeds(noMark)) === '["name","mobile"]');
check('empty workspace-style profile -> name, mobile needed', JSON.stringify(S.profileNeeds(S.DEFAULT_PROFILE)) === '["name","mobile"]');
const filled = S.writeProfile(S.DEFAULT_PROFILE, { name: 'Kari Nordmann', mobile: '+4791234567', receiptEmail: 'kari@post.no' });
check('filled profile -> nothing needed', S.profileNeeds(filled).length === 0, S.profileNeeds(filled));
check('profile writer keeps the address line and other lines', filled.includes('- Shipping address: Thorvald Meyers gate 14, 0555 Oslo, Norway')
  && filled.includes('- Name: Kari Nordmann') && filled.includes('- Mobile: +4791234567') && /Email for receipts[^\n]*: kari@post\.no/.test(filled)
  && filled.split('\n').length === S.DEFAULT_PROFILE.split('\n').length);
const fromTemplate = S.writeProfile(demoProfile, { name: 'Kari Nordmann', mobile: '91234567' });
check('writing into the demo template drops the marker and the fake address', !fromTemplate.includes(S.TEMPLATE_MARK) && !fromTemplate.includes('Example Street')
  && fromTemplate.includes('Thorvald Meyers gate 14') && S.profileNeeds(fromTemplate).length === 0);
const custom = '# Me\n\n- Name: Old\n- Phone: 123\n- Shipping address: Thorvald Meyers gate 14, 0555 Oslo, Norway\n- Other: keep\n';
const custom2 = S.writeProfile(custom, { name: 'New Name', mobile: '+4790000000' });
check('existing profile: Name/Phone replaced in place, the rest kept', custom2 === '# Me\n\n- Name: New Name\n- Mobile: +4790000000\n- Shipping address: Thorvald Meyers gate 14, 0555 Oslo, Norway\n- Other: keep\n', custom2);
check('postal code from the profile', S.profilePostalCode(S.DEFAULT_PROFILE) === '0555' && S.profilePostalCode(custom) === '0555');

fs.writeFileSync(profileFile, demoProfile);
check('setupNeeds: template profile and no card -> name, mobile, card', JSON.stringify(await S.setupNeeds()) === '["name","mobile","card"]');
const payload = await S.setupAskPayload();
check('setup ask payload: default limits 2000/5000 NOK', payload.limits.perPurchaseMax === 2000 && payload.limits.dailyMax === 5000 && payload.limits.currency === 'NOK');
check('task prompt payment line says setup needed', /setup needed: name,mobile,card/.test(await W.paymentPromptLine()), await W.paymentPromptLine());

// ---------- the setup ask: kind "setup" carries the payload and is cockpit-only ----------
const events: UIEvent[] = [];
const bus: Bus = { emit: (e) => { events.push(e); }, subscribe: () => () => {}, backlog: () => [] };
let release!: () => void;
const askDone = new Promise<string>((resolveOuter) => {
  const operator: Operator = {
    async runTask(ctl: TaskControl) {
      const a = await ctl.ask({ question: 'Fill in the one-time setup', kind: 'setup' });
      resolveOuter(a);
      await new Promise<void>((r) => { release = r; });
      ctl.finish('ok');
    },
    interrupt: async () => {}, close: async () => {}, sendUserText() {}, setCareful() {},
  } as unknown as Operator;
  const tm0 = createTaskManager({ bus, operator, setupAsk: S.setupAskPayload });
  (globalThis as Record<string, unknown>).__tm = tm0;
});
const tm = (globalThis as Record<string, unknown>).__tm as ReturnType<typeof createTaskManager>;
const task = tm.create({ goal: 'Buy a mug on nordic-mugs.localhost', source: 'claude_code', kind: 'delegated' });
for (let i = 0; i < 50 && !events.some((e) => e.t === 'ask'); i++) await new Promise((r) => setTimeout(r, 10));
const askEv = events.find((e) => e.t === 'ask') as Extract<UIEvent, { t: 'ask' }> | undefined;
check('ask event of kind setup carries needs + limits', askEv?.kind === 'setup' && askEv.setup?.needs.includes('card') === true && askEv.setup?.limits.dailyMax === 5000);
check('setup ask cannot be answered over the CLI/API (cockpit only)', tm.answer(task.id, 'Setup saved: name, mobile, card Visa •••• 4242') === 'cockpit_only' && tm.isPendingSetup(askEv!.id));

// ---------- POST /api/wallet/setup over real HTTP ----------
const TOKEN = 'a'.repeat(64);
const logs: string[] = [];
const redactor = createRedactor();
const app = express();
app.use(express.json({ limit: '1mb' }));
app.post('/api/wallet/setup', S.setupHandler({
  tokenOk: (t) => t === TOKEN, allowedOrigins: () => new Set(['http://127.0.0.1:7777', 'http://localhost:5173']), redactor,
  isPendingSetup: (id) => tm.isPendingSetup(id), resolveAsk: (id, text) => tm.resolveAsk(id, text),
}));
app.use(S.requestErrorHandler((...a: unknown[]) => { logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); }));
const server = http.createServer(app);
await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
const port = (server.address() as { port: number }).port;
const origLog = console.log, origErr = console.error;
const consoleSeen: string[] = [];

function post(body: string, headers: Record<string, string>): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/api/wallet/setup', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers } }, (res) => {
      let s = '';
      res.on('data', (d) => { s += d; });
      res.on('end', () => { let json = {}; try { json = JSON.parse(s); } catch { /* */ } resolve({ status: res.statusCode ?? 0, json }); });
    });
    req.on('error', reject);
    req.end(body);
  });
}
const good = (over: Record<string, unknown> = {}) => JSON.stringify({
  askId: askEv!.id, name: 'Kari Nordmann', mobile: '+47 912 34 567', receiptEmail: 'kari@post.no',
  card: { number: '4242 4242 4242 4242', exp: '12/34', cvc: '123', nameOnCard: 'Kari Nordmann' },
  limits: { perPurchaseMax: 2000, dailyMax: 5000, currency: 'NOK' }, ...over,
});
const auth = { Authorization: `Bearer ${TOKEN}` };
const cockpit = { Origin: 'http://localhost:5173' };

console.log = (...a: unknown[]) => { consoleSeen.push(a.map(String).join(' ')); origLog(...a); };
console.error = (...a: unknown[]) => { consoleSeen.push(a.map(String).join(' ')); origErr(...a); };
const r0 = await post(good(), { ...auth });
check('no Origin header (CLI, curl, scripts) -> 403', r0.status === 403);
const r1 = await post(good(), { ...auth, Origin: 'https://evil.example' });
check('foreign Origin -> 403', r1.status === 403);
const r1b = await post(good(), { ...auth, Origin: 'null' });
check('Origin "null" -> 403', r1b.status === 403);
const r2 = await post(good(), { ...cockpit });
const r2b = await post(good(), { ...cockpit, Authorization: 'Bearer wrong' });
check('cockpit Origin without the token -> 401', r2.status === 401 && r2b.status === 401);
const r3 = await post(`{"card":{"number":"${VISA}"`, { ...auth, ...cockpit });
check('malformed JSON -> 400, and the log has no card digits', r3.status === 400 && logs.length === 1 && !logs.join('\n').includes('4242'), logs);
const r4 = await post(good({ card: { number: '4242424242424241', exp: '12/34', cvc: '123', nameOnCard: 'K' } }), { ...auth, ...cockpit });
check('bad Luhn -> 400 with a message without the number', r4.status === 400 && /Luhn/.test(String(r4.json.error)) && !JSON.stringify(r4.json).includes('4242'));
const r5 = await post(good({ card: { number: VISA, exp: '01/20', cvc: '123', nameOnCard: 'K' } }), { ...auth, ...cockpit });
check('expired card -> 400', r5.status === 400 && /expired/.test(String(r5.json.error)));
const r6 = await post(good({ mobile: '12ab' }), { ...auth, ...cockpit });
check('mobile must be digits -> 400', r6.status === 400 && /Mobile/.test(String(r6.json.error)));
const r7 = await post(good({ askId: 'ask_nope' }), { ...auth, ...cockpit });
check('askId that is not a pending setup ask -> 409, nothing saved', r7.status === 409 && (await W.cardList()).length === 0 && W.loadPolicy().mode === 'handoff');
check('refused requests saved nothing', (await W.cardList()).length === 0 && fs.readFileSync(profileFile, 'utf8') === demoProfile);

const ok = await post(good(), { ...auth, ...cockpit });
const answer = await askDone;
console.log = origLog; console.error = origErr;
const pol = W.loadPolicy();
const cards = await W.cardList();
check('valid setup from the cockpit -> 200', ok.status === 200 && ok.json.ok === true, ok);
check('card saved (with cvc) as "default"', cards.length === 1 && cards[0].label === 'default' && cards[0].display === 'Visa •••• 4242' && cards[0].hasCvc);
check('policy: autopay, allow-list *, limits', pol.mode === 'autopay' && JSON.stringify(pol.allowSites) === '["*"]' && pol.perPurchaseMax === 2000 && pol.dailyMax === 5000 && pol.currency === 'NOK');
const prof = fs.readFileSync(profileFile, 'utf8');
check('profile: name/mobile/receipt email written, template gone, default address', prof.includes('- Name: Kari Nordmann') && prof.includes('- Mobile: +4791234567') && prof.includes('kari@post.no') && !prof.includes(S.TEMPLATE_MARK) && prof.includes('Thorvald Meyers gate 14, 0555 Oslo, Norway'));
check('the pending setup ask resolved with a summary without card digits', /^Setup saved: name, mobile, receipt email, card Visa •••• 4242, autopay up to 2000\/5000 NOK/.test(answer) && !/4242 4242|424242|\b123\b/.test(answer), answer);
check('nothing logged contains the card number, cvc or the body', !consoleSeen.concat(logs).some((l) => /4242\s?4242|"cvc"|Kari/.test(l)), consoleSeen.concat(logs));
check('setup events on the bus carry no card data', !JSON.stringify(events).includes('4242 4242') && !JSON.stringify(events).includes(VISA));
check('redactor masks the new card', !redactor.redact(`x ${VISA} y`).includes(VISA));
check('after setup nothing is needed', (await S.setupNeeds()).length === 0 && !/setup needed/.test(await W.paymentPromptLine()));
const again = await post(good(), { ...auth, ...cockpit });
check('the same form cannot be submitted twice (ask no longer pending)', again.status === 409);
release();
server.close();

// ---------- autopay: '*' = the task's own shop; first order ever; strictNewSites ----------
check('taskShops: task.site + domains named in the goal, not e-mails or files',
  JSON.stringify(P.taskShops({ site: 'Elkjop.no', goal: 'Buy https://www.komplett.no/product/1 and email me@gmail.com; see notes.md' })) === '["elkjop.no","komplett.no"]',
  P.taskShops({ site: 'Elkjop.no', goal: 'Buy https://www.komplett.no/product/1 and email me@gmail.com; see notes.md' }));
check('taskShops: a non-ASCII host is one host ("elkjøp.no" never yields "p.no")', !P.taskShops({ goal: 'kjøp på elkjøp.no' }).includes('p.no') && JSON.stringify(P.taskShops({ goal: 'kjøp på https://www.elkjop.no/x' })) === '["elkjop.no"]', P.taskShops({ goal: 'kjøp på elkjøp.no' }));
check('profile writer keeps "$&" in a value literal', S.writeProfile(S.DEFAULT_PROFILE, { name: 'A $& $1 B', mobile: '91234567' }).includes('- Name: A $& $1 B'));
check('taskShops: non-domain site (provision service name) skipped', P.taskShops({ site: 'stripe', goal: 'Provision stripe' }).length === 0);
const star = { mode: 'autopay' as const, allowSites: ['*'], perPurchaseMax: 2000, dailyMax: 5000, currency: 'NOK' };
const buyAt = (merchant: string) => ({ merchant, total: 100, currency: 'NOK', payment: 'card' as const });
const shops = P.taskShops({ goal: 'Buy a booster pack on elkjop.no' });
check("'*' auto-approves the task's own shop (and its subdomains)", P.autopayDecision(star, buyAt('elkjop.no'), 0, false, true, { taskShops: shops }).auto
  && P.autopayDecision(star, buyAt('checkout.elkjop.no'), 0, false, true, { taskShops: shops }).auto);
const other = P.autopayDecision(star, buyAt('komplett.no'), 0, false, true, { taskShops: shops });
check("'*' does not cover another merchant -> purchase card", !other.auto && /not the shop this task/.test(other.reason), other);
check("'*' with a goal naming no shop covers nothing", !P.autopayDecision(star, buyAt('elkjop.no'), 0, false, true, { taskShops: [] }).auto);
check("'*' does not match a parent of the task shop (shop.github.io task, github.io merchant)", !P.autopayDecision(star, buyAt('github.io'), 0, false, true, { taskShops: ['shop.github.io'] }).auto);
const firstEver = P.autopayDecision(star, buyAt('elkjop.no'), 0, true, true, { taskShops: shops, firstEver: true });
check('first purchase ever -> never auto-approved', !firstEver.auto && /first purchase/.test(firstEver.reason));
check('first purchase on a site is auto when strictNewSites is off (default)', P.autopayDecision(star, buyAt('elkjop.no'), 0, true, true, { taskShops: shops }).auto);
check('strictNewSites on -> first purchase on a site shows the card', !P.autopayDecision({ ...star, strictNewSites: true }, buyAt('elkjop.no'), 0, true, true, { taskShops: shops }).auto
  && P.autopayDecision({ ...star, strictNewSites: true }, buyAt('elkjop.no'), 0, false, true, { taskShops: shops }).auto);
W.savePolicy({ strictNewSites: true });
const sOn = W.loadPolicy().strictNewSites === true;
W.savePolicy({ strictNewSites: false });
check('strictNewSites persists in config.json and defaults off', sOn && W.loadPolicy().strictNewSites === undefined);
check("normalizeSite keeps '*'", W.normalizeSite(' * ') === '*');

// end to end through request_purchase: first order ever -> purchase card; then the task's shop is auto; other shop -> card
const approvals: ApprovalRequest[] = [];
function ctlFor(over: Partial<Task>): TaskControl {
  const t: Task = { id: 't9', goal: 'buy', source: 'user', kind: 'delegated', state: 'running', createdAt: 0, domains: [], ...over };
  return { task: t, setState() {}, ask: async () => '', finish() {}, fail() {}, addDomain() {}, approve: async (r) => { approvals.push(r); return { decision: 'approved' }; }, scopes: () => [], signal: new AbortController().signal };
}
let ctl = ctlFor({ goal: 'Buy a mug on nordic-mugs.localhost' });
const deps = { bus, getCtl: () => ctl, latestFrame: () => undefined, getDomain: () => undefined };
const buy = (merchant: string) => {
  P.resetPurchases();
  P.observePageUrl(`http://${merchant}:8088/#/checkout`);
  return P.requestPurchase({ merchant, items: [{ name: 'Mug', qty: 1, price: 189 }], total: 238, currency: 'NOK', payment: 'card' }, deps);
};
fs.rmSync(path.join(home, 'spend.jsonl'), { force: true });
await buy('nordic-mugs.localhost');
check('request_purchase: first order ever -> purchase card', approvals.length === 1 && approvals[0].purchase?.mode === 'autopay');
P.recordIfOrdered('t9', { ordered: true });
const e0 = events.length;
await buy('nordic-mugs.localhost');
check("request_purchase: second order on the task's shop -> auto-approved", approvals.length === 1 && events.slice(e0).some((e) => e.t === 'approval' && e.purchase?.autoApproved === true));
ctl = ctlFor({ goal: 'Buy a mug on nordic-mugs.localhost' });
await buy('other-shop.localhost');
check("request_purchase: a merchant the task was not started for -> purchase card", approvals.length === 2 && /not the shop this task/.test(approvals[1].details));

// needsCard
await W.cardRemove('default');
P.resetPurchases();
await buy('nordic-mugs.localhost');
const last = approvals[approvals.length - 1];
check('no card stored -> purchase card with needsCard', last.purchase?.needsCard === true && last.purchase?.mode === 'handoff');

fs.rmSync(home, { recursive: true, force: true });
console.log(fails ? `${fails} failed` : 'all passed');
process.exit(fails ? 1 : 0);
