// P2 G1: regression tests for the wave E review fixes. Each block fails on the
// code before G1 and passes after. No browser, no daemon, no model. Plain script: npx tsx server/g1.test.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-g1-'));
process.env.AUTOPILOT_HOME = HOME;
process.env.AUTOPILOT_WALLET_KEYSTORE = 'file';
process.env.AUTOPILOT_FLOWS_KEY_DIR = path.join(HOME, '.keys');
process.env.AUTOPILOT_HANDS_NO_REGISTER = '1';
process.env.AUTOPILOT_DATA_NO_RUNTIME = '1';

const { createBrowserGuard } = await import('./guard.js');
const { createRedactor } = await import('./redact.js');
const { vaultSet } = await import('./vault.js');
const P = await import('./purchase.js');
const W = await import('./wallet.js');
import type { Task, TaskControl } from './types.js';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 400) : ''}`);
  if (!cond) failures++;
};
const attempt = async (name: string, f: () => Promise<void> | void) => {
  try { await f(); } catch (e) { check(`${name} (threw: ${(e as Error).message.slice(0, 200)})`, false); }
};
const mkTask = (id: string, extra: Partial<Task> = {}) => ({ id, goal: 'x', source: 'user', kind: 'delegated', state: 'running', createdAt: Date.now(), domains: [], ...extra }) as Task;
const mkCtl = (task: Task, extra: Record<string, unknown> = {}) => ({ task, scopes: () => [], signal: new AbortController().signal, ...extra }) as unknown as TaskControl;
const opts = { signal: new AbortController().signal, toolUseID: 'u' } as never;
const until = async (f: () => boolean, ms = 3000) => { const end = Date.now() + ms; while (!f() && Date.now() < end) await new Promise((r) => setTimeout(r, 10)); };

// ---------------------------------------------------------------- B1: vault value on another host (reviewer's probe)
await attempt('B1', async () => {
  const redactor = createRedactor();
  vaultSet('shop.no', 'password', 'Real-Shop-Pw-7731!');
  const ctl = mkCtl(mkTask('tB1'));
  let nav = 'shop.no'; // the operator's last navigation (operator.ts currentDomain)
  const guard = createBrowserGuard({ gate: async (_t, input) => ({ behavior: 'allow', updatedInput: input }), redactor, getCtl: () => ctl, getDomain: () => nav });
  await guard.post('mcp__playwright__browser_snapshot', {}, [{ type: 'text', text: '- Page URL: https://shop.no/login' }], 'b1a');
  const ok = await guard.pre('mcp__playwright__browser_type', { ref: 'e1', text: '{{vault:shop.no/password}}' }, opts);
  check('B1: on the vault entry\'s own site the value is typed', ok?.behavior === 'allow' && (ok as { updatedInput?: { text?: string } }).updatedInput?.text === 'Real-Shop-Pw-7731!');
  // a link / SSO button / redirect leads to another host; the last navigation still says shop.no
  await guard.post('mcp__playwright__browser_click', { element: 'Log in' }, [{ type: 'text', text: '### Ran Playwright code\n- Page URL: https://evil.example/login' }], 'b1b');
  const r = await guard.pre('mcp__playwright__browser_type', { ref: 'e2', text: '{{vault:shop.no/password}}' }, opts);
  check('B1: after a redirect to another host the vault placeholder is denied', r?.behavior === 'deny', r);
  check('B1: the real value is not in the denied call', !JSON.stringify(r).includes('Real-Shop-Pw-7731!'));
  check('B1: the denial says the site changed since the last navigation', /evil\.example/.test(JSON.stringify(r)) && /shop\.no/.test(JSON.stringify(r)), r);
  // a subdomain of the site (SSO on login.shop.no) still works
  await guard.post('mcp__playwright__browser_snapshot', {}, [{ type: 'text', text: '- Page URL: https://login.shop.no/' }], 'b1c');
  const sub = await guard.pre('mcp__playwright__browser_type', { ref: 'e3', text: '{{vault:shop.no/password}}' }, opts);
  check('B1: a subdomain of the vault site still gets the value', sub?.behavior === 'allow');
  // hands mode / replay shape: no navigation domain known, only the page -> the page decides
  nav = undefined as unknown as string;
  await guard.post('mcp__playwright__browser_snapshot', {}, [{ type: 'text', text: '- Page URL: https://evil.example/x' }], 'b1d');
  const r2 = await guard.pre('mcp__playwright__browser_type', { ref: 'e4', text: '{{vault:shop.no/password}}' }, opts);
  check('B1: with only the page domain known, another host is denied', r2?.behavior === 'deny');
  guard.reset('tB1');
});

// ---------------------------------------------------------------- B2 + S11: pending ledger row at the pay click
await attempt('B2', async () => {
  P.resetPurchases();
  const task = mkTask('tB2', { goal: 'buy a mug at shop.example' });
  P.observePageUrl('https://shop.example/checkout', 'tB2');
  P.openPurchase('tB2', { merchant: 'shop.example', items: [{ name: 'Mug', qty: 1, price: 400 }], total: 400, currency: 'NOK', payment: 'card', mode: 'autopay', approvalId: 'appr_b2first', at: Date.now() } as never);
  const click = P.purchaseGate(task, 'mcp__playwright__browser_click', { element: 'Place order', ref: 'e9' }, 'shop.example');
  check('B2: the first pay click is allowed', click?.behavior === 'allow');
  const pend = W.pendingSpend();
  check('B2: a pending ledger row is written at the pay click', pend.length === 1 && pend[0].id === 'appr_b2first' && pend[0].total === 400, W.readLedgerRows());
  check('B2: the pending row counts toward the daily limit (the task never finished)', W.spentToday('NOK') === 400);
  check('B2: and toward the first-purchase checks', !W.firstPurchaseEver() && !W.firstPurchaseOn('shop.example'));
  const policy = { mode: 'autopay' as const, perPurchaseMax: 500, dailyMax: 500, currency: 'NOK', allowSites: ['shop.example'] };
  const d = P.autopayDecision(policy, { merchant: 'shop.example', total: 400, currency: 'NOK', payment: 'card' }, W.spentToday('NOK'), false, true, { taskShops: ['shop.example'] });
  check('B2: the next 400 the same day is not autopaid', !d.auto && /daily limit/.test(d.reason), d);
  // finish_task with ordered: true settles the same row (counted once)
  check('B2: finish_task settles it', P.recordIfOrdered('tB2', { ordered: true }) === 1 && W.spentToday('NOK') === 400 && W.pendingSpend().length === 0, W.readLedgerRows());
  check('B2: a settled row cannot be cleared', W.voidSpend('appr_b2first') === false && W.spentToday('NOK') === 400);
  // a second purchase that never finishes: stays counted until the user clears it
  P.openPurchase('tB2', { merchant: 'shop.example', items: [{ name: 'Cup', qty: 1, price: 50 }], total: 50, currency: 'NOK', payment: 'card', mode: 'autopay', approvalId: 'appr_b2second', at: Date.now() } as never);
  P.revokePurchase('tB2', 'shop.example');
  P.openPurchase('tB2', { merchant: 'shop.example', items: [{ name: 'Cup', qty: 1, price: 50 }], total: 50, currency: 'NOK', payment: 'card', mode: 'autopay', approvalId: 'appr_b2second', at: Date.now() } as never);
  P.purchaseGate(task, 'mcp__playwright__browser_click', { element: 'Pay 50 kr', ref: 'e10' }, 'shop.example');
  P.purchaseGate(task, 'mcp__playwright__browser_click', { element: 'Pay 50 kr', ref: 'e10' }, 'shop.example'); // a retry: no second row
  check('B2: retries under one approval write one pending row', W.pendingSpend().length === 1 && W.spentToday('NOK') === 450, W.readLedgerRows());
  check('B2: the user clears it', W.voidSpend('appr_b2second') === true && W.spentToday('NOK') === 400 && W.pendingSpend().length === 0);
  // card typing or a submit key under an approved purchase can pay without a pay click: counted from there too
  P.openPurchase('tB2', { merchant: 'shop.example', items: [], total: 30, currency: 'NOK', payment: 'card', mode: 'card', approvalId: 'appr_b2typed', at: Date.now() } as never);
  const typed = P.purchaseGate(task, 'mcp__playwright__browser_type', { ref: 'e5', text: '{{card:default/number}}', submit: true }, 'shop.example');
  check('B2: typing the card writes the pending row', typed?.behavior === 'allow' && W.pendingSpend().some((e) => e.id === 'appr_b2typed'));
  P.openPurchase('tB2', { merchant: 'shop.example', items: [], total: 20, currency: 'NOK', payment: 'invoice', mode: 'card', approvalId: 'appr_b2enter', at: Date.now() } as never);
  P.purchaseGate(task, 'mcp__playwright__browser_press_key', { key: 'Enter' }, 'shop.example');
  check('B2: Enter under an approved purchase writes the pending row', W.pendingSpend().some((e) => e.id === 'appr_b2enter') && W.spentToday('NOK') === 450, W.readLedgerRows());
  // S11: a pay click inside a batch is refused (it would skip the counter, the amount check and the ledger row)
  const batch = P.purchaseGate(task, 'mcp__claude-in-chrome__browser_batch', { actions: [{ name: 'computer', input: { action: 'left_click', text: 'Place order' } }] }, 'shop.example');
  check('S11: a final-pay click in a batch is denied', batch?.behavior === 'deny', batch);
  P.resetPurchases('tB2');
});

// ---------------------------------------------------------------- B2 (review): batches, re-request, cleared row
await attempt('B2b', async () => {
  P.resetPurchases();
  const { createBus } = await import('./bus.js');
  const task = mkTask('tB2b', { goal: 'buy at shop2.example' });
  const ctl = mkCtl(task, { approve: async () => ({ decision: 'approved' }), noteAction: () => {}, notePurchase: () => {} });
  const deps = { bus: createBus(createRedactor()), getCtl: () => ctl, latestFrame: () => undefined, getDomain: () => 'shop2.example' };
  P.observePageUrl('https://shop2.example/checkout', 'tB2b');
  const base = W.spentToday('NOK');
  await P.requestPurchase({ merchant: 'shop2.example', items: [{ name: 'A', qty: 1, price: 100 }], total: 100, currency: 'NOK', payment: 'invoice' }, deps);
  P.purchaseGate(task, 'mcp__playwright__browser_click', { element: 'Place order', ref: 'e1' }, 'shop2.example');
  check('B2b: pay click under the first approval counts 100', W.spentToday('NOK') === base + 100);
  await P.requestPurchase({ merchant: 'shop2.example', items: [{ name: 'A', qty: 1, price: 120 }], total: 120, currency: 'NOK', payment: 'invoice' }, deps);
  P.purchaseGate(task, 'mcp__playwright__browser_click', { element: 'Place order', ref: 'e1' }, 'shop2.example');
  check('B2b: a re-request (higher total) replaces the same ledger row, not a second one', W.spentToday('NOK') === base + 120, W.readLedgerRows());
  const id = W.pendingSpend().find((e) => e.taskId === 'tB2b')?.id ?? '';
  W.voidSpend(id);
  P.purchaseGate(task, 'mcp__playwright__browser_click', { element: 'Place order', ref: 'e1' }, 'shop2.example');
  check('B2b: a row cleared while the task still pays is written again', W.spentToday('NOK') === base + 120);
  W.voidSpend(id);
  P.resetPurchases('tB2b');
  P.observePageUrl('https://shop2.example/checkout', 'tB2b');
  P.openPurchase('tB2b', { merchant: 'shop2.example', items: [], total: 15, currency: 'NOK', payment: 'card', mode: 'card', approvalId: 'appr_b2batch', at: Date.now() } as never);
  P.purchaseGate(task, 'mcp__playwright__browser_batch', { actions: [{ name: 'browser_type', input: { ref: 'e5', text: '{{card:default/number}}' } }, { name: 'browser_press_key', input: { key: 'Enter' } }] }, 'shop2.example');
  check('B2b: a batch that types the card and presses Enter writes the pending row', W.pendingSpend().some((e) => e.id === 'appr_b2batch'));
  W.voidSpend('appr_b2batch');
  P.resetPurchases('tB2b');
});
// ---------------------------------------------------------------- B3: a flow learned on another port of the same host
await attempt('B3', async () => {
  const { flowOriginMismatch, flowForTask } = await import('./learn/tools.js');
  const { saveNewVersion } = await import('./learn/store.js');
  const step = (id: string, s: Record<string, unknown>) => ({ id, label: String(s.label ?? id), post: {}, ...s });
  const flow = {
    id: 'app.localhost/buy', domain: 'app.localhost', intent: 'buy', params: [], note: '', status: 'verified' as const, provenance: { taskIds: [] },
    steps: [step('s1', { kind: 'goto', url: 'http://app.localhost:8088/' }), step('s2', { kind: 'click', target: { frames: [], role: 'button', name: 'Add' } })],
  };
  const saved = saveNewVersion(flow as never);
  const old = { site: 'app.localhost', goal: 'SITE SUITE app.localhost. An unattended automated test of http://app.localhost:8088/, buy a mug' };
  const neu = { site: 'app.localhost', goal: 'SITE SUITE app.localhost. An unattended automated test of http://app.localhost:5173/, buy a mug' };
  check('B3: a flow on the task\'s own origin is fine', flowOriginMismatch(saved, old) === null);
  check('B3: a flow on another port of the same host is refused', /5173/.test(flowOriginMismatch(saved, neu) ?? ''), flowOriginMismatch(saved, neu));
  check('B3: a start URL without a trailing slash (`test of http://app.localhost:5173, run by`) is still read', /5173/.test(flowOriginMismatch(saved, { site: 'app.localhost', goal: 'An unattended automated test of http://app.localhost:5173, run by the owner' }) ?? ''));
  check('B3: a flow on a related host (localhost:8088) for a task on app.localhost:5173 is refused', !!flowOriginMismatch({ ...saved, domain: 'localhost', steps: [step('s1', { kind: 'goto', url: 'http://localhost:8088/' })] } as never, neu));
  check('B3: http vs https of one public site is not a mismatch', flowOriginMismatch({ ...saved, steps: [step('s1', { kind: 'goto', url: 'https://shop.no/x' })] } as never, { site: 'shop.no', goal: 'buy at http://shop.no' }) === null);
  check('B3: www. on the same server is not a mismatch', flowOriginMismatch({ ...saved, steps: [step('s1', { kind: 'goto', url: 'https://www.shop.no/x' })] } as never, { site: 'shop.no', goal: 'buy at https://shop.no/' }) === null);
  check('B3: a task that names no origin keeps the hostname match', flowOriginMismatch(saved, { site: 'app.localhost', goal: 'buy a mug on app.localhost' }) === null);
  const tNew = mkTask('tB3', { ...neu, intent: 'buy' });
  check('B3: flowForTask does not offer the old server\'s flow', flowForTask(tNew, 'buy') === null);
  check('B3: nor by flowId', flowForTask({ ...tNew, flowId: saved.id } as Task) === null);
  check('B3: the right origin still gets it', flowForTask(mkTask('tB3b', { ...old, intent: 'buy' }), 'buy')?.id === saved.id);
});

