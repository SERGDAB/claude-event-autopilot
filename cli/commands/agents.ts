// P2 F1: one installer for every coding agent. `autopilot install --target all|<agent> [--plan] [--force]` and
// `autopilot uninstall --target all|<agent> [--plan] [--force]` (registered in cli/commands/install.ts).
//
// Detection only reads. An agent counts as installed when its binary is on PATH (PATHEXT honoured on Windows), its app
// folder exists, or (Cline) its VS Code extension folder exists. A config folder alone ("config folder only, maybe
// uninstalled") is skipped by `--target all`; naming the agent wires it anyway. Nothing is created for an agent that
// is not detected.
//
// Writes: only our own key / table / skill folder; one backup per changed file (<file>.autopilot-backup, replaced each
// time); temp file + rename with a retry on EPERM/EBUSY; BOM, indentation and line endings kept. A config we cannot
// parse (JSON with comments, broken file) is refused for that agent with the snippet to paste. An `autopilot` entry
// that does not point at an autopilot-mcp.mjs launcher is someone else's and is refused unless --force.
//
// Paths are as each vendor documents them (checked from memory 2026-12; not all verified live):
//   Claude Code  `claude mcp add-json -s user` (fallback ~/.claude.json mcpServers) + ~/.claude/skills/autopilot
//   Codex        $CODEX_HOME|~/.codex/config.toml [mcp_servers.autopilot] + ~/.agents/skills/autopilot
//   Cursor       ~/.cursor/mcp.json mcpServers
//   Gemini CLI   ~/.gemini/settings.json mcpServers + ~/.gemini/skills/autopilot
//   Copilot CLI  ~/.copilot/mcp-config.json mcpServers (type local) + ~/.copilot/skills/autopilot
//   VS Code      <Code user dir>/mcp.json servers (type stdio) + ~/.copilot/skills/autopilot
//   Cline        <Code user dir>/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json mcpServers
// Tests build an AgentEnv with a temp HOME/APPDATA and an explicit PATH (server/agents.test.ts).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { upsertCodexToml } from './install.js';

export type AgentEnv = {
  home: string;
  appData?: string;
  localAppData?: string;
  platform: NodeJS.Platform;
  pathDirs: string[];
  pathExt: string[];
  env: Record<string, string | undefined>;
  launcher: string;
  skillText: string;
  /** Runs an agent's own CLI (Claude Code `claude mcp ...`). Injected by tests. */
  runCli?: (bin: string, args: string[]) => { ok: boolean; out: string };
};

export type Change = {
  agent: string;
  file: string;
  /** create/update/remove write files; run calls the agent's CLI; unchanged/skip/refuse write nothing */
  action: 'create' | 'update' | 'remove' | 'run' | 'unchanged' | 'skip' | 'refuse';
  what: 'mcp' | 'skill';
  note?: string;
  /** new content (create/update) */
  next?: string;
  /** CLI command (run) */
  cmd?: { bin: string; steps: string[][] };
  /** for refuse: what to paste by hand */
  snippet?: string;
};

export type Detection = { installed: boolean; evidence: string[]; configOnly?: string };
type Mode = 'install' | 'uninstall';
type Opts = { force?: boolean; target?: string };

