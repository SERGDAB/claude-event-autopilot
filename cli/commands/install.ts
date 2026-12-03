// P2 (B1): `autopilot install --target codex|cursor`: register Autopilot's MCP server (and the skill) in another agent.
//   codex:  ~/.codex/config.toml [mcp_servers.autopilot] + the skill in ~/.agents/skills/autopilot/SKILL.md
//   cursor: ~/.cursor/mcp.json mcpServers.autopilot
// Idempotent: only our own table/key is replaced. P2 F1: the `install` command now goes through agents.ts (one backup
// per file, <file>.autopilot-backup = the state before Autopilot first changed it); installCodex/installCursor stay.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { Command } from 'commander';
import { REPO_ROOT } from '../../server/config.js';

const LAUNCHER = () => path.join(REPO_ROOT, 'plugin', 'bin', 'autopilot-mcp.mjs');
const tomlStr = (s: string) => JSON.stringify(s); // TOML basic strings use the same escapes as JSON for our paths

function writeWithBackup(file: string, next: string): { file: string; changed: boolean; backup?: string } {
  const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  if (cur === next) return { file, changed: false };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let backup: string | undefined;
  if (cur !== null) {
    backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.copyFileSync(file, backup);
  }
  fs.writeFileSync(file, next);
  return { file, changed: true, ...(backup ? { backup } : {}) };
}

/** Replace (or append) the [mcp_servers.autopilot] table and its sub-tables in a Codex config.toml. */
export function upsertCodexToml(cur: string, launcher: string): string {
  const block = [
    '[mcp_servers.autopilot]',
    'command = "node"',
    `args = [${tomlStr(launcher)}]`,
    'startup_timeout_sec = 60',
    'tool_timeout_sec = 120',
    '',
    '[mcp_servers.autopilot.env]',
    'AUTOPILOT_MCP_DEADLINE_MS = "100000"',
    '',
  ].join('\n');
  const lines = cur.split(/\r?\n/);
  const out: string[] = [];
  let skipping = false;
  let replaced = false;
  for (const line of lines) {
    const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(line);
    if (header) {
      const name = header[1].replace(/\s+/g, '');
      const ours = name === 'mcp_servers.autopilot' || name.startsWith('mcp_servers.autopilot.') || name === 'mcp_servers."autopilot"';
      if (ours) {
        if (!replaced) { out.push(...block.trimEnd().split('\n'), ''); replaced = true; }
        skipping = true;
        continue;
      }
      skipping = false;
    }
    if (!skipping) out.push(line);
  }
  let text = out.join('\n').replace(/\n{3,}/g, '\n\n');
  if (!replaced) text = (text.trimEnd() ? text.trimEnd() + '\n\n' : '') + block;
  return text.endsWith('\n') ? text : text + '\n';
}

export function upsertCursorJson(cur: string | null, launcher: string): string {
  let j: Record<string, any> = {};
  if (cur && cur.trim()) j = JSON.parse(cur);
  j.mcpServers = { ...(j.mcpServers ?? {}), autopilot: { command: 'node', args: [launcher] } };
  return JSON.stringify(j, null, 2) + '\n';
}

export function installCodex(home = os.homedir()) {
  const cfg = path.join(home, '.codex', 'config.toml');
  const cur = fs.existsSync(cfg) ? fs.readFileSync(cfg, 'utf8') : '';
  const config = writeWithBackup(cfg, upsertCodexToml(cur, LAUNCHER()));
  const skillSrc = path.join(REPO_ROOT, 'skill', 'SKILL.md');
  const skill = writeWithBackup(path.join(home, '.agents', 'skills', 'autopilot', 'SKILL.md'), fs.readFileSync(skillSrc, 'utf8'));
  return { target: 'codex', config, skill, next: 'Restart Codex. Check with /mcp that "autopilot" is listed.' };
}

export function installCursor(home = os.homedir()) {
  const cfg = path.join(home, '.cursor', 'mcp.json');
  const cur = fs.existsSync(cfg) ? fs.readFileSync(cfg, 'utf8') : null;
  const config = writeWithBackup(cfg, upsertCursorJson(cur, LAUNCHER()));
  return { target: 'cursor', config, next: 'Restart Cursor (or reload MCP servers in its settings).' };
}

// P2 F1: every agent goes through cli/commands/agents.ts (detect, plan, backup, apply); `uninstall` reverses it.
type RunOpts = { target: string; plan?: boolean; force?: boolean; prepare?: boolean };