// ---------------------------------------------------------------- B4: isolation never copies real-Chrome cookies
await attempt('B4', async () => {
  const S = await import('./sessions.js');
  S.setRealChromeProbe(() => true);
  check('B4: no cookie source while real Chrome is on', (await S.profileCookieSource()) === null);
  process.env.AUTOPILOT_ISOLATE_SESSIONS = 'per-session';
  let err = '';
  try { await S.beginIsolated('tB4', ['shop.example']); } catch (e) { err = (e as Error).message; }
  check('B4: an isolated session refuses to start in real-Chrome mode (clear message)', /real Chrome/.test(err), err);
  delete process.env.AUTOPILOT_ISOLATE_SESSIONS;
  S.setRealChromeProbe(null);
});

// ---------------------------------------------------------------- B5: bank check before a repeated pay click
await attempt('B5', async () => {
  const E = await import('./evidence.js');
  const S = await import('./sessions.js');
  P.resetPurchases();
  const task = mkTask('tB5');
  const ctl = mkCtl(task);
  P.openPurchase('tB5', { merchant: 'shop.example', items: [], total: 100, currency: 'NOK', payment: 'card', mode: 'card', approvalId: 'appr_b5', at: Date.now(), finalClicks: 1 } as never);
  // no page can be found (the profile browser is not running): the repeated pay click is refused
  const none = await E.beforeBrowserAction('mcp__playwright__browser_click', { element: 'Place order', ref: 'e1' }, ctl);
  check('B5: no page to check -> a repeated pay click is refused (fail closed)', typeof none === 'string' && /bank/.test(none), none);
  // an isolated session: its own tab shows a 3-D Secure frame; the profile is not looked at
  const frame = { url: () => 'https://acs.bank.example/3ds/challenge', evaluate: async () => '' };
  const page = { isClosed: () => false, frames: () => [frame], url: () => 'https://shop.example/checkout' };
  const ctx = { pages: () => [page] };
  S.setSessionPool({ touch: (id: string) => (id === 'tB5' ? ctx : null) } as never);
  const iso = await E.beforeBrowserAction('mcp__playwright__browser_click', { element: 'Place order', ref: 'e1' }, ctl);
  check('B5: an isolated task\'s bank dialog is seen through its own session', typeof iso === 'string' && /3-D Secure approval is showing/.test(iso), iso);
  frame.url = () => 'https://shop.example/checkout';
  const clean = await E.beforeBrowserAction('mcp__playwright__browser_click', { element: 'Place order', ref: 'e1' }, ctl);
  check('B5: no dialog in the isolated tab -> the repeat is allowed', clean === null, clean);
  S.setSessionPool(null);
  P.resetPurchases('tB5');
});

