// Finds the Claude binary bundled with the Agent SDK for this platform (P2).
// Claude's self-updater renames the binary to claude.exe.old.<ts> on Windows, after which the SDK cannot start the
// operator ("Native CLI binary ... not found"). This puts it back and is used by the operator and `autopilot doctor`.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFile, spawn } from 'node:child_process'; // P2 E2; P2 N1: spawn
import { REPO_ROOT, HOME } from './config.js'; // P2 N1: HOME

/** Path of the Claude binary bundled with the Agent SDK for this platform, restoring it if a self-update moved it. */
export function operatorClaude(): { path?: string; restored?: boolean; error?: string } {
  const pkg = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  let dir: string;
  try {
    dir = path.dirname(createRequire(path.join(REPO_ROOT, 'package.json')).resolve(`${pkg}/package.json`));
  } catch {
    // D1: a plugin install leaves the binary out of node_modules and fetches it in the background into this dir
    const alt = process.env.AUTOPILOT_CLAUDE_DIR;
    // only once the launcher marked the download complete (npm exit 0), never a half-written binary
    if (alt && fs.existsSync(path.join(alt, '.autopilot-complete')) && fs.existsSync(path.join(alt, exe))) return { path: path.join(alt, exe) };
    if (alt) return { error: operatorMissing() }; // P2 N1: lazy: the first delegate task starts the download
    return { error: `${pkg} is not installed. Run npm install (without --omit=optional) in ${REPO_ROOT}.` };
  }
  const bin = path.join(dir, exe);
  if (fs.existsSync(bin)) return { path: bin };
  // Claude's self-updater renames the running binary to claude.exe.old.<ts> on Windows. Put it back.
  const old = fs.readdirSync(dir).filter((f) => f.startsWith(exe + '.old')).sort().pop();
  if (old) { fs.copyFileSync(path.join(dir, old), bin); return { path: bin, restored: true }; }
  return { error: `${bin} is missing. Reinstall: npm install --force ${pkg}` };
}

/**
 * P2 N1: the plugin launcher no longer fetches delegate mode's operator binary after every first start (hands mode, the
 * main path, never needs it). The first time it is wanted, run the launcher's `operator` mode detached: it takes the
 * launcher's own lock (several tries at once download it once) and writes the completion marker only after npm exit 0.
 * At most one run per process at a time; a failed run is tried again on the next delegate task. Its output goes to
 * AUTOPILOT_HOME/logs/operator-fetch.log. AUTOPILOT_LAUNCHER is set by the launcher itself (never inherited).
 */
let fetching = false;
let lastFailed = false;
export const OPERATOR_LOG = () => path.join(HOME, 'logs', 'operator-fetch.log');
export function startOperatorFetch(spawnFn: typeof spawn = spawn): 'started' | 'running' | 'unavailable' {
  const launcher = process.env.AUTOPILOT_LAUNCHER;
  if (fetching) return 'running';
  if (!launcher || !fs.existsSync(launcher)) return 'unavailable';
  fetching = true;
  try {
    let out: number | 'ignore' = 'ignore';
    try { fs.mkdirSync(path.dirname(OPERATOR_LOG()), { recursive: true }); out = fs.openSync(OPERATOR_LOG(), 'a'); } catch { /* no log */ }
    const child = spawnFn(process.execPath, [launcher, 'operator'], { detached: true, stdio: ['ignore', out, out], windowsHide: true });
    if (typeof out === 'number') { try { fs.closeSync(out); } catch { /* child has its own handle */ } }
    child.on('error', () => { fetching = false; lastFailed = true; });
    child.on('exit', (code) => { fetching = false; lastFailed = code !== 0; });
    child.unref();
    return 'started';
  } catch { fetching = false; lastFailed = true; return 'unavailable'; }
}

function operatorMissing(): string {
  const failedBefore = lastFailed;
  const s = startOperatorFetch();
  if (s === 'unavailable') return 'The background operator (delegate mode) is not downloaded yet and the download cannot start from here: restart the agent (its Autopilot launcher fetches it on the next delegate task). Hands mode works meanwhile.';
  return `The background operator (delegate mode) is downloading now, once (about 230 MB, 1-3 min)${failedBefore ? '; the last try failed, see ' + OPERATOR_LOG() : ''}. Use hands mode meanwhile, or retry in a few minutes.`;
}

// ---------- P2 E2 (A8): preflight before a task ----------
type BinCheck = { ok: true; path?: string } | { ok: false; error: string; fix: string };
let verified: string | undefined; // the binary path that already started once in this process

/**
 * Before a task: the operator's Claude binary exists (restored if a self-update moved it) and starts (`--version`,
 * 20 s, no window). Checked once per path; a missing file or a different path is checked again.
 * `deps` are for tests.
 */
export async function checkOperatorBinary(deps: {
  resolve?: typeof operatorClaude;
  run?: (bin: string) => Promise<{ ok: boolean; out: string }>;
} = {}): Promise<BinCheck> {
  const r = (deps.resolve ?? operatorClaude)();
  if (!r.path) return { ok: false, error: (r.error ?? 'the operator Claude binary was not found').replace(/\.+$/, ''), fix: 'reinstall Autopilot (or run `npm install` in its folder), then `autopilot doctor`.' };
  if (verified === r.path && !r.restored && fs.existsSync(r.path)) return { ok: true, path: r.path };
  const run = deps.run ?? ((bin: string) => new Promise<{ ok: boolean; out: string }>((resolve) => {
    execFile(bin, ['--version'], { timeout: 20_000, windowsHide: true, env: { ...process.env, DISABLE_AUTOUPDATER: '1' } }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: String(stdout || stderr || (err as Error | null)?.message || '').trim().slice(0, 200) }));
  }));
  const v = await run(r.path);
  if (!v.ok) return { ok: false, error: `${r.path} did not start (${v.out || 'no output'})`, fix: 'run `autopilot doctor`; if it stays red, reinstall Autopilot (npm install --force in its folder) or check that antivirus is not blocking claude.exe.' };
  verified = r.path;
  return { ok: true, path: r.path };
}
