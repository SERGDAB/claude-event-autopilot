// P2 (D1): shared by the plugin launcher (autopilot-mcp.mjs) and the SessionStart hook. Plain Node, no dependencies.
// Where the runtime is installed, how far the first-run install is (install-status.json), an ETA, and one clear fix
// line when it fails. Pure helpers are exported for tests (server/bootstrap.test.ts).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const REQUIRED = ['tsx', '@modelcontextprotocol/sdk', '@anthropic-ai/claude-agent-sdk', '@playwright/mcp', 'playwright-core', 'express', 'multer', 'ws', 'zod', 'commander', 'unpdf']; // P2 T1: + unpdf (server/pdf-text.ts)
/** Used for the ETA before any install has been timed on this computer (cold npm cache, ~120 packages). */
export const DEFAULT_INSTALL_SEC = 90;

const inside = (child, parent) => {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
};

/**
 * The plugin data dir. AUTOPILOT_PLUGIN_DATA is for tests (scripts/cold-start.mjs) and is honoured only inside the
 * OS temp dir: Claude Code forces CLAUDE_PLUGIN_DATA to ~/.claude/plugins/data/<id> and a test must not write there.
 */
const real = (p) => {
  try { return fs.realpathSync.native(p); } catch { /* not there yet: resolve its parent */ }
  try { return path.join(fs.realpathSync.native(path.dirname(p)), path.basename(p)); } catch { return path.resolve(p); }
};

export function dataDir(env = process.env) {
  const o = env.AUTOPILOT_PLUGIN_DATA;
  // real paths on both sides: a junction or symlink cannot smuggle it out of the temp dir; 8.3 vs long names match
  if (o && path.isAbsolute(o) && inside(real(o), real(os.tmpdir()))) return real(o);
  if (env.CLAUDE_PLUGIN_DATA) return path.resolve(env.CLAUDE_PLUGIN_DATA);
  return path.join(path.resolve(env.AUTOPILOT_HOME || path.join(os.homedir(), '.autopilot')), 'plugin-data');
}

export const depsIn = (dir, req = REQUIRED) => req.every((p) => fs.existsSync(path.join(dir, 'node_modules', p, 'package.json')));

/** The lockfile's non-dev packages that npm installs on this platform (progress denominator). */
export function expectedPackages(lock, platform = process.platform, arch = process.arch) {
  const out = [];
  for (const [k, v] of Object.entries(lock?.packages ?? {})) {
    if (!k.startsWith('node_modules/') || v.dev) continue;
    if (Array.isArray(v.os) && !v.os.includes(platform)) continue;
    if (Array.isArray(v.cpu) && !v.cpu.includes(arch)) continue;
    out.push(k);
  }
  return out;
}

/**
 * D1: the lockfile without the Agent SDK's platform binaries (@anthropic-ai/claude-agent-sdk-<os>-<cpu>, ~230 MB to
 * download; only delegate mode's background operator needs one). Hands mode is ready without them, so the first-run
 * install is about 4x faster; fetchOperatorBinary() gets this platform's binary afterwards, into its own dir.
 */
export const SDK_BIN = /^node_modules\/@anthropic-ai\/claude-agent-sdk-[a-z0-9]+-[a-z0-9]+(-musl)?$/;
export function slimLock(lock) {
  const out = structuredClone(lock);
  for (const k of Object.keys(out.packages ?? {})) if (SDK_BIN.test(k)) delete out.packages[k];
  const sdk = out.packages?.['node_modules/@anthropic-ai/claude-agent-sdk'];
  if (sdk?.optionalDependencies) {
    for (const d of Object.keys(sdk.optionalDependencies)) if (SDK_BIN.test(`node_modules/${d}`)) delete sdk.optionalDependencies[d];
    if (!Object.keys(sdk.optionalDependencies).length) delete sdk.optionalDependencies;
  }
  return out;
}

/**
 * P2 N1: the runtime install (package.json + lockfile) from the full lockfile. package.json declares the runtime
 * packages under devDependencies (so `npx github:...` and Claude Code's plugin install do not npm-install ~100 packages
 * before anything runs; the launcher then gets the prebuilt bundle, or this). Keeps the closure of REQUIRED (node
 * resolution over the lockfile's paths: dependencies, optional and non-optional peer dependencies), clears the dev
 * flags, and writes a root entry that declares exactly those packages, so `npm ci` installs the same exact versions as
 * before without typescript and the type packages. Then slimLock drops the operator binaries.
 */