/** P2 L1: from a packed copy (npx), agents are wired to a stable copy in AUTOPILOT_HOME/app, never to npm's cache. */
async function appStep(mode: 'install' | 'uninstall', o: RunOpts) {
  const { HOME } = await import('../../server/config.js');
  const app = await import('./app-copy.js');
  const appsDir = path.join(HOME, 'app');
  const skill = path.join(REPO_ROOT, 'skill', 'SKILL.md');
  if (mode === 'uninstall') {
    // only a full uninstall removes the copies, never the one this command runs from, and only when every agent was
    // unwired (a refused or failed config would otherwise be left naming a launcher that is gone)
    const real = (p: string) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
    const norm = (p: string) => (process.platform === 'win32' ? real(p).toLowerCase() : real(p));
    const inside = fs.existsSync(appsDir) && (norm(REPO_ROOT) + path.sep).startsWith(norm(appsDir) + path.sep);
    // P2 N1: from npx the command itself runs from a copy in appsDir (bin/autopilot.mjs), so the others go and this one
    // is named for the user to delete (it cannot remove the folder it runs from)
    const all = o.target === 'all' && fs.existsSync(appsDir);
    return { launcher: LAUNCHER(), skill, info: all ? { appsDir, action: 'remove' } : null,
      apply: (clean: boolean): { removed: boolean; why?: string } | null => {
        if (!all) return null;
        if (!clean) return { removed: false, why: 'kept: an agent was not unwired (see above); run uninstall again after fixing it' };
        if (inside) {
          for (const d of fs.readdirSync(appsDir)) { const p = path.join(appsDir, d); if (norm(p) !== norm(REPO_ROOT) && fs.statSync(p).isDirectory()) { try { app.removeTree(p); } catch { /* busy: next time */ } } }
          return { removed: false, why: `removed the other copies; the one running this command stays: delete ${appsDir} by hand` };
        }
        try { app.removeTree(appsDir); return { removed: true }; } catch (e) { return { removed: false, why: (e as Error).message }; }
      } };
  }
  // P2 N1: a dependency-less npx copy runs install from its app copy (bin/autopilot.mjs): plan it like the packed copy
  // (same content id, so action 'unchanged'), so config list, pruning and the runtime step still happen
  const inAppsDir = fs.existsSync(path.join(REPO_ROOT, '.autopilot-app-complete')) && path.resolve(path.dirname(REPO_ROOT)).toLowerCase() === path.resolve(appsDir).toLowerCase();
  if (!app.isPackedCopy(REPO_ROOT) && !inAppsDir) return { launcher: LAUNCHER(), skill, info: null, apply: (_c: boolean) => null };
  const p = app.planApp(REPO_ROOT, appsDir);
  return {
    launcher: p.launcher, skill, info: { dir: p.dir, action: p.action, prune: p.prune, from: p.from },
    apply: (_c: boolean) => { app.makeApp(p); return null; },
    after: (wired: boolean, configFiles: string[]) => {
      app.saveConfigList(appsDir, configFiles); // P2 K2: the `mcp` start prunes with the same "a config names it" rule
      const pruned = wired ? app.pruneApps(p, (d) => app.namedIn([...configFiles, ...app.scheduleFiles(HOME), ...app.bootRefs(HOME)], d)) /* P2 N1: bootRefs */ : { removed: [], kept: [] }; // P2 K2: nightly schedules too
      const prep = wired && o.prepare !== false ? app.prepareRuntime(p.launcher) : null;
      return { pruned, ...(prep ? { runtime: prep } : {}) };
    },
  };
}

