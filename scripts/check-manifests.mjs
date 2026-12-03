#!/usr/bin/env node
// P2 C1: offline check of the Claude Code plugin + marketplace manifests (a subset of `claude plugin validate`, which
// needs the Claude CLI and is not available in CI). Usage: node scripts/check-manifests.mjs [root]  (default: repo root)
// Checks: JSON parses; names are kebab-case; required keys; every referenced path exists inside the plugin root;
// ${CLAUDE_PLUGIN_ROOT} paths in hooks/MCP resolve; hook events and types are known; SKILL.md front matter has
// name + description and the name matches its folder. Exit 1 with one line per problem.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const problems = [];
const bad = (file, msg) => problems.push(`${path.relative(root, file) || file}: ${msg}`);
const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const HOOK_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Notification', 'UserPromptSubmit', 'SessionStart', 'SessionEnd', 'Stop', 'SubagentStart', 'SubagentStop', 'PreCompact', 'PermissionRequest']);
const HOOK_TYPES = new Set(['command', 'prompt', 'agent', 'http']);

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { bad(file, `not valid JSON (${e.code === 'ENOENT' ? 'missing' : e.message})`); return null; }
}
/** A plugin-relative path ("./x") must exist and stay inside the root. */
function relPath(file, p, what) {
  if (typeof p !== 'string') { bad(file, `${what} must be a string path`); return; }
  if (!p.startsWith('./')) bad(file, `${what} "${p}" must start with ./`);
  const abs = path.resolve(root, p);
  if (!abs.startsWith(root)) bad(file, `${what} "${p}" leaves the plugin root`);
  else if (!fs.existsSync(abs)) bad(file, `${what} "${p}" does not exist`);
}
/** ${CLAUDE_PLUGIN_ROOT}/x inside commands/args must exist. */
function rootRefs(file, values) {
  for (const v of values) {
    if (typeof v !== 'string') continue;
    for (const m of v.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^\s"']+)/g)) {
      if (!fs.existsSync(path.join(root, m[1]))) bad(file, `\${CLAUDE_PLUGIN_ROOT}/${m[1]} does not exist`);
    }
  }
}

// ---------- marketplace.json ----------
const mpFile = path.join(root, '.claude-plugin', 'marketplace.json');
const mp = readJson(mpFile);
if (mp) {
  if (!KEBAB.test(mp.name ?? '')) bad(mpFile, `name "${mp.name}" must be kebab-case`);
  if (!mp.owner || typeof mp.owner.name !== 'string') bad(mpFile, 'owner.name is required');
  if (!Array.isArray(mp.plugins) || !mp.plugins.length) bad(mpFile, 'plugins must be a non-empty array');
  const seen = new Set();
  for (const p of mp.plugins ?? []) {
    if (!KEBAB.test(p.name ?? '')) bad(mpFile, `plugin name "${p.name}" must be kebab-case`);
    if (seen.has(p.name)) bad(mpFile, `duplicate plugin "${p.name}"`);
    seen.add(p.name);
    if (typeof p.source === 'string') { if (p.source.startsWith('./')) relPath(mpFile, p.source, `plugins[${p.name}].source`); }
    else if (!p.source || typeof p.source !== 'object') bad(mpFile, `plugins[${p.name}].source is required`);
  }
}

