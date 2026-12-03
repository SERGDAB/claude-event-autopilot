// P2 L1: the stable app copy for zero-clone installs. Plain Node, no dependencies: used by `autopilot install`
// (cli/commands/app-copy.ts) and by bin/autopilot.mjs before tsx loads (`npx -y github:<repo> mcp`, the Cursor button).
//
// npx runs Autopilot from npm's cache (~/.npm/_npx/<hash>/node_modules/autopilot), which npm may delete, and which npx
// re-installs on every start for a git spec: on Windows that rename fails (EBUSY) while a running Autopilot still has
// files open there. So agents are wired to, and the server runs from, a copy in AUTOPILOT_HOME/app/<version>-<hash>/
// (no node_modules: the launcher links the shared runtime in AUTOPILOT_HOME/plugin-data).
//
// Copies are content-addressed (same files = same folder, never rewritten); a copy is complete only with its marker
// file; node_modules inside a copy is a junction/symlink to the shared runtime and is unlinked, never followed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const LAUNCHER_REL = path.join('plugin', 'bin', 'autopilot-mcp.mjs');
export const MARKER = '.autopilot-app-complete';
const SKIP = new Set(['node_modules', '.git']);

/** Running from a packed copy (npx cache, a global or project install), not a clone or a plugin cache? */
export function isPackedCopy(root) {
  return path.basename(path.dirname(path.resolve(root))).toLowerCase() === 'node_modules' && !fs.existsSync(path.join(root, '.git'));
}

/**
 * Every file under root, sorted. P2 K2 (review M2): node_modules and .git are skipped only at the top (the runtime link,
 * a clone's history); a nested one is listed like any file, and so is a symlink (`links` collects them), so neither can
 * hide code from the content hash. npm never packs nested node_modules, .git or symlinks, so a real package has none.
 */
function files(root, rel = '', links = null) {
  const out = [];
  for (const d of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    if (!rel && SKIP.has(d.name)) continue;
    const r = path.join(rel, d.name);
    if (d.isSymbolicLink()) { out.push(r); links?.push(r); }
    else if (d.isDirectory()) out.push(...files(root, r, links));
    else if (d.isFile()) out.push(r);
  }
  return out.sort();
}

/** sha256 hex over every file's path and content (in path order), leaving out the paths `skip` names. */
function contentHash(root, skip = () => false) {
  const h = createHash('sha256');
  for (const f of files(root)) {
    const rel = f.replace(/\\/g, '/');
    if (skip(rel)) continue;
    const full = path.join(root, f);
    h.update(rel + '\0');
    h.update(fs.lstatSync(full).isSymbolicLink() ? `symlink:${fs.readlinkSync(full)}` : fs.readFileSync(full)); // P2 K2
    h.update('\0');
  }
  return h.digest('hex');
}

/** <version>-<first 10 hex of a hash over every file's path and content>. */
export function appId(root) {
  let version = '0.0.0';
  try { version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version ?? version; } catch { /* keep */ }
  return `${version}-${contentHash(root, derived).slice(0, 10)}`; // P2 K2: derived files are not part of the id
}

/**
 * P2 K2: files that are not part of an app copy's identity: the marker, web/dist (restored from web-dist/ by the
 * postinstall or the launcher, checked against it separately) and docs/ (only the dev-only `data tune` writes there;
 * nothing executes it). makeApp does not copy web/dist.
 */
const OS_JUNK = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']); // written by Finder / Explorer when a folder is opened
const derived = (rel) => rel === MARKER || rel.startsWith('web/dist/') || rel.startsWith('docs/') || OS_JUNK.has(rel.split('/').pop().toLowerCase());

/**
 * P2 K2 (WAVE-IJL B2): is this app copy still what was copied? Recomputes the content hash (without the `derived`
 * files; web/dist must equal web-dist/ byte for byte) and compares it with the hash in the folder name.
 * A copy that is not under AUTOPILOT_HOME/app (a clone, a plugin cache) has no marker and is not checked.
 */
export function verifyApp(dir) {
  if (!fs.existsSync(path.join(dir, MARKER))) return { ok: true, checked: false };
  const want = /-([0-9a-f]{10})$/.exec(path.basename(path.resolve(dir)))?.[1];
  if (!want) return { ok: false, checked: true, why: `the folder name ${path.basename(dir)} carries no content hash` };
  const links = [];
  files(dir, '', links);
  if (links.length) return { ok: false, checked: true, why: `it holds a link that no package has (${links[0].replace(/\\/g, '/')})` };
  const got = contentHash(dir, derived).slice(0, 10);
  if (got !== want) return { ok: false, checked: true, why: `its files changed after install (hash ${got}, expected ${want})` };
  const dist = path.join(dir, 'web', 'dist');
  if (fs.existsSync(dist)) {
    for (const f of files(dist)) {
      const packed = path.join(dir, 'web-dist', f);
      if (!fs.existsSync(packed) || !fs.readFileSync(packed).equals(fs.readFileSync(path.join(dist, f)))) {
        return { ok: false, checked: true, why: `web/dist/${f.replace(/\\/g, '/')} differs from the packed cockpit` };
      }
    }
  }
  return { ok: true, checked: true };
}

