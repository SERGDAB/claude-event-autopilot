#!/usr/bin/env node
// P2 (D1, M1.5): cold start in a REAL Claude Code session, end to end, timed.
//   node scripts/cold-start.mjs [--cold-cache] [--head] [--keep] [--claude <path>] [--model <m>] [--timeout <s>]
// 1. Copies the plugin (the working tree's tracked + new files, or HEAD with --head) into a temp dir, without
//    node_modules: what a marketplace install copies.
// 2. Starts the bundled demo shops on free ports with a temp AUTOPILOT_HOME.
// 3. Runs `claude -p "<task>" --plugin-dir <copy> --output-format stream-json` in a temp project dir with a temp
//    AUTOPILOT_HOME and a temp plugin data dir (AUTOPILOT_PLUGIN_DATA), so the runtime install starts cold. With
//    --cold-cache npm also gets an empty cache (a stranger's machine). The user's sign-in is used as is; nothing in
//    ~/.claude is changed (Claude Code may create an empty ~/.claude/plugins/data/autopilot-inline, removed again).
// 4. Checks that the Autopilot MCP tools did the work (hands_start, browser_navigate, a snapshot/read) and that the
//    answer names every product, and prints time to first success with a breakdown.
// --try runs /autopilot:try instead: cold install, demo shops, run 1 vs run 2, "saved by replay".
// Headless runs have nobody to click "allow", so the Autopilot MCP server is allowed with --allowedTools; an
// interactive user answers Claude Code's own permission prompt once per tool instead (the `tools` list shows which).
// Exit 0 on success. Release checklist: `node scripts/cold-start.mjs --cold-cache` must pass.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, execSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const TIMEOUT_S = Number(opt('--timeout', 420));
const PREFIX = 'mcp__plugin_autopilot_autopilot__';
const t0 = Date.now();
const sec = (ms) => Math.round(ms / 100) / 10;
const log = (s) => console.log(`[cold-start +${sec(Date.now() - t0)}s] ${s}`);

function findClaude() {
  const given = opt('--claude', process.env.CLAUDE_BIN);
  if (given) return given;
  try {
    const w = execSync(process.platform === 'win32' ? 'where claude' : 'command -v claude', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/).find(Boolean);
    if (w) return w.trim();
  } catch { /* not on PATH */ }
  const exe = `claude${process.platform === 'win32' ? '.exe' : ''}`;
  // the Claude desktop app keeps its own Claude Code: <appdata>/Claude/claude-code/<version>/<hash>/claude(.exe)
  const appData = process.platform === 'win32' ? process.env.APPDATA : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support') : null;
  const desk = appData ? path.join(appData, 'Claude', 'claude-code') : null;
  if (desk && fs.existsSync(desk)) {
    const vers = fs.readdirSync(desk).filter((v) => /^\d+\.\d+\.\d+$/.test(v)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const v of vers) for (const h of fs.readdirSync(path.join(desk, v))) { const c = path.join(desk, v, h, exe); if (fs.existsSync(c)) return c; }
  }
  for (let d = root; ; d = path.dirname(d)) {
    const c = path.join(d, 'node_modules', '@anthropic-ai', `claude-agent-sdk-${process.platform}-${process.arch}`, exe);
    if (fs.existsSync(c)) return c;
    if (path.dirname(d) === d) break;
  }
  throw new Error('No Claude Code CLI found: install it (https://code.claude.com) or pass --claude <path>.');
}

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.unref();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