export function realEnv(launcher: string, skillFile: string): AgentEnv {
  const e = process.env;
  return {
    home: os.homedir(), appData: e.APPDATA, localAppData: e.LOCALAPPDATA, platform: process.platform,
    pathDirs: (e.PATH ?? e.Path ?? '').split(path.delimiter).filter(Boolean),
    pathExt: process.platform === 'win32' ? (e.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [],
    env: { ...e }, launcher, skillText: fs.readFileSync(skillFile, 'utf8'),
    runCli: (bin, args) => {
      const r = spawnSync(bin, args, { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
      return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().slice(0, 500) };
    },
  };
}

// ------------------------------------------------------------------ detection helpers

export function which(env: AgentEnv, name: string): string | null {
  const exts = env.platform === 'win32' ? ['', ...env.pathExt.map((x) => x.toLowerCase())] : [''];
  for (const d of env.pathDirs) {
    for (const x of exts) {
      const p = path.join(d, name + x);
      try { if (fs.statSync(p).isFile()) return p; } catch { /* not here */ }
    }
  }
  return null;
}

const isDir = (p: string) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

/** A binary name that other tools share (`copilot` is also AWS Copilot; `code` can be another editor's shim) only
 * counts when its real path or its shim's text names the product. */
function binIs(file: string, re: RegExp): boolean {
  let real = file;
  try { real = fs.realpathSync(file); } catch { /* keep */ }
  if (re.test(real.replace(/\\/g, '/'))) return true;
  try { const st = fs.statSync(real); return st.size < 64 * 1024 && re.test(fs.readFileSync(real, 'utf8').replace(/\\/g, '/')); } catch { return false; }
}

function detect(env: AgentEnv, bins: (string | [string, RegExp])[], appDirs: string[], configDir: string | null): Detection {
  const evidence: string[] = [];
  for (const spec of bins) {
    const [b, re] = typeof spec === 'string' ? [spec, null] : spec;
    const w = which(env, b);
    if (w && (!re || binIs(w, re))) evidence.push(`${b} on PATH (${w})`);
  }
  for (const a of appDirs) if (isDir(a)) evidence.push(`app folder ${a}`);
  if (evidence.length) return { installed: true, evidence };
  if (configDir && isDir(configDir)) return { installed: false, evidence: [], configOnly: configDir };
  return { installed: false, evidence: [] };
}

function vscodeUserDir(env: AgentEnv): string {
  if (env.platform === 'win32') return path.join(env.appData ?? path.join(env.home, 'AppData', 'Roaming'), 'Code', 'User');
  if (env.platform === 'darwin') return path.join(env.home, 'Library', 'Application Support', 'Code', 'User');
  return path.join(env.env.XDG_CONFIG_HOME ?? path.join(env.home, '.config'), 'Code', 'User');
}

function macApps(env: AgentEnv, app: string): string[] {
  return env.platform === 'darwin' ? [path.join('/Applications', app), path.join(env.home, 'Applications', app)] : [];
}

function winPrograms(env: AgentEnv, ...rel: string[]): string[] {
  if (env.platform !== 'win32') return [];
  const local = env.localAppData ?? path.join(env.home, 'AppData', 'Local');
  return [path.join(local, 'Programs', ...rel)];
}

// ------------------------------------------------------------------ file helpers

type Text = { bom: boolean; eol: '\n' | '\r\n'; body: string };
function readText(file: string): Text | null {
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, 'utf8');
  const bom = raw.charCodeAt(0) === 0xfeff;
  const body = bom ? raw.slice(1) : raw;
  return { bom, eol: body.includes('\r\n') ? '\r\n' : '\n', body };
}
function renderText(t: Pick<Text, 'bom' | 'eol'>, body: string): string {
  const lf = body.replace(/\r\n/g, '\n');
  return (t.bom ? '\uFEFF' : '') + (t.eol === '\r\n' ? lf.replace(/\n/g, '\r\n') : lf);
}

/** P2 K2: this package's GitHub owner/repo (package.json "repository"), for recognising the Cursor button's entry. */
export const OUR_SLUG: string | null = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json'), 'utf8'));
    const url = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url ?? '';
    return /github(?:\.com[/:]|:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(url)?.[1] ?? null;
  } catch { return null; }
})();

/**
 * Our launcher? (an entry for another `autopilot` server is someone else's)
 * P2 K2 (WAVE-IJL S3): the Cursor button's entry is ours too: `npx [flags] github:<our slug>[#ref] mcp`, so uninstall
 * removes it and install replaces it with the app-copy launcher.
 */