export function runtimeInstall(lock, pkg, names = REQUIRED) {
  const all = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  const deps = Object.fromEntries(names.map((n) => [n, all[n] ?? lock.packages?.[`node_modules/${n}`]?.version]).filter(([, v]) => v));
  const pkgs = lock.packages ?? {};
  const resolve = (from, name) => {
    let base = from;
    for (;;) {
      const p = base ? `${base}/node_modules/${name}` : `node_modules/${name}`;
      if (pkgs[p]) return p;
      if (!base) return null;
      const i = base.lastIndexOf('/node_modules/');
      base = i < 0 ? '' : base.slice(0, i);
    }
  };
  const keep = new Set();
  const queue = Object.keys(deps).map((n) => resolve('', n)).filter(Boolean);
  while (queue.length) {
    const p = queue.shift();
    if (keep.has(p)) continue;
    keep.add(p);
    const e = pkgs[p];
    const optionalPeers = e.peerDependenciesMeta ?? {};
    const want = [...Object.keys(e.dependencies ?? {}), ...Object.keys(e.optionalDependencies ?? {}), ...Object.keys(e.peerDependencies ?? {}).filter((n) => !optionalPeers[n]?.optional)];
    for (const n of want) { const r = resolve(p, n); if (r && !keep.has(r)) queue.push(r); }
  }
  const out = { ...structuredClone(lock), packages: { '': { name: pkg.name, version: pkg.version, dependencies: deps } } };
  for (const p of [...keep].sort()) {
    const { dev: _d, devOptional, peer: _p, ...e } = structuredClone(pkgs[p]);
    out.packages[p] = devOptional ? { ...e, optional: true } : e;
  }
  return { pkg: { name: pkg.name, version: pkg.version, private: true, dependencies: deps }, lock: slimLock(out) };
}

/** The platform binary package and version the lockfile pins, e.g. @anthropic-ai/claude-agent-sdk-win32-x64@0.3.332. */
export function operatorBinarySpec(lock, platform = process.platform, arch = process.arch) {
  const name = `@anthropic-ai/claude-agent-sdk-${platform}-${arch}`;
  const v = lock?.packages?.[`node_modules/${name}`]?.version;
  return v ? { name, version: v, spec: `${name}@${v}` } : null;
}

export function countInstalled(dir, expected) {
  let n = 0;
  for (const k of expected) if (fs.existsSync(path.join(dir, k, 'package.json'))) n++;
  return n;
}

/** Seconds left: from the rate so far once a quarter is done, else from the last timed install, else the default. */
export function eta({ elapsedSec, done, total, lastSec }) {
  const base = lastSec && lastSec > 0 ? lastSec : DEFAULT_INSTALL_SEC;
  if (total > 0 && done / total >= 0.25 && elapsedSec > 3) return Math.max(3, Math.round((elapsedSec / done) * (total - done)) + 5);
  return Math.max(5, Math.round(base - elapsedSec));
}

/** One line the user can act on, from npm's output or the error. */
export function fixLine(output = '') {
  const s = String(output);
  if (/could not run npm|ENOENT.*npm|npm(\.cmd)?: (command )?not found/i.test(s)) return 'Install Node.js 20 or newer with npm from https://nodejs.org, then restart Claude Code.';
  if (/needs Node\.js/i.test(s)) return 'Install Node.js 20.6 or newer from https://nodejs.org, then restart Claude Code.';
  if (/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED|network|proxy|CERT|SELF_SIGNED|UNABLE_TO_GET_ISSUER/i.test(s)) return 'npm could not reach registry.npmjs.org: check your internet connection or proxy (npm config get proxy), then run /mcp and reconnect autopilot.';
  if (/ENOSPC|no space/i.test(s)) return 'The disk is full: free about 500 MB, then run /mcp and reconnect autopilot.';
  if (/EACCES|EPERM|EBUSY|operation not permitted/i.test(s)) return 'npm could not write its files (permissions, or antivirus locking them): close other Claude Code windows, then run /mcp and reconnect autopilot.';
  return 'Run /mcp and reconnect autopilot to retry; if it fails again, run "node <plugin>/plugin/bin/autopilot-mcp.mjs prepare" in a terminal to see the npm error.';
}

export const statusFile = (data) => path.join(data, 'install-status.json');

export function readStatus(data) {
  try { return JSON.parse(fs.readFileSync(statusFile(data), 'utf8')); } catch { return null; }
}

export function writeStatus(data, st) {
  try {
    fs.mkdirSync(data, { recursive: true });
    const f = statusFile(data);
    fs.writeFileSync(`${f}.${process.pid}.tmp`, JSON.stringify({ ...st, at: Date.now() }));
    fs.renameSync(`${f}.${process.pid}.tmp`, f);
  } catch { /* progress is best effort */ }
}

/** "installing its runtime: 42/121 packages, about 35 s left" */
export function describe(st, now = Date.now()) {
  if (!st) return 'starting its first-run install';
  if (st.phase === 'ready') return 'ready';
  if (st.phase === 'failed') return `setup failed: ${st.error ?? 'unknown error'}. Fix: ${st.fix ?? fixLine(st.error)}`;
  const elapsed = Math.round((now - (st.startedAt ?? now)) / 1000);
  const left = eta({ elapsedSec: elapsed, done: st.done ?? 0, total: st.total ?? 0, lastSec: st.lastSec });
  const pk = st.total ? `${st.done ?? 0}/${st.total} packages, ` : '';
  return `installing its runtime (first run): ${pk}${elapsed} s so far, about ${left} s left`;
}

/** An install that has not written progress for this long is dead (crashed launcher, killed session). */
export const STALE_MS = 60_000;
export const isLive = (st, now = Date.now()) => !!st && st.phase === 'installing' && now - (st.at ?? 0) < STALE_MS;
