#!/usr/bin/env node
// P2 (B1): live smoke test of the plugin MCP server against a real daemon and the demo shop.
//   PAY_PORT=8099 node demo/serve.mjs      (shop on http://nordic-mugs.localhost:8088/)
//   node scripts/mcp-smoke.mjs
// Uses a fresh temporary AUTOPILOT_HOME (own daemon on a free port, own browser profile; a Chrome/Edge window opens).
// The client declares elicitation and answers the prompts like a user would: approves a click, sets a test PIN, and
// approves a purchase request with it (no order is placed: nothing clicks Pay). Nothing touches real sites or data.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-mcp-smoke-'));
const SHOP = process.env.SHOP_URL ?? 'http://nordic-mugs.localhost:8088/';
const TEST_PIN = '482913-smoke';
fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ handsCareful: true })); // every click asks: exercises elicitation

let failures = 0;
const check = (name, cond, extra) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 500) : ''}`);
  if (!cond) failures++;
};
const txt = (r) => (r.content ?? []).map((c) => c.text ?? '').join('\n');

const r0 = await fetch(SHOP).catch(() => null);
if (!r0?.ok) { console.error(`demo shop not reachable at ${SHOP}; start it with: PAY_PORT=8099 node demo/serve.mjs`); process.exit(2); }

const env = { ...process.env, AUTOPILOT_HOME: home, AUTOPILOT_PORT: '0', AUTOPILOT_NO_OPEN: '1', AUTOPILOT_WALLET_KEYSTORE: 'file' };
const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'bin', 'autopilot.mjs'), 'mcp'], env, stderr: 'pipe' });
let stderr = '';
transport.stderr?.on('data', (d) => { stderr += d; });
const client = new Client({ name: 'mcp-smoke', version: '1.0.0' }, { capabilities: { elicitation: { form: {}, url: {} } } });

const elicitations = [];
client.setRequestHandler(ElicitRequestSchema, async (req) => {
  const p = req.params;
  elicitations.push(p.message);
  // URL mode = a purchase: act like the user on the Autopilot page (set the test PIN once, approve with it).
  if (p.mode === 'url') {
    const info = JSON.parse(fs.readFileSync(path.join(home, 'server.json'), 'utf8'));
    const H = { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' };
    setTimeout(async () => {
      await fetch(`${info.url}/api/pin`, { method: 'POST', headers: H, body: JSON.stringify({ pin: TEST_PIN }) }).catch(() => {});
      await fetch(`${info.url}/api/tasks/${encodeURIComponent(globalThis.__smokeTask)}/answer`, { method: 'POST', headers: H, body: JSON.stringify({ text: 'approve', pin: TEST_PIN }) }).catch(() => {});
    }, 300);
    return { action: 'accept' };
  }
  const props = Object.keys(p.requestedSchema?.properties ?? {});
  if (props.includes('repeat')) return { action: 'accept', content: { pin: TEST_PIN, repeat: TEST_PIN } };
  if (props.includes('pin')) return { action: 'accept', content: { decision: 'approve', pin: TEST_PIN } };
  if (props.includes('decision')) return { action: 'accept', content: { decision: 'approve' } };
  if (props.includes('result')) return { action: 'accept', content: { result: 'Done' } };
  return { action: 'decline' };
});

const timer = setTimeout(() => { console.error('timeout\n' + stderr.slice(-2000)); process.exit(3); }, 240_000);
let daemonPid = null;
try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  check('tools listed', ['hands_start', 'browser_navigate', 'browser_snapshot', 'browser_act', 'request_purchase', 'hands_finish', 'autopilot_do', 'autopilot_wait', 'autopilot_answer'].every((n) => names.includes(n)), names);
  check('annotations', tools.find((t) => t.name === 'browser_snapshot')?.annotations?.readOnlyHint === true && tools.find((t) => t.name === 'browser_act')?.annotations?.destructiveHint === true);

  const st = await client.callTool({ name: 'hands_start', arguments: { goal: 'Smoke test: look at the mug shop and add one mug to the cart', site: 'nordic-mugs.localhost' } });
  const start = JSON.parse(txt(st));
  check('hands_start', start.state === 'running' && /^t_/.test(start.task_id), txt(st));
  globalThis.__smokeTask = start.task_id;

  const info = JSON.parse(fs.readFileSync(path.join(home, 'server.json'), 'utf8'));
  daemonPid = info.pid;
  const unauth = await fetch(`${info.url}/api/hands/status`);
  check('/api/hands without token is 401', unauth.status === 401, unauth.status);

  const nav = await client.callTool({ name: 'browser_navigate', arguments: { url: SHOP } });
  check('browser_navigate', !nav.isError && /nordic-mugs/.test(txt(nav)), txt(nav));
  const snap = await client.callTool({ name: 'browser_snapshot', arguments: {} });
  check('browser_snapshot has refs and products', /\[ref=e\d+\]/.test(txt(snap)) && /Fjord Blue Mug/.test(txt(snap)) && !/cursor=pointer/.test(txt(snap)), txt(snap).slice(0, 300));

  const click = await client.callTool({ name: 'browser_act', arguments: { action: 'click', role: 'button', name: 'Add Fjord Blue Mug to cart' } });
  check('click went through an approval prompt (elicitation)', !click.isError && elicitations.some((m) => /approval/i.test(m)), { r: txt(click), elicitations });
  const after = await client.callTool({ name: 'browser_find', arguments: { text: 'Cart' } });
  check('cart updated', /Cart 1/.test(txt(after)), txt(after));

  // purchase request: no PIN yet -> the user sets one in a prompt -> approves with it. No pay click follows.
  const pr = await client.callTool({ name: 'request_purchase', arguments: { merchant: 'nordic-mugs.localhost', items: [{ name: 'Fjord Blue Mug', qty: 1, price: 189 }], total: 189, currency: 'NOK', payment: 'card' } });
  check('purchase approved through the PIN prompt', !pr.isError && /Approved/.test(txt(pr)), txt(pr));
  check('purchase prompt showed the order and the page', elicitations.some((m) => /Autopilot asks to pay 189 NOK at nordic-mugs\.localhost/.test(m) && /Page: http/.test(m)), elicitations);
  check('the PIN never appears in a tool result', ![nav, snap, click, after, pr].some((r) => JSON.stringify(r).includes(TEST_PIN)));

  const fin = await client.callTool({ name: 'hands_finish', arguments: { summary: 'Smoke test: added one mug to the cart; did not pay.', data: { ok: true } } });
  check('hands_finish', !fin.isError, txt(fin));
  const w = await client.callTool({ name: 'autopilot_wait', arguments: { task_id: start.task_id, seconds: 5 } });
  check('task is done', JSON.parse(txt(w)).state === 'done', txt(w));
  const after2 = await client.callTool({ name: 'browser_snapshot', arguments: {} });
  check('calls after hands_finish are refused', after2.isError === true, txt(after2));
  const status = await client.callTool({ name: 'autopilot_status', arguments: {} });
  check('autopilot_status', /"hasPin": true/.test(txt(status)), txt(status));
  check('nothing but protocol on stdout (client stayed connected)', true);
} catch (e) {
  check('no exception', false, String(e?.stack ?? e));
  console.error(stderr.slice(-3000));
} finally {
  clearTimeout(timer);
  await client.close().catch(() => {});
  if (daemonPid) { try { process.kill(daemonPid); } catch { /* gone */ } }
}
console.log(failures ? `\n${failures} FAILED (home ${home})` : `\nall passed (home ${home})`);
process.exit(failures ? 1 : 0);