async function runAgents(mode: 'install' | 'uninstall', o: RunOpts) {
  const a = await import('./agents.js');
  try {
    const step = await appStep(mode, o);
    const env = a.realEnv(step.launcher, step.skill);
    const plans = a.planAll(env, o.target, mode, { force: !!o.force });
    const info = step.info as { appsDir?: string; dir?: string; action: string } | null;
    const appLine = info ? (mode === 'uninstall'
      ? `Autopilot app copies: ${o.plan ? 'would remove' : 'remove'} ${info.appsDir} (your data in ${path.dirname(info.appsDir!)} stays)`
      : `Autopilot app: ${info.action === 'create' ? (o.plan ? 'would copy' : 'copied') : info.action === 'repair' ? (o.plan ? 'would replace (its files changed after install)' : 'replaced (its files changed after install)') : 'unchanged'} ${info.dir} (agents start it from there)`) : null; // P2 K2: repair
    if (o.plan) {
      const shown = plans.map((p) => ({ ...p, changes: p.changes.map(({ next: _n, ...c }) => c) }));
      process.stderr.write([...(appLine ? [appLine] : []), ...a.describe(plans, true)].join('\n') + '\n');
      process.stdout.write(JSON.stringify({ ok: true, plan: true, mode, ...(info ? { app: info } : {}), agents: shown }) + '\n');
      return;
    }
    if (mode === 'install') step.apply(true); // the copy first: configs must never point at a launcher that is not there
    const done = a.applyPlan(env, plans);
    const failed = done.flatMap((p) => p.changes.filter((c) => !c.ok).map((c) => `${p.agent}: ${c.file}`));
    const removal = mode === 'uninstall' ? step.apply(failed.length === 0) : null;
    if (appLine) process.stderr.write(appLine + (removal && !removal.removed ? `: ${removal.why}` : '') + '\n');
    process.stderr.write(a.describe(done, false).join('\n') + '\n');
    const wired = done.some((p) => p.wired);
    // every MCP config any agent could have (detected or not): a copy one of them names is never pruned
    const configFiles = a.AGENTS.flatMap((ag) => { try { return ag.plan(env, 'install', {}).filter((c) => c.what === 'mcp').map((c) => c.file); } catch { return []; } });
    const after = 'after' in step && step.after ? step.after(wired, configFiles) : null;
    const next = mode === 'install' && wired ? 'Restart the agents listed above, then say: "use autopilot to test sign-up on http://localhost:3000" (or /autopilot:try in Claude Code).' : undefined;
    if (next) process.stderr.write(`\n${next}\n`);
    process.stdout.write(JSON.stringify({ ok: failed.length === 0, mode, ...(info ? { app: { ...info, ...(after ?? {}), ...(removal ?? {}) } } : {}), agents: done, ...(failed.length ? { failed } : {}), ...(next ? { next } : {}) }) + '\n');
    if (failed.length) process.exitCode = 1;
  } catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, error: (e as Error).message }) + '\n');
    process.exitCode = 2;
  }
}

// ---------- P2 K2 (WAVE-IJL S2): `autopilot update` ----------
// Every install line pins a release tag (github:<repo>#vX.Y.Z), so nothing updates by itself. `update` finds the newest
// release tag on GitHub (git ls-remote, no API token) and runs that release's own installer through npx, which makes a
// new app copy and rewires the agents (the old copy is pruned). Plugin installs (Claude Code, Codex) update with their
// own commands: printed, never run.

/** The highest plain vX.Y.Z tag in `git ls-remote --tags --refs` output (pre-releases and other names ignored). */
export function newestTag(lsRemote: string): string | null {
  const tags = [...lsRemote.matchAll(/refs\/tags\/(v(\d+)\.(\d+)\.(\d+))\s*$/gm)].map((m) => ({ tag: m[1], n: [Number(m[2]), Number(m[3]), Number(m[4])] }));
  tags.sort((a, b) => b.n[0] - a.n[0] || b.n[1] - a.n[1] || b.n[2] - a.n[2]);
  return tags[0]?.tag ?? null;
}

/** What `update` would run, and the plugin lines it prints. Pure: no network, nothing written. */
export function updatePlan(slug: string, current: string, tag: string, target?: string) {
  const spec = `github:${slug}#${tag}`;
  return {
    current, tag, upToDate: current === tag,
    npx: ['-y', '--ignore-scripts', spec, 'install', ...(target && target !== 'all' ? ['--target', target] : [])],
    plugins: {
      claude: [`/plugin marketplace remove autopilot`, `/plugin marketplace add ${slug}#${tag}`, `/plugin install autopilot@autopilot`],
      codex: [`codex plugin marketplace remove autopilot`, `codex plugin marketplace add ${slug} --ref ${tag}`, `codex plugin add autopilot@autopilot`],
    },
  };
}

