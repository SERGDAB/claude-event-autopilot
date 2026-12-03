#!/usr/bin/env node
// P2 N1: build the prebuilt runtime bundles for a release, locally. Never uploads, never touches a remote.
//   node scripts/build-bundles.mjs [--platforms win32-x64,linux-x64] [--from worktree] [--quality 9] [--out dist/release]
// (scripts/release.mjs --bundles runs it.) Steps:
//   1. the app files: `git archive HEAD` (LF line endings, exactly the commit), then the files npm would pack from it
//      (npm pack --dry-run --ignore-scripts), minus the release metadata (plugin/release-sums.json, README.md)
//   2. per platform: npm ci --ignore-scripts --os --cpu of the runtime closure (bootstrap-lib runtimeInstall) without the Agent SDK's operator
//      binary (delegate mode fetches that later, see plugin/bin/autopilot-mcp.mjs), .bin links dropped
//   3. one APB1 archive per platform (plugin/bin/bundle-lib.mjs) + SHA-256, the boot file, plugin/release-sums.json
// Prints the `gh release create` line for the maintainers to run. --from worktree packs the working tree instead of HEAD
// (development only: its pins say so and release.mjs refuses to tag them).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const lib = await import(pathToFileURL(path.join(root, 'plugin', 'bin', 'bundle-lib.mjs')).href);
const { runtimeInstall } = await import(pathToFileURL(path.join(root, 'plugin', 'bin', 'bootstrap-lib.mjs')).href);
const { appId } = await import(pathToFileURL(path.join(root, 'plugin', 'bin', 'app-copy-lib.mjs')).href);
const { slugFrom, tagFrom } = await import(pathToFileURL(path.join(root, 'scripts', 'install-links.mjs')).href);

function npm(args, cwd) {
  const cli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const [cmd, a, shell] = fs.existsSync(cli) ? [process.execPath, [cli, ...args], false] : [process.platform === 'win32' ? 'npm.cmd' : 'npm', args, process.platform === 'win32'];
  const r = spawnSync(cmd, a, { cwd, encoding: 'utf8', shell, windowsHide: true, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, npm_config_update_notifier: 'false' } });
  if (r.status !== 0) throw new Error(`npm ${args.join(' ')} failed in ${cwd}: ${(r.stderr || r.stdout || '').trim().split(/\r?\n/).slice(-4).join(' | ')}`);
  return r.stdout;
}

/** Stage the app files (what npm packs from HEAD, or from the working tree) into <work>/app. Returns the file list. */
export function stageApp(work, from = 'git') {
  const src = path.join(work, 'src');
  fs.rmSync(src, { recursive: true, force: true });
  fs.mkdirSync(src, { recursive: true });
  if (from === 'git') {
    const tar = path.join(work, 'head.tar');
    const g = spawnSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'archive', '--format=tar', '-o', tar, 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true });
    if (g.status !== 0) throw new Error(`git archive failed: ${g.stderr}`);
    const t = spawnSync('tar', ['-xf', 'head.tar', '-C', 'src'], { cwd: work, encoding: 'utf8', windowsHide: true }); // relative: GNU tar (Git Bash) reads C: as a host
    if (t.status !== 0) throw new Error(`tar -x failed: ${t.stderr}`);
    fs.rmSync(tar);
  }
  const base = from === 'git' ? src : root;
  const packed = JSON.parse(npm(['pack', '--dry-run', '--json', '--ignore-scripts', '--loglevel=error'], base))[0].files.map((f) => f.path.replace(/\\/g, '/'));
  const files = packed.filter((f) => !lib.RELEASE_META.has(f)).sort();
  const app = path.join(work, 'app');
  fs.rmSync(app, { recursive: true, force: true });
  for (const f of files) {
    const to = path.join(app, ...f.split('/'));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(base, ...f.split('/')), to);
  }
  return { app, files };
}

/** P2 N1: runtime files that are never loaded: .d.ts/.d.mts/.d.cts, source maps, .ts/.mts/.cts sources, markdown. */
export const PRUNE = /\.map$|\.[mc]?ts$|\.(md|markdown)$/i;
export const KEEP = /(^|\/)(licen[cs]e|notice|copying|authors)[^/]*$/i;

