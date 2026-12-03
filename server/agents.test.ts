// P2 F1: `autopilot install|uninstall --target all` against a fake machine: temp HOME/USERPROFILE/APPDATA and an explicit
// PATH with fake agent binaries. Never reads or writes the real configs. Plain script: npx tsx server/agents.test.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-agents-'));
const home = path.join(root, 'home');
const appData = path.join(home, 'AppData', 'Roaming');
const localAppData = path.join(home, 'AppData', 'Local');
const bin = path.join(root, 'bin');
for (const d of [home, appData, localAppData, bin]) fs.mkdirSync(d, { recursive: true });
// belt and braces: anything that still calls os.homedir() lands in the temp home too
process.env.HOME = home; process.env.USERPROFILE = home; process.env.APPDATA = appData; process.env.LOCALAPPDATA = localAppData;

const { planAll, applyPlan, isOurSkill, codexBlock, removeCodexToml, which, backupPath } = await import('../cli/commands/agents.js');
import type { AgentEnv } from '../cli/commands/agents.js';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 500) : ''}`);
  if (!cond) failures++;
};
const read = (p: string) => fs.readFileSync(p, 'utf8');
const SKILL = '---\nname: autopilot\ndescription: test\n---\n\n# Autopilot: test skill\n';
const LAUNCHER = path.join(root, 'repo', 'plugin', 'bin', 'autopilot-mcp.mjs');
const cliCalls: string[][] = [];
const env: AgentEnv = {
  home, appData, localAppData, platform: 'win32', pathDirs: [bin], pathExt: ['.EXE', '.CMD'], env: {},
  launcher: LAUNCHER, skillText: SKILL,
  runCli: (_b, args) => { cliCalls.push(args); return { ok: true, out: '' }; },
};
const touch = (p: string, text = '') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };

// ---------- nothing installed: nothing written
{
  const plans = planAll(env, 'all', 'install');
  check('empty machine: no agent detected', plans.every((p) => !p.detected && p.changes.length === 0), plans.map((p) => p.agent));
  applyPlan(env, plans);
  check('empty machine: home untouched', fs.readdirSync(home).sort().join(',') === 'AppData', fs.readdirSync(home));
  let threw = false;
  try { planAll(env, 'nope', 'install'); } catch { threw = true; }
  check('unknown target throws', threw);
}

// ---------- config folder only (uninstalled agent) is skipped by --target all, wired when named
{
  fs.mkdirSync(path.join(home, '.gemini'));
  const p = planAll(env, 'all', 'install').find((x) => x.agent === 'gemini')!;
  check('gemini folder only: not touched by all', !p.detected && p.changes.length === 0 && /config folder only/.test(p.reason ?? ''), p);
  const named = planAll(env, 'gemini', 'install')[0];
  check('gemini folder only: named target plans it', named.changes.some((c) => c.action === 'create'), named);
  fs.rmSync(path.join(home, '.gemini'), { recursive: true });
}

// ---------- PATHEXT shims are found
touch(path.join(bin, 'codex.cmd'), '@echo off');
touch(path.join(bin, 'gemini.cmd'), '@echo off');
touch(path.join(bin, 'copilot.cmd'), '@echo off\r\nnode "%~dp0\\node_modules\\@aws\\copilot-cli\\bin.js" %*'); // AWS Copilot: not GitHub's
touch(path.join(bin, 'claude.cmd'), '@echo off'); // a .cmd shim: Claude Code is configured by file, not by its CLI
check('which honours PATHEXT', which(env, 'codex')?.endsWith('codex.cmd') === true);
check('AWS Copilot on PATH is not GitHub Copilot CLI', !planAll(env, 'all', 'install').find((p) => p.agent === 'copilot')!.detected);
touch(path.join(bin, 'copilot.cmd'), '@echo off\r\nnode "%~dp0\\node_modules\\@github\\copilot\\index.js" %*');
fs.mkdirSync(path.join(localAppData, 'Programs', 'cursor'), { recursive: true });
fs.mkdirSync(path.join(localAppData, 'Programs', 'Microsoft VS Code'), { recursive: true });
fs.mkdirSync(path.join(home, '.vscode', 'extensions', 'saoudrizwan.claude-dev-3.40.0'), { recursive: true });

// pre-existing user configs that must survive
const codexCfg = path.join(home, '.codex', 'config.toml');
touch(codexCfg, 'model = "o5"\r\n\r\n[mcp_servers.other]\r\ncommand = "x"\r\n');
const gemCfg = path.join(home, '.gemini', 'settings.json');
touch(gemCfg, '\uFEFF{\n    "theme": "dark",\n    "mcpServers": { "fs": { "command": "fs-mcp" } }\n}\n');
const vsCfg = path.join(appData, 'Code', 'User', 'mcp.json');
touch(vsCfg, '{\n  // my servers\n  "servers": {}\n}\n'); // JSONC: must be refused, not rewritten
const cursorCfg = path.join(home, '.cursor', 'mcp.json');
touch(cursorCfg, JSON.stringify({ mcpServers: { autopilot: { command: 'python', args: ['other.py'] } } }, null, 2)); // someone else's "autopilot"

// ---------- plan writes nothing
{
  const before = read(codexCfg);
  const plans = planAll(env, 'all', 'install');
  const ids = plans.filter((p) => p.detected).map((p) => p.agent).sort().join(',');
  check('all seven agents detected', ids === 'claude,cline,codex,copilot,cursor,gemini,vscode', ids);
  check('plan does not write', read(codexCfg) === before && !fs.existsSync(path.join(home, '.claude.json')));
  const vs = plans.find((p) => p.agent === 'vscode')!;
  check('JSONC mcp.json is refused with a snippet', vs.changes[0].action === 'refuse' && !!vs.changes[0].snippet, vs.changes[0]);
  const cur = plans.find((p) => p.agent === 'cursor')!;
  check('foreign "autopilot" entry is refused', cur.changes[0].action === 'refuse', cur.changes[0]);
  const skills = plans.flatMap((p) => p.changes).filter((c) => c.file.endsWith(path.join('.copilot', 'skills', 'autopilot', 'SKILL.md')));
  check('shared Copilot skill file planned once', skills.filter((c) => c.action === 'create').length === 1, skills.map((c) => c.action));
}

// ---------- install
{
  const done = applyPlan(env, planAll(env, 'all', 'install'));
  const codex = read(codexCfg);
  check('codex: our table added, other config kept, CRLF kept', codex.includes('[mcp_servers.autopilot]') && codex.includes('[mcp_servers.other]') && codex.includes('model = "o5"') && codex.includes('\r\n'), codex);
  check('codex: backup written', fs.existsSync(backupPath(codexCfg)) && read(backupPath(codexCfg)).includes('[mcp_servers.other]'));
  const gem = read(gemCfg);
  const gj = JSON.parse(gem.slice(1));
  check('gemini: BOM and 4-space indent kept, fs server kept', gem.charCodeAt(0) === 0xfeff && gem.includes('\n    "theme"') && gj.mcpServers.fs.command === 'fs-mcp' && gj.mcpServers.autopilot.args[0] === LAUNCHER, gem);
  const cj = JSON.parse(read(path.join(home, '.claude.json')));
  check('claude: user-scope mcpServers.autopilot (file path for a .cmd shim)', cj.mcpServers.autopilot.args[0] === LAUNCHER && cliCalls.length === 0, cj);
  check('claude: skill installed', read(path.join(home, '.claude', 'skills', 'autopilot', 'SKILL.md')) === SKILL);
  const cop = JSON.parse(read(path.join(home, '.copilot', 'mcp-config.json')));
  check('copilot: local server with all tools', cop.mcpServers.autopilot.type === 'local' && cop.mcpServers.autopilot.tools[0] === '*', cop);
  const cline = JSON.parse(read(path.join(appData, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json')));
  check('cline: server enabled', cline.mcpServers.autopilot.disabled === false, cline);
  check('vscode JSONC file untouched', read(vsCfg).includes('// my servers'));
  check('foreign cursor entry untouched', JSON.parse(read(cursorCfg)).mcpServers.autopilot.command === 'python');
  check('codex skill in ~/.agents/skills', isOurSkill(read(path.join(home, '.agents', 'skills', 'autopilot', 'SKILL.md'))));
  check('refusals are reported as not ok', done.some((p) => p.changes.some((c) => c.action === 'refuse' && !c.ok)));
  check('no temp files left', !JSON.stringify(fs.readdirSync(home, { recursive: true })).includes('autopilot-tmp'));
}

// ---------- idempotent
{
  const again = planAll(env, 'all', 'install');
  const writes = again.flatMap((p) => p.changes).filter((c) => ['create', 'update', 'remove', 'run'].includes(c.action));
  check('second install changes nothing', writes.length === 0, writes);
}

// ---------- --force replaces a foreign entry
{
  const p = planAll(env, 'cursor', 'install', { force: true });
  applyPlan(env, p);
  check('--force replaces the foreign entry', JSON.parse(read(cursorCfg)).mcpServers.autopilot.args[0] === LAUNCHER);
}

// ---------- a different "autopilot" skill is left alone
{
  const other = path.join(home, '.gemini', 'skills', 'autopilot', 'SKILL.md');
  fs.writeFileSync(other, '---\nname: autopilot\n---\nmy own airplane notes\n');
  const c = planAll(env, 'gemini', 'install')[0].changes.find((x) => x.what === 'skill')!;
  check('foreign skill refused', c.action === 'refuse', c);
  const u = planAll(env, 'gemini', 'uninstall')[0].changes.find((x) => x.what === 'skill')!;
  check('foreign skill not removed', u.action === 'refuse', u);
  fs.writeFileSync(other, SKILL);
}

// ---------- Claude Code via its own CLI when it is a native binary; plugin installed = skip
{
  const env2: AgentEnv = { ...env, pathDirs: [path.join(root, 'bin2')] };
  touch(path.join(root, 'bin2', 'claude.exe'), '');
  fs.rmSync(path.join(home, '.claude.json'));
  applyPlan(env2, planAll(env2, 'claude', 'install'));
  check('claude.exe: claude mcp add-json -s user is used', cliCalls.length === 1 && cliCalls[0].slice(0, 5).join(' ') === 'mcp add-json -s user autopilot', cliCalls);
  touch(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'autopilot@autopilot': [{}] } }));
  const p = planAll(env2, 'claude', 'install')[0];
  check('plugin installed: Claude Code skipped', p.changes.length === 1 && p.changes[0].action === 'skip', p.changes);
  fs.rmSync(path.join(home, '.claude', 'plugins'), { recursive: true });
}

// ---------- the backup is the state before Autopilot first changed the file
check('backup keeps the first original', !read(backupPath(codexCfg)).includes('autopilot') && read(backupPath(codexCfg)).includes('[mcp_servers.other]'));

// ---------- shared ~/.copilot/skills: uninstalling VS Code alone keeps it while Copilot CLI still has Autopilot
{
  const c = planAll(env, 'vscode', 'uninstall')[0].changes.find((x) => x.what === 'skill')!;
  check('shared skill kept on a single-agent uninstall', c.action === 'unchanged' && /Copilot CLI/.test(c.note ?? ''), c);
}

// ---------- Codex inline entry is refused, not duplicated
{
  const env3: AgentEnv = { ...env, env: { CODEX_HOME: path.join(root, 'codex3') } };
  touch(path.join(root, 'codex3', 'config.toml'), '[mcp_servers]\nautopilot = { command = "node", args = ["x/autopilot-mcp.mjs"] }\n');
  const c = planAll(env3, 'codex', 'install')[0].changes[0];
  check('codex inline autopilot refused', c.action === 'refuse', c);
  touch(path.join(root, 'codex3', 'config.toml'), '# keep me\n[mcp_servers."autopilot"]\ncommand = "node"\nargs = ["/x/autopilot-mcp.mjs"]\n');
  const d = planAll(env3, 'codex', 'install')[0].changes[0];
  check('codex quoted table header is recognised as ours', d.action === 'update' && (d.next ?? '').split('[mcp_servers.autopilot]').length === 2 && !(d.next ?? '').includes('"autopilot"'), d.next);
  check('CODEX_HOME honoured', d.file === path.join(root, 'codex3', 'config.toml'));
}

// ---------- uninstall reverses it
{
  applyPlan(env, planAll(env, 'all', 'uninstall'));
  const codex = read(codexCfg);
  check('codex: our table removed, rest kept', !codexBlock(codex) && codex.includes('[mcp_servers.other]') && codex.includes('model = "o5"'), codex);
  const gj = JSON.parse(read(gemCfg).replace(/^﻿/, ''));
  check('gemini: autopilot removed, fs kept', !gj.mcpServers.autopilot && gj.mcpServers.fs.command === 'fs-mcp', gj);
  check('skills removed', !fs.existsSync(path.join(home, '.claude', 'skills', 'autopilot')) && !fs.existsSync(path.join(home, '.copilot', 'skills', 'autopilot')) && !fs.existsSync(path.join(home, '.agents', 'skills', 'autopilot')));
  check('cursor: file left empty by uninstall is removed', !fs.existsSync(cursorCfg));
  const again = planAll(env, 'all', 'uninstall').flatMap((p) => p.changes).filter((c) => ['update', 'remove', 'run'].includes(c.action));
  check('second uninstall changes nothing', again.length === 0, again);
}

check('removeCodexToml on a file with only our table', removeCodexToml('[mcp_servers.autopilot]\ncommand = "node"\n\n[mcp_servers.autopilot.env]\nA = "1"\n') === '');

fs.rmSync(root, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