type UpdateOpts = { tag?: string; target?: string; plan?: boolean; force?: boolean };
async function runUpdate(o: UpdateOpts) {
  const out = (j: Record<string, unknown>) => process.stdout.write(JSON.stringify(j) + '\n');
  const { OUR_SLUG } = await import('./agents.js');
  const version = (() => { try { return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version as string; } catch { return '0.0.0'; } })();
  if (!OUR_SLUG) { out({ ok: false, error: 'package.json has no GitHub "repository"' }); process.exitCode = 2; return; }
  if (o.tag && !/^v\d+\.\d+\.\d+$/.test(o.tag)) { out({ ok: false, error: '--tag wants a release tag like v0.1.1' }); process.exitCode = 2; return; }
  if (fs.existsSync(path.join(REPO_ROOT, '.git'))) { out({ ok: false, error: `${REPO_ROOT} is a git clone: update it with git pull, then npm ci` }); process.exitCode = 1; return; }
  // a plugin cache (Claude Code, Codex): only the plugin's own commands update it
  const pluginOnly = /[\\/]plugins[\\/]/i.test(REPO_ROOT) && !fs.existsSync(path.join(REPO_ROOT, '.autopilot-app-complete'));
  let tag = o.tag ?? null;
  if (!tag) {
    const r = spawnSync('git', ['ls-remote', '--tags', '--refs', `https://github.com/${OUR_SLUG}.git`], { encoding: 'utf8', windowsHide: true, timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    tag = r.status === 0 ? newestTag(r.stdout) : null;
    if (!tag) {
      out({ ok: false, error: `could not list the releases of ${OUR_SLUG} (git ls-remote${r.status === 0 ? ': no vX.Y.Z tag yet' : `: ${(r.stderr || r.error?.message || '').trim().split(/\r?\n/).pop()}`}); pass --tag vX.Y.Z` });
      process.exitCode = 1;
      return;
    }
  }
  const p = updatePlan(OUR_SLUG, `v${version}`, tag, o.target);
  const pluginLines = [
    'Plugin installs update with their own commands (then restart the agent):',
    `  Claude Code: ${p.plugins.claude.join('  then  ')}`,
    `  Codex:       ${p.plugins.codex.join('  then  ')}`,
  ];
  // the version here is the one that runs `update`: from npx that is the line's tag, not what is installed, so the
  // "already newest" shortcut only holds inside an installed copy (install itself is idempotent anyway)
  const inCopy = fs.existsSync(path.join(REPO_ROOT, '.autopilot-app-complete'));
  if (p.upToDate && inCopy && !o.force) {
    process.stderr.write([`Autopilot ${p.current} is the newest release.`, ...pluginLines].join('\n') + '\n');
    out({ ok: true, ...p });
    return;
  }
  process.stderr.write([`Autopilot ${p.tag}: npx ${p.npx.join(' ')}`, ...pluginLines].join('\n') + '\n');
  if (o.plan || pluginOnly) { out({ ok: true, plan: true, ...(pluginOnly ? { pluginOnly: true } : {}), ...p }); return; }
  const win = process.platform === 'win32';
  const r = spawnSync(win ? 'npx.cmd' : 'npx', p.npx, { stdio: 'inherit', shell: win, windowsHide: true, env: { ...process.env, npm_config_update_notifier: 'false' } });
  if (r.status !== 0) process.exitCode = r.status ?? 1;
}

export function registerInstall(program: Command) {
  program.command('update')
    .description('install the newest Autopilot release (npx installs; prints the plugin update lines for Claude Code and Codex)')
    .option('--tag <vX.Y.Z>', 'a specific release instead of the newest')
    .option('--target <agent>', 'all | claude | codex | cursor | gemini | copilot | vscode | cline', 'all')
    .option('--plan', 'show what would run, run nothing')
    .option('--force', 'reinstall even when already on that release')
    .action((o: UpdateOpts) => runUpdate(o));
  program.command('install')
    .description('register the Autopilot MCP server and skill in your coding agents (all detected ones, or one)')
    .option('--target <agent>', 'all | claude | codex | cursor | gemini | copilot | vscode | cline', 'all') // P2 L1: default all
    .option('--plan', 'dry run: list what would change, write nothing')
    .option('--force', 'replace an "autopilot" entry or skill that is not ours')
    .option('--no-prepare', 'run from npx: do not install the runtime now (the first agent start does it)')
    .action((o: RunOpts) => runAgents('install', o));
  program.command('uninstall')
    .description('remove the Autopilot MCP server and skill from your coding agents (reverses install)')
    .option('--target <agent>', 'all | claude | codex | cursor | gemini | copilot | vscode | cline', 'all') // P2 L1: default all
    .option('--plan', 'dry run: list what would change, write nothing')
    .option('--force', 'also remove an "autopilot" entry or skill that is not ours')
    .action((o: RunOpts) => runAgents('uninstall', o));
}
