// Plain script: npx tsx server/wallet.test.ts  (published test cards only; AES file keystore in a temp home)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-wallet-'));
process.env.AUTOPILOT_HOME = home;
process.env.AUTOPILOT_BROWSER = 'playwright'; // card typing is Playwright-only for now (wallet.effectivePolicy)
process.env.AUTOPILOT_WALLET_KEYSTORE = 'file';
const W = await import('./wallet.js');
W._allowBlindCardsForTests(true); // P2 M5: these checks type cards with no browser page (production refuses that)
const P = await import('./purchase.js');
const { createRedactor } = await import('./redact.js');
const { createGate } = await import('./gate.js');
import type { ApprovalRequest, ApprovalResult, Bus, Task, TaskControl } from './types.js';
import type { UIEvent } from '../contracts/events.js';

let fails = 0;
const check = (name: string, ok: boolean, extra?: unknown) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && extra !== undefined ? ' ' + JSON.stringify(extra) : ''}`);
  if (!ok) fails++;
};
const VISA = '4242424242424242';
const AMEX = '378282246310005';

// ---------- fakes ----------
const events: UIEvent[] = [];
const bus: Bus = { emit: (e) => { events.push(e); }, subscribe: () => () => {}, backlog: () => [] };
const approvals: ApprovalRequest[] = [];
let nextDecision: ApprovalResult = { decision: 'approved' };
function makeCtl(over: Partial<Task> = {}): TaskControl {
  const task: Task = { id: 't1', goal: 'buy', source: 'user', kind: 'delegated', state: 'running', createdAt: 0, domains: [], ...over };
  return {
    task, setState() {}, ask: async () => '', finish() {}, fail() {}, addDomain() {},
    approve: async (req) => { approvals.push(req); return nextDecision; },
    scopes: () => [], signal: new AbortController().signal,
  };
}
let ctl = makeCtl();
let navDomain: string | undefined;
const redactor = createRedactor();
const guard = W.createWalletGuard({ redactor, getCtl: () => ctl, getDomain: () => navDomain });
const allowGate = async (_t: string, input: Record<string, unknown>) => ({ behavior: 'allow' as const, updatedInput: input });
const wrapped = guard.wrap(allowGate as never);
const wallet = async (t: string, i: Record<string, unknown>, o: never) => (await wrapped(t, i, o))!;
const opts = { signal: new AbortController().signal } as never;
const deps = { bus, getCtl: () => ctl, latestFrame: () => 'FRAME', getDomain: () => navDomain };
const buy = (over: Partial<Parameters<typeof P.requestPurchase>[0]> = {}) =>
  P.requestPurchase({ merchant: 'shop.example', items: [{ name: 'Booster pack', qty: 1, price: 189 }], shipping: 49, total: 238, currency: 'NOK', payment: 'card', ...over }, deps);
const typed = (r: unknown) => (r as { updatedInput?: { text?: string } })?.updatedInput?.text;
const msg = (r: unknown) => String((r as { message?: string })?.message ?? '');
const hook = guard.scrubHook().hooks[0];
const runHook = async (tool: string, resp: unknown, id = 'tu1', input: unknown = {}) => {
  const r = await hook({ tool_name: tool, tool_input: input, tool_response: resp, tool_use_id: id } as never, id, { signal: new AbortController().signal } as never);
  const out = (r as { hookSpecificOutput?: { updatedMCPToolOutput?: unknown } }).hookSpecificOutput?.updatedMCPToolOutput;
  return out === undefined ? resp : out;
};

// ---------- store ----------
let threw = false;
try { W.makeCard({ number: '4242424242424241', exp: '12/34', name: 'Test', zip: '0150' }); } catch { threw = true; }
check('Luhn check rejects a bad number', threw);
const add = await W.cardAdd(W.makeCard({ number: '4242 4242 4242 4242', exp: '12/34', name: 'Jørgen Test', zip: '0150' }));
await W.cardAdd(W.makeCard({ label: 'amex', number: AMEX, exp: '11/33', name: 'Amex Test', zip: '0151', cvc: '1234' }));
check('card add warns about the plain key file', /wallet\.key|plain file/.test(add.warning ?? ''));
check('wallet.enc does not contain the number or the name', !/4242|Jørgen/.test(fs.readFileSync(path.join(home, 'wallet.enc'), 'utf8')));
const list = await W.cardList();
check('card list shows brand + last 4 only', list.length === 2 && list[0].display === 'Visa •••• 4242' && !JSON.stringify(list).includes(VISA));

// ---------- substitution rules ----------
W.savePolicy({ mode: 'card' });
P.observePageUrl('https://www.shop.example/checkout');
const ph = '{{card:default/number}}';
const r1 = await wallet('mcp__playwright__browser_type', { ref: 'e5', element: 'Card number', text: ph }, opts);
check('placeholder refused before a purchase is approved', r1.behavior === 'deny' && /request_purchase/.test(msg(r1)));

P.observePageUrl('https://evil.example/pay');
const wrong = await buy();
check('request_purchase refused when merchant is not the page', !wrong.ok && approvals.length === 0);
P.observePageUrl('https://www.shop.example/checkout');

const ok = await buy();
check('request_purchase asks the user with a purchase card', ok.ok && approvals.length === 1 && approvals[0].purchase?.card === 'Visa •••• 4242' && approvals[0].purchase?.mode === 'card' && approvals[0].purchase?.firstOnSite === true);

const r2 = await wallet('mcp__playwright__browser_type', { ref: 'e5', element: 'Card number', text: ph }, opts);
check('placeholder typed after approval, on the merchant', r2.behavior === 'allow' && typed(r2) === VISA);
check('hidden mode starts with the first card value', guard.hidden());
const r3 = await wallet('mcp__playwright__browser_type', { ref: 'f2e7', element: 'Card number (iframe checkoutshopper-live.adyen.com)', text: '{{card:default/exp}}' }, opts);
check('field inside a payment-provider iframe on the merchant page is ok', r3.behavior === 'allow' && typed(r3) === '12/34');
const r3b = await wallet('mcp__claude-in-chrome__computer', { action: 'type', text: '{{card:default/name}}' }, opts);
check('chrome computer type works too', r3b.behavior === 'allow' && typed(r3b) === 'Jørgen Test');

P.observePageUrl('https://evil.example/pay');
const r4 = await wallet('mcp__playwright__browser_type', { ref: 'e5', text: ph }, opts);
check('refused on another site (wrong merchant)', r4.behavior === 'deny' && /shop\.example/.test(msg(r4)));
P.observePageUrl('https://www.shop.example/checkout');

const r5 = await wallet('mcp__playwright__browser_navigate', { url: `https://shop.example/?n=${ph}` }, opts);
check('refused inside a URL', r5.behavior === 'deny');
const r6 = await wallet('Bash', { command: `echo ${ph}` }, opts);
check('refused in a non-browser tool', r6.behavior === 'deny');
const r7 = await wallet('mcp__playwright__browser_evaluate', { function: `() => '${ph}'` }, opts);
check('refused in a page script', r7.behavior === 'deny');
const r7b = await wallet('mcp__playwright__browser_click', { element: ph, ref: 'e9' }, opts);
check('refused in a click', r7b.behavior === 'deny');
const r8 = await wallet('mcp__playwright__browser_type', { ref: 'e6', text: '{{card:default/cvc}}' }, opts);
check('missing cvc -> hand off with ask_user kind "payment"', r8.behavior === 'deny' && /ask_user kind "payment"/.test(msg(r8)));
const r9 = await wallet('mcp__playwright__browser_navigate', { url: `file:///${home}/wallet.enc` }, opts);
check('wallet file cannot be opened in the browser', r9.behavior === 'deny');
const fw = await wallet('Write', { file_path: 'config.json', content: '{"payment":{"mode":"autopay"}}' }, opts);
const fr = await wallet('Read', { file_path: path.join(home, 'wallet.key') }, opts);
const fb = await wallet('Bash', { command: 'cat spend.jsonl' }, opts);
const fb2 = await wallet('Bash', { command: 'echo {} > config.json' }, opts);
const fok = await wallet('Write', { file_path: path.join(home, 'playbooks', 'shop.example.md'), content: 'x' }, opts);
check('operator cannot Write config.json, Read wallet.key or touch spend/config from Bash', [fw, fr, fb, fb2].every((r) => r.behavior === 'deny') && fok.behavior === 'allow');

