// P2 (B1): hands mode with a fake browser and the real TaskManager, guard, gate, vault, wallet and purchase gate.
// Plain script: npx tsx server/hands.test.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.AUTOPILOT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-hands-'));
process.env.AUTOPILOT_WALLET_KEYSTORE = 'file';
process.env.AUTOPILOT_HANDS_NO_REGISTER = '1';
const { createHands, parseSnapshot, compactSnapshot, handsRoutes } = await import('./hands.js');
const express = (await import('express')).default;
const { createTaskManager } = await import('./tasks.js');
const { withTaskRunners, registerRunner } = await import('./runtime.js');
const { createBus } = await import('./bus.js');
const { createRedactor } = await import('./redact.js');
const { vaultSet } = await import('./vault.js');
const { registerHooks } = await import('./hooks.js');
const { paths } = await import('./config.js');
const { upsertCodexToml, upsertCursorJson } = await import('../cli/commands/install.js');
import type { Operator } from './types.js';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 400) : ''}`);
  if (!cond) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- a fake browser (Playwright MCP shapes) ----------
let url = 'http://shop.test/';
let buttons = ['Add to cart'];
let extra: string[] = [];
const calls: { tool: string; args: Record<string, unknown> }[] = [];
const snapText = () => [
  '### Page', `- Page URL: ${url}`, '- Page Title: Test Shop', '### Snapshot', '```yaml',
  '- generic [active] [ref=e1]:',
  '  - textbox "Password" [ref=e2]',
  ...buttons.map((b, i) => `  - button "${b}" [ref=e${i + 3}] [cursor=pointer]`),
  ...extra,
  '```',
].join('\n');
const browser = {
  async call(tool: string, args: Record<string, unknown>) {
    calls.push({ tool, args });
    if (tool === 'browser_navigate') url = String(args.url);
    if (tool === 'browser_snapshot') return { content: [{ type: 'text', text: snapText() }] };
    const typed = typeof args.text === 'string' ? `\ntyped: ${args.text}` : '';
    return { content: [{ type: 'text', text: `### Ran Playwright code\n\`\`\`js\nawait page.getByRole('x').click();\n\`\`\`\n### Page\n- Page URL: ${url}${typed}` }] };
  },
  async pageText() { return { url, title: 'Test Shop', text: 'Order summary\nTotal: 288 kr\nPlace order' }; },
  async front() { calls.push({ tool: 'front', args: {} }); },
  async interrupt() {},
};
const browserCalls = (tool: string) => calls.filter((c) => c.tool === tool);

// ---------- wiring like index.ts ----------
const redactor = createRedactor();
const bus = createBus(redactor);
const opTexts: string[] = [];
const fakeOperator: Operator = {
  async runTask(ctl) { ctl.finish('operator ran'); },
  sendUserText(t) { opTexts.push(t); },
  async interrupt() {}, setCareful() {}, async close() {},
};
const operator = withTaskRunners(fakeOperator);
const tm = createTaskManager({ bus, operator });
const hands = createHands({ bus, redactor, tm, browser, careful: () => false, heartbeatMs: 60_000, idleMs: 60_000, tickMs: 50 });
registerRunner(hands.runner);

const seenUse: { name: string; input: Record<string, unknown> }[] = [];
const seenResults: unknown[] = [];
let started = 0; let ended: { modelCalls: number } | null = null;
registerHooks({
  onTaskStart: () => { started++; },
  onToolUse: (_t, _id, name, input) => { seenUse.push({ name, input }); },
  onToolResult: (_t, _id, block) => { seenResults.push(block); },
  onTaskEnd: (_task, stats) => { ended = stats; },
});

async function run(taskId: string, handle: string | undefined, tool: string, input: Record<string, unknown> = {}): Promise<any> {
  const r = hands.call(taskId, handle, tool, input);
  if ('error' in r) return r.error;
  const res = await hands.waitJob(r.callId, 5000, handle);
  if (!res || !res.done) throw new Error(`${tool} did not finish`);
  return res.result;
}
const txt = (r: any): string => r.content.map((c: { text?: string }) => c.text ?? '').join('\n');

