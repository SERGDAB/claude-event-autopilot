// P2 K2 (wave I/J/L review B2, B3 prep, B4, S2, S3, S4, S7): pinned install lines, release + launch checks, the
// app copy's hash check and pruning, update, the Cursor button's uninstall, step cache vs test orders, launch wording.
// Plain script: npx tsx server/k2.test.ts. Never touches the real ~/.autopilot, ~/.claude, ~/.codex or ~/.cursor: every
// home below is a temp folder, and process.env points there too.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-k2-'));
const home = path.join(tmp, 'home');
fs.mkdirSync(home, { recursive: true });
Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), CODEX_HOME: path.join(home, '.codex'), AUTOPILOT_HOME: path.join(home, '.autopilot'), XDG_CONFIG_HOME: path.join(home, '.config') });
delete process.env.CLAUDE_CONFIG_DIR;

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 700) : ''}`);
  if (!cond) failures++;
};
const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8');
const imp = async (f: string): Promise<any> => import(pathToFileURL(path.join(root, f)).href);

const links = await imp('scripts/install-links.mjs');
const pkg = JSON.parse(read('package.json'));
const slug: string = links.slugFrom(pkg);
const tag: string = links.tagFrom(pkg);

// ---------- B2: every install line pins the release tag, from one setting
{
  check('tag comes from package.json version', tag === `v${pkg.version}` && /^v\d+\.\d+\.\d+$/.test(tag), tag);
  const c = links.cursorLinks(slug, tag);
  const cfg = JSON.parse(Buffer.from(decodeURIComponent(new URL(c.web).searchParams.get('config')!), 'base64').toString('utf8'));
  check('Cursor button: npx -y --ignore-scripts github:<repo>#<tag> mcp', cfg.command === 'npx' && cfg.args.join(' ') === `-y --ignore-scripts github:${slug}#${tag} mcp`, cfg);
  let threw = false;
  try { links.cursorLinks(slug); } catch { threw = true; }
  check('an unpinned Cursor button cannot be generated', threw);
  const p = links.problems(slug, tag);
  check('install-links --check: README, INSTALL.md, skill, clip card, installer hint all pinned', p.length === 0, p);
  // no install line anywhere a user reads that runs a moving branch
  const files = ['README.md', 'docs/INSTALL.md', 'skill/SKILL.md', 'plugin/skills/autopilot/SKILL.md', ...links.present(links.PINNED_IN)]; // P2 P1: local files may be absent
  const esc = slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const unpinned = files.flatMap((f) => {
    const t = read(f);
    const bad = [
      ...t.matchAll(new RegExp(`marketplace add ${esc}(?![#@\\w-]| --ref)`, 'g')),
      ...t.matchAll(new RegExp(`github:${esc}(?![#\\w-])`, 'g')),
      ...t.matchAll(new RegExp(`skills add ${esc}(?![@#\\w-])`, 'g')),
    ];
    return bad.map((m) => `${f}: ${t.slice(Math.max(0, m.index! - 20), m.index! + 60).replace(/\s+/g, ' ')}`);
  });
  check('no unpinned install line in the README, INSTALL.md, skills, clip source or hint', unpinned.length === 0, unpinned);
  const clip = read('cli/commands/clip-story.ts');
  check('bug-bash clip end card source pins the tag', clip.includes(`'/plugin marketplace add ${slug}#${tag}'`));
  const pin = (t: string) => links.pinMentions(t, 'o/r', 'v2.0.0');
  check('pinMentions: plain, old tag, branch, codex --ref, npx spec, skills, full stop',
    pin('/plugin marketplace add o/r') === '/plugin marketplace add o/r#v2.0.0'
    && pin('marketplace add o/r#v1.0.0 then') === 'marketplace add o/r#v2.0.0 then'
    && pin('marketplace add o/r#p2-cockpit.') === 'marketplace add o/r#v2.0.0.'
    && pin('codex plugin marketplace add o/r --ref v1.0.0') === 'codex plugin marketplace add o/r --ref v2.0.0'
    && pin('npx -y github:o/r install') === 'npx -y --ignore-scripts github:o/r#v2.0.0 install'
    && pin('npx -y --ignore-scripts github:o/r#v1.0.0 mcp') === 'npx -y --ignore-scripts github:o/r#v2.0.0 mcp'
    && pin('run github:o/r.') === 'run github:o/r#v2.0.0.'
    && pin('npx skills add o/r') === 'npx skills add o/r@v2.0.0'
    && pin('marketplace add o/rx') === 'marketplace add o/rx',
    [pin('marketplace add o/r#p2-cockpit.'), pin('run github:o/r.')]);
  const readme = read('README.md');
  check('README: Codex line uses --ref <tag>; npx lines use --ignore-scripts', readme.includes(`codex plugin marketplace add ${slug} --ref ${tag}`) && readme.includes(`npx -y --ignore-scripts github:${slug}#${tag} install`));
}