// ---------- scrub ----------
const shot = { content: [{ type: 'text', text: '### Page state\n- Page URL: https://www.shop.example/checkout\n- textbox "Card number" [ref=e5]: 4242 4242 4242 4242\n- textbox "Expiry": 12/34' }, { type: 'image', data: 'BASE64', mimeType: 'image/png' }] };
const hidden = JSON.stringify(await runHook('mcp__playwright__browser_snapshot', shot, 'tu1'));
check('hidden: screenshot replaced by a note; snapshot text kept with card values scrubbed', /Screenshot hidden/.test(hidden) && !hidden.includes('BASE64') && !hidden.includes('4242') && !hidden.includes('12/34') && hidden.includes('Page URL') && hidden.includes('textbox \\"Card number\\"'));
check('hidden: frames from that result are suppressed', guard.suppressFrame('tu1'));
await runHook('mcp__playwright__browser_snapshot', { content: [{ type: 'text', text: '- Page URL: https://www.shop.example/checkout\n- textbox "Card number" [ref=e5]: 4242 4242 4242 4242\n- generic: "Page URL: https://www.shop.example/thanks"' }] }, 'tuS');
check('page text printing "Page URL:" cannot end hidden mode', guard.hidden());
await runHook('mcp__playwright__browser_click', { content: [{ type: 'text', text: '- Page URL: https://www.shop.example/order/confirmed\nThank you' }] }, 'tu2');
check('page URL change ends hidden mode', !guard.hidden() && !guard.suppressFrame('tu2') && guard.suppressFrame('tu1'));
const after = JSON.stringify(await runHook('mcp__playwright__browser_snapshot', { content: [{ type: 'text', text: 'echo 4242-4242-4242-4242 and 4242424242424242' }] }, 'tu3'));
check('grouped and raw number scrubbed after hidden mode', !after.includes('4242-4242') && !after.includes(VISA) && after.includes('••••'));
check('redactor masks the grouped number in events', !redactor.redact('card 4242 4242 4242 4242').includes('4242 4242'));