export function isOurEntry(entry: unknown, slug: string | null = OUR_SLUG): boolean {
  const e = entry as { command?: unknown; args?: unknown } | null;
  const args = e?.args;
  if (!Array.isArray(args)) return false;
  if (args.some((a) => typeof a === 'string' && /autopilot-mcp\.mjs$/i.test(a.replace(/\\/g, '/')))) return true;
  if (!slug || typeof e?.command !== 'string' || !/^npx(\.cmd)?$/i.test(path.basename(e.command.replace(/\\/g, '/')))) return false;
  const spec = new RegExp(`^github:${slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(#[\\w./-]+)?$`, 'i');
  const i = args.findIndex((a) => typeof a === 'string' && spec.test(a));
  return i >= 0 && args[i + 1] === 'mcp' && args.length === i + 2 && args.slice(0, i).every((a) => typeof a === 'string' && a.startsWith('-'));
}

function indentOf(body: string): string | number {
  const m = /^([ \t]+)"/m.exec(body);
  return m ? m[1] : 2;
}

/** Plan a JSON config edit: set or delete <container>.autopilot. */
function planJson(agent: string, file: string, container: string, entry: Record<string, unknown>, mode: Mode, opts: Opts, pasteHint?: string): Change {
  const t = readText(file);
  const snippet = JSON.stringify({ [container]: { autopilot: entry } }, null, 2);
  let j: Record<string, any> = {};
  if (t && t.body.trim()) {
    try { j = JSON.parse(t.body); } catch (e) {
      return { agent, file, what: 'mcp', action: 'refuse', snippet,
        note: `cannot parse ${path.basename(file)} (comments or invalid JSON: ${(e as Error).message.split('\n')[0]}); add the snippet by hand${pasteHint ? ` or run: ${pasteHint}` : ''}` };
    }
    if (!j || typeof j !== 'object' || Array.isArray(j)) return { agent, file, what: 'mcp', action: 'refuse', snippet, note: 'not a JSON object' };
  }
  const box = j[container];
  if (box !== undefined && (box === null || typeof box !== 'object' || Array.isArray(box))) {
    return { agent, file, what: 'mcp', action: 'refuse', snippet, note: `"${container}" in ${path.basename(file)} is not an object; add the snippet by hand` };
  }
  const cur = box?.autopilot;
  if (cur !== undefined && !isOurEntry(cur) && !opts.force) {
    return { agent, file, what: 'mcp', action: 'refuse', note: `an "autopilot" server that is not Autopilot's launcher is already configured here; left alone (--force replaces or removes it)` };
  }
  if (mode === 'uninstall') {
    if (cur === undefined) return { agent, file, what: 'mcp', action: 'unchanged', note: 'not configured' };
    const next = { ...j, [container]: { ...j[container] } };
    delete next[container].autopilot;
    // a file that now holds nothing but an empty container is most likely the one install created: remove it
    if (Object.keys(next).length === 1 && Object.keys(next[container]).length === 0) return { agent, file, what: 'mcp', action: 'remove', note: 'remove autopilot (the file is empty without it)' };
    return { agent, file, what: 'mcp', action: 'update', next: renderText(t!, JSON.stringify(next, null, indentOf(t!.body)) + '\n'), note: 'remove autopilot' };
  }
  const same = (a: any, b: Record<string, unknown>) => a?.command === b.command && JSON.stringify(a?.args) === JSON.stringify(b.args)
    && Object.keys(b).every((k) => ['command', 'args', 'env'].includes(k) || JSON.stringify(a?.[k]) === JSON.stringify(b[k]));
  if (cur !== undefined && same(cur, entry)) return { agent, file, what: 'mcp', action: 'unchanged', note: 'already configured' };
  const next = { ...j, [container]: { ...(j[container] ?? {}), autopilot: entry } };
  const fmt = t ?? { bom: false, eol: '\n' as const, body: '' };
  return { agent, file, what: 'mcp', action: t ? 'update' : 'create', next: renderText(fmt, JSON.stringify(next, null, t ? indentOf(t.body) : 2) + '\n'), note: cur === undefined ? 'add autopilot' : 'update autopilot' };
}