function copyPlugin(dest) {
  fs.mkdirSync(dest, { recursive: true });
  if (flag('--head')) {
    execSync(`git archive HEAD | tar -x -C "${dest.replace(/\\/g, '/')}"`, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' ? 'bash' : '/bin/sh' });
    return;
  }
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  for (const f of files) {
    const src = path.join(root, f);
    if (!fs.existsSync(src) || fs.statSync(src).isDirectory()) continue; // deleted in the working tree, or a submodule
    fs.mkdirSync(path.dirname(path.join(dest, f)), { recursive: true });
    fs.copyFileSync(src, path.join(dest, f));
  }
}

/** The command line of a process, or '' (used so a recycled pid is never killed). */
function cmdline(pid) {
  try {
    return process.platform === 'win32'
      ? execFileSync('powershell', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      : execFileSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { return ''; }
}

/** Kill a process tree (Windows: taskkill /T, so Chrome and npm children go too). `mustMatch`: only if its command line has it. */
function killTree(pid, mustMatch) {
  if (!pid) return;
  if (mustMatch && !cmdline(pid).toLowerCase().includes(mustMatch.toLowerCase())) return;
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-pid, 'SIGTERM');
  } catch { try { process.kill(pid); } catch { /* gone */ } }
}

async function rmrf(p) {
  for (let i = 0; i < 10; i++) {
    try { fs.rmSync(p, { recursive: true, force: true }); return true; } catch { await new Promise((r) => setTimeout(r, 1000)); }
  }
  return false;
}

async function waitFor(url, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await fetch(url).then((r) => r.ok).catch(() => false)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

// ---------- run ----------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-cold-'));
const plugin = path.join(tmp, 'plugin');
const project = path.join(tmp, 'project');
const home = path.join(tmp, 'home');
const data = path.join(tmp, 'plugin-data');
const demoHome = path.join(tmp, 'demo-home');
for (const d of [project, home, demoHome]) fs.mkdirSync(d, { recursive: true });
const inlineData = path.join(os.homedir(), '.claude', 'plugins', 'data', 'autopilot-inline');
const inlineExisted = fs.existsSync(inlineData);
const pluginsDataExisted = fs.existsSync(path.dirname(inlineData));

let demo = null;
let claude = null;
const result = { ok: false, checks: {}, timing: {}, tools: [] };
try {
  const bin = findClaude();
  log(`Claude Code: ${bin} (${execFileSync(bin, ['--version'], { encoding: 'utf8' }).trim()})`);
  copyPlugin(plugin);
  if (fs.existsSync(path.join(plugin, 'node_modules'))) throw new Error('the plugin copy has node_modules; not a cold start');
  log(`plugin copied to ${plugin}${flag('--head') ? ' (HEAD)' : ' (working tree)'}`);

  const [shopPort, payPort, wallPort] = [await freePort(), await freePort(), await freePort()];
  demo = spawn(process.execPath, [path.join(plugin, 'demo', 'serve.mjs')], {
    env: { ...process.env, SHOP_PORT: String(shopPort), PAY_PORT: String(payPort), WALL_PORT: String(wallPort), AUTOPILOT_HOME: demoHome },
    stdio: 'ignore', windowsHide: true,
  });
  const shop = `http://nordic-mugs.localhost:${shopPort}/`;
  if (!(await waitFor(`http://127.0.0.1:${shopPort}/`, 10_000))) throw new Error(`demo shop did not start on ${shopPort}`);
  log(`demo shop on ${shop}`);
  const PRODUCTS = ['Fjord Blue Mug', 'Birch Latte Mug', 'Camp Enamel Mug'];

  const TRY = flag('--try'); // /autopilot:try end to end: demo shops started by the daemon, run 1 vs run 2, saved by replay
  const prompt = TRY ? '/autopilot:try' : opt('--prompt', `Use Autopilot to open ${shop} (a local demo shop) and tell me the product names.`);
  const env = {
    ...process.env, AUTOPILOT_HOME: home, AUTOPILOT_PLUGIN_DATA: data, AUTOPILOT_PORT: '0', AUTOPILOT_NO_OPEN: '1',
    ...(flag('--cold-cache') ? { npm_config_cache: path.join(tmp, 'npm-cache') } : {}),
  };
  delete env.CLAUDECODE; // a nested session must not think it runs inside this one
  const args = ['-p', prompt, '--plugin-dir', plugin, '--output-format', 'stream-json', '--verbose',
    '--allowedTools', 'mcp__plugin_autopilot_autopilot', 'Skill(autopilot:*)', ...(opt('--model') ? ['--model', opt('--model')] : [])];
  const launched = Date.now();
  log(`claude -p "${prompt}"`);
  claude = spawn(bin, args, { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' }); // POSIX: own group, so killTree(-pid) ends its MCP servers too
  let buf = '';
  let stderr = '';
  let final = null;
  let initTools = [];
  let hookMessages = [];
  const firstUse = {};
  claude.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
  claude.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try { fs.appendFileSync(path.join(tmp, 'stream.jsonl'), line + '\n'); } catch { /* diagnostics only */ }
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      const at = Date.now() - launched;
      if (m.type === 'system' && m.subtype === 'init') {
        initTools = (m.tools ?? []).filter((t) => t.startsWith(PREFIX));
        const srv = (m.mcp_servers ?? []).find((s) => /autopilot/.test(s.name));
        log(`session up: autopilot MCP ${srv?.status ?? 'missing'}, tools at start: ${initTools.map((t) => t.slice(PREFIX.length)).join(', ') || 'none'}`);
      } else if (m.type === 'system' && /hook/.test(m.subtype ?? '')) {
        const txt = JSON.stringify(m).match(/Autopilot[^"\\]{0,200}/)?.[0];
        if (txt) { hookMessages.push(txt); log(`hook: ${txt}`); }
      } else if (m.type === 'assistant') {
        for (const c of m.message?.content ?? []) {
          if (c.type === 'tool_use') {
            const n = c.name.startsWith(PREFIX) ? c.name.slice(PREFIX.length) : c.name;
            result.tools.push(n);
            if (!(n in firstUse)) firstUse[n] = at;
            log(`tool ${n}${n === 'browser_navigate' ? ` ${c.input?.url ?? ''}` : ''}`);
          }
        }
      } else if (m.type === 'user') {
        for (const c of m.message?.content ?? []) {
          if (c.type === 'tool_result') {
            const t = (Array.isArray(c.content) ? c.content.map((x) => x.text ?? '').join(' ') : String(c.content ?? '')).replace(/\s+/g, ' ');
            if (/Autopilot|setup|install|error|saved by replay|Replayed/i.test(t)) log(`  -> ${t.slice(0, 300)}`);
          }
        }
      } else if (m.type === 'result') final = m;
    }
  });
  const exit = await new Promise((resolve) => {
    const timer = setTimeout(() => { log(`timeout after ${TIMEOUT_S} s`); killTree(claude.pid); }, TIMEOUT_S * 1000);
    claude.on('exit', (code) => { clearTimeout(timer); resolve(code); });
  });
  const total = Date.now() - launched;
  const answer = String(final?.result ?? '');
  const st = (() => { try { return JSON.parse(fs.readFileSync(path.join(data, 'install-status.json'), 'utf8')); } catch { return null; } })();
  const last = (() => { try { return JSON.parse(fs.readFileSync(path.join(data, 'last-install.json'), 'utf8')); } catch { return null; } })();
  const used = new Set(result.tools);
  result.checks = {
    claudeExited0: exit === 0 && final?.subtype === 'success',
    pluginLoaded: initTools.length > 0 || result.tools.some((t) => !t.includes('__')),
    handsStart: used.has('hands_start'),
    navigated: used.has('browser_navigate'),
    readPage: ['browser_snapshot', 'read_page_text', 'browser_find'].some((t) => used.has(t)),
    ...(TRY ? {
      startedDemo: used.has('autopilot_demo'),
      replayed: used.has('flow_run'),
      answerSavedByReplay: /saved by replay: /i.test(answer),
    } : { answerNamesProducts: PRODUCTS.every((p) => answer.toLowerCase().includes(p.toLowerCase())) }),
    coldInstall: !!last, // the runtime really was installed during this run
  };
  result.ok = Object.values(result.checks).every(Boolean);
  result.timing = {
    timeToFirstSuccessSec: sec(total),
    runtimeInstallSec: last?.sec ?? null,
    firstAutopilotToolSec: firstUse.autopilot_setup_status !== undefined ? sec(firstUse.autopilot_setup_status) : null,
    handsStartSec: firstUse.hands_start !== undefined ? sec(firstUse.hands_start) : null,
    npmCache: flag('--cold-cache') ? 'empty (cold)' : 'the user\'s (warm if these packages were installed before)',
    costUsd: final?.total_cost_usd ?? null,
    numTurns: final?.num_turns ?? null,
  };
  result.answer = answer.slice(0, 600);
  result.installStatus = st?.phase ?? null;
  result.hookMessages = hookMessages;
  if (!result.ok && stderr.trim()) result.stderrTail = stderr.slice(-1500);
} catch (e) {
  result.error = String(e?.stack ?? e);
} finally {
  if (claude && claude.exitCode === null) killTree(claude.pid);
  try { const info = JSON.parse(fs.readFileSync(path.join(home, 'server.json'), 'utf8')); killTree(info.pid, path.basename(tmp)); } catch { /* no daemon */ }
  if (demo) killTree(demo.pid);
  // an install or operator download that outlived the session (Claude Code ends the MCP server, not its npm child)
  try { const st = JSON.parse(fs.readFileSync(path.join(data, 'install-status.json'), 'utf8')); if (st.phase === 'installing') { killTree(st.pid, path.basename(tmp)); killTree(st.npmPid, 'npm'); } } catch { /* none */ }
  try {
    for (const sub of ['deps', 'operator']) for (const l of fs.readdirSync(path.join(data, sub)).filter((n) => n.endsWith('.lock')))
      for (const [f, m] of [['owner.pid', path.basename(tmp)], ['npm.pid', 'npm']]) { try { killTree(Number(fs.readFileSync(path.join(data, sub, l, f), 'utf8')), m); } catch { /* none */ } }
  } catch { /* no data dir */ }
  if (!inlineExisted) {
    try { fs.rmdirSync(inlineData); } catch { /* not created, or not empty: left alone */ }
    if (!pluginsDataExisted) { try { fs.rmdirSync(path.dirname(inlineData)); } catch { /* not empty */ } }
  }
  if (!flag('--keep')) { await new Promise((r) => setTimeout(r, 1500)); if (!(await rmrf(tmp))) console.log(`(could not remove ${tmp} completely)`); }
}

console.log('\n' + JSON.stringify(result, null, 2));
console.log(result.ok
  ? `\nPASS  cold start${flag('--try') ? ' + /autopilot:try' : ''}: first success in ${result.timing.timeToFirstSuccessSec} s (runtime install ${result.timing.runtimeInstallSec} s)${result.timing.timeToFirstSuccessSec <= 180 ? '' : '  (over the 3 min target)'}`
  : `\nFAIL  cold start${result.error ? `: ${result.error.split('\n')[0]}` : ''} (checks above)${flag('--keep') ? ` - kept ${tmp}` : ''}`);
process.exit(result.ok ? 0 : 1);