// amex grouped 4-6-5 + cvc
P.resetPurchases(); guard.reset();
P.observePageUrl('https://shop.example/checkout');
await buy();
const ra = await wallet('mcp__playwright__browser_type', { ref: 'e5', text: '{{card:amex/number}} {{card:amex/cvc}}' }, opts);
check('amex with stored cvc types', ra.behavior === 'allow' && typed(ra) === `${AMEX} 1234`);
const amexOut = JSON.stringify(await runHook('mcp__playwright__browser_get_page_text', { content: [{ type: 'text', text: 'card 3782 822463 10005 cvc 1234 total 12345' }] }, 'tu4'));
check('amex 4-6-5 and cvc scrubbed (and 12345 left alone)', !amexOut.includes('822463') && !/cvc 1234/.test(amexOut) && amexOut.includes('12345'));

// hash-routed shop: only the hash changes after paying
P.resetPurchases(); guard.reset();
P.observePageUrl('http://nordic-mugs.localhost:8088/#/checkout');
await buy({ merchant: 'nordic-mugs.localhost' });
await wallet('mcp__playwright__browser_type', { ref: 'e5', text: ph }, opts);
await runHook('mcp__playwright__browser_snapshot', { content: [{ type: 'text', text: '- Page URL: http://nordic-mugs.localhost:8088/#/checkout\n- textbox "Card number" [ref=f1e3]' }] }, 'tuH1');
const stillHidden = guard.hidden();
await runHook('mcp__playwright__browser_click', { content: [{ type: 'text', text: '- Page URL: http://nordic-mugs.localhost:8088/#/done' }] }, 'tuH2');
check('hash route change (#/checkout -> #/done) ends hidden mode', stillHidden && !guard.hidden());
// single-page checkout whose URL never changes: a snapshot with the card form gone ends hidden mode
P.resetPurchases(); guard.reset();
P.observePageUrl('https://spa.example/checkout');
await buy({ merchant: 'spa.example' });
await wallet('mcp__playwright__browser_type', { ref: 'e5', text: ph }, opts);
await runHook('mcp__playwright__browser_take_screenshot', { content: [{ type: 'image', data: 'PIXELS', mimeType: 'image/png' }] }, 'tuP1');
const spaHidden = guard.hidden() && guard.suppressFrame('tuP1');
await runHook('mcp__playwright__browser_snapshot', { content: [{ type: 'text', text: '- Page URL: https://spa.example/checkout\n- heading "Takk for bestillingen! Ordre 123"' }] }, 'tuP2');
check('same-URL checkout: snapshot without card form ends hidden mode', spaHidden && !guard.hidden());

