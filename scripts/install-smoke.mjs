#!/usr/bin/env node
// P2 Q1: install smoke test, as a user would do it. Reads the README's "Add to Cursor" button, decodes its config the
// way Cursor does (base64 JSON in the link), runs that command on a throwaway profile (new HOME, USERPROFILE, APPDATA,
// LOCALAPPDATA, XDG folders and AUTOPILOT_HOME, a random daemon port), speaks MCP to it over stdio and passes when the
// server lists its full tool set after the "[autopilot] ready" handover.
//   node scripts/install-smoke.mjs                    run it (downloads the release named in the button)
//   node scripts/install-smoke.mjs --require-bundle   also fail when the prebuilt bundle was not used (npm fallback)
//   options: --readme <file> (default README.md), --timeout <seconds> (default 600), --keep (leave the temp profile)
// Skipped (exit 0, says why) when plugin/release-sums.json has no pins for package.json's version: a commit between a
// version bump and its release has no published bundle to start yet. It never touches the real ~/.autopilot, never
// writes outside its temp folder (TEMP/TMP/TMPDIR point into it too), passes no variable that looks like a key, token
// or password, and stops the server and any daemon it started.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const win = process.platform === 'win32';
const gha = process.env.GITHUB_ACTIONS === 'true';
const notice = (s) => console.log(gha ? `::notice::${s}` : s);
const fail = (s) => { console.error(gha ? `::error::${s}` : `FAIL: ${s}`); process.exitCode = 1; };

/** The Cursor button's server config from a README text, decoded like Cursor does. Exported for tests. */
export function cursorConfigFrom(readme) {
  const web = /https:\/\/cursor\.com\/en\/install-mcp\?name=autopilot&config=([^)\s"]+)/.exec(readme ?? '')?.[1];
  if (!web) return null;
  const cfg = JSON.parse(Buffer.from(decodeURIComponent(web), 'base64').toString('utf8'));
  if (typeof cfg?.command !== 'string' || !Array.isArray(cfg.args) || !cfg.args.every((a) => typeof a === 'string')) throw new Error('the button config has no command/args');
  return cfg;
}

/** Why the smoke is skipped for this checkout, or null when it should run. Exported for tests. */
export function skipReason(pkg, sums) {
  if (!sums) return 'no plugin/release-sums.json';
  if (sums.version !== pkg.version || sums.tag !== `v${pkg.version}`) return `plugin/release-sums.json pins v${sums.version}, package.json is v${pkg.version} (no release for this version yet)`;
  if (!sums.boot?.sha256 || !sums.assets || !Object.keys(sums.assets).length) return 'plugin/release-sums.json has no bundles';
  return null;
}

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

function profile(T, port) {
  const home = path.join(T, 'home');
  const tmpDir = path.join(T, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  for (const d of ['AppData/Roaming', 'AppData/Local', '.config', '.cache', '.local/share']) fs.mkdirSync(path.join(home, d), { recursive: true });
  const env = {
    ...process.env, TEMP: tmpDir, TMP: tmpDir, TMPDIR: tmpDir, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'), XDG_CACHE_HOME: path.join(home, '.cache'), XDG_DATA_HOME: path.join(home, '.local', 'share'),
    AUTOPILOT_HOME: path.join(home, '.autopilot'), AUTOPILOT_PORT: String(port), AUTOPILOT_NO_OPEN: '1',
    npm_config_cache: path.join(T, 'npm-cache'), npm_config_update_notifier: 'false',
  };
  // no secrets from the shell reach the downloaded code (a developer's API keys, tokens, npm auth)
  for (const k of Object.keys(env)) if (/key|token|secret|passw|auth|cookie|credential/i.test(k) || /^npm_config_/i.test(k) && !/^npm_config_(cache|update_notifier)$/i.test(k) || /^GIT_/i.test(k)) delete env[k];
  // nothing from a plugin host or a dev checkout may steer the launcher
  for (const k of ['CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA', 'AUTOPILOT_PLUGIN_DATA', 'AUTOPILOT_LAUNCHER', 'AUTOPILOT_CLAUDE_DIR', 'AUTOPILOT_BUNDLE_BASE', 'AUTOPILOT_NO_BUNDLE', 'AUTOPILOT_TEST', 'CLAUDE_PROJECT_DIR']) delete env[k];
  return { home, env };
}

/** Stop the daemons the server started under `dir` (pids in server.json / daemon.lock). */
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
    if (win) spawnSync('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
    else { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  }
}

/** Start the server, initialize, wait for the handover, list the tools. */
function mcpSmoke(cmd, args, env, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    // Cursor runs `node` from PATH; `npx` needs a shell on Windows (npx.cmd)
    const child = spawn(cmd, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: win && cmd !== 'node', detached: !win });
    const out = { firstList: null, ready: null, tools: [], err: '' };
    let buf = '';
    let finished = false;
    const send = (m) => { try { child.stdin.write(JSON.stringify(m) + '\n'); } catch { /* closed */ } };
    const done = (why) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (win && child.pid) spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
      else { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } } }
      resolve({ ...out, why, sec: (Date.now() - t0) / 1000 });
    };
    const timer = setTimeout(() => done('timeout'), timeoutMs);
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.id === 1) { send({ jsonrpc: '2.0', method: 'notifications/initialized' }); send({ jsonrpc: '2.0', id: 2, method: 'tools/list' }); }
        if (m.id === 2 && out.firstList === null) out.firstList = (Date.now() - t0) / 1000;
        if (m.id === 3) { out.tools = (m.result?.tools ?? []).map((t) => t.name); done(m.error ? `tools/list error: ${JSON.stringify(m.error)}` : 'listed'); }
      }
    });
    child.stderr.on('data', (d) => {
      process.stderr.write(d);
      out.err = (out.err + d).slice(-20000);
      if (out.ready === null && /\[autopilot\] ready\s*$/m.test(out.err)) { out.ready = (Date.now() - t0) / 1000; send({ jsonrpc: '2.0', id: 3, method: 'tools/list' }); }
      if (/setup failed|does not match its pinned SHA-256/.test(out.err)) done('setup failed');
    });
    child.on('error', (e) => done(`could not start ${cmd}: ${e.message}`));
    child.on('exit', (code) => done(`exited (code ${code}) before listing tools`));
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'autopilot-install-smoke', version: '1' } } });
  });
}

