#!/usr/bin/env node
// P2 N1: time from install command to tools ready, on a clean temp profile, for three routes:
//   plugin  Claude Code: `claude plugin marketplace add <local release copy>` + `plugin install`, then the MCP server
//           started the way Claude Code starts it (CLAUDE_PLUGIN_ROOT / CLAUDE_PLUGIN_DATA in the temp profile)
//   npx     `npx -y --ignore-scripts git+file://<release copy>#<tag> install --target cursor`, then the command it wrote
//           into the temp ~/.cursor/mcp.json
//   cursor  the Cursor button's command: the node -e loader (with bundles), or `npx ... mcp` (without)
// Usage: node scripts/install-timing.mjs --bundles dist/release [--routes plugin,npx,cursor] [--mode bundle|npm]
//        [--npm-cache cold|warm] [--claude <path to claude>] [--keep]
// The release assets are served from a local HTTP server (AUTOPILOT_BUNDLE_BASE), standing in for the GitHub release.
// --mode npm sets AUTOPILOT_NO_BUNDLE=1 (today's route, for the "before" column). Every run gets a new temp HOME,
// USERPROFILE, APPDATA, LOCALAPPDATA, AUTOPILOT_HOME and CLAUDE_CONFIG_DIR; the real ~/.autopilot, ~/.claude, ~/.codex
// and ~/.cursor are never read or written. The warm npm cache is a separate folder in the OS temp dir, filled by a
// first run, never the user's own cache. "Ready" = the launcher handed the session to the real server ("[autopilot]
// ready" on stderr) and a tools/list answered after that lists the full tool set.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const routes = opt('--routes', 'plugin,npx,cursor').split(',');
const mode = opt('--mode', 'bundle');
const cache = opt('--npm-cache', 'warm');
const bundles = path.resolve(root, opt('--bundles', path.join('dist', 'release')));
const claudeBin = opt('--claude', path.join(root, 'node_modules', '@anthropic-ai', `claude-agent-sdk-${process.platform}-${process.arch}`, process.platform === 'win32' ? 'claude.exe' : 'claude'));
const win = process.platform === 'win32';
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-n1-time-'));
const warmCache = path.join(os.tmpdir(), 'ap-n1-npm-cache-warm');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const tag = `v${pkg.version}`;

// ---- a local "release": the commit (git archive HEAD) plus the pins, as a git repo with the tag ----
function releaseCopy() {
  const src = path.join(T, 'release-src');
  fs.mkdirSync(src, { recursive: true });
  const tar = path.join(T, 'head.tar');
  spawnSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'archive', '--format=tar', '-o', tar, 'HEAD'], { cwd: root });
  const x = spawnSync('tar', ['-xf', 'head.tar', '-C', 'release-src'], { cwd: T, encoding: 'utf8' });
  if (x.status !== 0) throw new Error(`tar failed: ${x.stderr}`);
  const pins = fs.existsSync(path.join(bundles, 'release-sums.json')) ? path.join(bundles, 'release-sums.json') : path.join(root, 'plugin', 'release-sums.json');
  if (fs.existsSync(pins)) fs.copyFileSync(pins, path.join(src, 'plugin', 'release-sums.json'));
  const g = (a) => spawnSync('git', a, { cwd: src, encoding: 'utf8' });
  g(['init', '-q']); g(['add', '-A']); g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'release']); g(['tag', tag]);
  return src;
}

function serve(dir) {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      const f = path.join(dir, path.basename(decodeURIComponent(new URL(req.url, 'http://x').pathname)));
      if (!fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': fs.statSync(f).size });
      fs.createReadStream(f).pipe(res);
    });
    s.listen(0, '127.0.0.1', () => resolve({ s, base: `http://127.0.0.1:${s.address().port}/` }));
  });
}