/** Our skill file? Front matter says name: autopilot and the body is about Autopilot. */
export function isOurSkill(text: string): boolean {
  const fm = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  return !!fm && /^name:\s*autopilot\s*$/m.test(fm[1]) && /Autopilot/.test(text);
}

function planSkill(agent: string, dir: string, env: AgentEnv, mode: Mode, opts: Opts, note?: string): Change {
  const file = path.join(dir, 'autopilot', 'SKILL.md');
  const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  if (cur !== null && !isOurSkill(cur) && !opts.force) return { agent, file, what: 'skill', action: 'refuse', note: 'a different "autopilot" skill is here; left alone (--force replaces or removes it)' };
  if (mode === 'uninstall') return cur === null ? { agent, file, what: 'skill', action: 'unchanged', note: 'not installed' } : { agent, file, what: 'skill', action: 'remove' };
  if (cur === env.skillText) return { agent, file, what: 'skill', action: 'unchanged', note: 'already installed' };
  return { agent, file, what: 'skill', action: cur === null ? 'create' : 'update', next: env.skillText, ...(note ? { note } : {}) };
}

/** ~/.copilot/skills is shared by VS Code and Copilot CLI: uninstalling one keeps it while the other still has Autopilot. */
function sharedSkill(c: Change, mode: Mode, opts: Opts, otherConfig: string, other: string): Change {
  if (mode !== 'uninstall' || c.action !== 'remove' || opts.target === 'all') return c;
  let still = false;
  try { still = /autopilot-mcp\.mjs/.test(fs.readFileSync(otherConfig, 'utf8')); } catch { /* none */ }
  return still ? { ...c, action: 'unchanged', note: `kept: ${other} still uses it` } : c;
}

// ------------------------------------------------------------------ agents

export type Agent = {
  id: string;
  name: string;
  detect(env: AgentEnv): Detection;
  plan(env: AgentEnv, mode: Mode, opts: Opts): Change[];
  next?: string;
};

const stdio = (env: AgentEnv) => ({ command: 'node', args: [env.launcher] });

function claudeDirs(env: AgentEnv) {
  const cfg = env.env.CLAUDE_CONFIG_DIR;
  return { dir: cfg ?? path.join(env.home, '.claude'), json: cfg ? path.join(cfg, '.claude.json') : path.join(env.home, '.claude.json') };
}