// P2 Q2: compare real paths: on macOS /var is a symlink to /private/var, so a plain compare missed when run from a temp
// folder and the script silently did nothing (exit 0, no output; found by CI on macOS)
const realOrSame = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const isMain = process.argv[1] && realOrSame(process.argv[1]) === realOrSame(fileURLToPath(import.meta.url));
if (isMain) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  let sums = null;
  try { sums = JSON.parse(fs.readFileSync(path.join(root, 'plugin', 'release-sums.json'), 'utf8')); } catch { /* none */ }
  const skip = skipReason(pkg, sums);
  if (skip) { notice(`install smoke skipped: ${skip}`); process.exit(0); }

  const readme = fs.readFileSync(path.resolve(root, opt('--readme', 'README.md')), 'utf8');
  let cfg;
  try { cfg = cursorConfigFrom(readme); } catch (e) { fail(`the README's Add to Cursor button does not decode: ${e.message}`); process.exit(1); }
  if (!cfg) { fail('no Add to Cursor button (https://cursor.com/en/install-mcp?name=autopilot&config=...) in the README'); process.exit(1); }
  const bundled = cfg.command === 'node' && cfg.args[0] === '-e';
  if (bundled && !(typeof cfg.args[1] === 'string' && cfg.args[1].includes(sums.boot.sha256))) { fail(`the button's loader does not pin the boot file of plugin/release-sums.json (${sums.boot.sha256.slice(0, 12)})`); process.exit(1); }
  if (!bundled && argv.includes('--require-bundle')) { fail(`the button runs ${cfg.command}, not the bundle loader`); process.exit(1); }
  const platformKey = `${process.platform}-${process.arch}`;
  const hasBundle = !!sums.assets[platformKey];
  console.log(`install smoke: Autopilot v${pkg.version}, the README's Cursor button (${bundled ? 'node -e <boot loader>' : `${cfg.command} ${cfg.args.join(' ')}`}) on ${platformKey}${hasBundle ? '' : ' (no prebuilt bundle for this platform: npm fallback expected)'}`);

  // a second attempt on a fresh profile only when the download itself failed (a network blip on a CI runner)
  let r;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-install-smoke-'));
    const { home, env } = profile(T, await freePort());
    const work = path.join(T, 'work'); // an empty folder, like a fresh editor window; not this checkout
    fs.mkdirSync(work);
    try {
      r = await mcpSmoke(cfg.command, cfg.args, env, work, (Number(opt('--timeout', 600)) || 600) * 1000);
    } finally {
      // a daemon may write its pid file just after the server was stopped: look twice
      killDaemons(home);
      await new Promise((res) => setTimeout(res, 2000));
      killDaemons(home);
      if (!argv.includes('--keep')) { try { fs.rmSync(T, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch { console.error(`left ${T}`); } }
      else console.error(`kept ${T}`);
    }
    if (r.why === 'listed' || !/could not fetch the boot file|prebuilt bundle unavailable/.test(r.err) || attempt === 2) break;
    console.log(`
attempt ${attempt}: the download failed (${r.why}); trying once more on a fresh profile`);
  }
  const usedBundle = /prebuilt runtime ready/.test(r.err) && !/falling back to npx|installing with npm/.test(r.err);
  console.log(`\nfirst tools/list ${r.firstList ?? '-'} s, ready ${r.ready ?? '-'} s, ${r.tools.length} tools, runtime: ${usedBundle ? 'prebuilt bundle' : 'npm'} (${r.why})`);
  if (r.tools.length) console.log(`tools: ${r.tools.join(', ')}`);
  const must = ['autopilot_do', 'browser_navigate', 'browser_snapshot'];
  const missing = must.filter((t) => !r.tools.includes(t));
  if (r.why !== 'listed') fail(`the server did not list its tools: ${r.why}`);
  else if (r.tools.length < 10 || missing.length) fail(`only ${r.tools.length} tools${missing.length ? `, missing ${missing.join(', ')}` : ''}`);
  else if (argv.includes('--require-bundle') && hasBundle && !usedBundle) fail(`the ${platformKey} bundle was not used (see the [autopilot] lines above)`);
  else console.log(`ok: the README's Cursor button starts Autopilot v${pkg.version} on ${platformKey} and it lists ${r.tools.length} tools`);
}
