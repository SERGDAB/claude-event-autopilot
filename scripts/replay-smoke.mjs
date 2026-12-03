#!/usr/bin/env node
// P2 (D1): live smoke of what /autopilot:try shows, without a model: the plugin MCP server against a fresh daemon.
//   node scripts/replay-smoke.mjs
// autopilot_demo starts the bundled shops; run 1 adds a mug to the cart by hand in hands mode (a flow is learned);
// run 2 gets the knownFlow hint from hands_start, replays it with flow_run, and hands_finish reports "saved by replay".
// Temp AUTOPILOT_HOME, own daemon on a free port; a Chrome/Edge window opens. Nothing touches real sites.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-replay-smoke-'));
let failures = 0;
const check = (name, cond, extra) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 600) : ''}`); if (!cond) failures++; };
const txt = (r) => (r.content ?? []).map((c) => c.text ?? '').join('\n');
const env = { ...process.env, AUTOPILOT_HOME: home, AUTOPILOT_PORT: '0', AUTOPILOT_NO_OPEN: '1' };
const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'bin', 'autopilot.mjs'), 'mcp'], env, stderr: 'pipe' });
let stderr = '';
transport.stderr?.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
const client = new Client({ name: 'replay-smoke', version: '1.0.0' });
const call = async (name, args = {}) => client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
const timer = setTimeout(() => { console.error('timeout\n' + stderr); process.exit(3); }, 300_000);
let daemonPid = null;
try {
  await client.connect(transport);
  const d = JSON.parse(txt(await call('autopilot_demo')));
  const shop = d.shops?.['nordic-mugs'];
  check('autopilot_demo starts the shops', !!shop && (await fetch(shop.replace('nordic-mugs.localhost', '127.0.0.1')).then((r) => r.ok).catch(() => false)), d);
  daemonPid = JSON.parse(fs.readFileSync(path.join(home, 'server.json'), 'utf8')).pid;
  const goal = `Add one Fjord Blue Mug to the cart on ${shop} and report the cart count.`;

  // run 1: by hand
  const t1 = Date.now();
  const s1 = JSON.parse(txt(await call('hands_start', { goal, site: 'nordic-mugs.localhost' })));
  check('run 1 has no known flow', !s1.knownFlow, s1);
  await call('browser_navigate', { url: shop });
  await call('browser_snapshot');
  const click = await call('browser_act', { action: 'click', role: 'button', name: 'Add Fjord Blue Mug to cart' });
  check('run 1 click', !click.isError, txt(click));
  const cart = await call('browser_find', { text: 'Cart' });
  check('run 1 cart shows 1', /Cart 1/.test(txt(cart)), txt(cart));
  const f1 = await call('hands_finish', { summary: 'Added one Fjord Blue Mug; cart count 1.', data: { cart: 1 } });
  check('run 1 finished', !f1.isError, txt(f1));
  const ms1 = Date.now() - t1;
  // the flow compiles at task end
  let flows = [];
  for (let i = 0; i < 40 && !flows.length; i++) {
    await new Promise((r) => setTimeout(r, 250));
    try { flows = fs.readdirSync(path.join(home, 'flows'), { recursive: true }).filter((f) => String(f).endsWith('.json')); } catch { /* not yet */ }
  }
  check('run 1 taught a flow', flows.length > 0, flows);

  // run 2: replay
  const t2 = Date.now();
  const s2 = JSON.parse(txt(await call('hands_start', { goal, site: 'nordic-mugs.localhost' })));
  check('run 2 hands_start names the known flow', /flow_run/.test(s2.knownFlow ?? '') && !/mcp__autopilot__|finish_task/.test(s2.knownFlow ?? ''), s2);
  const args = JSON.parse((s2.knownFlow ?? '').match(/flow_run\((\{.*?\})\)/)?.[1] ?? '{}');
  // a fresh browser tab state: the demo cart lives in sessionStorage, so the replayed click makes it "In cart (2)" or 1
  const fr = await call('flow_run', args);
  check('flow_run replays every step', !fr.isError && /Replayed (\d+)\/\1 steps/.test(txt(fr)), txt(fr));
  check('flow_run reply is worded for hands mode', !/finish_task|mcp__autopilot__/.test(txt(fr)), txt(fr));
  const f2 = await call('hands_finish', { summary: 'Replayed: added one Fjord Blue Mug.', data: { cart: 1 } });
  const ms2 = Date.now() - t2;
  check('run 2 result says "saved by replay"', /saved by replay: /.test(txt(f2)), txt(f2));
  console.log(`run 1: ${Math.round(ms1 / 1000)} s; run 2: ${Math.round(ms2 / 1000)} s\n${txt(f2).split('\n').find((l) => /saved by replay/.test(l)) ?? ''}`);
  const w = JSON.parse(txt(await call('autopilot_wait', { task_id: s2.task_id, seconds: 5 })));
  check('autopilot_wait carries savedByReplay', /saved by replay/.test(w.savedByReplay ?? ''), w);
} catch (e) {
  check('no exception', false, String(e?.stack ?? e));
  console.error(stderr);
} finally {
  clearTimeout(timer);
  await client.close().catch(() => {});
  if (daemonPid) { try { process.platform === 'win32' ? execFileSync('taskkill', ['/PID', String(daemonPid), '/T', '/F'], { stdio: 'ignore' }) : process.kill(daemonPid); } catch { /* gone */ } }
  // the demo shops exit by themselves once the daemon is gone (DEMO_PARENT_PID); then the home can go
  if (!failures) for (let i = 0; i < 10; i++) { try { fs.rmSync(home, { recursive: true, force: true }); break; } catch { await new Promise((r) => setTimeout(r, 1000)); } }
}
console.log(failures ? `\n${failures} FAILED (home kept: ${home})` : '\nall passed');
process.exit(failures ? 1 : 0);