/** npm ci of the slim runtime for one platform into <work>/rt-<key>. Returns its node_modules folder. */
export function stageRuntime(work, app, key) {
  const [os_, cpu] = key.split('-');
  const dir = path.join(work, `rt-${key}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const rt = runtimeInstall(JSON.parse(fs.readFileSync(path.join(app, 'plugin', 'runtime-lock.json'), 'utf8')), JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8')));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(rt.pkg, null, 2));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(rt.lock, null, 2));
  npm(['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error', `--os=${os_}`, `--cpu=${cpu}`], dir);
  const nm = path.join(dir, 'node_modules');
  fs.rmSync(path.join(nm, '.bin'), { recursive: true, force: true }); // links/shims: nothing here runs through .bin
  // Files nothing loads at runtime (type declarations, source maps, TypeScript sources, docs): about 60% of the files.
  // Each file costs on unpack (Windows Defender scans every write), so this is most of the unpack time. Licenses stay.
  let pruned = 0;
  for (const p of lib.listFiles(nm)) if (PRUNE.test(p) && !KEEP.test(p)) { fs.rmSync(path.join(nm, ...p.split('/'))); pruned++; }
  if (!fs.existsSync(path.join(nm, '@esbuild', key, 'package.json'))) throw new Error(`the ${key} runtime lacks @esbuild/${key} (npm --os/--cpu not honoured?)`);
  return nm;
}

/** Pack app files + node_modules into one archive. */
export function archiveFor(app, nm, quality = 9) {
  const entries = lib.listFiles(app).map((p) => ({ p, abs: path.join(app, ...p.split('/')) }));
  if (nm) for (const p of lib.listFiles(nm)) entries.push({ p: `node_modules/${p}`, abs: path.join(nm, ...p.split('/')) });
  return lib.packArchive(entries, { quality });
}

// P2 Q2: compare real paths: on macOS /var is a symlink to /private/var, so a plain compare missed when run from a temp
// folder and the script silently did nothing (exit 0, no output; found by CI on macOS)
const realOrSame = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const isMain = process.argv[1] && realOrSame(process.argv[1]) === realOrSame(fileURLToPath(import.meta.url));
if (isMain) {
  const argv = process.argv.slice(2);
  const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const keys = (opt('--platforms') ?? lib.PLATFORMS.join(',')).split(',');
  for (const k of keys) if (!lib.PLATFORMS.includes(k)) { console.error(`unknown platform ${k} (${lib.PLATFORMS.join(', ')})`); process.exit(2); }
  const from = opt('--from') ?? 'git';
  const out = path.resolve(root, opt('--out') ?? path.join('dist', 'release'));
  const work = path.join(out, '.work');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const tag = tagFrom(pkg);
  const slug = slugFrom(pkg);
  const t0 = Date.now();
  fs.mkdirSync(out, { recursive: true });
  const { app, files } = stageApp(work, from);
  const id = appId(app);
  const lockText = fs.readFileSync(path.join(app, 'plugin', 'runtime-lock.json'), 'utf8');
  console.log(`app ${id}: ${files.length} files (from ${from === 'git' ? 'HEAD' : 'the working tree'})`);
  const assets = {};
  for (const key of keys) {
    const t1 = Date.now();
    const nm = stageRuntime(work, app, key);
    const { buf, rawSize } = archiveFor(app, nm, Number(opt('--quality') ?? 9));
    const file = lib.assetName(tag, key);
    fs.writeFileSync(path.join(out, file), buf);
    assets[key] = { file, sha256: lib.sha256(buf), size: buf.length, rawSize };
    console.log(`${file}: ${(buf.length / 1e6).toFixed(1)} MB, sha256 ${assets[key].sha256} (${Math.round((Date.now() - t1) / 1000)} s)`);
  }
  const pins = {
    note: 'P2 N1: written by scripts/build-bundles.mjs. The SHA-256 of each release archive: the launcher and the boot file refuse an archive that does not match.',
    version: pkg.version, tag, appId: id, lockSha: lib.lockSha(lockText), from: from === 'git' ? 'HEAD' : 'worktree',
    base: `https://github.com/${slug}/releases/download/${tag}/`, npxSpec: `github:${slug}#${tag}`, assets,
  };
  const bootFile = lib.bootName(tag);
  const bootSrc = fs.readFileSync(path.join(app, 'plugin', 'bin', 'bundle-lib.mjs'), 'utf8') // the commit's copy (LF), not the checkout's
    + `\n// P2 N1: the release pins, appended by scripts/build-bundles.mjs\nconst PINS = ${JSON.stringify(pins)};\n`
    + 'await bootMain(PINS, { argv: (() => { const r = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } }; return !!process.argv[1] && r(process.argv[1]) === r(fileURLToPath(import.meta.url)); })() /* P2 Q2: real paths (macOS /var -> /private/var) */ ? process.argv.slice(2) : process.argv.slice(1) });\n';
  fs.writeFileSync(path.join(out, bootFile), bootSrc);
  pins.boot = { file: bootFile, sha256: lib.sha256(Buffer.from(bootSrc)) };
  fs.writeFileSync(path.join(root, ...lib.PINS_REL.split('/')), JSON.stringify(pins, null, 2) + '\n');
  fs.writeFileSync(path.join(out, 'release-sums.json'), JSON.stringify(pins, null, 2) + '\n'); // a copy next to the assets (scripts/install-timing.mjs)
  fs.rmSync(work, { recursive: true, force: true });
  const assetsList = [...Object.values(assets).map((a) => a.file), bootFile].map((f) => path.relative(root, path.join(out, f)).replace(/\\/g, '/'));
  fs.writeFileSync(path.join(out, 'SHA256SUMS'), [...Object.values(assets), pins.boot].map((a) => `${a.sha256}  ${a.file}`).join('\n') + '\n');
  console.log(`\nwrote ${lib.PINS_REL} (commit it with the regenerated install lines: node scripts/install-links.mjs) in ${Math.round((Date.now() - t0) / 1000)} s`);
  console.log('When the maintainers publish (not run here):');
  console.log(`  gh release create ${tag} --repo ${slug} --title "Autopilot ${tag}" --notes "Prebuilt runtime bundles; SHA-256 pinned in ${lib.PINS_REL}" ${assetsList.join(' ')} ${path.relative(root, path.join(out, 'SHA256SUMS')).replace(/\\/g, '/')}`);
}
