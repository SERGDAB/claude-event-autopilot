// P2 K1: fixes from the wave I/J/L review (B1 + S1, S5, S6). Plain script: npx tsx server/k1.test.ts.
// Every check failed before the fix. Temp home only (never the user's ~/.autopilot); no model calls.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-k1-'));
process.env.AUTOPILOT_HOME = home;
process.env.AUTOPILOT_WALLET_KEYSTORE = 'file';
process.env.AUTOPILOT_BROWSER = 'playwright'; // card typing is Playwright-only
process.env.AUTOPILOT_TEST = '1'; // the runner sets it too: the fast scrypt cost (production cost checked below)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let fails = 0;
const check = (name: string, ok: boolean, extra?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && extra !== undefined ? ` -- ${JSON.stringify(extra).slice(0, 600)}` : ''}`); if (!ok) fails++; };

// ================================================================ S6: final-order guard in the repro
const R = await import('./oracles-repro.js');
let browser: import('playwright-core').Browser | null = null;
try { browser = await R.launchHeadless(); } catch (e) { console.log(`SKIP  live redirect probe: ${(e as Error).message.split('\n')[0]}`); }
await (R as { loadFinalPayCheck?: () => Promise<void> }).loadFinalPayCheck?.();
type Act = Parameters<typeof R.runAct>[1];
function fakePage(o: { url?: () => string; activeNames?: string[]; el?: unknown; locThrows?: boolean; onAct?: () => void }) {
  const done: string[] = [];
  const loc = {
    evaluate: async (fn: unknown) => {
      if (o.locThrows) throw new Error('element is not attached');
      if (typeof fn === 'function') return (fn as (e: unknown) => unknown)(o.el);
      return o.activeNames ?? [];
    },
    click: async () => { done.push('click'); o.onAct?.(); },
    dblclick: async () => { done.push('dblclick'); o.onAct?.(); },
    fill: async (v: string) => { done.push(`fill:${v}`); o.onAct?.(); },
    press: async (k: string) => { done.push(`press:${k}`); o.onAct?.(); },
  };
  const page = {
    url: () => o.url?.() ?? 'about:blank',
    keyboard: { press: async (k: string) => { done.push(`key:${k}`); o.onAct?.(); } },
    evaluate: async (s: unknown) => (typeof s === 'string' && s.includes('activeElement') ? (o.activeNames ?? []) : undefined),
    waitForLoadState: async () => {},
    getByRole: () => loc, getByLabel: () => loc, getByText: () => loc,
    goto: async (u: string) => { done.push(`goto:${u}`); },
  };
  return { page: page as never, done };
}
const el = (attrs: Record<string, string>) => ({ innerText: '', value: '', getAttribute: (n: string) => attrs[n] ?? null, querySelector: () => null });
const btn = (value = 'x'): Act => ({ a: 'loc', loc: { frames: [], by: 'role', role: 'button', value }, do: 'click' });

for (const key of ['Shift+Enter', 'Control+Enter', 'Meta+NumpadEnter']) {
  const f = fakePage({ activeNames: ['Email', 'Place order'] });
  const r = await R.runAct(f.page, { a: 'key', key }, 'null');
  check(`S6a: ${key} in a form with a final order button is refused`, !r.ok && /final order/.test((r as { stop?: string }).stop ?? '') && !f.done.length, [r, f.done]);
}
{
  const f = fakePage({ activeNames: ['Email', 'Search'] });
  const r = await R.runAct(f.page, { a: 'key', key: 'Shift+Enter' }, 'null');
  check('S6a: Shift+Enter in a form without an order button still runs', r.ok && f.done.includes('key:Shift+Enter'), [r, f.done]);
}
{
  const f = fakePage({ locThrows: true });
  const r = await R.runAct(f.page, btn('Continue'), 'null');
  check('S6b: a button whose name cannot be read is not clicked', !r.ok && !f.done.includes('click'), [r, f.done]);
}
for (const [attr, v] of [['alt', 'Place order'], ['title', 'Complete purchase']]) {
  const f = fakePage({ el: el({ [attr]: v }) });
  const r = await R.runAct(f.page, btn(''), 'null');
  check(`S6b: an image/icon button named only by ${attr} ("${v}") is not clicked`, !r.ok && /final pay/.test((r as { stop?: string }).stop ?? '') && !f.done.includes('click'), [r, f.done]);
}
{
  const f = fakePage({ el: el({ title: 'Help' }) });
  const r = await R.runAct(f.page, btn(''), 'null');
  check('S6b: an icon button with a harmless title is still clicked', r.ok && f.done.includes('click'), [r, f.done]);
}

// ================================================================ S1: the repro stops when a redirect leaves the origin
{
  const origin = 'http://app.localhost:4100';
  let at = `${origin}/`;
  const f = fakePage({ url: () => at, el: el({}), onAct: () => { at = 'http://login.example.test:4200/login'; } });
  const r1 = await R.runAct(f.page, btn('Account'), origin);
  check('S1: a click that lands on another origin stops right after it settles', !r1.ok && /off the test origin/.test((r1 as { stop?: string }).stop ?? ''), r1);
  const r2 = await R.runAct(f.page, { a: 'loc', loc: { frames: [], by: 'label', value: 'Email' }, do: 'fill', value: 'recorded@value' }, origin);
  check('S1: no act runs while the page is off the test origin (the recorded value is not typed there)', !r2.ok && !f.done.some((d) => d.startsWith('fill:')), [r2, f.done]);
}
// live probe (the reviewer's): a real headless browser, two local servers, a 302 to the other one
if (browser) {
  const freePort = () => new Promise<number>((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });
  const [pa, pb] = [await freePort(), await freePort()];
  const bLog: string[] = [];
  const aLog: string[] = [];
  const A = http.createServer((req, res) => {
    aLog.push(`${req.method} ${(req.url ?? '').split('?')[0]}`);
    if (req.url === '/account') { res.writeHead(302, { location: `http://localhost:${pb}/login` }); res.end(); return; }
    if (req.url?.startsWith('/form')) {
      const to = new URL(req.url, 'http://x').searchParams.get('to') ?? '/';
      res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<form method="post" action="/save?to=${encodeURIComponent(to)}"><input name="note" value="secret-note"><button>Save</button></form>`); return;
    }
    if (req.url?.startsWith('/save')) {
      const to = new URL(req.url, 'http://x').searchParams.get('to') ?? '/';
      req.resume(); req.on('end', () => { res.writeHead(to.includes('/done') ? 303 : 307, { location: to }); res.end(); }); return;
    }
    if (req.url === '/done') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<h1>Saved</h1>'); return; }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end('<a href="/account">Account</a>');
  }).listen(pa, '127.0.0.1');
  const B = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => { bLog.push(`${req.method} ${req.url} ${body}`); });
    res.writeHead(200, { 'content-type': 'text/html' }); res.end('<form method="post"><label>Email <input name="email"></label><button>Sign in</button></form>');
  }).listen(pb, '127.0.0.1');
  try {
    const base = `http://127.0.0.1:${pa}`;
    const steps = [
      { seq: 1, ts: 0, tool: 'browser_navigate', ok: true, acts: [{ a: 'goto', url: `${base}/` }] },
      { seq: 2, ts: 0, tool: 'browser_click', ok: true, element: 'Account', acts: [{ a: 'loc', loc: { frames: [], by: 'role', role: 'link', value: 'Account' }, do: 'click' }] },
      { seq: 3, ts: 0, tool: 'browser_type', ok: true, element: 'Email', acts: [{ a: 'loc', loc: { frames: [], by: 'label', value: 'Email' }, do: 'fill', value: 'recorded@example.com' }] },
      { seq: 4, ts: 0, tool: 'browser_click', ok: true, element: 'Sign in', acts: [{ a: 'loc', loc: { frames: [], by: 'role', role: 'button', value: 'Sign in' }, do: 'click' }] },
    ] as import('./oracles.js').TraceStep[];
    const out = await R.replayTrace(browser, steps);
    check('S1 live: the replay stops at the redirect, before typing on the other origin', out.stoppedAt === 2 && /off the test origin/.test(out.stopReason ?? '') && out.reached < 2, out);
    check('S1 live: the other origin never got the recorded value or a POST', !bLog.some((l) => /recorded|POST/.test(l)), bLog);
    // a form POST on the origin answered with 307 to the other origin would resend the body there (review of S1)
    const post = (to: string) => [
      { seq: 1, ts: 0, tool: 'browser_navigate', ok: true, acts: [{ a: 'goto', url: `${base}/form?to=${encodeURIComponent(to)}` }] },
      { seq: 2, ts: 0, tool: 'browser_click', ok: true, element: 'Save', acts: [{ a: 'loc', loc: { frames: [], by: 'role', role: 'button', value: 'Save' }, do: 'click' }] },
    ] as import('./oracles.js').TraceStep[];
    bLog.length = 0;
    await R.replayTrace(browser, post(`http://localhost:${pb}/steal`));
    await new Promise((r) => setTimeout(r, 300));
    check('S1 live: a 307 from a POST on the origin does not carry the body to the other origin', !bLog.some((l) => /POST|secret-note/.test(l)), bLog);
    const same = await R.replayTrace(browser, post(`${base}/done`));
    check('S1 live: a same-origin redirect after a POST still works', same.reached === 2 && !same.stopReason, same);
    check('S1 live: (the same-origin target was reached)', aLog.includes('GET /done'), aLog);
  } finally {
    A.close(); B.close();
    await browser.close().catch(() => {});
  }
}