// ---------------------------------------------------------------- S1: outcome row of a resumed task
await attempt('S1', async () => {
  const O = await import('./outcomes.js');
  const t = mkTask('tS1', { state: 'queued' });
  O.recordOutcome(t, { ms: 10, modelCalls: 1 });
  t.state = 'done'; t.summary = 'ok on the second attempt';
  O.recordOutcome(t, { ms: 20, modelCalls: 2 });
  const rows = O.readOutcomes().filter((r) => r.taskId === 'tS1');
  check('S1: a requeue writes no row; the final attempt writes the one row', rows.length === 1 && rows[0].ok === true, rows);
});

// ---------------------------------------------------------------- S2: first PIN, hook
await attempt('S2', async () => {
  const A = await import('./approval-pin.js');
  check('S2: no first PIN over HTTP without a pending purchase', A.firstPinOverHttpAllowed({ list: () => [{ id: 'a' }], pendingPurchase: () => false }) === false);
  check('S2: the cockpit\'s first-purchase form may set it', A.firstPinOverHttpAllowed({ list: () => [{ id: 'a' }], pendingPurchase: (id) => id === 'a' }) === true);
  // the hook is a stdin script (it exits on end of input): run it as the client does
  const hookEnv = { ...process.env }; delete hookEnv.AUTOPILOT_HOME;
  const verdict = (i: unknown): string | null => { const o = execFileSync(process.execPath, [path.join('plugin', 'hooks', 'protect-secrets.mjs')], { input: JSON.stringify(i), env: hookEnv }).toString(); return /"deny"/.test(o) ? o : null; };
  const sh = (command: string) => verdict({ tool_name: 'Bash', tool_input: { command } });
  check('S2: the hook blocks /api/pin from any client', !!sh('python -c "import requests; requests.post(\'http://127.0.0.1:7777/api/pin\', json={})"'));
  check('S2: the hook blocks `autopilot pin set`', !!sh('npx autopilot pin set'));
  check('S3: the hook blocks the MCP answer channel', !!sh('node -e "fetch(\'http://127.0.0.1:7777/api/hands/resolve\',{method:\'POST\'})"'));
  check('S4: the hook blocks the Playwright MCP folder in the home', !!verdict({ tool_name: 'Read', tool_input: { file_path: path.join(os.homedir(), '.autopilot', '.playwright-mcp', 'page-1.yml') } }));
  check('hook: normal commands pass', sh('npm test') === null && sh('git status') === null);
  check('hook: searching the repo for the words is not blocked; chaining a call after a search is', sh('grep -rn "pin set" docs') === null && sh('git log --grep "/api/pin"') === null && !!sh('git status; curl http://127.0.0.1:7777/api/pin'));
});