// Playwright's saved snapshot/screenshot files are swept
P.resetPurchases(); guard.reset();
P.observePageUrl('https://files.example/checkout');
await buy({ merchant: 'files.example' });
await wallet('mcp__playwright__browser_type', { ref: 'e5', text: ph }, opts);
const outDir = W.BROWSER_OUT_DIR();
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'page-1.yml'), '- textbox "Card number": 4242 4242 4242 4242\n');
fs.writeFileSync(path.join(outDir, 'page-1.png'), 'PIXELS');
await runHook('mcp__playwright__browser_snapshot', { content: [{ type: 'text', text: '- Page URL: https://files.example/checkout\n- textbox "Card number" [ref=e5]' }] }, 'tuF1');
const swept = fs.readFileSync(path.join(outDir, 'page-1.yml'), 'utf8');
// card numbers typed by hand (handoff): generic Luhn scrub + hiding from ask_user kind "payment"
const { scrubPans } = await import('./pan.js');
check('scrubPans masks spaced, dashed and raw card numbers',
  !scrubPans('a 4000 0000 0000 3220 b').includes('4000 0000') && !scrubPans('5555-5555-5555-4444').includes('5555-5555') && !scrubPans('378282246310005').includes('82246'));
check('scrubPans leaves order ids, phones, prices and EANs alone',
  scrubPans('Ordre 1115317004 · +47 912 34 567 · 7 040 kr · EAN 7090041234567 · 12345678901234') === 'Ordre 1115317004 · +47 912 34 567 · 7 040 kr · EAN 7090041234567 · 12345678901234');
check('redactor masks a hand-typed card number in events', !redactor.redact('textbox "Card number": 5555 5555 5555 4444').includes('5555 5555'));
P.resetPurchases(); guard.reset();
P.observePageUrl('https://hand.example/checkout');
W.paymentHandoffStarted();
const handShot = JSON.stringify(await runHook('mcp__playwright__browser_snapshot', { content: [{ type: 'text', text: '- Page URL: https://hand.example/checkout\n- textbox "Card number" [ref=e5]: 5555 5555 5555 4444' }, { type: 'image', data: 'PIXELS', mimeType: 'image/png' }] }, 'tuHand'));
check('handoff: screenshot withheld, hand-typed number masked, still hidden', !handShot.includes('PIXELS') && !handShot.includes('5555 5555') && guard.hidden() && guard.suppressFrame('tuHand'));
guard.reset();
check('saved snapshot files are scrubbed and screenshots taken while hidden are deleted',
  !swept.includes('4242 4242') && swept.includes('••••') && !fs.existsSync(path.join(outDir, 'page-1.png')));

