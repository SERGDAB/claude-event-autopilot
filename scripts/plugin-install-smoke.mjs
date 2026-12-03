#!/usr/bin/env node
// P2 (B1): first-run test of the zero-install plugin launcher, like a fresh plugin install without node_modules.
//   node scripts/plugin-install-smoke.mjs [<fresh copy dir>]
// Exports HEAD (git archive) into a temp dir unless a dir is given, then starts plugin/bin/autopilot-mcp.mjs there as
// an MCP client would, with an empty CLAUDE_PLUGIN_DATA. Expects: an instant initialize with one setup tool, `npm ci`
// in the data dir (network, 1-2 min), tools/list_changed, the full tool list, then a hands session on the demo shop
// (PAY_PORT=8099 node demo/serve.mjs). A second start must be instant.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-plugin-'));
const fresh = process.argv[2] ? path.resolve(process.argv[2]) : path.join(tmp, 'plugin-root');
if (!process.argv[2]) { fs.mkdirSync(fresh); execSync(`git archive HEAD | tar -x -C "${fresh.replace(/\\/g, '/')}"`, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' ? 'bash' : '/bin/sh' }); }
const data = path.join(tmp, 'plugin-data');
const home = path.join(tmp, 'home');
const SHOP = process.env.SHOP_URL ?? 'http://nordic-mugs.localhost:8088/';

let failures = 0;
const check = (name, cond, extra) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 400) : ''}`); if (!cond) failures++; };
const txt = (r) => (r.content ?? []).map((c) => c.text ?? '').join('\n');

async function start() {
  const env = { ...process.env, CLAUDE_PLUGIN_ROOT: fresh, CLAUDE_PLUGIN_DATA: data, AUTOPILOT_HOME: home, AUTOPILOT_PORT: '0', AUTOPILOT_NO_OPEN: '1' };
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(fresh, 'plugin', 'bin', 'autopilot-mcp.mjs')], env, stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', (d) => { stderr += d; if (process.env.VERBOSE) process.stderr.write(d); });
  const client = new Client({ name: 'plugin-install-smoke', version: '1.0.0' });
  let changed = null;
  const listChanged = new Promise((r) => { changed = r; });
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => changed());
  const t0 = Date.now();
  await client.connect(transport);
  return { client, ms: Date.now() - t0, listChanged, stderr: () => stderr };
}

let daemonPid = null;
try {
  const a = await start();
  check(`initialize answered at once (${a.ms} ms)`, a.ms < 5000);
  const first = await a.client.listTools();
  const installing = first.tools.length === 1 && first.tools[0].name === 'autopilot_setup_status';
  check('while installing: only autopilot_setup_status', installing || first.tools.some((t) => t.name === 'hands_start'), first.tools.map((t) => t.name));
  if (installing) {
    const s = await a.client.callTool({ name: 'autopilot_setup_status', arguments: {} });
    check('setup status explains (progress or ready)', /installing|checking|waiting|ready/i.test(txt(s)), txt(s));
    const t0 = Date.now();
    await Promise.race([a.listChanged, new Promise((_, rej) => setTimeout(() => rej(new Error('no list_changed within 5 min\n' + a.stderr().slice(-2000))), 300_000))]);
    check(`tools/list_changed after install (${Math.round((Date.now() - t0) / 1000)} s)`, true);
  }
  const full = await a.client.listTools();
  check('full tool list after hand-over', ['hands_start', 'browser_act', 'autopilot_do'].every((n) => full.tools.some((t) => t.name === n)), full.tools.map((t) => t.name));
  check('node_modules linked into the plugin root', fs.existsSync(path.join(fresh, 'node_modules', 'tsx', 'package.json')));
  const shopUp = await fetch(SHOP).then((r) => r.ok).catch(() => false);
  if (shopUp) {
    const st = JSON.parse(txt(await a.client.callTool({ name: 'hands_start', arguments: { goal: 'plugin install smoke: read the shop' } })));
    daemonPid = JSON.parse(fs.readFileSync(path.join(home, 'server.json'), 'utf8')).pid;
    await a.client.callTool({ name: 'browser_navigate', arguments: { url: SHOP } });
    const snap = await a.client.callTool({ name: 'browser_snapshot', arguments: {} });
    check('hands session works from the fresh install', /\[ref=e\d+\]/.test(txt(snap)), txt(snap).slice(0, 200));
    await a.client.callTool({ name: 'hands_finish', arguments: { summary: 'install smoke ok' } });
    void st;
  } else console.log('SKIP  hands session (demo shop not running)');
  await a.client.close();

  const b = await start();
  const again = await b.client.listTools();
  check(`second start instant with full tools (${b.ms} ms)`, b.ms < 5000 && again.tools.some((t) => t.name === 'hands_start'));
  await b.client.close();
} catch (e) {
  check('no exception', false, String(e?.stack ?? e));
} finally {
  // D1: the hand-over starts the daemon too (the MCP server lists its builder tools), even without a hands session
  try { daemonPid ??= JSON.parse(fs.readFileSync(path.join(home, 'server.json'), 'utf8')).pid; } catch { /* never started */ }
  if (daemonPid) { try { process.kill(daemonPid); } catch { /* gone */ } }
}
console.log(failures ? `\n${failures} FAILED (${tmp})` : `\nall passed (${tmp})`);
process.exit(failures ? 1 : 0);
