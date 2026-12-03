// P2 M6: WAVE-M S3 (no PIN + a client that cannot ask; pending purchases expire) and S6-S7 (page truth: every name, the replay
// step's own scope; S5 stays open). Plain script: npx tsx server/m6.test.ts. Temp home, an
// in-process fake daemon (the real TaskManager and the real /api/hands routes) with the real MCP server over an
// in-memory transport, headless Chromium for the page checks; no model calls. Every check marked (was: ...) failed before M6.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ap-m6-')));
process.env.AUTOPILOT_HOME = home;
process.env.AUTOPILOT_BROWSER = 'playwright';
process.env.AUTOPILOT_WALLET_KEYSTORE = 'file';
process.env.AUTOPILOT_HANDS_NO_REGISTER = '1';
process.env.AUTOPILOT_TEST = '1';
process.env.AUTOPILOT_NO_OPEN = '1';

let fails = 0;
const check = (name: string, ok: boolean, extra?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && extra !== undefined ? ` -- ${JSON.stringify(extra).slice(0, 600)}` : ''}`); if (!ok) fails++; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (f: () => boolean, ms = 5000) => { const end = Date.now() + ms; while (!f() && Date.now() < end) await sleep(25); return f(); };

const { paths } = await import('./config.js');
const A = await import('./approval-pin.js');
const T = await import('./tasks.js');
const approvalMs = () => (typeof T.purchaseApprovalMs === 'function' ? T.purchaseApprovalMs() : -1); // so the checks below run (and fail) on older code
const P = await import('./purchase.js');
const { handsRoutes } = await import('./hands.js');
type TaskControl = import('./types.js').TaskControl;
type ApprovalResult = import('./types.js').ApprovalResult;

// ---------------------------------------------------------------- S3 (pure): the first-PIN window
{
  const fake = (noAsk: boolean) => ({ list: () => [{ id: 'a' }], pendingPurchase: () => true, pendingPurchaseNoAsk: () => noAsk });
  check('S3: a pending purchase the user can be shown still opens the first-PIN form (cockpit first purchase)', A.firstPinOverHttpAllowed(fake(false)));
  check('S3: a pending purchase from a client that cannot ask never opens the first-PIN window (was: open)', !A.firstPinOverHttpAllowed(fake(true)));
  check('S3: the no-PIN refusal names `autopilot pin set` in the user\'s own terminal', /autopilot pin set/.test(A.NO_PIN_NO_ASK_REASON) && /own terminal/.test(A.NO_PIN_NO_ASK_REASON));
}

// ---------------------------------------------------------------- S3 (time limit setting)
{
  const set = (j: unknown) => fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify(j));
  delete process.env.AUTOPILOT_PURCHASE_APPROVAL_MS;
  set({});
  check('S3: pending purchases expire after 15 min by default', approvalMs() === 15 * 60_000, approvalMs());
  set({ purchaseApprovalMinutes: 5 });
  check('S3: purchaseApprovalMinutes in settings.json sets it', approvalMs() === 5 * 60_000);
  set({ purchaseApprovalMinutes: 100000 });
  check('S3: at most 60 min (a settings file the agent could edit cannot reopen an unlimited window)', approvalMs() === 60 * 60_000);
  set({ purchaseApprovalMinutes: 0.01 });
  check('S3: at least 1 min', approvalMs() === 60_000);
  fs.rmSync(path.join(home, 'settings.json'));
}

// ---------------------------------------------------------------- S3: purchase text when Autopilot denied it
{
  const task = { id: 'm6-text', goal: 'buy', source: 'user', kind: 'delegated', state: 'running', createdAt: 0, domains: [] };
  const ctl = { task, setState() {}, ask: async () => '', finish() {}, fail() {}, addDomain() {}, noteAction() {}, scopes: () => [], signal: new AbortController().signal,
    approve: async (): Promise<ApprovalResult> => ({ decision: 'denied', reason: 'nobody approved it within 15 min, so Autopilot denied it.' }) } as unknown as TaskControl;
  P.observePageUrl('http://shop.localhost:1/checkout', task.id);
  const bus0 = { emit() {}, subscribe: () => () => {}, backlog: () => [] } as never;
  const r = await P.requestPurchase({ merchant: 'shop.localhost', items: [{ name: 'Mug', qty: 1, price: 189 }], total: 189, currency: 'NOK', payment: 'invoice' }, { bus: bus0, getCtl: () => ctl, latestFrame: () => undefined, getDomain: () => 'shop.localhost' });
  check('S3: the task is told why Autopilot denied the purchase (was: only "NOT approved")', !r.ok && /within 15 min/.test(r.text) && /Do not pay/.test(r.text), r);
  const again = await P.requestPurchase({ merchant: 'shop.localhost', items: [{ name: 'Mug', qty: 1, price: 189 }], total: 189, currency: 'NOK', payment: 'invoice' }, { bus: bus0, getCtl: () => ctl, latestFrame: () => undefined, getDomain: () => 'shop.localhost' });
  check('S3: after Autopilot denied one, the task cannot ask again (no chain of waiting windows)', !again.ok && /already denied a purchase in this task/.test(again.text), again);
}

// ---------------------------------------------------------------- S3: the real routes + the real MCP server
{
  const express = (await import('express')).default;
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { ElicitRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const { createAutopilotMcp } = await import('../cli/mcp.js');

  const results = new Map<string, ApprovalResult>();
  const bus = { emit() {}, subscribe: () => () => {}, backlog: () => [] } as never;
  const operator = {
    async runTask(ctl: TaskControl) {
      const r = await ctl.approve({ action: 'Pay 189 NOK at shop.localhost', risk: 'high', details: '1 x Mug', purchase: { merchant: 'shop.localhost', items: [{ name: 'Mug', qty: 1, price: 189 }], total: 189, currency: 'NOK', payment: 'invoice', mode: 'card', limits: { spentToday: 0 }, firstOnSite: true } as never });
      results.set(ctl.task.id, r);
      ctl.finish(r.decision === 'approved' ? 'paid' : `not paid: ${r.reason ?? 'denied'}`);
    },
    async interrupt() {}, setCareful() {},
  } as never;
  const tm = T.createTaskManager({ bus, operator });
  const hands = {
    pending(id: string) { const t = tm.get(id); return t ? { state: t.state, hands: false, ...(t.question ? { question: t.question } : {}), isPurchase: tm.pendingPurchase(id) } : null; },
    front: async () => {}, extraTools: async () => [], sessions: new Map(),
  } as never;
  const app = express();
  app.use(express.json());
  app.get('/api/health', (_q, r) => { r.json({ ok: true, pid: process.pid }); });
  app.get('/api/tasks/:id', async (q, r) => { const v = await tm.wait(q.params.id, Math.min(Number(q.query.wait ?? 0), 1)); if (v) r.json(v); else r.status(404).json({ error: 'no such task' }); });
  app.post('/api/tasks', (q, r) => { r.json({ id: tm.create({ goal: String(q.body.goal), source: 'mcp', kind: 'delegated' }).id }); });
  handsRoutes(hands, tm)(app);
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => srv.once('listening', () => r()));
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(paths.serverJson, JSON.stringify({ url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, token: 'm6-token', pid: process.pid }));

  // a client like `codex exec`: declares form + URL elicitation, declines every request at once
  const { server: mcpServer, shutdown } = createAutopilotMcp();
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(a);
  const client = new Client({ name: 'codex-mcp-client', version: '0.173.0' }, { capabilities: { elicitation: { form: {}, url: {} } } });
  let asked = 0;
  client.setRequestHandler(ElicitRequestSchema, async () => { asked++; return { action: 'decline' }; });
  await client.connect(b);
  const wait = async (id: string) => {
    const r = (await client.callTool({ name: 'autopilot_wait', arguments: { task_id: id, seconds: 3 } })) as { content: { text?: string }[] };
    try { return JSON.parse(r.content.map((c) => c.text ?? '').join('')); } catch { return { raw: r.content }; }
  };

  // 1. no PIN, a client that cannot ask: denied at once, with the reason
  check('S3 setup: no PIN set', !A.hasPin());
  const t1 = tm.create({ goal: 'buy a mug', source: 'mcp', kind: 'delegated' });
  await until(() => tm.pendingPurchase(t1.id));
  check('S3 setup: the purchase waits for approval, and (no PIN, nothing marked) the cockpit form could set the first PIN', tm.pendingPurchase(t1.id) && A.firstPinOverHttpAllowed(tm));
  const w1 = await wait(t1.id);
  await until(() => results.has(t1.id));
  check('S3: no PIN + an instant decline -> the purchase is denied (was: left open for the first-PIN route)', results.get(t1.id)?.decision === 'denied' && !tm.pendingPurchase(t1.id), { w1, r: results.get(t1.id) });
  check('S3: the task is told to run `autopilot pin set` in the user\'s own terminal', /autopilot pin set/.test(results.get(t1.id)?.reason ?? '') && /autopilot pin set/.test(JSON.stringify(w1)), w1);
  check('S3: the client was asked once (instant decline), nothing was approved', asked === 1 && results.get(t1.id)?.decision !== 'approved', asked);
  check('S3: no open purchase is left for the first-PIN route', !A.firstPinOverHttpAllowed(tm));

  // 1b. a client with no elicitation at all (Cursor), and an agent that never waits for the task: marked up front
  {
    const { server: s2, shutdown: down2 } = createAutopilotMcp();
    const [c2a, c2b] = InMemoryTransport.createLinkedPair();
    await s2.connect(c2a);
    const cursor = new Client({ name: 'cursor', version: '1' });
    await cursor.connect(c2b);
    const out = (await cursor.callTool({ name: 'autopilot_do', arguments: { goal: 'buy a mug', wait: 0 } })) as { content: { text?: string }[] };
    const id = String(JSON.parse(out.content.map((c) => c.text ?? '').join('')).task_id ?? '');
    let everPending = false;
    await until(() => { everPending ||= tm.pendingPurchase(id); return results.has(id); });
    check('S3: a client with no elicitation: its task\'s purchase is denied the moment it is raised, never pending (was: open until someone polled)', results.get(id)?.decision === 'denied' && /autopilot pin set/.test(results.get(id)?.reason ?? '') && !everPending, { id, r: results.get(id), everPending });
    await cursor.close().catch(() => {});
    await down2().catch(() => {});
  }

  // 1c. the race: the agent's shell sets the first PIN while the purchase waits, before the MCP reports "cannot ask"
  {
    const t = tm.create({ goal: 'buy a mug (race)', source: 'mcp', kind: 'delegated' });
    await until(() => tm.pendingPurchase(t.id));
    check('S3 race setup: unmarked purchase pending, first-PIN window open', A.firstPinOverHttpAllowed(tm));
    A.setPin('agent-set-1');
    tm.noteFirstPinSet?.(); // what /api/pin does after a first PIN (server/main.ts)
    const info0 = JSON.parse(fs.readFileSync(paths.serverJson, 'utf8')) as { url: string };
    const r = await fetch(`${info0.url}/api/hands/no-ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ taskId: t.id, id: tm.get(t.id)!.question!.id }) }).then((x) => x.json()) as { denied?: boolean };
    await until(() => results.has(t.id));
    check('S3 race: a first PIN set over HTTP while the purchase waited -> the late "cannot ask" report still denies it (was: approvable with that PIN)', r.denied === true && results.get(t.id)?.decision === 'denied' && /cannot tell that the user set it/.test(results.get(t.id)?.reason ?? ''), { r, res: results.get(t.id) });
    fs.rmSync(A.PIN_FILE()); // back to "no PIN" for the next part
  }

  // 2. a PIN is set, the same client: waits on the approval page, but is marked (never opens the first-PIN window)
  const set = A.setPin('m6-pin-Abc');
  check('S3 setup: PIN set', set.ok, set);
  const t2 = tm.create({ goal: 'buy another mug', source: 'mcp', kind: 'delegated' });
  await until(() => tm.pendingPurchase(t2.id));
  const w2 = await wait(t2.id);
  check('S3: with a PIN, the purchase from a client that cannot ask waits for the user on the approval page', w2.state === 'needs_user' && tm.pendingPurchase(t2.id), w2);
  check('S3: ... and is marked as one the user was not shown (was: not tracked)', tm.pendingPurchaseNoAsk?.(t2.id) === true && !A.firstPinOverHttpAllowed(tm));
  // anyone may call the route, but it only denies: an approval needs the PIN on /api/hands/resolve as before
  const info = JSON.parse(fs.readFileSync(paths.serverJson, 'utf8')) as { url: string };
  const post = (p: string, body: unknown) => fetch(info.url + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (x) => ({ status: x.status, j: await x.json() as Record<string, unknown> }));
  const noPin = await post('/api/hands/resolve', { taskId: t2.id, id: tm.get(t2.id)!.question!.id, decision: 'approve' });
  check('S3: approving it without the PIN is still refused', noPin.status === 403 && tm.pendingPurchase(t2.id), noPin);
  await tm.cancel(t2.id);

  // 3. a pending purchase nobody answers expires, and the task is told why
  process.env.AUTOPILOT_PURCHASE_APPROVAL_MS = '400';
  const t3 = tm.create({ goal: 'buy a third mug', source: 'user', kind: 'delegated' });
  await until(() => tm.pendingPurchase(t3.id));
  check('S3 setup: purchase pending', tm.pendingPurchase(t3.id));
  await until(() => results.has(t3.id), 3000);
  check('S3: an unanswered purchase is denied after the time limit (was: open until someone answers)', results.get(t3.id)?.decision === 'denied' && !tm.pendingPurchase(t3.id), results.get(t3.id));
  check('S3: ... with the reason (the limit and where it is set)', /nobody approved it within/.test(results.get(t3.id)?.reason ?? '') && /purchaseApprovalMinutes/.test(results.get(t3.id)?.reason ?? ''), results.get(t3.id));
  await until(() => tm.get(t3.id)?.state === 'done');
  check('S3: the task goes on and ends (the operator saw the denial)', tm.get(t3.id)?.state === 'done' && /not paid/.test(tm.get(t3.id)?.summary ?? ''), tm.get(t3.id));
  // a purchase answered in time is not denied later by the timer
  process.env.AUTOPILOT_PURCHASE_APPROVAL_MS = '600';
  const t4 = tm.create({ goal: 'buy a fourth mug', source: 'user', kind: 'delegated' });
  await until(() => tm.pendingPurchase(t4.id));
  tm.resolveApproval(tm.get(t4.id)!.question!.id, 'denied');
  await sleep(900);
  check('S3: an answered purchase keeps its answer (the timer is cleared)', results.get(t4.id)?.decision === 'denied' && results.get(t4.id)?.reason === undefined, results.get(t4.id));
  delete process.env.AUTOPILOT_PURCHASE_APPROVAL_MS;

  await client.close().catch(() => {});
  await shutdown().catch(() => {});
  srv.close();
}

