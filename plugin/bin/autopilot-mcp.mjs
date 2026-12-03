#!/usr/bin/env node
// P2 (B1): zero-install launcher for the Autopilot plugin. Plain Node, no dependencies.
//   node autopilot-mcp.mjs            the MCP server on stdio (plugin .mcp.json, Codex, Cursor)
//   node autopilot-mcp.mjs prepare    install the runtime only (SessionStart hook, in the background)
//   node autopilot-mcp.mjs cli ...    the autopilot CLI (bin/autopilot shim)
//
// The plugin is the repo itself (marketplace source "./"). P2 N1: package.json declares no dependencies (the runtime
// packages are devDependencies) and an empty npm `overrides`, so neither npx nor Claude Code's plugin install runs an
// npm install. On first use this launcher puts the runtime into ${CLAUDE_PLUGIN_DATA}/deps/<lock hash>/: the release's
// prebuilt bundle (SHA-256 pinned in plugin/release-sums.json), else `npm ci --ignore-scripts` of the runtime closure
// (bootstrap-lib runtimeInstall); then links <plugin root>/node_modules to it (a junction on Windows). Later
// starts are instant. While installing, the MCP server answers the client itself (one status tool) and then hands the
// session to the real server in-process (replaying the client's initialize) and sends tools/list_changed.
// P2 M2: the same answer-at-once path runs on every start (installed too): initialize and tools/list come from
// plugin/bin/tools.json, tool calls wait in a queue until the real server has loaded, and cwd leaves the plugin folder.
// stdout carries only MCP messages; progress goes to stderr.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { REQUIRED, dataDir, depsIn as depsInLib, expectedPackages, countInstalled, writeStatus, readStatus, describe, fixLine, slimLock, operatorBinarySpec, runtimeInstall } from './bootstrap-lib.mjs'; // P2 N1: runtimeInstall
import { verifyApp, releaseSpec } from './app-copy-lib.mjs'; // P2 K2
import { runtimeFromBundle } from './bundle-lib.mjs'; // P2 N1

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DATA = dataDir(); // D1: AUTOPILOT_PLUGIN_DATA (temp dir only, tests) > CLAUDE_PLUGIN_DATA > AUTOPILOT_HOME/plugin-data
const PKG_VERSION = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version ?? '0.0.0'; } catch { return '0.0.0'; } })(); // P2 K2
const MODE = ['prepare', 'cli', 'operator'].includes(process.argv[2]) ? process.argv[2] : 'mcp'; // P2 N1: operator
const say = (s) => process.stderr.write(`[autopilot] ${s}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const depsIn = (dir) => depsInLib(dir, REQUIRED);

// P2 M2: the MCP server never keeps the plugin folder as its cwd (Codex starts it with cwd = the plugin cache, and a
// process cwd locks that folder on Windows: Codex's cache refresh failed with "Access is denied"; uninstall/update
// too). The start cwd is passed on (always set here, never inherited) for the project-dir guess in cli/mcp.ts.
if (MODE === 'mcp') {
  process.env.AUTOPILOT_START_CWD = process.cwd();
  const apHome = path.resolve(process.env.AUTOPILOT_HOME ?? path.join(os.homedir(), '.autopilot'));
  if (process.env.AUTOPILOT_HOME) process.env.AUTOPILOT_HOME = apHome; // a relative value must not move with the chdir
  try { fs.mkdirSync(apHome, { recursive: true }); process.chdir(apHome); } catch { /* stays where it was */ }
}

// P2 M2: the server's own tool list and instructions (scripts/mcp-tools.mjs writes it; server/m2.test.ts checks it), so
// `initialize` and `tools/list` are answered at once while the runtime loads. Codex sends its first model request about
// 1.6 s after starting the server and never waits for it; the TypeScript server needs about 2 s to load.
const STATIC = (() => { try { const j = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin', 'bin', 'tools.json'), 'utf8')); return Array.isArray(j.tools) ? j : null; } catch { return null; } })();

// P2 L1: npm never packs package-lock.json, so a packed copy (npx, ~/.autopilot/app) carries the same lockfile as
// plugin/runtime-lock.json (written by `prepare`). A clone and the plugin caches have package-lock.json itself.
function lockPath() {
  const own = path.join(ROOT, 'package-lock.json');
  return fs.existsSync(own) ? own : path.join(ROOT, 'plugin', 'runtime-lock.json');
}

function lockHash() {
  const h = createHash('sha256');
  for (const f of [path.join(ROOT, 'package.json'), lockPath()]) { try { h.update(fs.readFileSync(f)); } catch { /* missing */ } }
  return h.digest('hex').slice(0, 16);
}

function npmCommand(args) {
  const cli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fs.existsSync(cli)) return { cmd: process.execPath, args: [cli, ...args], shell: false };
  return { cmd: process.platform === 'win32' ? 'npm.cmd' : 'npm', args, shell: process.platform === 'win32' };
}

let status = 'checking the runtime';

async function install(depDir) {
  fs.mkdirSync(depDir, { recursive: true });
  // P2 N1: the runtime packages are devDependencies (so npx and plugin installs npm-install nothing): install exactly
  // their closure from the lockfile (runtimeInstall), never typescript or the type packages.
  // D1: without the Agent SDK's ~230 MB platform binary (delegate mode only; fetched on demand, see fetchOperatorBinary)
  const rt = runtimeInstall(JSON.parse(fs.readFileSync(lockPath(), 'utf8')), JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))); // P2 L1: lockPath()
  const lock = rt.lock;
  fs.writeFileSync(path.join(depDir, 'package.json'), JSON.stringify(rt.pkg, null, 2));
  fs.writeFileSync(path.join(depDir, 'package-lock.json'), JSON.stringify(lock, null, 2));
  const npm = npmCommand(['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error']);
  // D1: progress the user can see (install-status.json -> the setup status tool and the SessionStart hook)
  const expected = expectedPackages(lock);
  const lastFile = path.join(DATA, 'last-install.json');
  let lastSec;
  try { lastSec = JSON.parse(fs.readFileSync(lastFile, 'utf8')).sec; } catch { /* first install here */ }
  const started = Date.now();
  const progress = () => writeStatus(DATA, { phase: 'installing', startedAt: started, done: countInstalled(depDir, expected), total: expected.length, lastSec, pid: process.pid, ...(npmPid ? { npmPid } : {}) });
  let npmPid = 0;
  progress();
  status = 'installing';
  say(`${describe(readStatus(DATA))} (into ${depDir})`);
  const tick = setInterval(progress, 2000);
  const loud = setInterval(() => say(describe(readStatus(DATA))), 10_000);
  let output = '';
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(npm.cmd, npm.args, { cwd: depDir, shell: npm.shell, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, npm_config_update_notifier: 'false' } });
      npmPid = child.pid ?? 0; // D1: lets a test (or a later look) end an orphaned npm
      const keep = (d) => { process.stderr.write(d); output = (output + d).slice(-4000); }; // never stdout: it carries MCP messages
      child.stdout.on('data', keep);
      child.stderr.on('data', keep);
      child.on('error', (e) => reject(new Error(`could not run npm (${e.message}). Autopilot needs Node.js 20+ with npm on PATH.`)));
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`npm ci failed (exit ${code}): ${output.trim().split(/\r?\n/).slice(-3).join(' ').slice(0, 300)}`))));
    });
  } finally { clearInterval(tick); clearInterval(loud); }
  if (!depsIn(depDir)) throw new Error('npm ci finished but packages are missing');
  const sec = Math.round((Date.now() - started) / 1000);
  try { fs.writeFileSync(lastFile, JSON.stringify({ sec, at: Date.now() })); } catch { /* optional */ }
  say(`runtime installed in ${sec} s`);
}

const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** mkdir lock shared with other sessions (several MCP servers); stale after 10 min or when its owner is gone. */
async function withLock(dir, fn) {
  for (;;) {
    try { fs.mkdirSync(dir, { recursive: false }); try { fs.writeFileSync(path.join(dir, 'owner.pid'), String(process.pid)); } catch { /* best effort */ } break; } catch (e) {
      if (e.code === 'ENOENT') { fs.mkdirSync(path.dirname(dir), { recursive: true }); continue; }
      if (e.code !== 'EEXIST') throw e;
      // D1: an owner that died (killed session, crash) must not block the next install; a live owner keeps its lock
      // however long npm takes. No owner.pid yet: the owner is between mkdir and write (or a pre-D1 lock: 10 min rule).
      const readPid = (f) => { try { return Number(fs.readFileSync(path.join(dir, f), 'utf8')) || 0; } catch { return 0; } };
      const owner = readPid('owner.pid');
      let stale = false;
      try { stale = owner ? owner !== process.pid && !pidAlive(owner) : Date.now() - fs.statSync(dir).mtimeMs > 10 * 60_000; } catch { continue; }
      if (stale) {
        const orphan = readPid('npm.pid'); // its npm may still be writing: end it before anyone installs again
        if (orphan && pidAlive(orphan)) { try { process.kill(orphan); } catch { /* gone */ } }
        // atomic takeover: only one waiter wins the rename; the others see the lock gone (or the winner's new one)
        const grave = `${dir}.stale-${process.pid}-${Date.now()}`;
        try { fs.renameSync(dir, grave); } catch { continue; }
        fs.rmSync(grave, { recursive: true, force: true });
        say(`took over the install lock from a dead process (${owner || 'unknown'})`);
        continue;
      }
      status = 'waiting for another Autopilot install to finish';
      await sleep(1000);
    }
  }
  try { return await fn(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function link(depDir) {
  const nm = path.join(ROOT, 'node_modules');
  let st = null;
  try { st = fs.lstatSync(nm); } catch { /* none */ }
  if (st) {
    if (depsIn(ROOT)) return; // someone else linked or installed meanwhile
    // C15: replace only our own link, or a partial install inside Claude Code's plugin cache; never a developer's folder
    const inCache = /[\\/]plugins[\\/]cache[\\/]/i.test(ROOT);
    if (!st.isSymbolicLink() && !inCache) throw new Error(`${nm} is incomplete; run npm ci in ${ROOT}`);
    fs.rmSync(nm, { recursive: true, force: true });
  }
  fs.symlinkSync(path.join(depDir, 'node_modules'), nm, process.platform === 'win32' ? 'junction' : 'dir');
}

function cockpit() {
  // The cockpit (web/dist) is served from the repo; a packed copy in web-dist/ is restored when present.
  const dist = path.join(ROOT, 'web', 'dist');
  const packed = path.join(ROOT, 'web-dist');
  try { if (!fs.existsSync(path.join(dist, 'index.html')) && fs.existsSync(path.join(packed, 'index.html'))) fs.cpSync(packed, dist, { recursive: true }); } catch { /* optional */ }
}

async function ensureRuntime() {
  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj < 20 || (maj === 20 && min < 6)) throw new Error(`Autopilot needs Node.js 20.6 or newer (this is ${process.versions.node}).`);
  if (depsIn(ROOT)) { cockpit(); return; }
  const depDir = path.join(DATA, 'deps', lockHash());
  await withLock(`${depDir}.lock`, async () => {
    if (depsIn(ROOT)) return;
    if (!depsIn(depDir)) {
      // P2 N1: the release's prebuilt runtime first (one download, SHA-256 pinned in plugin/release-sums.json, no npm);
      // npm ci only when there is none for this copy, it cannot be downloaded, or it does not match its pin.
      let used = false;
      const started = Date.now();
      const tick = () => writeStatus(DATA, { phase: 'installing', startedAt: started, done: 0, total: 0, lastSec: 10, pid: process.pid }); // ETA: seconds, not npm's 90
      const ticker = setInterval(tick, 2000); // keeps the status live (isLive) during a slow download
      try {
        status = 'downloading its runtime';
        tick();
        const r = await runtimeFromBundle({ root: ROOT, depDir, version: PKG_VERSION, lockText: fs.readFileSync(lockPath(), 'utf8'), say });
        used = r.ok && depsIn(depDir);
        say(used ? `prebuilt runtime ready in ${r.sec.toFixed(1)} s (${r.files} files, no npm install)` : `no prebuilt runtime: ${r.why ?? 'it lacks packages'}; installing with npm`);
      } catch (e) {
        say(`${e.hashMismatch ? 'REFUSED' : 'prebuilt runtime unavailable'}: ${e.message}; installing with npm instead`);
      } finally { clearInterval(ticker); }
      if (!used) await install(depDir);
    }
    link(depDir);
  });
  if (globalThis.__autopilotBoot) Object.assign(globalThis.__autopilotBoot, { buf: null, archive: null }); // P2 N1: ~60 MB not kept when unused
  if (!depsIn(ROOT)) throw new Error(`the runtime is not usable at ${path.join(ROOT, 'node_modules')}`);
  cockpit();
  status = 'ready';
  writeStatus(DATA, { phase: 'ready', pid: process.pid });
}

// D1: delegate mode's operator binary lives outside node_modules (fetched after the runtime is ready, so the first
// run is not 230 MB slower). The daemon inherits this env var from the MCP server; server/claude-bin.ts reads it.
const OP = (() => { try { return operatorBinarySpec(JSON.parse(fs.readFileSync(lockPath(), 'utf8'))); } catch { return null; } })();
const OP_DIR = OP ? path.join(DATA, 'operator', OP.version) : null;
// Always set here (never inherited): it names a binary the daemon will run.
process.env.AUTOPILOT_LAUNCHER = fileURLToPath(import.meta.url); // P2 N1: server/claude-bin.ts runs its `operator` mode
if (OP && OP_DIR) process.env.AUTOPILOT_CLAUDE_DIR = path.join(OP_DIR, 'node_modules', ...OP.name.split('/'));
else delete process.env.AUTOPILOT_CLAUDE_DIR;
/** Written only after npm exited 0 with the binary present: a half-downloaded binary is never used. */
const OP_DONE = '.autopilot-complete'; // also read by server/claude-bin.ts
const opReady = () => !!process.env.AUTOPILOT_CLAUDE_DIR && fs.existsSync(path.join(process.env.AUTOPILOT_CLAUDE_DIR, OP_DONE));

async function fetchOperatorBinary() {
  if (!OP || !OP_DIR) return;
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  if (fs.existsSync(path.join(ROOT, 'node_modules', ...OP.name.split('/'), exe))) return; // a full install has it
  if (opReady()) return;
  await withLock(`${OP_DIR}.lock`, async () => {
    if (opReady()) return;
    fs.mkdirSync(OP_DIR, { recursive: true });
    // P2 N1: npm ci from a one-package lockfile carrying Autopilot's own lockfile entry (resolved URL + integrity hash),
    // so the 230 MB binary is checked against the hash pinned in the release, not only the registry's word for it
    const entry = (() => { try { return JSON.parse(fs.readFileSync(lockPath(), 'utf8')).packages[`node_modules/${OP.name}`]; } catch { return null; } })();
    if (!entry?.integrity || !entry?.resolved) throw new Error(`the lockfile has no integrity hash for ${OP.spec}`);
    const { optional: _o, dev: _d, ...pinnedEntry } = entry;
    fs.writeFileSync(path.join(OP_DIR, 'package.json'), JSON.stringify({ private: true, dependencies: { [OP.name]: OP.version } }) + '\n');
    fs.writeFileSync(path.join(OP_DIR, 'package-lock.json'), JSON.stringify({ name: 'autopilot-operator', lockfileVersion: 3, requires: true, packages: { '': { dependencies: { [OP.name]: OP.version } }, [`node_modules/${OP.name}`]: pinnedEntry } }, null, 2) + '\n');
    const npm = npmCommand(['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--fetch-timeout=900000', '--fetch-retries=4', '--loglevel=error']);
    const t0 = Date.now();
    say(`fetching the background operator for delegate mode (${OP.spec}, about 230 MB) in the background`);
    const code = await new Promise((resolve) => {
      const child = spawn(npm.cmd, npm.args, { cwd: OP_DIR, shell: npm.shell, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, npm_config_update_notifier: 'false' } });
      try { fs.writeFileSync(path.join(`${OP_DIR}.lock`, 'npm.pid'), String(child.pid)); } catch { /* best effort */ }
      child.stderr.on('data', (d) => process.stderr.write(d));
      child.on('error', () => resolve(-1));
      child.on('exit', (c) => resolve(c ?? -1));
    });
    const ok = code === 0 && fs.existsSync(path.join(process.env.AUTOPILOT_CLAUDE_DIR, exe));
    if (ok) fs.writeFileSync(path.join(process.env.AUTOPILOT_CLAUDE_DIR, OP_DONE), new Date().toISOString());
    say(ok ? `operator ready in ${Math.round((Date.now() - t0) / 1000)} s` : 'could not fetch the operator binary; delegate mode will retry next session (hands mode works)');
  });
}

/** ensureRuntime, recording a failure (with one fix line) for the status tool and the next SessionStart. */
async function ensureRuntimeOrRecord() {
  try { await ensureRuntime(); } catch (e) {
    writeStatus(DATA, { phase: 'failed', error: e.message, fix: fixLine(e.message), pid: process.pid });
    throw e;
  }
}

async function loadTsx() {
  const { register } = await import('tsx/esm/api');
  register();
}

// ---------- modes ----------

// P2 K2 (WAVE-IJL B2): a copy in AUTOPILOT_HOME/app must still match the content hash in its folder name; a damaged or
// carelessly edited copy does not start. `npx ... mcp` (bin/autopilot.mjs) replaces such a copy from the package before
// it gets here; a config that points at the copy directly gets this refusal. Limits: the check lives in the copy (an
// edited launcher skips it), it covers launcher starts only, not the shared runtime in plugin-data/deps, and the hash
// is of what npx delivered locally, not a published release hash. It does not stop someone who can write files as you.
const INTEGRITY = (() => { try { return verifyApp(ROOT); } catch (e) { return { ok: false, checked: true, why: `it could not be checked (${e.message})` }; } })();
// P2 N1: a copy the release boot file unpacked (Cursor button) is moved aside, so the next start unpacks a fresh one
const bootRepair = (() => {
  if (INTEGRITY.ok || !globalThis.__autopilotBoot) return null;
  try { fs.renameSync(ROOT, `${ROOT}.trash-${process.pid}`); return 'It was moved aside: restart the agent (in Cursor: Settings, MCP, refresh) and a fresh copy is unpacked from the release.'; } catch { return `Delete the folder ${ROOT}, then restart the agent: a fresh copy is unpacked from the release.`; }
})();
const REFUSED = INTEGRITY.ok ? null
  : `Autopilot refused to start: the copy in ${ROOT} does not match what was installed: ${INTEGRITY.why}. ${bootRepair ?? `Reinstall it: run npx -y --ignore-scripts ${releaseSpec(ROOT) ?? 'github:<repo>#<tag>'} install (that replaces the copy), then restart the agent.`}`;
if (REFUSED) say(REFUSED);

if (REFUSED && MODE !== 'mcp') {
  process.exit(1);
} else if (REFUSED) {
  await shimThenServe(REFUSED);
} else if (MODE === 'prepare') {
  try { await ensureRuntimeOrRecord(); } catch (e) { say(`setup failed: ${e.message}\nFix: ${fixLine(e.message)}`); process.exit(1); }
  // P2 L1: `autopilot install` passes --runtime-only (the 230 MB delegate-mode binary comes later, in the background)
  // P2 N1: the operator binary is fetched on the first delegate task (lazy), unless AUTOPILOT_OPERATOR_FETCH=eager
  if (!process.argv.includes('--runtime-only') && process.env.AUTOPILOT_OPERATOR_FETCH === 'eager') await fetchOperatorBinary().catch((e) => say(`operator fetch: ${e.message}`));
  process.exit(0);
} else if (MODE === 'operator') { // P2 N1: delegate mode's binary, on demand (server/claude-bin.ts starts this)
  try { await fetchOperatorBinary(); } catch (e) { say(`operator fetch: ${e.message}`); process.exit(1); }
  process.exit(opReady() ? 0 : 1);
} else if (MODE === 'cli') { // P2 K2: one chain, so a refusal never falls through to a normal start
  try { await ensureRuntimeOrRecord(); } catch (e) { say(`${e.message}\nFix: ${fixLine(e.message)}`); process.exit(1); }
  process.argv = [process.argv[0], path.join(ROOT, 'bin', 'autopilot.mjs'), ...process.argv.slice(3)];
  await import(pathToFileURL(path.join(ROOT, 'bin', 'autopilot.mjs')).href);
} else {
  // P2 M2: installed or not, the launcher answers the client at once and hands the session to the real server when it
  // has loaded (was: the fast path loaded the server first, about 2 s, which lost the race against Codex's first turn).
  await shimThenServe();
}

/**
 * Answer the client ourselves (initialize, tools/list from the static list, the setup tool) while the runtime installs
 * or loads, then hand over to the real server in-process. Tool calls that arrive before the handover wait in a queue
 * and are forwarded once the real server is up (P2 M2), or answered "nothing was done" if that takes too long.
 */
async function shimThenServe(refused = null) {
  const SUPPORTED = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
  const write = (m) => process.stdout.write(JSON.stringify(m) + '\n');
  const installing = !refused && !depsIn(ROOT); // P2 M2: false = the runtime is there and only has to load
  let initMsg = null;
  let initializedSeen = false;
  let target = null; // the real server's transport once handed over
  let failed = null;
  const setupTool = () => ({
    name: 'autopilot_setup_status',
    description: 'Autopilot is getting its runtime (first run only: seconds with the prebuilt release bundle, about 1 minute when it has to install with npm). This tool waits up to 40 s and reports progress with an ETA; call it again until it says ready, then use the full Autopilot tools (hands_start, browser_*, autopilot_do, ...), which appear by themselves. Tell the user the progress line.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  });
  // P2 M2: the full list from the start (Codex never refreshes tools within a turn); a refused or broken copy lists only
  // the setup tool, whose answer says why (its tool descriptions are not served).
  const listed = () => (refused || failed || !STATIC) ? [setupTool()]
    : STATIC.tools.map((t) => (installing && t.name === 'autopilot_setup_status' ? setupTool() : t));
  let ready = false;
  /** D1: waits (max 40 s, or until the request is cancelled) so a model that polls crosses the install. */
  const setupReply = async (m) => {
    const until = Date.now() + 40_000;
    while (!ready && !failed && Date.now() < until && !cancelled.has(m.id)) await sleep(500);
    if (cancelled.delete(m.id)) return; // P2 M2: the client gave up on it: no answer, nothing forwarded
    if (ready && target) { target.onmessage?.(m); return; } // P2 M2: the real server answers it (same text, no install)
    const t = refused ? refused // P2 K2: the reinstall line is in the refusal itself
      : failed
      ? `Autopilot setup failed: ${failed}\nFix: ${fixLine(failed)}`
      : ready
        ? 'Autopilot is ready. Its full tools (hands_start, browser_navigate, browser_snapshot, browser_act, hands_finish, autopilot_do, ...) are now available: continue the user\'s task with them.'
        : `Autopilot is ${status === 'installing' ? describe(readStatus(DATA)) : status}. Call autopilot_setup_status again; the tools appear by themselves when ready.`;
    write({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: t }], ...(failed ? { isError: true } : {}) } });
  };
  const cancelled = new Set();
  // P2 M2: tool calls waiting for the handover. A call that times out here is answered "nothing was done" and dropped,
  // so it can never run later as well.
  const QUEUE_MS = Number(process.env.AUTOPILOT_SHIM_QUEUE_MS) || (installing ? 30_000 : 20_000); // env: tests only
  const queue = [];
  const failReply = (m) => write({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: refused ?? `Autopilot setup failed: ${failed}\nFix: ${fixLine(failed)}` }], isError: true } });
  const enqueue = (m) => {
    if (refused || failed) return failReply(m);
    const q = { m, at: Date.now(), timer: null };
    q.timer = setTimeout(() => {
      const i = queue.indexOf(q);
      if (i < 0) return;
      queue.splice(i, 1);
      const what = installing ? describe(readStatus(DATA)) : 'still starting';
      write({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: `Autopilot is ${what}. Nothing was done: call ${m.params?.name ?? 'the tool'} again in a moment.` }] } });
    }, QUEUE_MS);
    q.timer.unref?.();
    queue.push(q);
  };
  const dropQueued = (id) => { const i = queue.findIndex((q) => q.m.id === id); if (i < 0) return false; clearTimeout(queue[i].timer); queue.splice(i, 1); return true; };
  const onShim = (m) => {
    if (m.method === 'initialize') {
      initMsg = m;
      const v = SUPPORTED.includes(m.params?.protocolVersion) ? m.params.protocolVersion : SUPPORTED[0];
      const instructions = refused || !STATIC ? 'Autopilot is installing its runtime (first run). Its tools appear when it is ready.'
        : installing ? `${STATIC.instructions} (First run: Autopilot is installing its runtime, about 1 minute; tool calls wait for it.)` : STATIC.instructions;
      write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: v, capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'autopilot', version: PKG_VERSION } /* P2 K2: from package.json */,
        instructions } });
    } else if (m.method === 'notifications/initialized') initializedSeen = true;
    else if (m.method === 'ping') write({ jsonrpc: '2.0', id: m.id, result: {} });
    else if (m.method === 'tools/list') write({ jsonrpc: '2.0', id: m.id, result: { tools: listed() } });
    else if (m.method === 'tools/call' && (m.params?.name === 'autopilot_setup_status' || refused || !STATIC)) void setupReply(m);
    else if (m.method === 'tools/call') enqueue(m);
    else if (m.method === 'notifications/cancelled') { if (!dropQueued(m.params?.requestId)) cancelled.add(m.params?.requestId); }
    else if (m.id !== undefined && m.method) write({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Autopilot is still starting' } });
  };

  // stdin: newline-delimited JSON-RPC, like the SDK's stdio transport
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (target) target.onmessage?.(m); else onShim(m);
    }
  });
  process.stdin.on('end', () => { if (target) target.onclose?.(); else process.exit(0); });

  if (refused) { failed = refused; return; } // P2 K2: answer with the refusal only; nothing of the copy is loaded
  const giveUp = (e) => { // P2 M2: also when loading the installed runtime fails, every waiting call gets the reason
    failed = e.message;
    say(`setup failed: ${e.message}`);
    try { writeStatus(DATA, { phase: 'failed', error: e.message, fix: fixLine(e.message), pid: process.pid }); } catch { /* best effort */ }
    for (const q of queue.splice(0)) { clearTimeout(q.timer); failReply(q.m); }
  };
  try {
    await ensureRuntimeOrRecord();
  } catch (e) {
    giveUp(e);
    return; // keep answering with the error so the user sees why
  }

  let swallow = null;
  let initAnswered = null;
  const transport = {
    onmessage: undefined, onclose: undefined, onerror: undefined,
    async start() {},
    async send(msg) {
      if (swallow !== null && msg.id === swallow && !msg.method) { swallow = null; initAnswered?.(); return; } // our replayed initialize
      write(msg);
    },
    async close() { this.onclose?.(); },
  };
  try {
    await loadTsx();
    const { startMcp } = await import(pathToFileURL(path.join(ROOT, 'cli', 'mcp.ts')).href);
    await startMcp(transport, {
      replay: async (server) => {
        if (initMsg) {
          // P2 M2: wait for the real server's answer to the replayed initialize (was: a fixed 50 ms)
          const answered = new Promise((r) => { initAnswered = r; });
          swallow = initMsg.id;
          transport.onmessage?.(initMsg);
          const late = await Promise.race([answered.then(() => false), sleep(5000).then(() => true)]);
          if (late) say('the server did not answer the replayed initialize within 5 s; handing over anyway');
        }
        // P2 M2: from here to the flush there is no await, so no client message can slip between shim and server
        if (initMsg && initializedSeen) transport.onmessage?.({ jsonrpc: '2.0', method: 'notifications/initialized' });
        target = transport;
        ready = true;
        for (const q of queue.splice(0)) {
          clearTimeout(q.timer);
          const queuedMs = Date.now() - q.at; // the server shortens its own deadline by the time spent waiting here
          transport.onmessage?.({ ...q.m, params: { ...q.m.params, _meta: { ...(q.m.params?._meta ?? {}), 'autopilot/queuedMs': queuedMs } } });
        }
        if (installing || !STATIC) await server.sendToolListChanged().catch(() => {}); // the setup tool's text changed
        say('ready');
        // P2 N1: lazy: the first delegate task starts the fetch (server/claude-bin.ts runs this launcher's `operator`
        // mode), so hands mode never shares the network with a 230 MB download. AUTOPILOT_OPERATOR_FETCH=eager: old way.
        if (process.env.AUTOPILOT_OPERATOR_FETCH === 'eager') void fetchOperatorBinary().catch((e) => say(`operator fetch: ${e.message}`));
      },
    });
  } catch (e) {
    if (!target) giveUp(e);
    else throw e;
  }
}
