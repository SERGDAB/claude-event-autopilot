// P2 L1: one-line installs. Plain script: npx tsx server/l1.test.ts
// Never touches the real ~/.claude, ~/.codex, ~/.cursor or ~/.autopilot: every install runs with a temp HOME,
// USERPROFILE, APPDATA, LOCALAPPDATA, CODEX_HOME and AUTOPILOT_HOME, and a PATH with only node on it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 600) : ''}`);
  if (!cond) failures++;
};
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-l1-'));
const run = (args: string[], env: Record<string, string | undefined> = process.env as any) => spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', env, windowsHide: true, timeout: 180_000 });

// ---------- manifests: Claude + Codex
{
  const r = run([path.join('scripts', 'check-manifests.mjs')]);
  check('check-manifests passes (Claude marketplace + plugin, .codex-plugin)', r.status === 0, r.stdout + r.stderr);
  const cx = JSON.parse(fs.readFileSync(path.join(root, '.codex-plugin', 'plugin.json'), 'utf8'));
  const cl = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
  check('codex and claude plugins share name and skills folder', cx.name === cl.name && cx.skills === cl.skills[0], { cx: cx.skills, cl: cl.skills });
  const m = JSON.parse(fs.readFileSync(path.join(root, 'plugin', 'codex.mcp.json'), 'utf8')).mcpServers.autopilot;
  check('codex MCP server: cwd ./ and the launcher by relative path (Codex does not expand ${CLAUDE_PLUGIN_ROOT})',
    m.cwd === './' && m.args[0] === './plugin/bin/autopilot-mcp.mjs' && fs.existsSync(path.join(root, m.args[0])), m);
  const help = fs.readFileSync(path.join(root, 'plugin', 'skills', 'help', 'SKILL.md'), 'utf8');
  check('/autopilot:help exists, is user-invoked only and names /autopilot:try', /disable-model-invocation: true/.test(help) && help.includes('/autopilot:try'));
}