// ---------- snapshot parsing ----------
{
  const s = parseSnapshot(snapText());
  check('snapshot refs parsed', s.refs.get('e3')?.role === 'button' && s.refs.get('e3')?.name === 'Add to cart' && s.url === url);
  const c = compactSnapshot(s);
  check('compact snapshot drops cursor hints and is framed as untrusted', !c.includes('[cursor=pointer]') && /untrusted/.test(c));
  const f = parseSnapshot('```yaml\n- button "Say \\"hi\\"" [ref=f1e5]\n```');
  check('escaped names and frame refs', f.refs.get('f1e5')?.name === 'Say "hi"');
}

// ---------- no session ----------
{
  const r = await run('t_nope', 'x', 'browser_snapshot');
  check('calls without a hands session are refused', !!r.isError && /hands_start/.test(txt(r)), txt(r));
}

// ---------- start ----------
const s1 = await hands.start({ goal: 'Buy a mug on shop.test', site: 'shop.test', waitMs: 3000 });
check('hands_start creates a running task (source mcp)', s1.state === 'running' && tm.get(s1.task_id)?.source === 'mcp', s1);
check('onTaskStart fired for the hands task', started === 1);
check('wrong handle refused', /another Claude session/.test(txt(await run(s1.task_id, 'wrong', 'browser_snapshot'))));
const H = (tool: string, input: Record<string, unknown> = {}) => run(s1.task_id, s1.handle, tool, input);

{
  const r = await H('browser_navigate', { url: 'http://shop.test/' });
  check('navigate allowed', !r.isError, txt(r));
  const snap = await H('browser_snapshot');
  check('snapshot returned compact with refs', /\[ref=e3\]/.test(txt(snap)) && !/cursor=pointer/.test(txt(snap)), txt(snap));
  check('onToolUse got Playwright tool names', seenUse.some((u) => u.name === 'mcp__playwright__browser_navigate'));
}

// ---------- vault ----------
vaultSet('shop.test', 'password', 'S3cret-Pass!x');
{
  seenUse.length = 0;
  const r = await H('browser_act', { action: 'fill', ref: 'e2', value: '{{vault:shop.test/password}}' });
  const typed = browserCalls('browser_type').at(-1);
  check('vault placeholder substituted for the browser only', typed?.args.text === 'S3cret-Pass!x', typed);
  check('hook saw the placeholder, not the value', seenUse.some((u) => u.input.text === '{{vault:shop.test/password}}') && !JSON.stringify(seenUse).includes('S3cret'));
  check('result scrubbed', !txt(r).includes('S3cret') && !JSON.stringify(seenResults).includes('S3cret'), txt(r));
  check('gate got the page\'s element name', typed?.args.element === 'textbox "Password"', typed?.args);
}
{
  url = 'http://evil.test/login'; // a click took us elsewhere
  const n = browserCalls('browser_type').length;
  const r = await H('browser_act', { action: 'fill', ref: 'e2', value: '{{vault:shop.test/password}}' });
  check('vault value refused on another origin (live page domain)', !!r.isError && browserCalls('browser_type').length === n, txt(r));
  url = 'http://shop.test/';
}

// ---------- refs, role+name, keys ----------
{
  check('unknown ref refused', /not on the page now/.test(txt(await H('browser_act', { action: 'click', ref: 'e99' }))));
  check('role + substring name refused', /no element matches/.test(txt(await H('browser_act', { action: 'click', role: 'button', name: 'Add' }))));
  const r = await H('browser_act', { action: 'click', role: 'button', name: 'add to cart' });
  check('role + exact name clicks the resolved ref', !r.isError && browserCalls('browser_click').at(-1)?.args.target === 'e3', txt(r));
  check('Space is not an allowed key', /press supports/.test(txt(await H('browser_act', { action: 'press', key: ' ' }))));
}

