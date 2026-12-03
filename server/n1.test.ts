// P2 N1: prebuilt runtime bundles. Plain script: npx tsx server/n1.test.ts
// No network: the bundle is built here from this checkout (its app files + the runtime packages already installed in
// node_modules, the same closure scripts/build-bundles.mjs installs) and served from file:// or a local HTTP server
// standing in for the GitHub release. Every home is a temp folder; the real ~/.autopilot, ~/.claude, ~/.codex and
// ~/.cursor are never touched. A fake `npx` on PATH records the fallback instead of downloading anything.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ap-n1-')));
const home = path.join(tmp, 'home');
fs.mkdirSync(home, { recursive: true });
const baseEnv: Record<string, string | undefined> = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), CODEX_HOME: path.join(home, '.codex'), AUTOPILOT_HOME: path.join(home, '.autopilot'), XDG_CONFIG_HOME: path.join(home, '.config'), AUTOPILOT_NO_OPEN: '1' };
for (const k of ['CLAUDE_CONFIG_DIR', 'CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA', 'AUTOPILOT_PLUGIN_DATA', 'AUTOPILOT_BUNDLE_BASE', 'AUTOPILOT_NO_BUNDLE', 'AUTOPILOT_LAUNCHER', 'AUTOPILOT_CLAUDE_DIR']) delete baseEnv[k];
Object.assign(process.env, { HOME: home, USERPROFILE: home, AUTOPILOT_HOME: baseEnv.AUTOPILOT_HOME });

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 900) : ''}`);
  if (!cond) failures++;
};
const imp = async (f: string): Promise<any> => import(pathToFileURL(path.join(root, f)).href);
const lib = await imp('plugin/bin/bundle-lib.mjs');
const appLib = await imp('plugin/bin/app-copy-lib.mjs');
const boot = await imp('plugin/bin/bootstrap-lib.mjs');
const builder = await imp('scripts/build-bundles.mjs');
const links = await imp('scripts/install-links.mjs');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const tag = `v${pkg.version}`;
const key = lib.platformKey();

// ---------- the archive format ----------
{
  for (const bad of ['../x', 'a/../b', 'C:/x', '/abs', 'a\\b', 'con', 'a/NUL.txt', 'a/b.', 'a/b ', 'a//b', '', 'cafe\u0301', 'x\u0000']) check(`safeRel refuses ${JSON.stringify(bad)}`, !lib.safeRel(bad));
  check('safeRel accepts ordinary paths', lib.safeRel('node_modules/@scope/pkg/lib/index.js') && lib.safeRel('plugin/bin/autopilot-mcp.mjs'));
  const src = path.join(tmp, 'fmt');
  fs.mkdirSync(path.join(src, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(src, 'bin', 'autopilot'), '#!/bin/sh\n');
  fs.writeFileSync(path.join(src, 'a.txt'), 'hello');
  const entries = lib.listFiles(src).map((p: string) => ({ p, abs: path.join(src, ...p.split('/')) }));
  const one = lib.packArchive(entries, { quality: 5 });
  const two = lib.packArchive(entries, { quality: 5 });
  check('packing is deterministic (same files, same bytes)', one.buf.equals(two.buf) && one.rawSize > 0);
  const a = await lib.readArchive(one.buf);
  check('exec bit from the fixed rule only (bin/autopilot), not the build machine', a.files.find((f: any) => f.p === 'bin/autopilot')?.x === 1 && !a.files.find((f: any) => f.p === 'a.txt')?.x);
  const out = path.join(tmp, 'fmt-out');
  await lib.extractTo(a, out);
  check('round trip', fs.readFileSync(path.join(out, 'a.txt'), 'utf8') === 'hello');
  let capped = false;
  try { await lib.readArchive(one.buf, { maxRaw: 10 }); } catch { capped = true; }
  check('decompression is capped (rawSize pin)', capped);
  // hand-made hostile archives: duplicate in another case, a path escape, a size lie
  const forge = (files: { p: string; n: number }[], body: Buffer) => {
    const h = Buffer.from(JSON.stringify({ files }));
    const len = Buffer.alloc(4); len.writeUInt32BE(h.length);
    return zlib.brotliCompressSync(Buffer.concat([Buffer.from('APB1'), len, h, body]));
  };
  const refuses = async (buf: Buffer) => { try { await lib.readArchive(buf); return false; } catch { return true; } };
  check('refuses two entries that differ only in case', await refuses(forge([{ p: 'A.js', n: 1 }, { p: 'a.js', n: 1 }], Buffer.from('xy'))));
  check('refuses a path escape', await refuses(forge([{ p: '../evil.js', n: 1 }], Buffer.from('x'))));
  check('refuses a header that lies about sizes', await refuses(forge([{ p: 'a.js', n: 5 }], Buffer.from('x'))));
}

// ---------- a real bundle of this checkout (no network): app files + the installed runtime closure ----------
const work = path.join(tmp, 'build');
fs.mkdirSync(work, { recursive: true });
const t0 = Date.now();
const { app } = builder.stageApp(work, 'worktree');
const lockText = fs.readFileSync(path.join(app, 'plugin', 'runtime-lock.json'), 'utf8');
const nm = path.join(work, 'rt', 'node_modules');
{
  const keys: string[] = boot.expectedPackages(boot.runtimeInstall(JSON.parse(lockText), JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8'))).lock);
  for (const k of keys) {
    const from = path.join(root, ...k.split('/'));
    if (!fs.existsSync(from)) continue;
    for (const f of fs.readdirSync(from, { recursive: true, withFileTypes: true }) as any[]) {
      if (!f.isFile()) continue;
      const abs = path.join(f.parentPath ?? f.path, f.name);
      const r = path.relative(from, abs).replace(/\\/g, '/');
      if (r.split('/').includes('node_modules') || (builder.PRUNE.test(r) && !builder.KEEP.test(r))) continue; // nested ones are their own keys
      const to = path.join(nm, ...k.split('/').slice(1), ...r.split('/'));
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(abs, to);
    }
  }
}
const { buf: archiveBuf, rawSize } = builder.archiveFor(app, nm, 1);
const assets = path.join(tmp, 'release');
fs.mkdirSync(assets, { recursive: true });
const asset = { file: lib.assetName(tag, key), sha256: lib.sha256(archiveBuf), size: archiveBuf.length, rawSize };
fs.writeFileSync(path.join(assets, asset.file), archiveBuf);
const pins = { version: pkg.version, tag, appId: appLib.appId(app), lockSha: lib.lockSha(lockText), from: 'HEAD', base: `https://github.com/example/autopilot/releases/download/${tag}/`, npxSpec: `github:example/autopilot#${tag}`, assets: { [key]: asset } };
console.log(`(built a ${(archiveBuf.length / 1e6).toFixed(1)} MB test bundle in ${Math.round((Date.now() - t0) / 1000)} s)`);
check('the archive has no release metadata (pins, README) and has the launcher', (await lib.readArchive(archiveBuf)).files.every((f: any) => !lib.RELEASE_META.has(f.p)) && fs.existsSync(path.join(app, 'plugin', 'bin', 'autopilot-mcp.mjs')));