// ---------- install lines: one slug, generated, deeplink decodes
{
  const links: any = await import(pathToFileURL(path.join(root, 'scripts', 'install-links.mjs')).href);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const slug = links.slugFrom(pkg);
  check('slug from package.json repository', JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8')).repository.endsWith('/' + slug), slug);
  check('slug parser: shorthand and https forms', links.slugFrom({ repository: 'github:a/b' }) === 'a/b' && links.slugFrom({ repository: { url: 'git+https://github.com/a-1/b.c.git' } }) === 'a-1/b.c');
  const tag = links.tagFrom(pkg); // P2 K2: every line pins the release tag
  const c = links.cursorLinks(slug, tag);
  const cfg = JSON.parse(Buffer.from(decodeURIComponent(new URL(c.web).searchParams.get('config')!), 'base64').toString('utf8'));
  check('Cursor button decodes to npx -y --ignore-scripts github:<slug>#<tag> mcp', cfg.command === 'npx' && cfg.args.join(' ') === `-y --ignore-scripts github:${slug}#${tag} mcp`, cfg);
  check('cursor:// deeplink carries the same config', c.deeplink.startsWith('cursor://anysphere.cursor-deeplink/mcp/install?name=autopilot&config=') && c.deeplink.endsWith(c.web.split('?')[1]));
  const p = links.problems(slug);
  check('README, skill and docs/INSTALL.md are current; manifests name the same repo (install-links --check)', p.length === 0, p);
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8').split(/\r?\n/);
  const first15 = readme.slice(0, 15).join('\n');
  check('README: Claude Code, Codex and Cursor lines within the first 15 lines', ['/plugin install autopilot@autopilot', 'codex plugin add autopilot@autopilot', 'install --target cursor'].every((s) => first15.includes(s)), first15);
  check('README: a phrase to type and "what is stored" near the top', readme.slice(0, 30).some((l) => l.includes('use autopilot to test sign-up')) && readme.slice(0, 30).some((l) => /What is stored and where/.test(l)));
  const sync = run([path.join('scripts', 'sync-plugin-skill.mjs'), '--check']);
  check('plugin skill copy in sync', sync.status === 0, sync.stdout + sync.stderr);
}

// ---------- the npm package (what npx gets) has the launcher, skills, demo shops and the runtime lockfile
let tarball = '';
{
  const packDir = path.join(tmp, 'pack');
  fs.mkdirSync(packDir);
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const npmArgs = fs.existsSync(npmCli) ? [npmCli] : [];
  const r = spawnSync(npmArgs.length ? process.execPath : (process.platform === 'win32' ? 'npm.cmd' : 'npm'), [...npmArgs, 'pack', '--json', '--pack-destination', packDir],
    { cwd: root, encoding: 'utf8', env: { ...process.env, AUTOPILOT_SKIP_WEB_BUILD: '1', npm_config_update_notifier: 'false' }, shell: !npmArgs.length && process.platform === 'win32', timeout: 180_000 });
  let files: string[] = [];
  try { const j = JSON.parse(r.stdout.slice(r.stdout.indexOf('['))); files = j[0].files.map((f: any) => f.path); tarball = path.join(packDir, j[0].filename); } catch { /* below */ }
  const has = (f: string) => files.includes(f);
  check('npm pack ran', r.status === 0 && files.length > 50, (r.stderr ?? '').slice(-400));
  check('package has the plugin launcher, hooks and all skills', ['plugin/bin/autopilot-mcp.mjs', 'plugin/bin/bootstrap-lib.mjs', 'plugin/hooks/session-start.mjs', 'plugin/skills/try/SKILL.md', 'plugin/skills/help/SKILL.md', 'plugin/.mcp.json', 'plugin/codex.mcp.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json'].every(has), files.filter((f) => f.startsWith('plugin') || f.startsWith('.c')));
  check('package has the runtime lockfile (npm never packs package-lock.json)', has('plugin/runtime-lock.json') && fs.readFileSync(path.join(root, 'plugin', 'runtime-lock.json'), 'utf8') === fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  check('package has the demo shops for /autopilot:try', has('demo/serve.mjs') && has('demo/shop/index.html') && has('demo/profile.md'));
  check('package leaves out evals, story frames and tests', !files.some((f) => f.startsWith('plugin/evals/') || f.startsWith('demo/story/') || f.endsWith('.test.mjs') || f.endsWith('.test.ts')));
  check('package has the built cockpit', has('web-dist/index.html'));
}

// ---------- packed copy (as npx unpacks it) -> `install`: app copy in AUTOPILOT_HOME/app, agents point there
if (tarball && fs.existsSync(tarball)) {
  const nm = path.join(tmp, 'npx', 'node_modules');
  fs.mkdirSync(nm, { recursive: true });
  fs.copyFileSync(tarball, path.join(nm, 'pkg.tgz'));
  execFileSync('tar', ['-xzf', 'pkg.tgz'], { cwd: nm, windowsHide: true }); // relative: GNU tar reads "C:" as a host
  fs.rmSync(path.join(nm, 'pkg.tgz'));
  const pkgDir = path.join(nm, 'autopilot');
  fs.renameSync(path.join(nm, 'package'), pkgDir);
  // its dependencies: link the checkout's node_modules (npx would have installed them next to it)
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(pkgDir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const home = path.join(tmp, 'home');
  const apHome = path.join(home, '.autopilot');
  fs.mkdirSync(path.join(home, '.cursor'), { recursive: true }); // Cursor "config folder only": wired when named
  const env: Record<string, string | undefined> = {
    ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CODEX_HOME: path.join(home, '.codex'), AUTOPILOT_HOME: apHome, CLAUDE_CONFIG_DIR: undefined, XDG_CONFIG_HOME: path.join(home, '.config'), PATH: path.dirname(process.execPath), Path: undefined, AUTOPILOT_TEST: '1',
  };
  const cli = path.join(pkgDir, 'bin', 'autopilot.mjs');
  const app = await import('../cli/commands/app-copy.js');
  check('a package inside node_modules is a packed copy; the checkout is not', app.isPackedCopy(pkgDir) && !app.isPackedCopy(root));

  const plan = run([cli, 'install', '--target', 'cursor', '--plan'], env);
  let pj: any = null;
  try { pj = JSON.parse(plan.stdout.trim().split('\n').pop()!); } catch { /* below */ }
  check('install --plan from npx: shows the app copy, writes nothing', pj?.plan === true && pj?.app?.action === 'create' && !fs.existsSync(path.join(apHome, 'app')) && !fs.existsSync(path.join(home, '.cursor', 'mcp.json')), plan.stdout.slice(-600) + plan.stderr.slice(-600));

  const inst = run([cli, 'install', '--target', 'cursor', '--no-prepare'], env);
  let ij: any = null;
  try { ij = JSON.parse(inst.stdout.trim().split('\n').pop()!); } catch { /* below */ }
  const appDir = ij?.app?.dir as string | undefined;
  const mcp = (() => { try { return JSON.parse(fs.readFileSync(path.join(home, '.cursor', 'mcp.json'), 'utf8')).mcpServers.autopilot; } catch { return null; } })();
  check('install from npx: app copied under AUTOPILOT_HOME/app with a launcher', ij?.ok === true && !!appDir && appDir.startsWith(path.join(apHome, 'app')) && fs.existsSync(path.join(appDir, 'plugin', 'bin', 'autopilot-mcp.mjs')) && fs.existsSync(path.join(appDir, 'plugin', 'runtime-lock.json')), inst.stdout.slice(-800) + inst.stderr.slice(-800));
  check('install from npx: Cursor points at the app copy, not the npx cache', !!mcp && !!appDir && mcp.args[0] === path.join(appDir, 'plugin', 'bin', 'autopilot-mcp.mjs'), mcp);
  check('install from npx: no node_modules copied', !!appDir && !fs.existsSync(path.join(appDir, 'node_modules')));
  check('install: Cursor skill in ~/.cursor/skills/autopilot', fs.existsSync(path.join(home, '.cursor', 'skills', 'autopilot', 'SKILL.md')));
  check('install: tells the user what to say next', /use autopilot to test sign-up/.test(ij?.next ?? ''), ij?.next);

  const again = run([cli, 'install', '--target', 'cursor', '--no-prepare'], env);
  let aj: any = null;
  try { aj = JSON.parse(again.stdout.trim().split('\n').pop()!); } catch { /* below */ }
  check('second install: same copy, unchanged', aj?.app?.action === 'unchanged' && aj?.app?.dir === appDir, aj?.app);

  // the Cursor button runs `npx -y github:<repo> mcp`: from a packed copy that makes the app copy and serves from it
  if (appDir) {
    app.removeTree(appDir);
    const { spawn } = await import('node:child_process');
    // offline npm: the launcher's runtime install fails at once instead of downloading (the answer comes before it)
    const child = spawn(process.execPath, [cli, 'mcp'], { env: { ...env, npm_config_offline: 'true', AUTOPILOT_NO_OPEN: '1' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const first = await new Promise<string>((resolve) => {
      let out = '';
      const t = setTimeout(() => resolve(out), 30_000);
      child.stdout.on('data', (d) => { out += d; if (out.includes('\n')) { clearTimeout(t); resolve(out); } });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }) + '\n');
    });
    child.stdin.end();
    await new Promise((r) => { child.on('exit', r); setTimeout(() => { child.kill(); r(null); }, 5000); });
    let init: any = null;
    try { init = JSON.parse(first.split('\n')[0]); } catch { /* below */ }
    check('`mcp` from a packed copy: answers initialize at once (launcher shim) and serves from a fresh app copy',
      init?.result?.serverInfo?.name === 'autopilot' && fs.existsSync(path.join(appDir, 'plugin', 'bin', 'autopilot-mcp.mjs')) && fs.existsSync(path.join(appDir, '.autopilot-app-complete')), first.slice(0, 300));
  }

  // the runtime link inside a copy is unlinked, never followed, when copies are removed
  if (appDir) {
    const shared = path.join(tmp, 'shared-runtime');
    fs.mkdirSync(path.join(shared, 'node_modules', 'x'), { recursive: true });
    fs.writeFileSync(path.join(shared, 'node_modules', 'x', 'keep.txt'), 'keep');
    fs.symlinkSync(path.join(shared, 'node_modules'), path.join(appDir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  }
  const un = run([cli, 'uninstall', '--target', 'all'], env);
  check('uninstall --target all: app copies removed, Cursor entry and skill removed, ~/.autopilot kept',
    !fs.existsSync(path.join(apHome, 'app')) && !fs.existsSync(path.join(home, '.cursor', 'mcp.json')) && !fs.existsSync(path.join(home, '.cursor', 'skills', 'autopilot')) && fs.existsSync(apHome), un.stdout.slice(-600) + un.stderr.slice(-600));
  check('removing a copy never deletes the shared runtime behind its node_modules link', fs.existsSync(path.join(tmp, 'shared-runtime', 'node_modules', 'x', 'keep.txt')));

  // pruning keeps the newest two copies
  const appsDir = path.join(tmp, 'apps');
  for (const [i, n] of ['0.1.0-aaa', '0.1.0-bbb', '0.1.0-ccc'].entries()) { fs.mkdirSync(path.join(appsDir, n), { recursive: true }); fs.writeFileSync(path.join(appsDir, n, '.autopilot-app-complete'), '{}'); const t = new Date(Date.now() - (10 - i) * 60_000); fs.utimesSync(path.join(appsDir, n), t, t); }
  const p2 = app.planApp(pkgDir, appsDir);
  check('prune list: all but the newest other copy', p2.prune.length === 2 && p2.prune.every((d: string) => !d.endsWith('ccc')), p2.prune);
  fs.mkdirSync(path.join(appsDir, '0.1.0-ddd.tmp-123')); // an install copying right now
  fs.mkdirSync(path.join(appsDir, '0.1.0-eee')); // incomplete: no marker
  const p3 = app.planApp(pkgDir, appsDir);
  check('prune list: a fresh .tmp folder and an incomplete copy are not counted or removed', p3.prune.length === 2 && !p3.prune.some((d: string) => /ddd|eee/.test(d)), p3.prune);
  const cfg = path.join(tmp, 'agent-config.json');
  fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { autopilot: { command: 'node', args: [path.join(appsDir, '0.1.0-aaa', 'plugin', 'bin', 'autopilot-mcp.mjs')] } } }));
  const pr = app.pruneApps(p3, (d: string) => app.namedIn([cfg], d));
  check('a copy an agent config still names is kept; the others are removed', fs.existsSync(path.join(appsDir, '0.1.0-aaa')) && !fs.existsSync(path.join(appsDir, '0.1.0-bbb')) && pr.kept.length === 1, pr);

  // ---------- --repo moves every line to another repo in one command (on a temp copy)
  const copy = path.join(tmp, 'slugmove');
  const links: any = await import(pathToFileURL(path.join(root, 'scripts', 'install-links.mjs')).href);
  for (const f of [...links.present([...links.NAMED, ...links.PINNED_IN, 'scripts/install-links.local.json']) /* P2 P1 */, 'README.md', 'skill/SKILL.md', 'docs/INSTALL.md', 'scripts/install-links.mjs', 'plugin/bin/bundle-lib.mjs' /* P2 N1 */]) {
    fs.mkdirSync(path.dirname(path.join(copy, f)), { recursive: true });
    fs.copyFileSync(path.join(root, f), path.join(copy, f));
  }
  const mv = run([path.join(copy, 'scripts', 'install-links.mjs'), '--repo', 'someone/autopilot']);
  const chk = run([path.join(copy, 'scripts', 'install-links.mjs'), '--check']);
  const readme = fs.readFileSync(path.join(copy, 'README.md'), 'utf8');
  check('--repo someone/autopilot: lines, manifests and docs move; --check passes',
    mv.status === 0 && chk.status === 0 && readme.includes('/plugin marketplace add someone/autopilot') && !readme.includes(links.slugFrom(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))) + '#') /* P2 P1: the current repo, whatever it is */
      && JSON.parse(fs.readFileSync(path.join(copy, '.codex-plugin', 'plugin.json'), 'utf8')).repository === 'https://github.com/someone/autopilot', { mv: mv.stdout.slice(-300) + mv.stderr, chk: chk.stdout.slice(-300) + chk.stderr });
  // P2 Q2: run through a linked folder (macOS: /var -> /private/var): the script must still see itself as the main
  // module and act, not exit 0 having done nothing
  const linked = path.join(tmp, 'slugmove-link');
  let linkMade = true;
  try { fs.symlinkSync(copy, linked, 'junction'); } catch { linkMade = false; }
  if (linkMade) {
    const lr = run([path.join(linked, 'scripts', 'install-links.mjs'), '--check']);
    check('a script started through a linked folder still runs (real-path main check)', lr.status === 0 && /install lines are current/.test(lr.stdout), lr.stdout.slice(-300) + lr.stderr);
  }
} else {
  check('npm pack produced a tarball (needed for the packed-copy tests)', false);
}