// ---------------------------------------------------------------- S5-S7: page truth (headless Chromium)
const R = await import('./oracles-repro.js');
const PT = await import('./page-truth.js');
let browser: import('playwright-core').Browser | null = null;
try { browser = await R.launchHeadless(); } catch (e) { console.log(`SKIP  m6 page checks: ${(e as Error).message.split('\n')[0]}`); }
if (browser) {
  const ctx = await browser.newContext();
  const tabA = await ctx.newPage();
  const tabB = await ctx.newPage();
  PT._setTruthPages(async () => tabA);
  const judge = async (tool: string, input: Record<string, unknown>) => (await PT.judgeInput('m6', `mcp__playwright__${tool}`, input)).truth as { state: string; finalPay?: boolean; names?: string[]; why?: string };

  // S5 stays open: the current tab is judged first, as before; a background tab does not change it
  await tabA.setContent('<!doctype html><title>Shop</title><button id="go">Next</button>');
  await tabB.setContent('<!doctype html><title>Checkout</title><form onsubmit="return false"><button id="go" type="submit">Place order</button></form>');
  let t = await judge('browser_click', { target: '#go', element: 'Next' });
  check('S5 (open): a click in the current tab is judged on that tab, not on a stale background tab', t.state === 'resolved' && t.finalPay === false, t);

  // S6: every name reaches the risky-word check
  const tools = Array.from({ length: 10 }, (_, i) => (i === 7 ? '<button>Delete account</button>' : `<button aria-label="Tool ${i}">Icon ${i}</button>`)).join('');
  await tabA.setContent(`<!doctype html><title>Settings</title><div id="bar" style="display:flex;gap:4px">${tools}</div>`);
  t = await judge('browser_click', { target: '#bar', element: 'Toolbar' });
  check('S6: a container click lists every control\'s name, "Delete account" included (was: the first six names only)', t.state === 'resolved' && (t.names ?? []).includes('Delete account'), t);

  // S7: more than 8 matches = unresolved; a replay step is judged on its own scope
  const items = Array.from({ length: 12 }, (_, i) => `<li>Item ${i + 1} <button></button></li>`).join('');
  await tabA.setContent(`<!doctype html><title>List</title><form onsubmit="return false"><button type="submit">Place order</button></form><ul>${items}</ul>`);
  t = await judge('browser_click', { target: 'li button', element: 'a button' });
  check('S7: a selector matching 12 elements is unresolved (was: the first 8 judged, the rest never)', t.state === 'unresolved' && /more than 8/.test(t.why ?? ''), t);
  const step = { kind: 'click', target: { role: 'button', name: '', frames: [{ origin: 'about:blank' }], within: { role: 'listitem', text: '{{task.item}}' } } };
  const input: Record<string, unknown> = { element: 'button in listitem' };
  await PT.replayTruth(input, tabA, step, '', 1000, (s) => s.replace('{{task.item}}', 'Item 7'));
  t = await judge('browser_click', input);
  check('S7: a nameless replay step in its listitem is judged on that one button, not on "Place order" elsewhere (was: final pay, the replay stopped)', t.state === 'resolved' && t.finalPay === false, t);
  check('S7: ... and the gate refuses nothing it should not: the step judged is that listitem\'s button only', t.state === 'resolved' && (t.names ?? []).length === 0, t);
  const step2 = { kind: 'click', target: { role: 'button', name: '', frames: [{ origin: 'about:blank' }] } };
  let err = '';
  try { await PT.replayTruth({ element: 'a button' }, tabA, step2, '', 600); } catch (e) { err = (e as Error).message; }
  check('S7: a nameless replay step with no scope matches 13 buttons: a failed (repairable) step, like replay\'s own "ambiguous" (was: the first 8 judged)', /more than 8/.test(err), err);
  const step3 = { kind: 'click', target: { role: 'button', name: '', frames: [{ origin: 'about:blank' }], within: { role: 'listitem', text: 'Item 1' } } }; // Item 1, 10, 11, 12
  err = '';
  try { await PT.replayTruth({ element: 'a button' }, tabA, step3, '', 600); } catch (e) { err = (e as Error).message; }
  check('S7: a scope that matches several listitems is not judged as their union (replay needs exactly one)', /4 listitem elements match/.test(err), err);

  PT._setTruthPages(null);
  await browser.close().catch(() => {});
}

fs.rmSync(home, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
