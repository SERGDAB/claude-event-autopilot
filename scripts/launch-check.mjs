#!/usr/bin/env node
// P2 K2 (WAVE-IJL B3 prep): does every install line resolve, for a given GitHub repo and release tag?
//   node scripts/launch-check.mjs                          package.json "repository" + v<version>, read from GitHub
//   node scripts/launch-check.mjs --repo owner/name --tag v0.1.0
//   node scripts/launch-check.mjs --local [--ref HEAD]     the same checks on a local git ref (works before going public)
//   add --json for one JSON line
// Remote mode needs no login: the tag via `git ls-remote` on the public https URL, files via raw.githubusercontent.com.
// A line that does not resolve fails (one line per problem). It writes nothing, pushes nothing, tags nothing.
// What it checks, per install line:
//   Claude Code  /plugin marketplace add <repo>#<tag>     .claude-plugin/marketplace.json (plugin "autopilot", source
//                                                         "./") + .claude-plugin/plugin.json (+ its skills, hooks, MCP file)
//   Codex        codex plugin marketplace add --ref <tag> the same marketplace + .codex-plugin/plugin.json and its MCP file
//   npx/Cursor   npx -y --ignore-scripts github:<repo>#<tag> package.json (name, version = tag, bin.autopilot, repository),
//                                                         bin/autopilot.mjs, the launcher, app-copy lib, runtime lockfile
//   skills       npx skills add <repo>@<tag>             plugin/skills/<name>/SKILL.md with a matching name: line
//   and the README / INSTALL.md at that tag pin the same tag (the Cursor button decodes to it).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { slugFrom, tagFrom } from './install-links.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SKILLS = ['autopilot', 'do', 'try', 'help'];

/**
 * The checks, on any file source. `get(path)` returns the file's text at the release or null; `tagExists` is whether
 * the tag resolves. Returns { ok, checks: [{ line, what, ok, note? }] }.
 */