function profile(name) {
  const p = path.join(T, name);
  const home = path.join(p, 'home');
  for (const d of ['AppData/Roaming', 'AppData/Local', '.claude', '.cursor']) fs.mkdirSync(path.join(home, d), { recursive: true });
  const npmCache = cache === 'cold' ? path.join(p, 'npm-cache') : warmCache;
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    AUTOPILOT_HOME: path.join(home, '.autopilot'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'),
    XDG_CONFIG_HOME: path.join(home, '.config'), npm_config_cache: npmCache, npm_config_update_notifier: 'false', AUTOPILOT_NO_OPEN: '1',
  };
  delete env.CLAUDE_PLUGIN_ROOT; delete env.CLAUDE_PLUGIN_DATA; delete env.AUTOPILOT_PLUGIN_DATA; delete env.AUTOPILOT_LAUNCHER; delete env.AUTOPILOT_CLAUDE_DIR;
  if (mode === 'npm') env.AUTOPILOT_NO_BUNDLE = '1';
  return { home, env };
}

// async: spawnSync would block this process's own HTTP server (the stand-in release), and the download would time out
const run = (cmd, args, env, cwd = T) => new Promise((resolve) => {
  const t0 = Date.now();
  const c = spawn(cmd, args, { env, cwd, shell: win && !cmd.endsWith('.exe') && cmd !== process.execPath, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  c.stdout.on('data', (d) => { out = (out + d).slice(-4000); });
  c.stderr.on('data', (d) => { out = (out + d).slice(-4000); });
  const timer = setTimeout(() => { try { c.kill(); } catch { /* gone */ } }, 15 * 60_000);
  c.on('exit', (code) => { clearTimeout(timer); resolve({ sec: (Date.now() - t0) / 1000, ok: code === 0, out: out.slice(-1500) }); });
});

/** Start an MCP server command and time: first tools/list answer, handover to the real server, full tools after it. */
function mcpTimes(cmd, args, env, { timeoutMs = 10 * 60_000 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(cmd, args, { env, cwd: T, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: win && cmd === 'npx' });
    const out = { firstList: null, ready: null, tools: 0, err: '' };
    let buf = '';
    const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
    const done = (why) => { clearTimeout(timer); try { child.kill(); } catch { /* gone */ } if (win && child.pid) spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }); resolve({ ...out, why }); };
    const timer = setTimeout(() => done('timeout'), timeoutMs);
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.id === 1) { send({ jsonrpc: '2.0', method: 'notifications/initialized' }); send({ jsonrpc: '2.0', id: 2, method: 'tools/list' }); }
        if (m.id === 2 && out.firstList === null) out.firstList = (Date.now() - t0) / 1000;
        if (m.id === 3) { out.tools = m.result?.tools?.length ?? 0; done(out.tools > 5 ? 'ok' : 'few tools'); }
      }
    });
    child.stderr.on('data', (d) => {
      out.err = (out.err + d).slice(-3000);
      if (out.ready === null && /\[autopilot\] ready\s*$/m.test(String(out.err))) { out.ready = (Date.now() - t0) / 1000; send({ jsonrpc: '2.0', id: 3, method: 'tools/list' }); }
      if (/setup failed/.test(String(d))) done('setup failed');
    });
    child.on('exit', () => done(out.ready ? 'exited' : 'exited early'));
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'install-timing', version: '1' } } });
  });
}