// ---------- launcher: reads plugin/runtime-lock.json when package-lock.json is absent
{
  const src = fs.readFileSync(path.join(root, 'plugin', 'bin', 'autopilot-mcp.mjs'), 'utf8');
  const direct = (src.match(/readFileSync\(path\.join\(ROOT, 'package-lock\.json'\)/g) ?? []).length;
  check('launcher reads the lockfile only through lockPath() (package-lock.json, else plugin/runtime-lock.json)', /function lockPath\(\)/.test(src) && direct === 0 && /runtime-lock\.json/.test(src), direct);
  check('launcher prepare has --runtime-only (install does not fetch the 230 MB operator binary)', src.includes("process.argv.includes('--runtime-only')"));
}

// ---------- cockpit: a clone restores the committed web-dist instead of rebuilding it on every npx run
{
  const src = fs.readFileSync(path.join(root, 'scripts', 'build-web.mjs'), 'utf8');
  check('build-web restores web-dist in a clone too (no ~50 s vite build per npx start)', /if \(!has\(dist\) && has\(packed\) && !process\.argv\.includes\('--force'\)\)/.test(src));
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  check('scripts: no prepare (P2 N1: npx would npm-install every dev package in its clone to run it), build:web forces a rebuild', !pkg.scripts.prepare && /--force/.test(pkg.scripts['build:web']));
}

// unlink the junction to the checkout's node_modules first: never let a recursive delete walk into it
const link = path.join(tmp, 'npx', 'node_modules', 'autopilot', 'node_modules');
try { if (fs.lstatSync(link).isSymbolicLink()) { try { fs.unlinkSync(link); } catch { fs.rmdirSync(link); } } } catch { /* none */ }
if (!fs.existsSync(link)) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* a locked file: temp dir */ } }
console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