function claudePluginInstalled(env: AgentEnv): boolean {
  try { return /"autopilot@/.test(fs.readFileSync(path.join(claudeDirs(env).dir, 'plugins', 'installed_plugins.json'), 'utf8')); } catch { return false; }
}

export const AGENTS: Agent[] = [
  {
    id: 'claude', name: 'Claude Code',
    detect: (env) => detect(env, ['claude'], [
      ...(env.platform === 'win32' && env.appData ? [path.join(env.appData, 'Claude', 'claude-code')] : []),
      ...(env.platform === 'darwin' ? [path.join(env.home, 'Library', 'Application Support', 'Claude', 'claude-code')] : []),
    ], claudeDirs(env).dir),
    plan(env, mode, opts) {
      const { dir, json } = claudeDirs(env);
      if (claudePluginInstalled(env)) {
        return [{ agent: 'claude', file: path.join(dir, 'plugins', 'installed_plugins.json'), what: 'mcp', action: 'skip',
          note: 'the Autopilot plugin is installed: it already brings the MCP server and the skills (manage it with /plugin)' }];
      }
      const entry = { type: 'stdio', ...stdio(env), env: {} };
      const fileChange = planJson('claude', json, 'mcpServers', entry, mode, opts, `claude mcp add-json -s user autopilot '${JSON.stringify(entry)}'`);
      const bin = which(env, 'claude');
      // Claude Code rewrites ~/.claude.json while it runs: prefer its own CLI (a native binary; .cmd shims need a shell)
      const cliOk = !!bin && (env.platform !== 'win32' || /\.exe$/i.test(bin)) && !!env.runCli;
      let mcp: Change = fileChange;
      if (cliOk && (fileChange.action === 'create' || fileChange.action === 'update')) {
        const add = ['mcp', 'add-json', '-s', 'user', 'autopilot', JSON.stringify(entry)];
        const remove = ['mcp', 'remove', '-s', 'user', 'autopilot'];
        mcp = { agent: 'claude', file: json, what: 'mcp', action: 'run',
          cmd: { bin: bin!, steps: mode === 'uninstall' ? [remove] : fileChange.note === 'update autopilot' ? [remove, add] : [add] },
          note: mode === 'install' ? 'via `claude mcp add-json -s user`' : 'via `claude mcp remove -s user`' };
      } else if (fileChange.action === 'create' || fileChange.action === 'update') {
        mcp = { ...fileChange, note: `${fileChange.note}; close Claude Code first (it rewrites this file while running)` };
      }
      return [mcp, planSkill('claude', path.join(dir, 'skills'), env, mode, opts)];
    },
    next: 'Restart Claude Code; /mcp lists "autopilot". The plugin (/plugin marketplace add SERGDAB/claude-event-autopilot#v0.2.0) is the preferred route.',
  },
  {
    id: 'codex', name: 'Codex',
    detect: (env) => detect(env, ['codex'], [], env.env.CODEX_HOME ?? path.join(env.home, '.codex')),
    plan(env, mode, opts) {
      const file = path.join(env.env.CODEX_HOME ?? path.join(env.home, '.codex'), 'config.toml');
      const t = readText(file);
      const body = t?.body ?? '';
      const block = codexBlock(body);
      let mcp: Change;
      if (codexInlineAutopilot(body)) {
        mcp = { agent: 'codex', file, what: 'mcp', action: 'refuse', note: 'autopilot is configured inline under [mcp_servers]; edit it by hand (an [mcp_servers.autopilot] table is what install writes)' };
      } else if (block !== null && !/autopilot-mcp\.mjs/.test(block.replace(/\\\\/g, '/')) && !opts.force) {
        mcp = { agent: 'codex', file, what: 'mcp', action: 'refuse', note: 'an [mcp_servers.autopilot] that is not Autopilot\'s launcher is configured; left alone (--force)' };
      } else if (mode === 'uninstall') {
        mcp = block === null ? { agent: 'codex', file, what: 'mcp', action: 'unchanged', note: 'not configured' }
          : { agent: 'codex', file, what: 'mcp', action: 'update', next: renderText(t!, removeCodexToml(body)), note: 'remove [mcp_servers.autopilot]' };
      } else {
        const nextBody = upsertCodexToml(body.replace(/\r\n/g, '\n'), env.launcher);
        mcp = nextBody === body.replace(/\r\n/g, '\n') ? { agent: 'codex', file, what: 'mcp', action: 'unchanged', note: 'already configured' }
          : { agent: 'codex', file, what: 'mcp', action: t ? 'update' : 'create', next: renderText(t ?? { bom: false, eol: '\n' }, nextBody), note: block === null ? 'add [mcp_servers.autopilot]' : 'update [mcp_servers.autopilot]' };
      }
      return [mcp, planSkill('codex', path.join(env.home, '.agents', 'skills'), env, mode, opts)];
    },
    next: 'Restart Codex; /mcp lists "autopilot".',
  },
  {
    id: 'cursor', name: 'Cursor',
    detect: (env) => detect(env, ['cursor'], [...winPrograms(env, 'cursor'), ...macApps(env, 'Cursor.app')], path.join(env.home, '.cursor')),
    // P2 L1: + the skill in Cursor's personal skills folder (Cursor loads ~/.cursor/skills/<name>/SKILL.md)
    plan: (env, mode, opts) => [planJson('cursor', path.join(env.home, '.cursor', 'mcp.json'), 'mcpServers', stdio(env), mode, opts),
      planSkill('cursor', path.join(env.home, '.cursor', 'skills'), env, mode, opts)],
    next: 'Restart Cursor (or reload MCP servers in its settings). In Agent chat: "use autopilot to ..." or /autopilot.',
  },
  {
    id: 'gemini', name: 'Gemini CLI',
    detect: (env) => detect(env, ['gemini'], [], path.join(env.home, '.gemini')),
    plan: (env, mode, opts) => [
      planJson('gemini', path.join(env.home, '.gemini', 'settings.json'), 'mcpServers', { ...stdio(env), timeout: 120000 }, mode, opts, `gemini mcp add -s user autopilot node "${env.launcher}"`),
      planSkill('gemini', path.join(env.home, '.gemini', 'skills'), env, mode, opts, 'skills need a recent Gemini CLI; older versions ignore this folder'),
    ],
    next: 'Restart Gemini CLI; /mcp lists "autopilot".',
  },
  {
    id: 'copilot', name: 'GitHub Copilot CLI',
    detect: (env) => detect(env, [['copilot', /@github\/copilot|github[-_]?copilot|\.copilot\//i]], [], path.join(env.home, '.copilot')),
    plan: (env, mode, opts) => [
      planJson('copilot', path.join(env.home, '.copilot', 'mcp-config.json'), 'mcpServers', { type: 'local', ...stdio(env), tools: ['*'] }, mode, opts),
      sharedSkill(planSkill('copilot', path.join(env.home, '.copilot', 'skills'), env, mode, opts), mode, opts, path.join(vscodeUserDir(env), 'mcp.json'), 'VS Code'),
    ],
    next: 'Restart Copilot CLI; /mcp lists "autopilot".',
  },
  {
    id: 'vscode', name: 'VS Code (Copilot agent mode)',
    detect: (env) => detect(env, [['code', /Microsoft VS Code|Visual Studio Code|\/share\/code\/|\/vscode\//i]], [...winPrograms(env, 'Microsoft VS Code'), ...macApps(env, 'Visual Studio Code.app')], vscodeUserDir(env)),
    plan: (env, mode, opts) => [
      planJson('vscode', path.join(vscodeUserDir(env), 'mcp.json'), 'servers', { type: 'stdio', ...stdio(env) }, mode, opts,
        `code --add-mcp '${JSON.stringify({ name: 'autopilot', ...stdio(env) })}'`),
      sharedSkill(planSkill('vscode', path.join(env.home, '.copilot', 'skills'), env, mode, opts, 'VS Code\'s personal skills folder (shared with Copilot CLI)'),
        mode, opts, path.join(env.home, '.copilot', 'mcp-config.json'), 'Copilot CLI'),
    ],
    next: 'In VS Code: MCP: List Servers -> autopilot -> Start (default profile only).',
  },
  {
    id: 'cline', name: 'Cline (VS Code extension)',
    detect(env) {
      const ext = path.join(env.home, '.vscode', 'extensions');
      let found: string[] = [];
      try { found = fs.readdirSync(ext).filter((d) => d.toLowerCase().startsWith('saoudrizwan.claude-dev-')).map((d) => path.join(ext, d)); } catch { /* no extensions */ }
      if (found.length) return { installed: true, evidence: [`extension ${found[0]}`] };
      const store = path.join(vscodeUserDir(env), 'globalStorage', 'saoudrizwan.claude-dev');
      return isDir(store) ? { installed: false, evidence: [], configOnly: store } : { installed: false, evidence: [] };
    },
    plan: (env, mode, opts) => [planJson('cline', path.join(vscodeUserDir(env), 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json'),
      'mcpServers', { ...stdio(env), disabled: false, autoApprove: [] }, mode, opts)],
    next: 'Cline picks the change up by itself (MCP Servers tab).',
  },
];

// ------------------------------------------------------------------ codex toml helpers

const header = (line: string) => /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(line)?.[1].replace(/\s+/g, '').replace(/["']/g, '') ?? null;
const oursHeader = (n: string) => n === 'mcp_servers.autopilot' || n.startsWith('mcp_servers.autopilot.');

/** `autopilot = {...}` or `autopilot.command = ...` under [mcp_servers], or dotted `mcp_servers.autopilot` keys at the
 * top level: forms the table editor does not handle. */
export function codexInlineAutopilot(toml: string): boolean {
  let cur = '';
  for (const line of toml.split(/\r?\n/)) {
    const h = header(line);
    if (h !== null) { cur = h; continue; }
    if (cur === 'mcp_servers' && /^\s*["']?autopilot["']?\s*[.=]/.test(line)) return true;
    if (cur === '' && /^\s*["']?mcp_servers["']?\s*\.\s*["']?autopilot["']?\s*[.=]/.test(line)) return true;
  }
  return false;
}

/** The text of our [mcp_servers.autopilot] tables, or null. */
export function codexBlock(toml: string): string | null {
  const out: string[] = [];
  let inside = false;
  for (const line of toml.split(/\r?\n/)) {
    const h = header(line);
    if (h !== null) inside = oursHeader(h);
    if (inside) out.push(line);
  }
  return out.length ? out.join('\n') : null;
}

export function removeCodexToml(toml: string): string {
  const out: string[] = [];
  let inside = false;
  for (const line of toml.replace(/\r\n/g, '\n').split('\n')) {
    const h = header(line);
    if (h !== null) inside = oursHeader(h);
    if (!inside) out.push(line);
  }
  const text = out.join('\n').trimEnd();
  return text ? text + '\n' : '';
}

// ------------------------------------------------------------------ plan + apply

export type AgentPlan = { agent: string; name: string; detected: boolean; evidence: string[]; configOnly?: string; wired: boolean; reason?: string; changes: Change[]; next?: string };

export function planAll(env: AgentEnv, target: string, mode: Mode, opts: Opts = {}): AgentPlan[] {
  const named = target !== 'all';
  const list = named ? AGENTS.filter((a) => a.id === target) : AGENTS;
  if (!list.length) throw new Error(`unknown target "${target}" (all, ${AGENTS.map((a) => a.id).join(', ')})`);
  const planned = new Set<string>();
  return list.map((a) => {
    const d = a.detect(env);
    const base = { agent: a.id, name: a.name, detected: d.installed, evidence: d.evidence, ...(d.configOnly ? { configOnly: d.configOnly } : {}) };
    const allowed = d.installed || (named && !!d.configOnly) || (mode === 'uninstall' && !!d.configOnly);
    if (!allowed) {
      return { ...base, wired: false, changes: [], reason: d.configOnly
        ? `config folder only (${d.configOnly}): maybe uninstalled; not touched (run --target ${a.id} to wire it anyway)`
        : named ? `${a.name} not found (no binary on PATH, no app folder); nothing written` : 'not installed; not touched' };
    }
    const changes = a.plan(env, mode, { ...opts, target }).map((c) => {
      // VS Code and Copilot CLI share ~/.copilot/skills: plan that file once
      if (planned.has(c.file) && c.action !== 'refuse') return { ...c, action: 'unchanged' as const, note: 'same file as above' };
      if (['create', 'update', 'remove', 'run'].includes(c.action)) planned.add(c.file);
      return c;
    });
    return { ...base, wired: changes.some((c) => ['create', 'update', 'remove', 'run', 'unchanged', 'skip'].includes(c.action)) && !changes.some((c) => c.action === 'refuse'), changes, ...(a.next ? { next: a.next } : {}) };
  });
}

function retry<T>(fn: () => T): T {
  for (let i = 0; ; i++) {
    try { return fn(); } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (i >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '')) throw e;
      const until = Date.now() + 100 * (i + 1);
      while (Date.now() < until) { /* brief wait: an editor or antivirus holds the file */ }
    }
  }
}

export function backupPath(file: string) { return `${file}.autopilot-backup`; }

/** Write through a symlinked config (dotfile managers) instead of replacing the link. */
const real = (file: string) => { try { return fs.realpathSync(file); } catch { return file; } };

/** The file as it was before Autopilot first changed it: written once, never overwritten by later runs. */
function backup(file: string): string | undefined {
  if (!fs.existsSync(file)) return undefined;
  const b = backupPath(file);
  if (fs.existsSync(b)) return b;
  retry(() => fs.copyFileSync(real(file), b));
  try { fs.chmodSync(b, fs.statSync(file).mode & 0o777); } catch { /* best effort */ }
  return b;
}

function writeAtomic(file: string, text: string) {
  const target = real(file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  let mode = 0o600; // a new config file: owner only (it may hold other servers' keys later)
  try { mode = fs.statSync(target).mode & 0o777; } catch { /* new file */ }
  const tmp = `${target}.autopilot-tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { mode });
  try { fs.chmodSync(tmp, mode); } catch { /* Windows */ }
  try { retry(() => fs.renameSync(tmp, target)); } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch { /* gone */ } throw e; }
}

export type Applied = Change & { ok: boolean; backup?: string; error?: string };

export function applyPlan(env: AgentEnv, plans: AgentPlan[]): (Omit<AgentPlan, 'changes'> & { changes: Applied[] })[] {
  return plans.map((p) => ({
    ...p,
    changes: p.changes.map((c): Applied => {
      const { next: _next, ...shown } = c;
      try {
        // configs get one backup; our own skill file is reproducible (a forced replace of someone else's skill is backed up)
        const keep = (f: string) => (c.what === 'mcp' || (fs.existsSync(f) && !isOurSkill(fs.readFileSync(f, 'utf8'))) ? backup(f) : undefined);
        if (c.action === 'create' || c.action === 'update') {
          const b = keep(c.file);
          writeAtomic(c.file, c.next!);
          return { ...shown, ok: true, ...(b ? { backup: b } : {}) };
        }
        if (c.action === 'remove') {
          const b = keep(c.file);
          retry(() => fs.rmSync(c.file, { force: true }));
          if (c.what === 'skill') { try { fs.rmdirSync(path.dirname(c.file)); } catch { /* not empty */ } }
          return { ...shown, ok: true, ...(b ? { backup: b } : {}) };
        }
        if (c.action === 'run' && c.cmd && env.runCli) {
          const b = backup(c.file);
          let out = '';
          for (const s of c.cmd.steps) { const r = env.runCli(c.cmd.bin, s); out = r.out; if (!r.ok) return { ...shown, ok: false, error: out || 'the command failed', ...(b ? { backup: b } : {}) }; }
          return { ...shown, ok: true, ...(b ? { backup: b } : {}) };
        }
        return { ...shown, ok: c.action !== 'refuse' };
      } catch (e) {
        return { ...shown, ok: false, error: (e as Error).message };
      }
    }),
  }));
}

/** Plain-text lines for people (the JSON result carries the same). */
export function describe(plans: { name: string; detected: boolean; evidence: string[]; reason?: string; changes: (Change & { backup?: string; error?: string })[] }[], dry: boolean): string[] {
  const lines: string[] = [];
  for (const p of plans) {
    lines.push(`${p.name}: ${p.detected ? `detected (${p.evidence.join('; ')})` : p.reason ?? 'not detected'}`);
    for (const c of p.changes) {
      const verb = dry ? { create: 'would create', update: 'would change', remove: 'would remove', run: 'would run', unchanged: 'unchanged', skip: 'skip', refuse: 'REFUSED' }[c.action]
        : { create: 'created', update: 'changed', remove: 'removed', run: 'ran', unchanged: 'unchanged', skip: 'skipped', refuse: 'REFUSED' }[c.action];
      lines.push(`  ${verb} ${c.what}: ${c.action === 'run' && c.cmd ? `${c.cmd.steps.map((st) => `${path.basename(c.cmd!.bin)} ${st.slice(0, 5).join(' ')}`).join(' then ')}` : c.file}${c.note ? ` (${c.note})` : ''}${c.backup ? ` [backup ${c.backup}]` : ''}${c.error ? ` ERROR ${c.error}` : ''}`);
      if (c.snippet) lines.push(`    paste: ${c.snippet.replace(/\s+/g, ' ')}`);
    }
  }
  return lines;
}