// ---------- purchase gate ----------
buttons = ['Add to cart', 'Place order · 288 kr'];
url = 'http://shop.test/checkout';
{
  const n = browserCalls('browser_click').length;
  const r = await H('browser_act', { action: 'click', ref: 'e4' });
  check('final pay click refused without request_purchase', !!r.isError && /request_purchase/.test(txt(r)) && browserCalls('browser_click').length === n, txt(r));
  const e = await H('browser_act', { action: 'press', key: 'Enter' });
  check('Enter refused next to a final-pay button', !!e.isError && /Enter could submit/.test(txt(e)), txt(e));
  const c = await H('browser_act', { action: 'fill', ref: 'e2', value: '{{card:default/number}}' });
  check('card placeholder refused without an approved purchase', !!c.isError && !browserCalls('browser_type').some((x) => /card/.test(String(x.args.text))), txt(c));
}

// ---------- request_purchase: pending purchase, no approval without the PIN ----------
{
  const r = hands.call(s1.task_id, s1.handle, 'request_purchase', { merchant: 'shop.test', items: [{ name: 'Mug', qty: 1, price: 249 }], shipping: 39, total: 288, currency: 'NOK', payment: 'card' });
  check('request_purchase started', 'callId' in r, r);
  await sleep(300);
  const p: any = hands.pending(s1.task_id)!;
  check('pending purchase visible with page facts', p.state === 'needs_user' && p.isPurchase && p.purchase?.total === 288 && (p.page?.lines.length ?? 0) > 0, p);
  const busy = await run(s1.task_id, s1.handle, 'browser_snapshot');
  check('calls refused while an action is in flight', /still running/.test(txt(busy)), txt(busy));
  check('answer approve without PIN refused', tm.answer(s1.task_id, 'approve') === 'pin_required');
  check('deny works without PIN', tm.answer(s1.task_id, 'deny') === true);
  const res: any = 'callId' in r ? await hands.waitJob((r as any).callId, 3000, null) : null;
  check('purchase not approved after deny', !!res && res.done && /NOT approved/.test(txt(res.result)), res);
}
buttons = ['Add to cart'];

// ---------- C2: an unnamed clickable whose text says Place order ----------
extra = ['  - generic [ref=e9] [cursor=pointer]:', '    - generic: Place order'];
url = 'http://shop.test/checkout';
{
  const n = browserCalls('browser_click').length;
  const r = await H('browser_act', { action: 'click', ref: 'e9' });
  check('unnamed clickable with pay text refused (purchase gate sees its text)', !!r.isError && /request_purchase/.test(txt(r)) && browserCalls('browser_click').length === n, txt(r));
  const e = await H('browser_act', { action: 'press', key: 'Enter' });
  check('Enter refused next to an unnamed pay element', !!e.isError, txt(e));
}
extra = [];
url = 'http://shop.test/';

// ---------- C1: answers are bound to the question id ----------
{
  const app = express(); app.use(express.json()); handsRoutes(hands, tm)(app);
  const srv = app.listen(0); const port = (srv.address() as { port: number }).port;
  const post = (body: unknown) => fetch('http://127.0.0.1:' + port + '/api/hands/resolve', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (x) => ({ status: x.status, j: await x.json() as any }));
  const r = hands.call(s1.task_id, s1.handle, 'browser_handoff', { instructions: 'Solve the check in the window' });
  await sleep(200);
  const qid = tm.get(s1.task_id)!.question!.id;
  const stale = await post({ taskId: s1.task_id, id: 'ask_other', text: 'Done' });
  check('answer to a stale question id is refused', stale.status === 409, stale);
  const ok = await post({ taskId: s1.task_id, id: qid, text: 'Done' });
  check('answer by the current question id works', ok.status === 200 && ok.j.ok === true, ok);
  if ('callId' in r) await hands.waitJob((r as any).callId, 3000, null);
  srv.close();
}
url = 'http://shop.test/';

// ---------- hand-off ----------
{
  const bad = await H('browser_handoff', { instructions: 'Please type your PIN code here' });
  check('hand-off asking for a PIN refused', !!bad.isError && /never ask/.test(txt(bad)), txt(bad));
  const r = hands.call(s1.task_id, s1.handle, 'browser_handoff', { instructions: 'Log in to shop.test in the Autopilot window' });
  await sleep(200);
  check('hand-off brings the window to front and waits for the user', browserCalls('front').length >= 1 && tm.get(s1.task_id)?.state === 'needs_user');
  check('pending shows the hand-off question', hands.pending(s1.task_id)?.question?.kind === 'handoff');
  tm.answer(s1.task_id, 'Done');
  const res: any = 'callId' in r ? await hands.waitJob((r as any).callId, 3000, null) : null;
  check('hand-off returns the answer', !!res && res.done && /Done/.test(txt(res.result)), res);
}