const complete = (dir) => fs.existsSync(path.join(dir, LAUNCHER_REL)) && fs.existsSync(path.join(dir, MARKER));

/**
 * Older copies to remove once `keep` is wired: every complete copy but `keep` and the newest other one. Half-made
 * `.tmp-<pid>` folders are never counted; one older than an hour is a crashed install and is removed.
 * The caller also keeps any copy an agent config still names (pruneApps' `inUse`).
 */
function pruneList(appsDir, keep) {
  const dirs = [];
  const stale = [];
  try {
    for (const d of fs.readdirSync(appsDir, { withFileTypes: true })) {
      if (!d.isDirectory() || d.name.startsWith('.')) continue;
      const p = path.join(appsDir, d.name);
      if (/\.(tmp|trash)-\d+$/.test(d.name)) { if (Date.now() - fs.statSync(p).mtimeMs > 3600_000) stale.push(p); continue; } // P2 K2: trash too
      if (path.resolve(p) === path.resolve(keep) || !fs.existsSync(path.join(p, MARKER))) continue;
      dirs.push({ p, t: fs.statSync(p).mtimeMs });
    }
  } catch { /* none yet */ }
  dirs.sort((a, b) => b.t - a.t);
  return [...dirs.slice(1).map((d) => d.p), ...stale];
}

export function planApp(root, appsDir) {
  const id = appId(root);
  const dir = path.join(appsDir, id);
  // P2 K2 (B2): a complete copy whose files no longer match its hash is replaced ('repair'), never reused
  const action = !complete(dir) ? 'create' : verifyApp(dir).ok ? 'unchanged' : 'repair';
  return { from: root, dir, id, action, prune: pruneList(appsDir, dir), launcher: path.join(dir, LAUNCHER_REL), skill: path.join(dir, 'skill', 'SKILL.md') };
}

/**
 * Remove a folder without following a node_modules junction/symlink into the shared runtime.
 * P2 K2 (review S3): a copy is first renamed to <dir>.trash-<pid>, then deleted. A failed rename leaves the copy whole
 * instead of half deleted. Windows usually refuses the rename while files in it are open, but not always (a server that
 * loaded everything and holds no handle), and macOS/Linux never refuse: so pruning also keeps the newest other copy and
 * every copy a config or schedule names, and a running server's own copy is never the one pruned on its start path.
 */
export function removeTree(dir) {
  if (!fs.existsSync(dir)) return;
  if (!/\.(tmp|trash)-\d+$/.test(dir)) {
    const trash = `${dir}.trash-${process.pid}`;
    fs.renameSync(dir, trash); // throws when busy: nothing removed
    dir = trash;
  }
  const nm = path.join(dir, 'node_modules');
  try {
    if (fs.lstatSync(nm).isSymbolicLink()) { try { fs.unlinkSync(nm); } catch { fs.rmdirSync(nm); } }
  } catch { /* no node_modules */ }
  fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * Copy the package into its folder: temp dir + rename, so a half copy is never used. Safe when two starts race: a
 * complete copy that appeared meanwhile is kept and our temp copy dropped (it may already be running).
 */
export function makeApp(p) {
  if (p.action === 'unchanged') return;
  if (p.action === 'repair' && complete(p.dir) && !verifyApp(p.dir).ok) {
    // P2 K2 (B2): a changed copy is removed and made again from the package; a busy one (Windows: still running) stops
    try { removeTree(p.dir); } catch (e) { throw new Error(`the Autopilot copy in ${p.dir} was changed after install and cannot be replaced while it runs (${e.message}); close the agents using it and run the install line again`); }
  }
  if (complete(p.dir)) return;
  fs.mkdirSync(path.dirname(p.dir), { recursive: true });
  const tmp = `${p.dir}.tmp-${process.pid}`;
  removeTree(tmp);
  for (const f of files(p.from)) {
    if (derived(f.replace(/\\/g, '/'))) continue; // P2 K2: web/dist comes back from web-dist/ at the first start
    const dest = path.join(tmp, f);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(p.from, f), dest);
  }
  fs.writeFileSync(path.join(tmp, MARKER), JSON.stringify({ from: p.from, at: new Date().toISOString() }) + '\n');
  if (complete(p.dir)) { removeTree(tmp); return; }
  removeTree(p.dir); // an incomplete earlier copy (a crashed install)
  try { fs.renameSync(tmp, p.dir); } catch (e) {
    if (complete(p.dir)) { removeTree(tmp); return; } // another start won the race
    throw e;
  }
}