// a fake npx on PATH: records its arguments, downloads nothing
const fakeBin = path.join(tmp, 'fakebin');
const npxLog = path.join(tmp, 'npx-args.txt');
fs.mkdirSync(fakeBin, { recursive: true });
fs.writeFileSync(path.join(fakeBin, 'npx-rec.js'), `require('fs').writeFileSync(${JSON.stringify(npxLog)}, JSON.stringify(process.argv.slice(2)));\n`);
fs.writeFileSync(path.join(fakeBin, 'npx.cmd'), `@"${process.execPath}" "%~dp0npx-rec.js" %*\r\n`);
fs.writeFileSync(path.join(fakeBin, 'npx'), `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/npx-rec.js" "$@"\n`, { mode: 0o755 });
const withFakeNpx = (env: Record<string, string | undefined>) => ({ ...env, PATH: `${fakeBin}${path.delimiter}${env.PATH ?? env.Path ?? ''}`, Path: `${fakeBin}${path.delimiter}${env.Path ?? env.PATH ?? ''}` });

/** Stop the Autopilot daemons the servers started under `dir` (their pids are in server.json / daemon.lock). */
function killDaemons(dir: string) {
  const pids: number[] = [];
  const walk = (d: string, depth: number) => {
    if (depth > 6) return;
    let ents: fs.Dirent[] = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const f = path.join(d, e.name);
      if (e.isDirectory() && e.name !== 'node_modules' && !e.isSymbolicLink()) walk(f, depth + 1);
      else if (e.name === 'server.json' || e.name === 'daemon.lock') { try { const pid = Number(JSON.parse(fs.readFileSync(f, 'utf8')).pid); if (pid > 0) pids.push(pid); } catch { /* not ours */ } }
    }
  };
  walk(dir, 0);
  for (const pid of new Set(pids)) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
    else { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  }
}
/** spawnSync would block this process's own HTTP server: the same, async. */
function runAsync(cmd: string, args: string[], env: Record<string, string | undefined>, withStdout = false): Promise<{ status: number | null; stderr: string; stdout: string }> {
  return new Promise((resolve) => {
    const c = spawn(cmd, args, { env: env as NodeJS.ProcessEnv, cwd: tmp, stdio: ['ignore', withStdout ? 'pipe' : 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    let stdout = '';
    c.stdout?.on('data', (d) => { stdout += d; });
    c.stderr?.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { try { c.kill(); } catch { /* gone */ } }, 90_000);
    c.on('exit', (status) => { clearTimeout(timer); resolve({ status, stderr, stdout }); });
  });
}

/** Run an MCP server command; resolve with the first tools/list time, the handover, the tools after it, stderr. */
function mcp(cmd: string, args: string[], env: Record<string, string | undefined>, cwd = tmp): Promise<{ first: number | null; ready: number | null; tools: string[]; err: string; code: number | null }> {
  return new Promise((resolve) => {
    const t = Date.now();
    const child = spawn(cmd, args, { env: env as NodeJS.ProcessEnv, cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const r = { first: null as number | null, ready: null as number | null, tools: [] as string[], err: '', code: null as number | null };
    let buf = '';
    let finished = false;
    const send = (m: unknown) => { try { child.stdin.write(JSON.stringify(m) + '\n'); } catch { /* closed */ } };
    const done = () => { if (finished) return; finished = true; clearTimeout(timer); try { child.stdin.end(); } catch { /* gone */ } setTimeout(() => { try { child.kill(); } catch { /* gone */ } resolve(r); }, 300); };
    const timer = setTimeout(done, 180_000);
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m: any; try { m = JSON.parse(line); } catch { continue; }
        if (m.id === 1) { send({ jsonrpc: '2.0', method: 'notifications/initialized' }); send({ jsonrpc: '2.0', id: 2, method: 'tools/list' }); }
        if (m.id === 2 && r.first === null) r.first = (Date.now() - t) / 1000;
        if (m.id === 3) { r.tools = (m.result?.tools ?? []).map((x: any) => x.name); done(); }
      }
    });
    child.stderr.on('data', (d) => {
      r.err += d;
      if (r.ready === null && /\[autopilot\] ready\s*$/m.test(r.err)) { r.ready = (Date.now() - t) / 1000; send({ jsonrpc: '2.0', id: 3, method: 'tools/list' }); }
    });
    child.on('exit', (c) => { r.code = c; done(); });
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'n1-test', version: '1' } } });
  });
}