// ---------- gate: final pay clicks ----------
P.resetPurchases(); guard.reset();
P.observePageUrl('https://shop.example/checkout');
const gctx = { home, ctl: ctl as TaskControl | null, careful: true, bus };
const rawGate = createGate(() => gctx);
const gate = async (t: string, i: Record<string, unknown>, o: never) => (await rawGate(t, i, o))!;
const before = approvals.length;
const g1 = await gate('mcp__playwright__browser_click', { element: 'Gjennomfør ordre 238 NOK', ref: 'e20' }, { signal: new AbortController().signal, mcpServer: { name: 'playwright' } } as never);
check('final pay click without purchase -> "call request_purchase first"', g1.behavior === 'deny' && /request_purchase/.test(msg(g1)));
const g2 = await gate('mcp__playwright__browser_click', { element: 'Pay with card', ref: 'e21' }, { signal: new AbortController().signal } as never);
check('"Pay with card" (choosing a method) is not a final pay click', g2.behavior === 'allow' && approvals.length === before + 1);
await buy();
const n = approvals.length;
const g3 = await gate('mcp__playwright__browser_click', { element: 'Pay 238 kr', ref: 'e20' }, { signal: new AbortController().signal } as never);
// P2 M5: no browser page here (blind): the pay click is asked once more (blind mode never auto-allows a pay step)
check('final pay click allowed under the purchase, without another card (careful mode; P2 M5: blind asks once)', g3.behavior === 'allow' && approvals.length === n + 1);
const nAfterPay = approvals.length;
const g4 = await gate('mcp__playwright__browser_type', { element: 'Card number', ref: 'e5', text: ph }, { signal: new AbortController().signal } as never);
check('card typing passes the gate under the purchase (careful mode)', g4.behavior === 'allow' && approvals.length === nAfterPay);
const gb = await gate('mcp__playwright__browser_batch', { actions: [{ name: 'browser_click', input: { element: 'Pay 238 kr' } }, { name: 'browser_evaluate', input: { function: '() => 1' } }] }, { signal: new AbortController().signal } as never);
check('a batch with a pay click is refused (P2 G1: S11, pay alone so the counter, amount check and ledger row apply)', gb.behavior === 'deny' && approvals.length === nAfterPay);
const words = ['Place order · 288 kr', 'Pay 238 kr', 'Gjennomfør ordre 1 299 NOK', 'Bestill', 'Betal nå', 'Bekreft bestilling'];
const notWords = ['Add to cart', 'Buy now', 'Kjøp nå', 'Opens the order summary', 'Go to checkout', 'Pay with card', 'Betal med Vipps', 'Fortsett til kassen'];
check('final pay words match the real buttons only', words.every((w) => P.isFinalPayClick('browser_click', { element: w })) && !notWords.some((w) => P.isFinalPayClick('browser_click', { element: w })),
  { yes: words.filter((w) => !P.isFinalPayClick('browser_click', { element: w })), no: notWords.filter((w) => P.isFinalPayClick('browser_click', { element: w })) });
gctx.ctl = makeCtl({ id: 't1', dryRun: true });
const g5 = await gate('mcp__playwright__browser_click', { element: 'Pay 238 kr', ref: 'e20' }, { signal: new AbortController().signal } as never);
check('dryRun task never presses pay', g5.behavior === 'deny' && /dryRun/.test(msg(g5)));
gctx.ctl = ctl;

// ---------- re-request, denial, handoff, ledger ----------
const n2 = approvals.length;
const same = await buy({ total: 200 });
check('lower total keeps the approval', same.ok && approvals.length === n2);
await buy({ total: 300 });
check('higher total needs a new approval', approvals.length === n2 + 1);
P.resetPurchases();
P.observePageUrl('https://shop.example/checkout');
nextDecision = { decision: 'edited', finalText: 'only if cheaper' };
const ed = await buy();
const r10 = await wallet('mcp__playwright__browser_type', { ref: 'e5', text: ph }, opts);
check('an edited (free-text) answer is not an approval', !ed.ok && r10.behavior === 'deny');
nextDecision = { decision: 'approved' };