// ================================================================ S5: judge and splitter in the closed one-shot session
{
  const { oneShotOptions } = await import('./one-shot.js');
  const o = oneShotOptions({ cwd: os.tmpdir(), model: 'haiku' }) as Record<string, any>;
  check('S5: one-shot options: no tools, no MCP servers, strict, no settings, no saved session, claude.ai connectors off',
    Array.isArray(o.tools) && !o.tools.length && Array.isArray(o.allowedTools) && !o.allowedTools.length && JSON.stringify(o.mcpServers) === '{}' && o.strictMcpConfig === true &&
    Array.isArray(o.settingSources) && !o.settingSources.length && o.persistSession === false && o.maxTurns === 1 && o.env?.ENABLE_CLAUDEAI_MCP_SERVERS === 'false' && o.cwd === os.tmpdir(), o);
  const src = (f: string) => fs.readFileSync(path.join(root, f), 'utf8');
  check('S5: the judge, the splitter and the check compiler all use the shared call (no own query())',
    !/\bquery\(/.test(src('server/suites/ledger.ts')) && !/\bquery\(/.test(src('server/oracles-repro.ts')) && (src('server/suites/ledger.ts').match(/oneShot\(/g) ?? []).length >= 2);
}

// ================================================================ B1: a forged PIN file releases no card
{
  const W = await import('./wallet.js');
  W._allowBlindCardsForTests(true); // P2 M5: no browser page in this test
  const P = await import('./purchase.js');
  const PIN = await import('./approval-pin.js');
  const { createRedactor } = await import('./redact.js');
  const { scryptSync, randomBytes, createDecipheriv } = await import('node:crypto');
  const VISA = '4242424242424242';
  const REAL = 'river-stone-4821';
  const AGENT = 'agent-pin-0000';
  const card = () => W.makeCard({ number: VISA, exp: '12/34', name: 'Kari Test', zip: '0150' });
  /** What an agent with a shell does: write its own salt + hash in the format the source shows. */
  const forgePinFile = (pin: string) => {
    const salt = randomBytes(16).toString('hex');
    fs.writeFileSync(path.join(home, 'approval-pin.json'), JSON.stringify({ salt, hash: scryptSync(pin, Buffer.from(salt, 'hex'), 32).toString('hex'), set: new Date().toISOString() }));
  };
  // what an agent with a shell can read: the OS key (here the key file; DPAPI/keychain answer it the same way) + the wallet
  const outerPlain = () => {
    const w = JSON.parse(fs.readFileSync(path.join(home, 'wallet.enc'), 'utf8'));
    const key = Buffer.from(fs.readFileSync(path.join(home, 'wallet.key'), 'utf8').trim(), 'hex');
    const d = createDecipheriv('aes-256-gcm', key, Buffer.from(w.iv, 'base64'));
    d.setAuthTag(Buffer.from(w.tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(w.data, 'base64')), d.final()]).toString('utf8');
  };

  // the operator side: a task with an approved purchase on the shop page, and the wallet guard
  const redactor = createRedactor();
  const task = { id: 'k1-task', goal: 'buy', source: 'user', kind: 'delegated', state: 'running', createdAt: 0, domains: [] };
  let approveWith = '';
  const approvals: unknown[] = [];
  const ctl = {
    task, setState() {}, ask: async () => '', finish() {}, fail() {}, addDomain() {}, scopes: () => [], signal: new AbortController().signal,
    // what main.ts / hands.ts do with the PIN the user typed on the purchase card
    approve: async (req: unknown) => { approvals.push(req); const r = await W.approvePurchasePin(task.id, approveWith); return r.ok ? { decision: 'approved' } : { decision: 'denied' }; },
  };
  const guard = W.createWalletGuard({ redactor, getCtl: () => ctl as never, getDomain: () => 'shop.example' });
  const wrapped = guard.wrap((async (_t: string, input: Record<string, unknown>) => ({ behavior: 'allow', updatedInput: input })) as never);
  const typeCard = async () => (await wrapped('mcp__playwright__browser_type', { ref: 'e5', element: 'Card number', text: '{{card:default/number}}' }, { signal: new AbortController().signal } as never)) as { behavior: string; updatedInput?: { text?: string }; message?: string };
  const deps = { bus: { emit() {}, subscribe: () => () => {}, backlog: () => [] }, getCtl: () => ctl as never, latestFrame: () => undefined, getDomain: () => 'shop.example' };
  const buy = () => P.requestPurchase({ merchant: 'shop.example', items: [{ name: 'Mug', qty: 1, price: 238 }], total: 238, currency: 'NOK', payment: 'card' }, deps as never);
  W.savePolicy({ mode: 'card' });
  P.observePageUrl('https://shop.example/checkout', task.id);

  // the user: a card first (no PIN yet: the first-purchase setup form), then the PIN on the first purchase card
  await W.cardAdd(card());
  check('B1: before a PIN, a card is stored as today (v1)', W.walletVersion() === 1);
  const set = await W.setPinAndWallet(REAL);
  check('B1: setting the PIN binds the saved card to it (wallet v2)', set.ok && W.walletVersion() === 2, set);
  check('B1: with the OS key an agent can read, the wallet shows no card number (only the summary: brand, last 4, expiry; name and postal code as in the profile)', (() => { const t = outerPlain(); return !t.includes(VISA) && !t.includes('424242') && t.includes('4242'); })());
  check('B1: the card summary still needs no PIN', (await W.cardList())[0]?.display === 'Visa •••• 4242');

  // the attack: replace approval-pin.json, approve with "its" PIN
  forgePinFile(AGENT);
  PIN._resetPinLock();
  check('B1: the forged PIN file passes the file check (that is the hole)', PIN.verifyPin(AGENT).ok);
  approveWith = AGENT;
  const r1 = await buy();
  check('B1: a purchase approval with the forged PIN is refused (the PIN does not open the wallet)', !r1.ok && /NOT approved/.test(r1.text), r1);
  const a1 = await W.approvePurchasePin(task.id, AGENT);
  check('B1: approvePurchasePin says why (tamper)', !a1.ok && (a1 as { tamper?: boolean }).tamper === true && /does not open your saved cards/.test((a1 as { error: string }).error), a1);
  // even if some path opened the purchase anyway (autopay, a future bug): the guard has no card to type
  P.openPurchase(task.id, { merchant: 'shop.example', items: [], total: 238, currency: 'NOK', payment: 'card', mode: 'card', approvalId: 'appr_forged', at: Date.now() } as never);
  const t1 = await typeCard();
  check('B1: no card is typed under a purchase the real PIN did not approve', t1.behavior === 'deny' && !JSON.stringify(t1).includes(VISA), t1);
  P.resetPurchases(task.id);
  // wrong PINs against the wallet count toward the lock
  PIN._resetPinLock();
  for (let i = 0; i < 5; i++) await W.approvePurchasePin(task.id, AGENT);
  check('B1: wallet opens with the forged PIN count as wrong PINs (lock after 5)', PIN.verifyPin(AGENT).ok === false && (PIN.verifyPin(AGENT) as { reason?: string }).reason === 'locked');
  PIN._resetPinLock();

  // changing the PIN or adding a card under the forged file does not work either
  const ch = await W.setPinAndWallet('agent-new-pin-1111', AGENT);
  check('B1: the PIN cannot be changed with the forged PIN (the wallet does not open)', !ch.ok && /does not open/.test(ch.error ?? ''), ch);
  let addErr = '';
  try { await W.cardAdd(W.makeCard({ label: 'x', number: '5555555555554444', exp: '12/34', name: 'Agent', zip: '1' }), AGENT); } catch (e) { addErr = (e as Error).message; }
  check('B1: a card cannot be added under the forged PIN', /does not open/.test(addErr), addErr);
  let noPin = '';
  try { await W.cardAdd(W.makeCard({ label: 'y', number: '5555555555554444', exp: '12/34', name: 'Agent', zip: '1' })); } catch (e) { noPin = (e as Error).message; }
  check('B1: once a PIN is set, adding a card needs the PIN', /PIN is needed/.test(noPin), noPin);

  // the user's real PIN (their file back): the approval opens the card for this task only
  fs.rmSync(path.join(home, 'approval-pin.json'));
  PIN.setPin(REAL); // the user's file again (same PIN the wallet is bound to)
  PIN._resetPinLock();
  approveWith = REAL;
  const r2 = await buy();
  const t2 = await typeCard();
  check('B1: with the real PIN the purchase is approved and the card typed', r2.ok && t2.behavior === 'allow' && t2.updatedInput?.text === VISA, [r2, t2]);
  check('B1: the opened card is registered with the redactor', redactor.redact(`n ${VISA}`).includes(VISA) === false);
  P.resetPurchases(task.id);
  P.openPurchase(task.id, { merchant: 'shop.example', items: [], total: 238, currency: 'NOK', payment: 'card', mode: 'card', approvalId: 'appr_x', at: Date.now() } as never);
  const t3 = await typeCard();
  check('B1: after the task ends the card is locked again (no carry-over to a later purchase)', t3.behavior === 'deny', t3);
  let other = '';
  try { await W.cardsForPurchase({}); } catch (e) { other = (e as Error).message; }
  check('B1: another purchase never gets the opened card', /opens only with the PIN/.test(other), other);
  P.resetPurchases(task.id);

  // the reviewer's bypass: one real approval, then hide the wallet, forge the PIN file and approve a second purchase
  approveWith = REAL;
  const r3 = await buy();
  check('B1: (setup) a real approval', r3.ok, r3);
  fs.renameSync(path.join(home, 'wallet.enc'), path.join(home, 'wallet.hidden'));
  forgePinFile(AGENT);
  PIN._resetPinLock();
  const hid = await W.approvePurchasePin(task.id, AGENT);
  check('B1: with the bound wallet hidden, a forged approval is refused as tampering (not "no wallet")', !hid.ok && (hid as { tamper?: boolean }).tamper === true, hid);
  fs.renameSync(path.join(home, 'wallet.hidden'), path.join(home, 'wallet.enc'));
  const second = { merchant: 'other.example', items: [], total: 999, currency: 'NOK', payment: 'card', mode: 'card', approvalId: 'appr_2', at: Date.now() };
  P.openPurchase(task.id, second as never);
  W.claimUnlock(task.id, second); // even if a path claimed: nothing is pending for it
  let sec = '';
  try { await W.cardsForPurchase(second); } catch (e) { sec = (e as Error).message; }
  check('B1: a second purchase in the same task never gets the cards the first approval opened', /opens only with the PIN/.test(sec), sec);
  const autoP = { merchant: 'shop.example', items: [], total: 10, currency: 'NOK', payment: 'card', mode: 'autopay', autoApproved: true, approvalId: 'appr_auto', at: Date.now() };
  let au = '';
  try { await W.cardsForPurchase(autoP); } catch (e) { au = (e as Error).message; }
  check('B1: an auto-approved purchase never gets cards from a PIN-bound wallet', /opens only with the PIN/.test(au), au);
  P.resetPurchases(task.id);
  fs.rmSync(path.join(home, 'approval-pin.json'));
  PIN.setPin(REAL);
  PIN._resetPinLock();

  // autopay: a PIN-bound card is never auto-approved
  const d = P.autopayDecision({ mode: 'autopay', allowSites: ['shop.example'], perPurchaseMax: 1000, dailyMax: 2000, currency: 'NOK' },
    { merchant: 'shop.example', total: 100, currency: 'NOK', payment: 'card' }, 0, false, true, { pinBound: true });
  check('B1: autopay asks for the PIN when the saved card is bound to it', !d.auto && /PIN/.test(d.reason), d);

  // PIN change re-wraps: the old PIN no longer opens the cards, the new one does
  const ch2 = await W.setPinAndWallet('lake-cloud-7310', REAL);
  const old = await W.approvePurchasePin('t-old', REAL);
  const neu = await W.approvePurchasePin('t-new', 'lake-cloud-7310');
  const pNew = {};
  W.claimUnlock('t-new', pNew);
  check('B1: a PIN change re-locks the cards under the new PIN', ch2.ok && !old.ok && neu.ok && (await W.cardsForPurchase(pNew))[0]?.number === VISA, [ch2, old, neu]);
  W.forgetUnlocked();
  PIN._resetPinLock();

  // migration of a wallet made before K1 (v1) on the next purchase approval
  W.resetPinAndCards(); // a fresh start (as a new process would see an older home)
  PIN._resetPinLock();
  await W.cardAdd(card());
  PIN.setPin(REAL); // the old order of things: a PIN file next to a v1 wallet
  check('B1: a pre-K1 wallet is v1 next to a PIN (doctor warns)', W.walletVersion() === 1);
  const m = await W.approvePurchasePin('t-mig', REAL);
  const pMig = {};
  W.claimUnlock('t-mig', pMig);
  check('B1: the next purchase approval moves it to v2 and opens the card', m.ok && W.walletVersion() === 2 && (await W.cardsForPurchase(pMig))[0]?.number === VISA && !outerPlain().includes(VISA), m);
  W.forgetUnlocked();

  // pin reset: a forgotten PIN removes the cards and the PIN
  const rs = W.resetPinAndCards();
  check('B1: pin reset removes the wallet and the PIN file', rs.removed.includes('wallet.enc') && rs.removed.includes('approval-pin.json') && W.walletVersion() === 0 && !PIN.hasPin(), rs);

  // the PIN file now uses the wallet's scrypt cost (no cheaper guessing target)
  PIN.setPin(REAL);
  const pf = JSON.parse(fs.readFileSync(path.join(home, 'approval-pin.json'), 'utf8'));
  check('B1: the PIN file stores its scrypt cost (same as the wallet wrap)', pf.kdf?.N === PIN.kdfParams().N && PIN.kdfOk(pf.kdf) && !PIN.kdfOk({ N: 2 ** 24, r: 8, p: 1 }), pf.kdf);
  check('B1: production cost is N=2^17', (() => { const t = process.env.AUTOPILOT_TEST; delete process.env.AUTOPILOT_TEST; const n = PIN.kdfParams().N; process.env.AUTOPILOT_TEST = t; return n === 2 ** 17; })());
}

// ================================================================ B1: the vault is encrypted at rest
{
  const V = await import('./vault.js');
  const vf = path.join(home, '.env.vault');
  // a plain vault from before K1
  fs.writeFileSync(vf, '# site: shop.example\nSHOP_EXAMPLE__PASSWORD="hunter2-plain-secret"\nSHOP_EXAMPLE__USERNAME="kari@example.com"\n');
  const list = V.vaultList();
  const after = fs.readFileSync(vf, 'utf8');
  check('B1 vault: a plain vault is encrypted on first read; a cat shows nothing usable', list.length === 2 && !after.includes('hunter2') && !after.includes('kari@') && /AUTOPILOT-VAULT-V2/.test(after), after.slice(0, 200));
  check('B1 vault: the values still work (no PIN needed)', V.vaultGet('shop.example', 'password') === 'hunter2-plain-secret');
  V.vaultSet('shop.example', 'password', 'new-secret-9981');
  check('B1 vault: set writes encrypted too', !fs.readFileSync(vf, 'utf8').includes('new-secret-9981') && V.vaultGet('shop.example', 'password') === 'new-secret-9981');
  const gate = V.withVault((async (_t: string, input: Record<string, unknown>) => ({ behavior: 'allow', updatedInput: input })) as never, () => 'shop.example');
  const g = await gate('mcp__playwright__browser_type', { ref: 'e1', text: '{{vault:shop.example/password}}' }, { signal: new AbortController().signal } as never) as { updatedInput?: { text?: string } };
  check('B1 vault: placeholders are filled from the encrypted file', g.updatedInput?.text === 'new-secret-9981', g);
  check('B1 vault: doctor sees it encrypted', V.vaultEncrypted()?.encrypted === true);
  const W = await import('./wallet.js');
  check('B1 vault: its key file is a protected name for the operator', W.globReachesProtected('cat .env.vault.k*') !== null);
  const { spawnSync } = await import('node:child_process');
  const hk = spawnSync(process.execPath, [path.join(root, 'plugin', 'hooks', 'protect-secrets.mjs')], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'type C:\\Users\\x\\.autopilot\\.env.vault.key' } }), encoding: 'utf8' });
  check('B1 vault: the Claude Code hook covers the key file', /"deny"/.test(hk.stdout), hk.stdout);
  if (process.platform === 'win32') {
    const K = await import('./os-key.js');
    const opts = { service: 'autopilot-k1-test', keyFile: path.join(home, 'k1-test.key') };
    const n = K.newOsKey('dpapi', opts);
    const back = K.loadOsKey({ keystore: 'dpapi', wrappedKey: n.ref.wrappedKey }, opts);
    check('B1 vault: DPAPI key round trip (Windows; the key is not stored in clear)', back.equals(n.key) && !String(n.ref.wrappedKey).includes(n.key.toString('hex')));
  } else console.log('SKIP  DPAPI round trip (Windows only)');
  const M = await import('./migrate.js');
  check('B1: the home version stops an older Autopilot from writing over the encrypted vault', M.CURRENT_HOME_VERSION >= 3 && M.MIN_READER >= 3);
}

// ================================================================ B1: docs say what holds outside Claude Code
{
  const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8');
  const install = read('docs/INSTALL.md');
  const readme = read('README.md');
  check('B1 docs: INSTALL.md says what is and is not protected outside Claude Code', /outside Claude Code/i.test(install) && /saved card/i.test(install) && /vault/i.test(install) && /not protected|does not protect|can still/i.test(install));
  check('B1 docs: README trust section no longer calls the vault a plain file and names the limits outside Claude Code', !/a plain file in your user folder, not encrypted yet/.test(readme) && /outside Claude Code/i.test(readme));
}

try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* locked */ }
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