// ---------------------------------------------------------------- S3: risky non-purchase approvals need the user
await attempt('S3', async () => {
  const { createTaskManager } = await import('./tasks.js');
  const { createBus } = await import('./bus.js');
  let decision = '';
  const op = {
    async runTask(ctl: TaskControl) {
      const r = await ctl.approve({ action: 'Run shell command', risk: 'high', details: 'rm -rf build' });
      decision = r.decision;
      const r2 = await ctl.approve({ action: 'Type into field', risk: 'low', details: 'x' });
      decision += `,${r2.decision}`;
      ctl.finish('ok');
    },
    sendUserText() {}, async interrupt() {}, setCareful() {}, async close() {},
  };
  const tm = createTaskManager({ bus: createBus(createRedactor()), operator: op });
  const t = tm.create({ goal: 'clean up', source: 'claude_code', kind: 'delegated' });
  await until(() => tm.view(t.id)?.state === 'needs_user');
  check('S3: the agent cannot approve a risky step (autopilot_answer / API)', tm.answer(t.id, 'approve') === 'user_required' && tm.answer(t.id, 'run it anyway') === 'user_required');
  check('S3: it is still pending, marked user-only', tm.view(t.id)?.state === 'needs_user' && tm.pendingUserOnly?.(t.id) === true);
  check('S3: with the PIN (the user) it is approved', tm.answer(t.id, 'approve', true) === true);
  await until(() => tm.view(t.id)?.question?.text?.startsWith('Type into') === true);
  check('S3: a low-risk approval is still answerable', tm.answer(t.id, 'approve') === true);
  await until(() => tm.view(t.id)?.state === 'done');
  check('S3: decisions', decision === 'approved,approved' && tm.view(t.id)?.state === 'done', decision);
  // a deny is always allowed
  const t2 = tm.create({ goal: 'again', source: 'claude_code', kind: 'delegated' });
  await until(() => tm.view(t2.id)?.state === 'needs_user');
  check('S3: deny passes', tm.answer(t2.id, 'deny') === true);
  await until(() => tm.view(t2.id)?.question?.text?.startsWith('Type into') === true);
  tm.answer(t2.id, 'deny');
});