/** Remove the copies listed in the plan; one that is busy (Windows: a running server) is left for next time. */
export function pruneApps(p, inUse = () => false) {
  const removed = [];
  const kept = [];
  for (const d of p.prune) {
    if (inUse(d)) { kept.push(d); continue; } // an agent not rewired this time still starts it
    try { removeTree(d); removed.push(d); } catch { kept.push(d); }
  }
  return { removed, kept };
}

/**
 * P2 K2 (B2): the MCP config files `install` knows about, kept next to the copies (AUTOPILOT_HOME/app/.configs.json),
 * so the `mcp` start (the Cursor button, plain JS, no agent table) can prune with the same "a config names it" rule.
 */
export const CONFIGS_FILE = '.configs.json';
export function saveConfigList(appsDir, configFiles) {
  try { fs.mkdirSync(appsDir, { recursive: true }); fs.writeFileSync(path.join(appsDir, CONFIGS_FILE), JSON.stringify({ files: [...new Set(configFiles)] }, null, 2) + '\n'); } catch { /* best effort */ }
}
export function loadConfigList(appsDir) {
  try { const j = JSON.parse(fs.readFileSync(path.join(appsDir, CONFIGS_FILE), 'utf8')); return Array.isArray(j.files) ? j.files.filter((f) => typeof f === 'string') : []; } catch { return []; }
}
/** The usual MCP config files (as cli/commands/agents.ts writes them), for a home where install never saved its list. */
export function usualConfigs(env = process.env, home = os.homedir(), platform = process.platform) {
  const vscode = platform === 'win32' ? path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Code', 'User')
    : platform === 'darwin' ? path.join(home, 'Library', 'Application Support', 'Code', 'User')
      : path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Code', 'User');
  return [
    env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, '.claude.json') : path.join(home, '.claude.json'),
    path.join(env.CODEX_HOME || path.join(home, '.codex'), 'config.toml'),
    path.join(home, '.cursor', 'mcp.json'), path.join(home, '.gemini', 'settings.json'), path.join(home, '.copilot', 'mcp-config.json'),
    path.join(vscode, 'mcp.json'), path.join(vscode, 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json'),
  ];
}

/**
 * P2 K2 (review S7): nightly suite schedules (server/suites/schedule.ts) name the copy they were made from: the Windows
 * .cmd files in AUTOPILOT_HOME/suites and the macOS launchd agents. A copy one of them names is kept. (A Linux crontab
 * line is not read here: re-run `suite schedule` after an update there.)
 */
export function scheduleFiles(apHome, home = os.homedir()) {
  const out = [];
  try { for (const f of fs.readdirSync(path.join(apHome, 'suites'))) if (/\.(cmd|sh|plist)$/i.test(f)) out.push(path.join(apHome, 'suites', f)); } catch { /* none */ }
  const agents = path.join(home, 'Library', 'LaunchAgents');
  try { for (const f of fs.readdirSync(agents)) if (/^no\.autopilot\.suite\./.test(f)) out.push(path.join(agents, f)); } catch { /* none */ }
  return out;
}

/**
 * P2 N1: copies started by the release boot file (the Cursor button's `node -e` loader names no folder in the agent
 * config): bootMain writes AUTOPILOT_HOME/boot/<appId>.json naming its copy, and a copy one of them names is kept.
 */
export function bootRefs(apHome) {
  const fresh = (f) => { try { return Date.now() - fs.statSync(f).mtimeMs < 14 * 86_400_000; } catch { return false; } }; // refreshed at every boot start
  try { return fs.readdirSync(path.join(apHome, 'boot')).filter((f) => f.endsWith('.json')).map((f) => path.join(apHome, 'boot', f)).filter(fresh); } catch { return []; }
}

/** P2 K2: `github:<owner>/<repo>#v<version>` for this package (the npx spec every install line pins), or null. */
export function releaseSpec(root) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const url = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url ?? '';
    const m = /github(?:\.com[/:]|:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(url);
    return m && pkg.version ? `github:${m[1]}#v${pkg.version}` : null;
  } catch { return null; }
}

/** Does any of these config files name this folder (raw, JSON-escaped or with forward slashes)? */
export function namedIn(configFiles, dir) {
  const forms = [dir, dir.replace(/\\/g, '\\\\'), dir.replace(/\\/g, '/')].map((s) => s.toLowerCase());
  for (const f of configFiles) {
    let t = '';
    try { t = fs.readFileSync(f, 'utf8').toLowerCase(); } catch { continue; }
    if (forms.some((s) => t.includes(s))) return true;
  }
  return false;
}
