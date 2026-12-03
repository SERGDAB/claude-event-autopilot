// Paths, browser choice and the clean child environment. Owned by P1 (lead).
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Runtime data dir. Default ~/.autopilot; `AUTOPILOT_HOME=./workspace` in dev. */
export const HOME = path.resolve(process.env.AUTOPILOT_HOME ?? path.join(os.homedir(), '.autopilot'));

export const paths = {
  home: HOME,
  serverJson: path.join(HOME, 'server.json'),
  claudeMd: path.join(HOME, 'CLAUDE.md'),
  profile: path.join(HOME, 'profile.md'),
  playbooks: path.join(HOME, 'playbooks'),
  actions: path.join(HOME, 'actions'),
  recipes: path.join(HOME, 'recipes'),
  runs: path.join(HOME, 'runs'),
  golden: path.join(HOME, 'runs', 'golden'),
  uploads: path.join(HOME, 'uploads'),
  browserProfile: path.join(HOME, 'browser-profile'),
  // P2 C1: structured, rotated JSON-lines log (server/log.ts); the daemon's raw stdout/stderr go to daemon.out.
  logs: path.join(HOME, 'logs'),
  log: path.join(HOME, 'logs', 'server.log'),
  daemonOut: path.join(HOME, 'logs', 'daemon.out'),
  tasks: path.join(HOME, 'tasks.jsonl'), // P2 C1: durable task table (server/task-store.ts)
};

/**
 * 'playwright' (default; P2) or 'chrome' (Claude in Chrome, opt-in).
 * P2: env AUTOPILOT_BROWSER wins; otherwise `browser` in AUTOPILOT_HOME/settings.json (written by `autopilot setup`),
 * so the server, CLI and `pay status` agree without everyone exporting the same variable.
 */
export const BROWSER: 'chrome' | 'playwright' = (() => {
  const env = process.env.AUTOPILOT_BROWSER;
  if (env === 'playwright' || env === 'chrome') return env;
  try {
    const b = JSON.parse(fs.readFileSync(path.join(HOME, 'settings.json'), 'utf8')).browser;
    if (b === 'playwright' || b === 'chrome') return b;
  } catch { /* no settings yet */ }
  return 'playwright'; // P2: D4 (was 'chrome')
})();

export const MODEL = process.env.AUTOPILOT_MODEL; // undefined = SDK default

/** P2 C1: AUTOPILOT_HOME/settings.json, read fresh each call ({} when missing or broken). */
export function readSettings(): Record<string, any> {
  try { const j = JSON.parse(fs.readFileSync(path.join(HOME, 'settings.json'), 'utf8')); return j && typeof j === 'object' ? j : {}; } catch { return {}; }
}

/** Create the home layout and seed CLAUDE.md / recipes / profile from the repo if missing. */
export function ensureHome() {
  for (const p of [paths.home, paths.playbooks, paths.actions, paths.recipes, paths.runs, paths.golden, paths.uploads, paths.logs]) // P2 C1: + logs
    fs.mkdirSync(p, { recursive: true });
  const seed = (from: string, to: string) => {
    const src = path.join(REPO_ROOT, from);
    if (!fs.existsSync(to) && fs.existsSync(src)) fs.copyFileSync(src, to);
  };
  seedRules(); // P2: keeps operator rules current on upgrade (was: seed only if missing)
  seed('demo/profile.md', paths.profile);
  const recipeSrc = path.join(REPO_ROOT, 'recipes');
  if (fs.existsSync(recipeSrc))
    for (const f of fs.readdirSync(recipeSrc)) seed(path.join('recipes', f), path.join(paths.recipes, f));
}

/**
 * Operator rules (CLAUDE.md in the home) follow the repo's operator-rules/RULES.md across upgrades.
 * `.rules-seeded` holds the hash of the copy we last wrote. If the user never edited it, a newer RULES.md replaces it;
 * if they did, their file stays and the new rules go to CLAUDE.md.new with a note on stderr.
 */
function seedRules() {
  const src = path.join(REPO_ROOT, 'operator-rules/RULES.md');
  if (!fs.existsSync(src)) return;
  const stamp = path.join(paths.home, '.rules-seeded');
  const hash = (s: string) => createHash('sha256').update(s.replace(/\r\n/g, '\n')).digest('hex');
  const next = fs.readFileSync(src, 'utf8');
  const write = () => { fs.writeFileSync(paths.claudeMd, next); fs.writeFileSync(stamp, hash(next)); };
  if (!fs.existsSync(paths.claudeMd)) return write();
  const cur = fs.readFileSync(paths.claudeMd, 'utf8');
  if (hash(cur) === hash(next)) { if (!fs.existsSync(stamp)) fs.writeFileSync(stamp, hash(next)); return; }
  const seeded = fs.existsSync(stamp) ? fs.readFileSync(stamp, 'utf8').trim() : '';
  if (seeded && seeded === hash(cur)) return write();
  // Installs from before the stamp existed: an unedited copy of any earlier RULES.md also upgrades.
  const prevFile = path.join(REPO_ROOT, 'operator-rules/previous-hashes.txt');
  const prev = fs.existsSync(prevFile) ? fs.readFileSync(prevFile, 'utf8').split(/\s+/).filter(Boolean) : [];
  if (prev.includes(hash(cur))) return write();
  fs.writeFileSync(paths.claudeMd + '.new', next);
  process.stderr.write(`[autopilot] ${paths.claudeMd} has local edits; newer operator rules saved to CLAUDE.md.new\n`);
}

/**
 * Environment for the operator's Claude Code child. When autopilot is launched from inside Claude Code
 * (the normal case), inherited CLAUDE* / ANTHROPIC* vars make the child report "Not logged in".
 * Strip them so it uses the user's own /login.
 */
export function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/^(CLAUDE|ANTHROPIC)/.test(k)) continue;
    env[k] = v;
  }
  if (BROWSER === 'playwright' && process.env.AUTOPILOT_ANTHROPIC_API_KEY)
    env.ANTHROPIC_API_KEY = process.env.AUTOPILOT_ANTHROPIC_API_KEY;
  return env;
}

export function domainOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return undefined; }
}