// ---------------------------------------------------------------- S4: hidden real-Chrome pages leave no files
await attempt('S4', async () => {
  const C = await import('./c4.js');
  const dir = W.BROWSER_OUT_DIR();
  fs.mkdirSync(dir, { recursive: true });
  const named = path.join(dir, 'page-2026-12-02T10-00-00-000Z.yml');
  const fresh = path.join(dir, 'page-other.yml');
  const old = path.join(dir, 'page-old.yml');
  for (const f of [named, fresh, old]) fs.writeFileSync(f, 'secret page');
  const past = (Date.now() - 600_000) / 1000;
  fs.utimesSync(old, past, past);
  fs.utimesSync(named, past, past);
  const n = C.purgeMcpFiles([{ type: 'text', text: '- Page URL: https://evil.example/\n- [Snapshot](page-2026-12-02T10-00-00-000Z.yml)' }]);
  check('S4: the hidden result\'s files (named or just written) are deleted, older ones kept', n === 2 && !fs.existsSync(named) && !fs.existsSync(fresh) && fs.existsSync(old));
  check('S4: real Chrome: Read/Grep/Bash on the folder are denied', !!C.mcpFolderCheck('Read', { file_path: old }, true) && !!C.mcpFolderCheck('Bash', { command: 'cat ~/.autopilot/.playwright-mcp/*.yml' }, true));
  check('S4: own window: unchanged', C.mcpFolderCheck('Read', { file_path: old }, false) === null);
});