// ---------- plugin.json ----------
const pjFile = path.join(root, '.claude-plugin', 'plugin.json');
const pj = readJson(pjFile);
if (pj) {
  if (!KEBAB.test(pj.name ?? '')) bad(pjFile, `name "${pj.name}" must be kebab-case`);
  if (pj.version !== undefined && !/^\d+\.\d+\.\d+([-+].+)?$/.test(pj.version)) bad(pjFile, `version "${pj.version}" is not semver`);
  for (const key of ['skills', 'commands', 'agents']) {
    if (pj[key] === undefined) continue;
    for (const p of [].concat(pj[key])) relPath(pjFile, p, key);
  }
  for (const key of ['hooks', 'mcpServers']) {
    if (typeof pj[key] === 'string') relPath(pjFile, pj[key], key);
  }
  if (mp && !(mp.plugins ?? []).some((p) => p.name === pj.name)) bad(mpFile, `no marketplace entry for plugin "${pj.name}"`);

  // hooks
  const hooksFile = typeof pj.hooks === 'string' ? path.resolve(root, pj.hooks) : null;
  const hooks = hooksFile && fs.existsSync(hooksFile) ? readJson(hooksFile) : (typeof pj.hooks === 'object' ? pj.hooks : null);
  if (hooks) {
    const f = hooksFile ?? pjFile;
    if (!hooks.hooks || typeof hooks.hooks !== 'object') bad(f, 'top-level "hooks" object is required');
    for (const [ev, groups] of Object.entries(hooks.hooks ?? {})) {
      if (!HOOK_EVENTS.has(ev)) bad(f, `unknown hook event "${ev}"`);
      if (!Array.isArray(groups)) { bad(f, `${ev} must be an array`); continue; }
      for (const g of groups) {
        if (!Array.isArray(g.hooks) || !g.hooks.length) bad(f, `${ev}: each matcher group needs a non-empty hooks array`);
        for (const h of g.hooks ?? []) {
          if (!HOOK_TYPES.has(h.type)) bad(f, `${ev}: unknown hook type "${h.type}"`);
          if (h.type === 'command' && typeof h.command !== 'string') bad(f, `${ev}: command hook needs "command"`);
          if (h.timeout !== undefined && !(Number.isFinite(h.timeout) && h.timeout > 0)) bad(f, `${ev}: timeout must be a positive number`);
          rootRefs(f, [h.command, ...(h.args ?? [])]);
        }
      }
    }
  }
  // MCP servers
  const mcpFile = typeof pj.mcpServers === 'string' ? path.resolve(root, pj.mcpServers) : null;
  const mcp = mcpFile && fs.existsSync(mcpFile) ? readJson(mcpFile) : null;
  if (mcp) {
    if (!mcp.mcpServers || typeof mcp.mcpServers !== 'object') bad(mcpFile, 'top-level "mcpServers" object is required');
    for (const [name, s] of Object.entries(mcp.mcpServers ?? {})) {
      if (!s.command && !s.url) bad(mcpFile, `server "${name}" needs command or url`);
      rootRefs(mcpFile, [s.command, ...(s.args ?? [])]);
    }
  }
  // skills
  for (const dir of [].concat(pj.skills ?? [])) {
    const abs = path.resolve(root, dir);
    let names = [];
    try { names = fs.readdirSync(abs, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { continue; }
    for (const n of names) {
      const f = path.join(abs, n, 'SKILL.md');
      if (!fs.existsSync(f)) { bad(f, 'missing SKILL.md'); continue; }
      const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(fs.readFileSync(f, 'utf8'));
      if (!m) { bad(f, 'missing YAML front matter'); continue; }
      const fm = Object.fromEntries(m[1].split(/\r?\n/).map((l) => /^([\w-]+):\s*(.*)$/.exec(l)).filter(Boolean).map((x) => [x[1], x[2]]));
      if (!fm.name) bad(f, 'front matter needs name');
      else if (fm.name !== n) bad(f, `name "${fm.name}" must match its folder "${n}"`);
      if (!fm.description) bad(f, 'front matter needs description');
      else if (fm.description.length > 1024) bad(f, 'description is over 1024 characters');
    }
  }
}

// ---------- P2 L1: Codex plugin manifest (.codex-plugin/plugin.json) ----------
// Codex 0.173 does not expand ${CLAUDE_PLUGIN_ROOT} in MCP args and starts servers in CODEX_HOME unless "cwd" is set;
// "cwd": "./" is the plugin root (measured). So: no ${...} variables, cwd "./", relative paths exist.
const cxFile = path.join(root, '.codex-plugin', 'plugin.json');
if (fs.existsSync(cxFile)) {
  const cx = readJson(cxFile);
  if (cx) {
    if (pj && cx.name !== pj.name) bad(cxFile, `name "${cx.name}" differs from .claude-plugin/plugin.json ("${pj.name}")`);
    const pkgVersion = (() => { try { return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version; } catch { return undefined; } })();
    if (cx.version !== pkgVersion) bad(cxFile, `version "${cx.version}" differs from package.json ("${pkgVersion}")`);
    if (!cx.description) bad(cxFile, 'description is required');
    if (cx.skills !== undefined) relPath(cxFile, cx.skills, 'skills');
    if (typeof cx.mcpServers === 'string') {
      relPath(cxFile, cx.mcpServers, 'mcpServers');
      const f = path.resolve(root, cx.mcpServers);
      const m = fs.existsSync(f) ? readJson(f) : null;
      for (const [name, s] of Object.entries(m?.mcpServers ?? {})) {
        const vals = [s.command, ...(s.args ?? []), s.cwd].filter((v) => typeof v === 'string');
        if (vals.some((v) => /\$\{/.test(v))) bad(f, `server "${name}": Codex does not expand \${...} variables`);
        if (s.cwd !== './') bad(f, `server "${name}": needs "cwd": "./" (Codex starts servers in CODEX_HOME otherwise)`);
        for (const a of s.args ?? []) if (typeof a === 'string' && a.startsWith('./') && !fs.existsSync(path.resolve(root, a))) bad(f, `server "${name}": ${a} does not exist`);
      }
    } else if (cx.mcpServers !== undefined) bad(cxFile, 'mcpServers should be a path to a file');
    for (const k of ['websiteURL', 'privacyPolicyURL', 'termsOfServiceURL']) {
      const u = cx.interface?.[k];
      if (u !== undefined && !/^https:\/\//.test(u)) bad(cxFile, `interface.${k} must be an https:// URL`);
    }
    const dp = cx.interface?.defaultPrompt;
    if (dp !== undefined && (!Array.isArray(dp) || dp.length > 3 || dp.some((x) => typeof x !== 'string' || x.length > 128))) bad(cxFile, 'interface.defaultPrompt: at most 3 strings of at most 128 characters');
  }
}

if (problems.length) {
  console.log(`manifest check: ${problems.length} problem(s)`);
  for (const p of problems) console.log(`  - ${p}`);
  process.exit(1);
}
console.log('manifest check: ok (marketplace.json, plugin.json, hooks, MCP servers, skills, .codex-plugin)');