// ---------- profile placeholder ----------
fs.writeFileSync(paths.profile, '# Profile\n- Name: Test Person\n- Shipping address: Example Street 1\n- Phone: (leave empty)\n');
{
  await H('browser_act', { action: 'fill', ref: 'e2', value: '{{profile.name}}' });
  check('profile placeholder filled after the gate', browserCalls('browser_type').at(-1)?.args.text === 'Test Person');
  const r = await H('browser_act', { action: 'fill', ref: 'e2', value: '{{profile.phone}}' });
  check('empty profile field refused', !!r.isError && /profile has no/.test(txt(r)), txt(r));
  const a = await H('browser_act', { action: 'fill', ref: 'e2', value: '{{profile.address}}' });
  check('profile field by label word', !a.isError && browserCalls('browser_type').at(-1)?.args.text === 'Example Street 1', txt(a));
}

// ---------- cockpit chat goes to the hands model, not a second operator ----------
{
  operator.sendUserText('use the blue one');
  const r = await H('browser_snapshot');
  check('cockpit chat routed to the hands session', opTexts.length === 0 && /use the blue one/.test(txt(r)), txt(r));
}

// ---------- finish ----------
{
  const r = await H('hands_finish', { summary: 'Looked around', data: { ok: true } });
  check('hands_finish ends the task', !r.isError && tm.get(s1.task_id)?.state === 'done', txt(r));
  await sleep(100);
  check('onTaskEnd fired with stats', !!ended && (ended as { modelCalls: number }).modelCalls > 5, ended);
  check('calls after finish refused', /hands_start/.test(txt(await H('browser_snapshot'))));
}

// ---------- delegate tasks still go to the operator ----------
{
  const t = tm.create({ goal: 'delegate', source: 'mcp', kind: 'delegated' });
  await sleep(100);
  check('non-hands task runs on the operator', tm.get(t.id)?.state === 'done' && tm.get(t.id)?.summary === 'operator ran');
}

// ---------- heartbeat: Claude Code gone -> cancelled ----------
{
  const h2 = createHands({ bus, redactor, tm, browser, heartbeatMs: 200, idleMs: 60_000, tickMs: 50 });
  const off = registerRunner(h2.runner);
  const s2 = await h2.start({ goal: 'heartbeat', waitMs: 3000 });
  await sleep(600);
  check('no heartbeat -> session cancelled', tm.get(s2.task_id)?.state === 'cancelled', tm.get(s2.task_id)?.state);
  off(); h2.close();
}

// ---------- install helpers ----------
{
  const toml = '[model]\nname = "x"\n\n[mcp_servers.autopilot]\ncommand = "old"\n\n[mcp_servers.autopilot.env]\nA = "1"\n\n[mcp_servers.other]\ncommand = "y"\n';
  const once = upsertCodexToml(toml, 'C:\\ap\\plugin\\bin\\autopilot-mcp.mjs');
  const twice = upsertCodexToml(once, 'C:\\ap\\plugin\\bin\\autopilot-mcp.mjs');
  check('codex toml: replaced our table, kept others, idempotent', once === twice && (once.match(/\[mcp_servers\.autopilot\]/g) ?? []).length === 1 && once.includes('[mcp_servers.other]') && !once.includes('"old"') && once.includes('tool_timeout_sec = 120') && once.includes('"C:\\\\ap\\\\plugin'), once);
  check('codex toml: appended to an empty file', upsertCodexToml('', '/x').startsWith('[mcp_servers.autopilot]'));
  const cj = JSON.parse(upsertCursorJson('{"mcpServers":{"a":{"command":"b"}}}', '/x/l.mjs'));
  check('cursor json keeps other servers', cj.mcpServers.a.command === 'b' && cj.mcpServers.autopilot.args[0] === '/x/l.mjs');
}

hands.close();
console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