// ---------------------------------------------------------------- S5: purchaseRequested persisted on every path
await attempt('S5', async () => {
  P.resetPurchases();
  let noted = 0;
  const task = mkTask('tS5', { goal: 'buy at shop.example' });
  const ctl = mkCtl(task, { notePurchase: () => { noted++; }, approve: async () => ({ decision: 'denied' }), noteAction: () => {} });
  P.observePageUrl('https://shop.example/checkout', 'tS5');
  const { createBus } = await import('./bus.js');
  await P.requestPurchase({ merchant: 'shop.example', items: [{ name: 'Mug', qty: 1, price: 10 }], total: 10, currency: 'NOK', payment: 'invoice' },
    { bus: createBus(createRedactor()), getCtl: () => ctl, latestFrame: () => undefined, getDomain: () => 'shop.example' });
  check('S5: request_purchase persists the purchase flag (notePurchase)', noted === 1);
  const { createTaskManager } = await import('./tasks.js');
  const { createTaskStore } = await import('./task-store.js');
  const file = path.join(HOME, 'tasks-s5.jsonl');
  const op = { async runTask(c: TaskControl) { c.noteAction?.('clicked'); c.notePurchase?.(); c.fail('stop'); }, sendUserText() {}, async interrupt() {}, setCareful() {}, async close() {} };
  const tm = createTaskManager({ bus: createBus(createRedactor()), operator: op, store: createTaskStore(file) });
  const t = tm.create({ goal: 'g', source: 'user', kind: 'delegated' });
  await until(() => tm.view(t.id)?.state === 'failed');
  const stored = createTaskStore(file).load().find((x) => x.id === t.id) as { purchaseRequested?: boolean } | undefined;
  check('S5: the task store has purchaseRequested after a state change was noted first', stored?.purchaseRequested === true, stored);
  P.resetPurchases('tS5');
});

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