// ---------- B2: release.mjs (local checks, local tag, never a push) and B3 prep: launch-check.mjs
{
  const rel = spawnSync(process.execPath, [path.join(root, 'scripts', 'release.mjs'), '--json'], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 180_000 });
  let rj: any = null;
  try { rj = JSON.parse(rel.stdout.trim().split('\n').pop()!); } catch { /* below */ }
  // P2 Q1: a checkout that already has this version's tag (a clone of the released repository, a CI run on the tag
  // push) is past the release: the only allowed problem then is "tag already exists"
  const released = rj?.ok === false && rj?.tag === tag && Array.isArray(rj.problems) && rj.problems.length > 0 && rj.problems.every((p: string) => /^tag \S+ already exists here/.test(p));
  check('release.mjs: the checkout passes the release checks (warnings allowed)', (rel.status === 0 && rj?.ok === true && rj?.tag === tag) || released, rel.stdout.slice(-800) + rel.stderr.slice(-400));
  const src = fs.readFileSync(path.join(root, 'scripts', 'release.mjs'), 'utf8');
  check('release.mjs never pushes or talks to a remote', !/['"]push['"]\s*[,\]]/.test(src) && !/ls-remote|fetch\(/.test(src) && /git push origin/.test(src));

  // --set-version on a throwaway copy of the files it touches: every line moves to the new tag at once
  const t = path.join(tmp, 'rel');
  const copy = ['package.json', 'package-lock.json', '.claude-plugin/plugin.json', '.claude-plugin/marketplace.json', '.codex-plugin/plugin.json',
    'README.md', 'docs/INSTALL.md', 'skill/SKILL.md', 'plugin/skills/autopilot/SKILL.md', ...links.PINNED_IN,
    'scripts/install-links.mjs', 'scripts/sync-plugin-skill.mjs', 'scripts/release.mjs', 'scripts/launch-check.mjs', 'scripts/check-manifests.mjs', 'scripts/install-links.local.json', 'plugin/bin/bundle-lib.mjs' /* P2 N1: install-links and release import it */];
  for (const f of links.present([...new Set([...copy, ...links.NAMED])])) /* P2 P1 */ { fs.mkdirSync(path.dirname(path.join(t, f)), { recursive: true }); fs.copyFileSync(path.join(root, f), path.join(t, f)); }
  const sv = spawnSync(process.execPath, [path.join(t, 'scripts', 'release.mjs'), '--root', t, '--set-version', '9.8.7', '--json'], { cwd: t, encoding: 'utf8', windowsHide: true, timeout: 120_000 });
  const tr = (f: string) => fs.readFileSync(path.join(t, f), 'utf8');
  const cfgOf = (md: string) => { const w = /install-mcp\?name=autopilot&config=([^)\s]+)/.exec(md)?.[1]; return w ? JSON.parse(Buffer.from(decodeURIComponent(w), 'base64').toString('utf8')) : null; };
  check('release --set-version: every line, both manifests and the lockfiles move to v9.8.7', sv.status === 0
    && JSON.parse(tr('package.json')).version === '9.8.7' && JSON.parse(tr('.codex-plugin/plugin.json')).version === '9.8.7'
    && JSON.parse(tr('package-lock.json')).packages[''].version === '9.8.7' && tr('plugin/runtime-lock.json') === tr('package-lock.json')
    && tr('README.md').includes(`marketplace add ${slug}#v9.8.7`) && cfgOf(tr('README.md'))?.args?.includes(`github:${slug}#v9.8.7`)
    && tr('docs/INSTALL.md').includes(`skills add ${slug}@v9.8.7`) && links.present(links.PINNED_IN).filter((f: string) => read(f).includes(`#${tag}`)).every((f: string) => tr(f).includes('#v9.8.7')) /* P2 P1 */
    && tr('cli/commands/clip-story.ts').includes(`${slug}#v9.8.7'`) && !tr('README.md').includes(`#${tag}`)
    && JSON.parse(tr('.claude-plugin/plugin.json')).version === undefined,
  sv.stdout.slice(-400) + sv.stderr.slice(-600));

  const lc = await imp('scripts/launch-check.mjs');
  const fromDisk = async (f: string) => { try { return fs.readFileSync(path.join(root, f), 'utf8'); } catch { return null; } };
  const good = await lc.checkRelease({ slug, tag, tagExists: true, get: fromDisk });
  check('launch-check: every install line resolves on this checkout (marketplace, codex plugin, npx entry, skills, pinned docs)', good.ok, good.checks.filter((c: any) => !c.ok));
  const lines = new Set(good.checks.map((c: any) => c.line));
  check('launch-check covers the Claude, Codex, npx, skills and Cursor-button lines', ['claude', 'codex', 'npx', 'skills', 'cursor button'].every((l) => [...lines].some((x) => String(x).includes(l))), [...lines]);
  const noTag = await lc.checkRelease({ slug, tag, tagExists: false, get: fromDisk });
  check('launch-check: a missing tag fails', !noTag.ok && noTag.checks[0].ok === false);
  const otherTag = await lc.checkRelease({ slug, tag: 'v99.0.0', tagExists: true, get: fromDisk });
  check('launch-check: files that pin another tag (or another version) fail', !otherTag.ok && otherTag.checks.some((c: any) => !c.ok && /README/.test(c.what)) && otherTag.checks.some((c: any) => !c.ok && /package\.json/.test(c.what)));
  const noSkill = await lc.checkRelease({ slug, tag, tagExists: true, get: async (f: string) => (f.includes('skills/try/') ? null : fromDisk(f)) });
  check('launch-check: a missing skill fails', !noSkill.ok && noSkill.checks.some((c: any) => !c.ok && c.line === 'skills'));
  const local = spawnSync(process.execPath, [path.join(root, 'scripts', 'launch-check.mjs'), '--local', '--ref', 'HEAD', '--json'], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  let lj: any = null;
  try { lj = JSON.parse(local.stdout.trim().split('\n').pop()!); } catch { /* below */ }
  check('launch-check --local --ref HEAD runs (committed files)', lj?.mode === 'local' && Array.isArray(lj?.checks), local.stdout.slice(-400) + local.stderr.slice(-400));
}

// ---------- B2: the app copy is checked against its content hash; a changed copy is repaired or refused
const app = await imp('plugin/bin/app-copy-lib.mjs');
{
  const pk = path.join(tmp, 'pkg', 'node_modules', 'autopilot'); // a packed copy, as npx unpacks it
  const put = (base: string, f: string, text: string) => { fs.mkdirSync(path.dirname(path.join(base, f)), { recursive: true }); fs.writeFileSync(path.join(base, f), text); };
  for (const f of ['plugin/bin/autopilot-mcp.mjs', 'plugin/bin/bootstrap-lib.mjs', 'plugin/bin/app-copy-lib.mjs', 'plugin/bin/bundle-lib.mjs' /* P2 N1 */, 'plugin/runtime-lock.json', 'package.json']) put(pk, f, fs.readFileSync(path.join(root, f), 'utf8'));
  put(pk, 'server/config.ts', 'export const X = 1;\n');
  put(pk, 'web-dist/index.html', '<html>cockpit</html>');
  put(pk, 'web/dist/index.html', '<html>cockpit</html>'); // the npx postinstall restore: not part of the id
  const appsDir = path.join(tmp, 'apps');
  const p = app.planApp(pk, appsDir);
  app.makeApp(p);
  check('makeApp: a fresh copy verifies', app.verifyApp(p.dir).ok === true && app.verifyApp(p.dir).checked === true, app.verifyApp(p.dir));
  check('makeApp does not copy web/dist (the launcher restores it from web-dist)', !fs.existsSync(path.join(p.dir, 'web', 'dist')));
  put(p.dir, 'web/dist/index.html', '<html>cockpit</html>');
  put(p.dir, 'Thumbs.db', 'x'); put(p.dir, 'server/.DS_Store', 'x');
  check('a restored web/dist equal to web-dist and OS junk files keep the copy valid', app.verifyApp(p.dir).ok === true, app.verifyApp(p.dir));
  put(p.dir, 'web/dist/index.html', '<html>changed</html>');
  check('a web/dist that differs from web-dist fails', app.verifyApp(p.dir).ok === false, app.verifyApp(p.dir));
  put(p.dir, 'web/dist/index.html', '<html>cockpit</html>');
  fs.appendFileSync(path.join(p.dir, 'server', 'config.ts'), '// edited\n');
  const bad = app.verifyApp(p.dir);
  check('an edited server file fails the hash check, with a reason', bad.ok === false && /changed after install/.test(bad.why), bad);
  const p2 = app.planApp(pk, appsDir);
  check('planApp: a changed complete copy is a repair, not unchanged', p2.action === 'repair' && p2.dir === p.dir, p2.action);
  app.makeApp(p2);
  check('makeApp repair: the copy is made again and verifies', app.verifyApp(p.dir).ok === true && fs.readFileSync(path.join(p.dir, 'server', 'config.ts'), 'utf8') === 'export const X = 1;\n');
  put(p.dir, 'server/node_modules/zod/index.js', 'module.exports = "planted";');
  check('a planted nested node_modules fails (Node would resolve it before the runtime)', app.verifyApp(p.dir).ok === false, app.verifyApp(p.dir));
  fs.rmSync(path.join(p.dir, 'server', 'node_modules'), { recursive: true });
  fs.symlinkSync(path.join(root, 'server'), path.join(p.dir, 'server', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  check('a planted link fails', app.verifyApp(p.dir).ok === false && /link/.test(app.verifyApp(p.dir).why), app.verifyApp(p.dir));
  fs.unlinkSync(path.join(p.dir, 'server', 'linked'));
  check('after removing the plant the copy verifies again', app.verifyApp(p.dir).ok === true);
  check('a clone or plugin cache (no marker) is not checked', app.verifyApp(root).checked === false && app.verifyApp(root).ok === true);

  // the launcher refuses a changed copy, answers MCP with the refusal only, and never falls through to the server
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(p.dir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir'); // runtime "there": the fast path would run
  check('the runtime link does not count against the copy', app.verifyApp(p.dir).ok === true);
  fs.appendFileSync(path.join(p.dir, 'server', 'config.ts'), '// edited again\n');
  const launcher = path.join(p.dir, 'plugin', 'bin', 'autopilot-mcp.mjs');
  const env = { ...process.env, AUTOPILOT_PLUGIN_DATA: path.join(tmp, 'pdata'), npm_config_offline: 'true' };
  const child = spawn(process.execPath, [launcher], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let out = ''; let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const done = new Promise<void>((resolve) => {
    const t = setTimeout(resolve, 20_000);
    child.stdout.on('data', (d) => { out += d; if (out.includes('"id":3')) { clearTimeout(t); setTimeout(resolve, 800); } });
  });
  const send = (m: unknown) => child.stdin.write(JSON.stringify(m) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'autopilot_setup_status', arguments: {} } });
  await done;
  child.kill();
  const msgs = out.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const byId = (id: number) => msgs.filter((m: any) => m.id === id);
  check('launcher on a changed copy: one answer per request (no second server behind it)', byId(1).length === 1 && byId(2).length === 1 && byId(3).length === 1, out.slice(0, 600));
  check('launcher on a changed copy: only the setup tool is listed', JSON.stringify(byId(2)[0]?.result?.tools?.map((t: any) => t.name)) === '["autopilot_setup_status"]', byId(2)[0]);
  const text = byId(3)[0]?.result?.content?.[0]?.text ?? '';
  check('launcher on a changed copy: the tool answers with the refusal and the pinned reinstall line', /refused to start/.test(text) && text.includes(`npx -y --ignore-scripts github:${slug}#${tag} install`) && byId(3)[0]?.result?.isError === true, text);
  check('launcher on a changed copy: no runtime install, no server start', !/installing|runtime installed|setup failed/i.test(err) && !fs.existsSync(path.join(tmp, 'pdata', 'install-status.json')), err.slice(-600));
  const cli = spawnSync(process.execPath, [launcher, 'cli', '--help'], { env, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  check('launcher cli mode on a changed copy: exits 1 with the refusal', cli.status === 1 && /refused to start/.test(cli.stderr), cli.stderr.slice(-300));
  fs.unlinkSync(path.join(p.dir, 'node_modules'));

  // pruning on the mcp path: newest other copy and any copy a config or a schedule names are kept
  const mk = (id: string, ageMin: number) => {
    const d = path.join(appsDir, id);
    put(d, 'plugin/bin/autopilot-mcp.mjs', '//'); put(d, app.MARKER, '{}');
    const t = new Date(Date.now() - ageMin * 60_000); fs.utimesSync(d, t, t);
    return d;
  };
  const named = mk('0.0.1-aaaaaaaaaa', 300); const old = mk('0.0.2-bbbbbbbbbb', 200); const newest = mk('0.0.3-cccccccccc', 100);
  const sched = mk('0.0.0-dddddddddd', 400);
  const ahome = path.join(home, '.autopilot');
  put(home, '.cursor/mcp.json', JSON.stringify({ mcpServers: { autopilot: { command: 'node', args: [path.join(named, 'plugin', 'bin', 'autopilot-mcp.mjs')] } } }));
  put(ahome, 'suites/shop.localhost.cmd', `"${process.execPath}" "${path.join(sched, 'bin', 'autopilot.mjs')}" suite run shop.localhost`);
  const plan = app.planApp(pk, appsDir);
  const configs = [...app.loadConfigList(appsDir), ...app.usualConfigs(process.env, home), ...app.scheduleFiles(ahome, home)];
  const pr = app.pruneApps(plan, (d: string) => app.namedIn(configs, d));
  check('mcp-path prune: removes an old unnamed copy; keeps the newest other, a config-named and a schedule-named copy',
    !fs.existsSync(old) && fs.existsSync(newest) && fs.existsSync(named) && fs.existsSync(sched) && fs.existsSync(plan.dir) && pr.removed.length === 1, { pr, left: fs.readdirSync(appsDir) });
  check('removeTree leaves no trash folder behind', !fs.readdirSync(appsDir).some((n) => /\.trash-/.test(n)), fs.readdirSync(appsDir));
  const binSrc = fs.readFileSync(path.join(root, 'bin', 'autopilot.mjs'), 'utf8');
  check('bin/autopilot.mjs mcp path prunes with the saved config list, the usual configs and schedules', /pruneApps\(p, \(d\) => app\.namedIn\(\[\.\.\.app\.loadConfigList\(appsDir\), \.\.\.app\.usualConfigs\(\), \.\.\.app\.scheduleFiles\(home\)(, \.\.\.app\.bootRefs\(home\))?\]/.test(binSrc)); // P2 N1: + bootRefs
  app.saveConfigList(appsDir, ['/x/a.json', '/x/a.json', '/x/b.toml']);
  check('install saves its config list for the mcp path', JSON.stringify(app.loadConfigList(appsDir)) === '["/x/a.json","/x/b.toml"]');

  // usualConfigs must list the same MCP config files the installer plans (else it drifts)
  const a = await import('../cli/commands/agents.js');
  const aenv = { home, appData: process.env.APPDATA, localAppData: process.env.LOCALAPPDATA, platform: process.platform, pathDirs: [], pathExt: [], env: { ...process.env }, launcher: '/l/autopilot-mcp.mjs', skillText: '---\nname: autopilot\n---\nAutopilot', runCli: () => ({ ok: true, out: '' }) } as any;
  const planned = a.AGENTS.flatMap((ag: any) => { try { return ag.plan(aenv, 'install', {}).filter((c: any) => c.what === 'mcp').map((c: any) => c.file); } catch { return []; } });
  const usual = app.usualConfigs(process.env, home, process.platform);
  const norm = (x: string[]) => [...new Set(x.map((f) => path.resolve(f).toLowerCase()))].sort();
  check('usualConfigs equals the MCP config files the installer plans', JSON.stringify(norm(planned).filter((f) => !/installed_plugins/.test(f))) === JSON.stringify(norm(usual)), { planned: norm(planned), usual: norm(usual) });
}

// ---------- S3: uninstall recognises the Cursor button's entry (and install replaces it)
{
  const a = await import('../cli/commands/agents.js');
  const button = { command: 'npx', args: ['-y', '--ignore-scripts', `github:${slug}#${tag}`, 'mcp'] };
  check('isOurEntry: the Cursor button entry (pinned, flags first) is ours', a.isOurEntry(button) && a.isOurEntry({ command: 'npx', args: ['-y', `github:${slug}`, 'mcp'] }) && a.isOurEntry({ command: 'C:\\nodejs\\npx.cmd', args: ['-y', `github:${slug}#v0.0.9`, 'mcp'] }));
  check('isOurEntry: another repo, extra args after mcp, a non-flag before the spec, or another command are not ours',
    !a.isOurEntry({ command: 'npx', args: ['-y', 'github:someone/else#v1.0.0', 'mcp'] }) && !a.isOurEntry({ command: 'npx', args: ['-y', `github:${slug}`, 'mcp', '--evil'] })
    && !a.isOurEntry({ command: 'npx', args: ['other-pkg', `github:${slug}`, 'mcp'] }) && !a.isOurEntry({ command: 'node', args: [`github:${slug}`, 'mcp'] }) && !a.isOurEntry({ command: 'npx', args: [`github:${slug}x`, 'mcp'] }));
  const chome = path.join(tmp, 'cursorhome');
  fs.mkdirSync(path.join(chome, '.cursor'), { recursive: true });
  const cfg = path.join(chome, '.cursor', 'mcp.json');
  fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { other: { command: 'x' }, autopilot: button } }, null, 2));
  const cenv = { home: chome, appData: path.join(chome, 'a'), localAppData: path.join(chome, 'l'), platform: process.platform, pathDirs: [], pathExt: [], env: {}, launcher: path.join(chome, 'app', 'plugin', 'bin', 'autopilot-mcp.mjs'), skillText: '---\nname: autopilot\n---\nAutopilot', runCli: () => ({ ok: true, out: '' }) } as any;
  const un = a.planAll(cenv, 'cursor', 'uninstall').flatMap((p: any) => p.changes).find((c: any) => c.what === 'mcp');
  check('uninstall --target cursor: the button entry is removed, not refused', un?.action === 'update' && !JSON.parse(un.next).mcpServers.autopilot && !!JSON.parse(un.next).mcpServers.other, un);
  const ins = a.planAll(cenv, 'cursor', 'install').flatMap((p: any) => p.changes).find((c: any) => c.what === 'mcp');
  check('install --target cursor after the button: replaced by the app-copy launcher', ins?.action === 'update' && JSON.parse(ins.next).mcpServers.autopilot.args[0] === cenv.launcher, ins);
}

// ---------- S2: update
{
  const inst = await import('../cli/commands/install.js');
  check('newestTag: highest vX.Y.Z, pre-releases and other refs ignored', inst.newestTag('a\trefs/tags/v0.1.0\nb\trefs/tags/v0.10.0\nc\trefs/tags/v0.9.9\nd\trefs/tags/v1.0.0-rc1\ne\trefs/tags/latest\n') === 'v0.10.0' && inst.newestTag('') === null);
  const u = inst.updatePlan(slug, 'v0.1.0', 'v0.2.0', 'cursor');
  check('updatePlan: pinned npx install with --ignore-scripts and the target', u.npx.join(' ') === `-y --ignore-scripts github:${slug}#v0.2.0 install --target cursor` && !u.upToDate);
  check('updatePlan: Claude Code and Codex lines move the marketplace to the new tag', u.plugins.claude.includes(`/plugin marketplace add ${slug}#v0.2.0`) && u.plugins.codex.includes(`codex plugin marketplace add ${slug} --ref v0.2.0`));
  const r = spawnSync(process.execPath, [path.join(root, 'bin', 'autopilot.mjs'), 'update', '--tag', 'v0.2.0', '--plan'], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 120_000, env: { ...process.env, AUTOPILOT_TEST: '1' } });
  let j: any = null;
  try { j = JSON.parse(r.stdout.trim().split('\n').pop()!); } catch { /* below */ }
  check('autopilot update in a git clone refuses (git pull instead) and runs nothing', fs.existsSync(path.join(root, '.git')) ? j?.ok === false && /git clone/.test(j?.error) : true, r.stdout.slice(-400) + r.stderr.slice(-400));
  const doc = read('docs/INSTALL.md');
  check('INSTALL.md: an Update line for Claude Code, Codex, Cursor, any agent and skills', /## Claude Code[\s\S]*?Update to a newer release[\s\S]*?## Codex[\s\S]*?Update to a newer release[\s\S]*?## Cursor[\s\S]*?- Update:[\s\S]*?## Any agent[\s\S]*?update[\s\S]*?## Skills only[\s\S]*?Update:/.test(doc));
}

// ---------- S4: step cache and test orders never meet in one task
{
  const runner = await import('./suites/runner.js');
  const to = await import('./test-orders.js');
  let called = 0;
  const get = () => { called++; return { flowId: 'site-suite-x', params: { stepCache: true } }; };
  const withOrders = await runner.suiteCacheExtras('shop.localhost', 'checkout', undefined, true, get);
  const without = await runner.suiteCacheExtras('shop.localhost', 'checkout', undefined, false, get);
  check('suiteCacheExtras: with test orders no flowId (the cache is not even asked)', JSON.stringify(withOrders) === '{}' && called === 1 && without.flowId === 'site-suite-x', { withOrders, without, called });
  const spec = { origin: 'http://shop.localhost:8080', maxOrders: 1 } as any;
  const both = to.validateTestOrders({ goal: 'g', kind: 'scenario', source: 'claude_code', site: 'shop.localhost', testOrders: spec, ...without } as any);
  const orderOnly = to.validateTestOrders({ goal: 'g', kind: 'scenario', source: 'claude_code', site: 'shop.localhost', testOrders: spec, ...withOrders } as any);
  check('why: the daemon refuses test orders with a pinned flow; the runner now never sends that pair', typeof both === 'string' && /pinned learned flow/.test(both) && !(typeof orderOnly === 'string' && /pinned learned flow/.test(orderOnly)), { both, orderOnly });
  const src = fs.readFileSync(path.join(root, 'server', 'suites', 'runner.ts'), 'utf8');
  check('runner passes the test-orders condition into suiteCacheExtras', /suiteCacheExtras\(site, flow\.id, o\.heal, !!\(ordersSpec && flow\.allowSite\)[,)]/.test(src) /* P2 M3: + clean-start args */ && !/m\.suiteTaskExtras\(site, flow\.id/.test(src));
}

// ---------- B4 + S7: what a reader sees first
{
  const readme = read('README.md').split(/\r?\n/);
  check('README: "test cards only" near the top, above the install table', readme.slice(0, 8).some((l) => /no outside security review yet, so use test cards only/.test(l)));
  const ex2 = read('README.md').split('2. **Buy something within a budget.**')[1]?.split('3. **')[0] ?? '';
  check('README: the same words next to the real-purchase example', /use test cards only/.test(ex2));
  const ex1 = read('README.md').split('1. **Test your own app.**')[1]?.split('2. **')[0] ?? '';
  check('README: the benchmark numbers come with both caveats (unconfirmed findings, probe rules knew the bugs)', /15\.5/.test(ex1) && /3\.5 findings per run/.test(ex1) && /knew this app's\s+planted bugs/.test(ex1), ex1.slice(0, 900));
  check('clip end card note carries both caveats', /could not confirm, and our probe rules were written knowing these bugs/.test(read('cli/commands/clip-story.ts')));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures ? `\n${failures} failure(s)` : '\nall K2 checks passed');
process.exit(failures ? 1 : 0);