/** Stop the Autopilot daemons the servers started under `dir` (their pids are in server.json / daemon.lock). */
function killDaemons(dir) {
  const pids = [];
  const walk = (d, depth) => {
    if (depth > 6) return;
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const f = path.join(d, e.name);
      if (e.isDirectory() && e.name !== 'node_modules' && !e.isSymbolicLink()) walk(f, depth + 1);
      else if (e.name === 'server.json' || e.name === 'daemon.lock') { try { const pid = Number(JSON.parse(fs.readFileSync(f, 'utf8')).pid); if (pid > 0) pids.push(pid); } catch { /* not ours */ } }
    }
  };
  walk(dir, 0);
  for (const pid of new Set(pids)) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
    else { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  }
}
const results = [];
const src = releaseCopy();
const { s: server, base } = await serve(bundles);
const spec = `git+${pathToFileURL(src).href}#${tag}`;
const lineOf = (r) => (r.why === 'ok' ? '' : ` [${r.why}: ${r.err.trim().split(/\r?\n/).slice(-12).join(' | ').slice(0, 1500)}]`);
try {
  for (const route of routes) {
    const { home, env } = profile(route);
    env.AUTOPILOT_BUNDLE_BASE = base;
    if (route === 'plugin') {
      const a = await run(claudeBin, ['plugin', 'marketplace', 'add', src], env);
      const b = await run(claudeBin, ['plugin', 'install', 'autopilot@autopilot'], env);
      const cacheRoot = path.join(home, '.claude', 'plugins', 'cache');
      const found = spawnSync(process.execPath, ['-e', `const fs=require('fs'),p=require('path');function w(d){for(const e of fs.readdirSync(d,{withFileTypes:true})){const f=p.join(d,e.name);if(e.isDirectory()){if(fs.existsSync(p.join(f,'plugin','bin','autopilot-mcp.mjs')))return f;const r=w(f);if(r)return r}}}console.log(w(process.argv[1])||'')`, cacheRoot], { encoding: 'utf8' }).stdout.trim();
      if (!found) { results.push({ route, mode, error: `plugin not installed: ${a.out} ${b.out}` }); continue; }
      const pe = { ...env, CLAUDE_PLUGIN_ROOT: found, CLAUDE_PLUGIN_DATA: path.join(home, '.claude', 'plugins', 'data', 'autopilot-autopilot') };
      const m = await mcpTimes(process.execPath, [path.join(found, 'plugin', 'bin', 'autopilot-mcp.mjs')], pe);
      results.push({ route, mode, cache, runtime: /prebuilt runtime ready/.test(m.err) ? 'bundle' : /installing with npm|runtime installed in/.test(m.err) ? 'npm' : 'already there', install: +(a.sec + b.sec).toFixed(1), firstList: m.firstList, ready: m.ready, tools: m.tools, total: m.ready === null ? null : +(a.sec + b.sec + m.ready).toFixed(1), nodeModulesInCache: fs.existsSync(path.join(found, 'node_modules')), note: lineOf(m) });
    } else if (route === 'npx') {
      const a = await run('npx', ['-y', '--ignore-scripts', spec, 'install', '--target', 'cursor'], env);
      let cfg = null;
      try { cfg = JSON.parse(fs.readFileSync(path.join(home, '.cursor', 'mcp.json'), 'utf8')).mcpServers.autopilot; } catch { /* below */ }
      if (!cfg) { results.push({ route, mode, error: `install wrote no cursor config: ${a.out}` }); continue; }
      const m = await mcpTimes(cfg.command, cfg.args, env);
      results.push({ route, mode, cache, runtime: /prebuilt runtime ready/.test(a.out) ? 'bundle' : /installing with npm|runtime installed in/.test(a.out) ? 'npm' : 'unknown', install: +a.sec.toFixed(1), firstList: m.firstList, ready: m.ready, tools: m.tools, total: m.ready === null ? null : +(a.sec + m.ready).toFixed(1), note: lineOf(m) });
    } else if (route === 'cursor') {
      const links = await import(pathToFileURL(path.join(root, 'scripts', 'install-links.mjs')).href);
      const slug = links.slugFrom(pkg);
      const pins = mode === 'bundle' ? links.releasePins(slug, tag, JSON.parse(fs.readFileSync(path.join(src, 'plugin', 'release-sums.json'), 'utf8'))) : null;
      const [cmd, args] = pins ? ['node', ['-e', links.bootLoader(pins)]] : ['npx', ['-y', '--ignore-scripts', spec, 'mcp']];
      const m = await mcpTimes(cmd === 'node' ? process.execPath : cmd, args, env);
      // a second start: what every later Cursor session pays
      killDaemons(path.join(T, route)); // a later start as after a reboot: no daemon left running
      const m2 = m.ready ? await mcpTimes(cmd === 'node' ? process.execPath : cmd, args, env) : null;
      results.push({ route, mode, cache, command: pins ? 'node -e <loader>' : 'npx github: mcp', install: 0, firstList: m.firstList, ready: m.ready, tools: m.tools, total: m.ready, later: m2?.ready ?? null, note: lineOf(m) });
    }
    killDaemons(path.join(T, route)); // each route's daemon must not slow the next one
    console.error(JSON.stringify(results.at(-1)));
  }
} finally {
  server.close();
  if (!argv.includes('--keep')) {
    // the npx route leaves npm processes holding files briefly on Windows; best effort
    try { fs.rmSync(T, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch { console.error(`left ${T}`); }
  } else console.error(`kept ${T}`);
}
console.log(JSON.stringify({ mode, cache, results }, null, 2));