W.savePolicy({ mode: 'handoff' });
P.resetPurchases(); guard.reset();
P.observePageUrl('https://shop.example/checkout');
const ho = await buy();
const r11 = await wallet('mcp__playwright__browser_type', { ref: 'e5', text: ph }, opts);
check('handoff mode: approved but card not typed, told to use kind "payment"', ho.ok && /kind "payment"/.test(ho.text) && r11.behavior === 'deny');

// P2 G1 (B2): the pay click above (g3) wrote a pending ledger row; it counts (checked in g1.test.ts). Start from an empty ledger.
fs.rmSync(path.join(home, 'spend.jsonl'), { force: true });
check('finish_task without ordered:true records nothing', P.recordIfOrdered('t1', { ok: 1 }) === 0 && W.readLedger().length === 0);
check('finish_task with ordered:true records the purchase', P.recordIfOrdered('t1', { ordered: true }) === 1 && W.readLedger()[0]?.merchant === 'shop.example' && W.spentToday('NOK') === 238);
check('a purchase is recorded once', P.recordIfOrdered('t1', { ordered: true }) === 0);

// ---------- autopay ----------
fs.rmSync(path.join(home, 'spend.jsonl'), { force: true });
W.savePolicy({ mode: 'autopay', perPurchaseMax: 200, dailyMax: 500, currency: 'NOK', allowSites: [] });
async function autopay(total: number, currency = 'NOK') {
  P.resetPurchases();
  P.observePageUrl('https://shop.example/checkout');
  const a0 = approvals.length;
  const e0 = events.length;
  const r = await buy({ total, currency });
  const auto = events.slice(e0).find((e) => e.t === 'approval') as Extract<UIEvent, { t: 'approval' }> | undefined;
  return { r, card: approvals.length > a0, auto: auto?.purchase?.autoApproved === true, resolved: events.slice(e0).some((e) => e.t === 'approval_resolved') };
}
check('autopay: empty allow-list -> purchase card', (await autopay(100)).card);
W.savePolicy({ allowSites: ['shop.example'] });
check('autopay: first purchase on the site -> purchase card', (await autopay(100)).card);
W.recordSpend({ merchant: 'shop.example', total: 100, currency: 'NOK', taskId: 't0', time: new Date().toISOString() });
const within = await autopay(150);
check('autopay: within limits -> auto-approved receipt, no card', !within.card && within.auto && within.resolved && within.r.ok);
const typedAuto = await wallet('mcp__playwright__browser_type', { ref: 'e5', text: ph }, opts);
check('autopay: card can be typed after auto-approval', typedAuto.behavior === 'allow');
check('autopay: over the per-purchase limit -> card', (await autopay(250)).card);
W.recordSpend({ merchant: 'shop.example', total: 300, currency: 'NOK', taskId: 't0', time: new Date().toISOString() });
check('autopay: over the daily limit -> card', (await autopay(150)).card);
check('autopay: other currency -> card', (await autopay(10, 'EUR')).card);
check('autopay decision explains why', W.loadPolicy().mode === 'autopay' && /allow-list/.test(P.autopayDecision({ mode: 'autopay', allowSites: [] }, { merchant: 'a.b', total: 1, currency: 'NOK', payment: 'card' }, 0, false, true).reason));

check('payment prompt line', /^Payment mode: autopay; wallet card: "Visa •••• 4242"; cvc stored: no; limits: per 200 daily 500 NOK/.test(await W.paymentPromptLine()));

fs.rmSync(home, { recursive: true, force: true });
console.log(fails ? `${fails} failed` : 'all passed');
process.exit(fails ? 1 : 0);