export async function checkRelease({ slug, tag, get, tagExists }) {
  const checks = [];
  const add = (line, what, ok, note) => checks.push({ line, what, ok: !!ok, ...(note && !ok ? { note } : {}) });
  const json = async (p) => { const t = await get(p); if (t === null) return null; try { return JSON.parse(t); } catch { return undefined; } };
  const has = async (p) => (await get(p)) !== null;
  const version = tag.replace(/^v/, '');

  add('all', `tag ${tag} exists on ${slug}`, tagExists, 'push the tag (node scripts/release.mjs --tag makes it locally)');
  if (!tagExists) return { ok: false, checks };

  // Claude Code + Codex marketplace
  const mp = await json('.claude-plugin/marketplace.json');
  const entry = mp?.plugins?.find?.((p) => p.name === 'autopilot');
  add('claude, codex', '.claude-plugin/marketplace.json lists plugin "autopilot" with source "./"', entry && entry.source === './', mp === null ? 'file missing at the tag' : JSON.stringify(entry ?? mp?.plugins ?? mp));
  const cp = await json('.claude-plugin/plugin.json');
  add('claude', '.claude-plugin/plugin.json: name autopilot', cp?.name === 'autopilot', cp === null ? 'file missing' : `name ${cp?.name}`);
  for (const p of [cp?.mcpServers, cp?.hooks].filter((x) => typeof x === 'string')) add('claude', `${p} exists`, await has(p.replace(/^\.\//, '')), 'missing at the tag');
  // Codex plugin
  const xp = await json('.codex-plugin/plugin.json');
  add('codex', `.codex-plugin/plugin.json: name autopilot, version ${version}`, xp?.name === 'autopilot' && xp?.version === version, xp === null ? 'file missing' : `name ${xp?.name}, version ${xp?.version}`);
  const xm = typeof xp?.mcpServers === 'string' ? await json(xp.mcpServers.replace(/^\.\//, '')) : null;
  const xl = xm?.mcpServers?.autopilot?.args?.[0];
  add('codex', 'Codex MCP file names a launcher that exists', typeof xl === 'string' && await has(xl.replace(/^\.\//, '')), JSON.stringify(xm?.mcpServers?.autopilot ?? null));
  // npx (Cursor line, Cursor button, any agent)
  const pkg = await json('package.json');
  let pkgSlug = null;
  try { pkgSlug = pkg ? slugFrom(pkg) : null; } catch { /* below */ }
  add('npx', `package.json: name autopilot, version ${version}, repository ${slug}`, pkg?.name === 'autopilot' && pkg?.version === version && pkgSlug?.toLowerCase() === slug.toLowerCase(), pkg === null ? 'file missing' : `name ${pkg?.name}, version ${pkg?.version}, repository ${pkgSlug}`);
  const bin = pkg?.bin?.autopilot;
  add('npx', `bin.autopilot (${bin}) exists`, typeof bin === 'string' && await has(bin.replace(/^\.\//, '')), 'missing');
  for (const f of ['plugin/bin/autopilot-mcp.mjs', 'plugin/bin/app-copy-lib.mjs', 'plugin/bin/bootstrap-lib.mjs', 'plugin/runtime-lock.json']) add('npx', `${f} exists`, await has(f), 'missing at the tag');
  const files = Array.isArray(pkg?.files) ? pkg.files : [];
  add('npx', 'package.json "files" ships plugin/bin, plugin/skills and the runtime lockfile', ['plugin/bin/', 'plugin/skills/', 'plugin/runtime-lock.json'].every((f) => files.includes(f)), JSON.stringify(files.filter((f) => f.startsWith('plugin'))));
  // skills (skills CLI, both plugins)
  const skillsDir = (Array.isArray(cp?.skills) ? cp.skills[0] : cp?.skills ?? './plugin/skills/').replace(/^\.\//, '').replace(/\/?$/, '/');
  for (const s of SKILLS) {
    const t = await get(`${skillsDir}${s}/SKILL.md`);
    add('skills', `${skillsDir}${s}/SKILL.md (name: ${s})`, t !== null && new RegExp(`^name:\\s*${s}\\s*$`, 'm').test(t), t === null ? 'missing' : 'no matching name: line');
  }
  // the docs at the tag pin this tag
  const readme = await get('README.md');
  const web = /https:\/\/cursor\.com\/en\/install-mcp\?name=autopilot&config=([^)\s]+)/.exec(readme ?? '')?.[1];
  let cursorCfg = null;
  try { cursorCfg = web ? JSON.parse(Buffer.from(decodeURIComponent(web), 'base64').toString('utf8')) : null; } catch { /* below */ }
  // two valid button forms: plain npx (no bundles), or the bundle boot loader (node -e) that fetches this release's
  // pinned boot file and falls back to the same npx line
  const npxButton = cursorCfg?.command === 'npx' && cursorCfg.args?.includes(`github:${slug}#${tag}`) && cursorCfg.args?.at(-1) === 'mcp';
  const loader = cursorCfg?.command === 'node' && cursorCfg.args?.[0] === '-e' ? String(cursorCfg.args[1] ?? '') : '';
  const bootButton = !!loader && loader.includes(`github:${slug}#${tag}`) && loader.includes(`/${slug}/releases/download/${tag}/autopilot-${tag}-boot.mjs`) && /[0-9a-f]{64}/.test(loader);
  add('cursor button', `README's Add to Cursor button runs ${bootButton ? `the ${tag} boot loader (pinned hash, npx fallback)` : `npx github:${slug}#${tag} mcp`}`, npxButton || bootButton, JSON.stringify(cursorCfg).slice(0, 300)); // P2 release: bundle-mode button
  add('all', `README.md pins ${tag} (Claude, Codex, npx lines)`, !!readme && readme.includes(`marketplace add ${slug}#${tag}`) && readme.includes(`--ref ${tag}`) && readme.includes(`github:${slug}#${tag} install`), 'README at the tag names another tag or none');
  const doc = await get('docs/INSTALL.md');
  add('all', `docs/INSTALL.md pins ${tag}`, !!doc && doc.includes(`github:${slug}#${tag}`) && doc.includes(`skills add ${slug}@${tag}`), 'INSTALL.md at the tag names another tag or none');
  return { ok: checks.every((c) => c.ok), checks };
}

function git(args, cwd = root) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
}

export function localSource(ref, cwd = root) {
  return {
    tagExists: git(['rev-parse', '-q', '--verify', `${ref}^{commit}`], cwd).status === 0,
    get: async (p) => { const r = git(['show', `${ref}:${p}`], cwd); return r.status === 0 ? r.stdout : null; },
  };
}

export function remoteSource(slug, tag) {
  const r = git(['ls-remote', '--tags', `https://github.com/${slug}.git`, `refs/tags/${tag}`]);
  return {
    tagExists: r.status === 0 && r.stdout.includes(`refs/tags/${tag}`),
    lsRemote: r.status === 0 ? 'ok' : (r.stderr || '').trim().split(/\r?\n/).pop(),
    get: async (p) => {
      try {
        const res = await fetch(`https://raw.githubusercontent.com/${slug}/${encodeURIComponent(tag)}/${p}`, { signal: AbortSignal.timeout(30_000) });
        return res.ok ? await res.text() : null;
      } catch { return null; }
    },
  };
}

// P2 Q2: compare real paths: on macOS /var is a symlink to /private/var, so a plain compare missed when run from a temp
// folder and the script silently did nothing (exit 0, no output; found by CI on macOS)
const realOrSame = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const isMain = process.argv[1] && realOrSame(process.argv[1]) === realOrSame(fileURLToPath(import.meta.url));
if (isMain) {
  const argv = process.argv.slice(2);
  const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const slug = opt('--repo') ?? slugFrom(pkg);
  const tag = opt('--tag') ?? tagFrom(pkg);
  if (!/^[\w.-]+\/[\w.-]+$/.test(slug) || !/^v\d+\.\d+\.\d+$/.test(tag)) { console.error('--repo owner/name --tag vX.Y.Z'); process.exit(2); }
  const local = argv.includes('--local');
  const src = local ? localSource(opt('--ref') ?? tag) : remoteSource(slug, tag);
  const res = await checkRelease({ slug, tag, ...src });
  if (argv.includes('--json')) console.log(JSON.stringify({ slug, tag, mode: local ? 'local' : 'github', ...res }));
  else {
    console.log(`${local ? `local ref ${opt('--ref') ?? tag}` : `github.com/${slug}`} at ${tag}`);
    for (const c of res.checks) console.log(`${c.ok ? 'ok  ' : 'FAIL'}  [${c.line}] ${c.what}${c.note ? `: ${c.note}` : ''}`);
    if (!local && !src.tagExists && src.lsRemote !== 'ok') console.log(`      (git ls-remote: ${src.lsRemote}; a private repository looks like this too)`);
    console.log(res.ok ? 'every install line resolves' : 'NOT ready: fix the lines above');
  }
  process.exit(res.ok ? 0 : 1);
}