// ---------- pins: what the launcher accepts ----------
{
  const base = { version: pkg.version, lockText };
  check('no pins: npm route (not a release build)', !!lib.pinsFor(null, base).why);
  check('pins for another version: npm route', !!lib.pinsFor({ ...pins, version: '9.9.9' }, base).why);
  check('pins for another lockfile: npm route', !!lib.pinsFor(pins, { ...base, lockText: lockText + ' ' }).why);
  check('CRLF lockfile (Windows checkout) still matches the LF pin', !!lib.pinsFor(pins, { ...base, lockText: lockText.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n') }).asset);
  check('pins that name no GitHub release are refused', !!lib.pinsFor({ ...pins, base: 'https://evil.example/' }, base).why);
  check('AUTOPILOT_NO_BUNDLE=1 forces the npm route', !!lib.pinsFor(pins, { ...base, env: { AUTOPILOT_NO_BUNDLE: '1' } }).why);
  check('matching pins pick this platform', lib.pinsFor(pins, { ...base, env: {} }).asset?.sha256 === asset.sha256);
  check('npm package ships the pins file (npx route reads it)', pkg.files.includes('plugin/release-sums.json'));
  // the lean package: npx and Claude Code / Codex plugin installs npm-install nothing; the runtime set is REQUIRED
  const devOnly = Object.keys(pkg.devDependencies ?? {}).filter((n) => n !== 'typescript' && !n.startsWith('@types/')).sort();
  check('package.json has no dependencies and no install-time scripts (the npm git fetcher would install every dev package to run one)', !pkg.dependencies && !['prepare', 'prepack', 'preinstall', 'install', 'postinstall', 'build'].some((s) => pkg.scripts?.[s]));
  check('package.json has npm overrides (Claude Code skips its own npm install of the plugin, which hit its 60 s limit)', !!pkg.overrides && typeof pkg.overrides === 'object');
  check('every runtime package is in REQUIRED and the other way round', JSON.stringify(devOnly) === JSON.stringify([...boot.REQUIRED].sort()), { devOnly, REQUIRED: boot.REQUIRED });
  const fullLock = JSON.parse(lockText);
  const rt = boot.runtimeInstall(fullLock, pkg);
  check('runtimeInstall: the closure has no typescript or @types and every package has a lock entry', !Object.keys(rt.lock.packages).some((k) => /node_modules\/(typescript|@types\/)/.test(k)) && Object.keys(rt.pkg.dependencies).length === boot.REQUIRED.length && rt.lock.packages[''].dependencies.tsx === rt.pkg.dependencies.tsx);
  check('runtimeInstall: no dev flags left (npm ci installs all of it)', Object.values(rt.lock.packages).every((e: any) => !e.dev && !e.devOptional));
}

// ---------- hash mismatch: refused before anything is unpacked ----------
{
  const pluginRoot = path.join(tmp, 'mismatch-root');
  fs.cpSync(app, pluginRoot, { recursive: true });
  fs.writeFileSync(path.join(pluginRoot, 'plugin', 'release-sums.json'), JSON.stringify({ ...pins, assets: { [key]: { ...asset, sha256: '0'.repeat(64) } } }));
  const depDir = path.join(tmp, 'mismatch-deps', 'abc');
  let err: any = null;
  try { await lib.runtimeFromBundle({ root: pluginRoot, depDir, version: pkg.version, lockText, env: { AUTOPILOT_BUNDLE_BASE: pathToFileURL(assets).href + '/' } }); } catch (e) { err = e; }
  check('runtimeFromBundle: a hash mismatch throws hashMismatch', !!err?.hashMismatch, err?.message);
  check('runtimeFromBundle: nothing unpacked on a mismatch', !fs.existsSync(depDir) && !fs.existsSync(path.dirname(depDir)));
  const launcherSrc = fs.readFileSync(path.join(root, 'plugin', 'bin', 'autopilot-mcp.mjs'), 'utf8');
  check('launcher: a refused or missing bundle falls back to npm ci (never runs the archive)', /e\.hashMismatch \? 'REFUSED'/.test(launcherSrc) && /if \(!used\) await install\(depDir\)/.test(launcherSrc));
}

// ---------- plugin route: the launcher gets its runtime from the bundle (no npm) and serves the full tools ----------
{
  const pluginRoot = path.join(tmp, 'plugins', 'cache', 'autopilot', 'autopilot', pkg.version);
  fs.cpSync(app, pluginRoot, { recursive: true });
  fs.writeFileSync(path.join(pluginRoot, 'plugin', 'release-sums.json'), JSON.stringify(pins));
  const data = path.join(tmp, 'plugin-data');
  const env = { ...withFakeNpx(baseEnv), AUTOPILOT_PLUGIN_DATA: data, AUTOPILOT_BUNDLE_BASE: pathToFileURL(assets).href + '/' };
  const r = await mcp(process.execPath, [path.join(pluginRoot, 'plugin', 'bin', 'autopilot-mcp.mjs')], env);
  check('plugin route: answers tools/list before the runtime is there', r.first !== null && r.ready !== null && r.first < r.ready, r);
  check('plugin route: runtime from the bundle, no npm install', /prebuilt runtime ready in/.test(r.err) && !/installing with npm/.test(r.err), r.err.slice(-800));
  check('plugin route: the real server lists the full tools', r.tools.length > 20 && r.tools.includes('hands_start'), { tools: r.tools.length, err: r.err.slice(-600) });
  check('plugin route: runtime in plugin data, linked into the plugin root', fs.existsSync(path.join(pluginRoot, 'node_modules', 'playwright-core', 'package.json')) && fs.readdirSync(path.join(data, 'deps')).some((d) => fs.existsSync(path.join(data, 'deps', d, '.autopilot-bundle.json'))));
  check('plugin route: no leftover temp folders', !fs.readdirSync(path.join(data, 'deps')).some((d) => /\.(bundle|tmp)-\d+$/.test(d)));
  check('plugin route: the delegate-mode binary is not fetched at start (lazy)', !fs.existsSync(path.join(data, 'operator')) && !/fetching the background operator/.test(r.err));
  console.log(`(plugin route: first answer ${r.first} s, ready ${r.ready} s)`);
}

// ---------- npx route: a packed copy with no dependencies (the lean package) runs any command through its app copy ----------
{
  const packed = path.join(tmp, 'npx-cache', 'node_modules', 'autopilot');
  fs.cpSync(app, packed, { recursive: true });
  fs.writeFileSync(path.join(packed, 'plugin', 'release-sums.json'), JSON.stringify(pins));
  const nhome = path.join(tmp, 'npx-home');
  const env = { ...baseEnv, HOME: nhome, USERPROFILE: nhome, APPDATA: path.join(nhome, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(nhome, 'AppData', 'Local'), AUTOPILOT_HOME: path.join(nhome, '.autopilot'), CODEX_HOME: path.join(nhome, '.codex'), XDG_CONFIG_HOME: path.join(nhome, '.config'), AUTOPILOT_BUNDLE_BASE: pathToFileURL(assets).href + '/' };
  const r = await runAsync(process.execPath, [path.join(packed, 'bin', 'autopilot.mjs'), 'install', '--plan', '--target', 'cursor'], env, true);
  let out: any = null;
  try { out = JSON.parse(r.stdout.trim().split(/\r?\n/).pop() ?? ''); } catch { /* below */ }
  check('npx route: a packed copy without tsx runs install through its app copy (runtime from the bundle, no npm)', r.status === 0 && out?.plan === true && /prebuilt runtime ready/.test(r.stderr) && !/installing with npm/.test(r.stderr), { status: r.status, out, err: r.stderr.slice(-700) });
  check('npx route: install plans the app copy it runs from (unchanged), so pruning and the config list still apply', out?.app?.action === 'unchanged' && path.dirname(out?.app?.dir ?? '') === path.join(nhome, '.autopilot', 'app'), out?.app);
  check('npx route: --plan wrote no agent config', !fs.existsSync(path.join(nhome, '.cursor', 'mcp.json')));
}

// ---------- boot route (Cursor button / node -e line): loader -> boot file -> bundle, over a local HTTP server ----------
const bootSrc = fs.readFileSync(path.join(root, 'plugin', 'bin', 'bundle-lib.mjs'), 'utf8')
  + `\nconst PINS = ${JSON.stringify(pins)};\nawait bootMain(PINS, { argv: (() => { const r = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } }; return !!process.argv[1] && r(process.argv[1]) === r(fileURLToPath(import.meta.url)); })() /* P2 Q2: real paths (macOS /var -> /private/var) */ ? process.argv.slice(2) : process.argv.slice(1) });\n`;
const bootFile = lib.bootName(tag);
fs.writeFileSync(path.join(assets, bootFile), bootSrc);
const bootSha = lib.sha256(Buffer.from(bootSrc));
let hits: string[] = [];
const server = http.createServer((req, res) => {
  const f = path.join(assets, path.basename(decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)));
  hits.push(path.basename(f));
  if (!fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200); res.end(fs.readFileSync(f));
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
const httpBase = `http://127.0.0.1:${(server.address() as any).port}/`;
const loader = lib.loaderScript({ bootUrl: `https://github.com/example/autopilot/releases/download/${tag}/${bootFile}`, bootFile, bootSha, npxSpec: pins.npxSpec });
try {
  check('loader: no characters a shell would expand inside double quotes', !/["$`!\\]/.test(loader));
  const bhome = path.join(tmp, 'boot-home');
  const env = { ...withFakeNpx(baseEnv), AUTOPILOT_HOME: path.join(bhome, '.autopilot'), AUTOPILOT_BUNDLE_BASE: httpBase };
  hits = [];
  const r1 = await mcp(process.execPath, ['-e', loader], env);
  check('boot route: first start lists the full tools from the bundle', r1.tools.length > 20 && !fs.existsSync(npxLog), { tools: r1.tools.length, err: r1.err.slice(-900) });
  check('boot route: one download each (boot file + archive), the launcher reused the verified archive', hits.filter((h) => h === asset.file).length === 1 && hits.includes(bootFile), hits);
  const appDir = path.join(bhome, '.autopilot', 'app', pins.appId);
  check('boot route: app copy complete and passes the K2 hash check', fs.existsSync(path.join(appDir, '.autopilot-app-complete')) && appLib.verifyApp(appDir).ok && appLib.verifyApp(appDir).checked, appLib.verifyApp(appDir));
  check('boot route: the copy is protected from pruning (boot ref names it)', appLib.namedIn(appLib.bootRefs(path.join(bhome, '.autopilot')), appDir));
  hits = [];
  const r2 = await mcp(process.execPath, ['-e', loader], env);
  check('boot route: a later start downloads nothing and serves the tools', r2.tools.length > 20 && hits.length === 0, { hits, tools: r2.tools.length });
  console.log(`(boot route: first ready ${r1.ready} s, later ready ${r2.ready} s)`);

  // a cached boot file that was changed is not run: it is fetched again and checked
  const cached = path.join(bhome, '.autopilot', 'boot', `${bootSha}.mjs`);
  fs.appendFileSync(cached, '\nthrow new Error("tampered");\n');
  hits = [];
  const r3 = await mcp(process.execPath, ['-e', loader], env);
  check('boot route: a changed cached boot file is replaced, never run', r3.tools.length > 20 && hits.includes(bootFile) && !/tampered/.test(r3.err), { hits, err: r3.err.slice(-300) });

  // hash mismatch of the boot file: refused, nothing runs, no npx fallback
  const badLoader = lib.loaderScript({ bootUrl: 'https://github.com/example/autopilot/releases/download/v0/x.mjs', bootFile, bootSha: 'f'.repeat(64), npxSpec: pins.npxSpec });
  try { fs.rmSync(npxLog); } catch { /* none */ }
  const r4 = await runAsync(process.execPath, ['-e', badLoader], { ...env, AUTOPILOT_HOME: path.join(tmp, 'bad-home') });
  check('loader: a boot file that does not match its pin is refused (exit 1, no fallback)', r4.status === 1 && /does not match its pinned SHA-256/.test(r4.stderr) && !fs.existsSync(npxLog), r4.stderr);

  // archive hash mismatch inside the boot file: refused, no app copy, no fallback
  const badPins = { ...pins, assets: { [key]: { ...asset, sha256: 'e'.repeat(64) } } };
  const badBoot = path.join(tmp, 'bad-boot.mjs');
  fs.writeFileSync(badBoot, bootSrc.replace(JSON.stringify(pins), JSON.stringify(badPins)));
  const r5 = await runAsync(process.execPath, [badBoot], { ...env, AUTOPILOT_HOME: path.join(tmp, 'bad-home2') });
  check('boot: an archive that does not match its pin is refused (exit 1, nothing unpacked, no fallback)', r5.status === 1 && /does not match its pinned SHA-256/.test(r5.stderr) && !fs.existsSync(path.join(tmp, 'bad-home2', 'app', pins.appId)) && !fs.existsSync(npxLog), r5.stderr.slice(-400));

  // fallback: the release cannot be reached -> the npx route of the same tag (fake npx records it)
  const r6 = await runAsync(process.execPath, ['-e', loader, 'install', '--target', 'cursor'], { ...env, AUTOPILOT_HOME: path.join(tmp, 'off-home'), AUTOPILOT_BUNDLE_BASE: 'http://127.0.0.1:9/' });
  const rec = (() => { try { return JSON.parse(fs.readFileSync(npxLog, 'utf8')); } catch { return null; } })();
  check('fallback: an unreachable release runs npx of the same pinned tag with the same arguments', r6.status === 0 && JSON.stringify(rec) === JSON.stringify(['-y', '--ignore-scripts', pins.npxSpec, 'install', '--target', 'cursor']), { status: r6.status, rec, err: r6.stderr.slice(-300) });
  try { fs.rmSync(npxLog); } catch { /* none */ }
  fs.writeFileSync(path.join(tmp, 'gone-boot.mjs'), bootSrc.replace(JSON.stringify(pins), JSON.stringify({ ...pins, assets: { [key]: { ...asset, file: 'missing.apb' } } })));
  const r7 = await runAsync(process.execPath, [path.join(tmp, 'gone-boot.mjs')], { ...env, AUTOPILOT_HOME: path.join(tmp, 'off-home2') });
  const rec2 = (() => { try { return JSON.parse(fs.readFileSync(npxLog, 'utf8')); } catch { return null; } })();
  check('fallback: a missing archive (404) runs npx ... mcp', r7.status === 0 && JSON.stringify(rec2) === JSON.stringify(['-y', '--ignore-scripts', pins.npxSpec, 'mcp']), { status: r7.status, rec2, err: r7.stderr.slice(-300) });
} finally {
  server.close();
}

// ---------- install lines and release checks ----------
{
  const slug = links.slugFrom(pkg);
  const p = { ...pins, base: `https://github.com/${slug}/releases/download/${tag}/`, npxSpec: `github:${slug}#${tag}`, boot: { file: bootFile, sha256: bootSha } };
  check('release pins: accepted when built from a commit for this tag and repo', links.releasePins(slug, tag, p)?.boot?.sha256 === bootSha);
  check('release pins: refused from a working tree, another tag or another repo (the button stays on npx)', links.releasePins(slug, tag, { ...p, from: 'worktree' }) === null && links.releasePins(slug, 'v9.9.9', p) === null && links.releasePins('other/repo', tag, p) === null);
  const c = links.cursorLinks(slug, tag, p);
  const cfg = JSON.parse(Buffer.from(decodeURIComponent(new URL(c.web).searchParams.get('config')!), 'base64').toString('utf8'));
  check('with pins the Cursor button runs the node -e loader with the boot hash in it', cfg.command === 'node' && cfg.args[0] === '-e' && cfg.args[1].includes(bootSha) && !cfg.args[1].includes('npx -y'), cfg.command);
  const rel = await imp('scripts/release.mjs');
  const pinsFile = path.join(tmp, 'pins-check.json'); // never the checkout's own file
  fs.writeFileSync(pinsFile, JSON.stringify({ ...p, from: 'worktree', version: '9.9.9' }));
  const b = await rel.bundleCheck(pkg.version, { stage: false, pinsFile });
  check('release check: pins from a working tree or another version are problems', b.problems.some((x: string) => /working tree/.test(x)) && b.problems.some((x: string) => /9\.9\.9/.test(x)), b);
  const none = await rel.bundleCheck(pkg.version, { stage: false, pinsFile: path.join(tmp, 'no-such-pins.json') });
  check('release check: no pins is a warning (installs fall back to npm), not a problem', none.problems.length === 0 && none.warnings.some((w: string) => /no prebuilt bundles/.test(w)), none);
}

// ---------- lazy operator fetch (delegate mode) ----------
{
  const cb = await imp('server/claude-bin.ts');
  const launcher = path.join(tmp, 'fake-launcher.mjs');
  fs.writeFileSync(launcher, '');
  process.env.AUTOPILOT_LAUNCHER = launcher;
  const calls: string[][] = [];
  let onExit: ((c: number) => void) | null = null;
  const fake: any = (_cmd: string, args: string[]) => { calls.push(args); return { on: (ev: string, f: any) => { if (ev === 'exit') onExit = f; }, unref() {} }; };
  check('operator fetch starts on demand', cb.startOperatorFetch(fake) === 'started' && calls[0]?.[1] === 'operator');
  check('operator fetch starts once while running', cb.startOperatorFetch(fake) === 'running' && calls.length === 1);
  (onExit as unknown as (c: number) => void)?.(1);
  check('a failed operator fetch is tried again on the next delegate task', cb.startOperatorFetch(fake) === 'started' && calls.length === 2);
  (onExit as unknown as (c: number) => void)?.(0);
  delete process.env.AUTOPILOT_LAUNCHER;
  check('no launcher: says so instead of claiming a download', cb.startOperatorFetch(fake) === 'unavailable' && calls.length === 2);
  delete process.env.AUTOPILOT_LAUNCHER;
}

killDaemons(tmp);
try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }); } catch { /* Windows: a child may still hold a file */ }
console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
