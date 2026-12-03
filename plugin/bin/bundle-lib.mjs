// P2 N1: prebuilt runtime bundles. Plain Node, no dependencies (this file is also the release asset boot-<tag>.mjs,
// with the release pins appended; see scripts/build-bundles.mjs).
//
// One archive per platform holds the app files (what npm packs from the release commit, minus release metadata) and the
// production node_modules for that platform (no dev packages, no install scripts, without the Agent SDK's ~230 MB
// operator binary: delegate mode fetches that on its first task). The archive's SHA-256 is pinned in the repo
// (plugin/release-sums.json, read by the plugin launcher and the npx copy) and in the boot file; a downloaded archive
// whose hash differs is refused before it is decompressed or a byte of it is written. Nothing in it runs unverified.
//
// Format (APB1): brotli( "APB1" | uint32 BE header length | header JSON {files:[{p,n,x}]} | file bytes in order ).
// Only regular files; paths are checked (relative, forward slashes, no "..", no drive letters, no Windows aliases)
// before anything is written. Executable bits come from a fixed rule, never from the build machine, so a build on
// Windows and one on macOS give the same bytes. `tar` is not used: Node has no tar reader.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MAGIC = 'APB1';
export const PLATFORMS = ['win32-x64', 'darwin-arm64', 'darwin-x64', 'linux-x64'];
export const PINS_REL = 'plugin/release-sums.json';
/** Release metadata: written after the archives are built, so never inside them and not part of an app copy's id. */
export const RELEASE_META = new Set([PINS_REL, 'README.md']);
export const MARKER = '.autopilot-app-complete'; // same as app-copy-lib.mjs (this file must stand alone as the boot file)
export const platformKey = (platform = process.platform, arch = process.arch) => `${platform}-${arch}`;
export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
/** The lockfile's hash with line endings made LF (a Windows checkout with autocrlf has CRLF; the release has LF). */
export const lockSha = (text) => sha256(Buffer.from(String(text).replace(/\r\n/g, '\n')));
export const assetName = (tag, key) => `autopilot-${tag}-${key}.apb`;
export const bootName = (tag) => `autopilot-${tag}-boot.mjs`;
/** Files that must be executable on macOS/Linux: shell entry points and native binaries. Nothing else. */
export const isExec = (p) => /^bin\/autopilot$|\.sh$|^node_modules\/@esbuild\/[\w-]+\/bin\/esbuild$|(^|\/)xdg-open$/.test(p);

const WIN_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;
/** Is this archive path safe to write under a folder on every OS? */
export function safeRel(p) {
  if (typeof p !== 'string' || !p || p.length > 1024) return false;
  if (p.startsWith('/') || p.includes('\\') || p.includes(':') || /[\x00-\x1f<>"|?*]/.test(p)) return false;
  if (p !== p.normalize('NFC')) return false; // NFC/NFD twins land on one file on macOS
  return p.split('/').every((s) => s && s !== '.' && s !== '..' && !/[. ]$/.test(s) && !WIN_RESERVED.test(s));
}

/** Every regular file under dir (relative "/" paths, sorted). A symlink anywhere is an error: archives hold none. */
export function listFiles(dir, rel = '') {
  const out = [];
  for (const d of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${d.name}` : d.name;
    if (d.isSymbolicLink()) throw new Error(`refusing to pack a symlink: ${r}`);
    if (d.isDirectory()) out.push(...listFiles(dir, r));
    else if (d.isFile()) out.push(r);
  }
  return out.sort();
}

/** Pack [{p, abs}] into an APB1 archive. Returns {buf, rawSize}. Same input files = same bytes on every OS. */
export function packArchive(entries, { quality = 9 } = {}) {
  const files = [];
  const parts = [];
  const seen = new Set();
  for (const e of [...entries].sort((a, b) => (a.p < b.p ? -1 : a.p > b.p ? 1 : 0))) {
    if (!safeRel(e.p)) throw new Error(`unsafe path for an archive: ${e.p}`);
    if (seen.has(e.p.toLowerCase())) throw new Error(`two files differ only in case: ${e.p}`);
    seen.add(e.p.toLowerCase());
    const buf = fs.readFileSync(e.abs);
    files.push({ p: e.p, n: buf.length, ...(isExec(e.p) ? { x: 1 } : {}) });
    parts.push(buf);
  }
  const header = Buffer.from(JSON.stringify({ files }));
  const len = Buffer.alloc(4);
  len.writeUInt32BE(header.length);
  const raw = Buffer.concat([Buffer.from(MAGIC), len, header, ...parts]);
  const buf = zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality, [zlib.constants.BROTLI_PARAM_LGWIN]: 24, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } });
  return { buf, rawSize: raw.length };
}

const brotliDecompress = promisify(zlib.brotliDecompress);
/**
 * Read an APB1 archive (already hash-checked): [{p, n, x, at}] plus the raw buffer. Decompresses off the main thread
 * (the launcher keeps answering MCP meanwhile), at most `maxRaw` bytes. Throws on anything malformed or unsafe.
 */
export async function readArchive(compressed, { maxRaw = 1024 * 1024 * 1024 } = {}) {
  const raw = await brotliDecompress(compressed, { maxOutputLength: maxRaw });
  if (raw.length < 8 || raw.subarray(0, 4).toString() !== MAGIC) throw new Error('not an Autopilot bundle (bad magic)');
  const hl = raw.readUInt32BE(4);
  if (8 + hl > raw.length) throw new Error('bundle header is cut off');
  const header = JSON.parse(raw.subarray(8, 8 + hl).toString('utf8'));
  let at = 8 + hl;
  const seen = new Set();
  const files = [];
  for (const f of header.files ?? []) {
    if (!safeRel(f.p) || !Number.isSafeInteger(f.n) || f.n < 0) throw new Error(`bad entry in bundle: ${String(f.p).slice(0, 80)}`);
    const key = f.p.toLowerCase(); // case-insensitive file systems: two entries must never land on one file
    if (seen.has(key)) throw new Error(`duplicate entry in bundle: ${f.p}`);
    seen.add(key);
    files.push({ ...f, at });
    at += f.n;
  }
  if (at !== raw.length) throw new Error('bundle size does not match its header');
  return { files, raw };
}

/**
 * Write the entries `pick(p)` accepts under dest (a new folder), at the path `pick` returns. Async with a few writes in
 * flight, so the event loop stays free (the launcher answers MCP while this runs).
 */
export async function extractTo(archive, dest, pick = (p) => p, { parallel = 16 } = {}) {
  const root = path.resolve(dest);
  const jobs = [];
  for (const f of archive.files) {
    const to = pick(f.p);
    if (!to) continue;
    const full = path.resolve(root, ...to.split('/'));
    if (!full.startsWith(root + path.sep)) throw new Error(`bundle path escapes its folder: ${f.p}`);
    jobs.push({ full, f });
  }
  const dirs = new Set(jobs.map((j) => path.dirname(j.full)));
  for (const d of [...dirs].sort()) await fs.promises.mkdir(d, { recursive: true });
  let i = 0;
  const worker = async () => {
    while (i < jobs.length) {
      const { full, f } = jobs[i++];
      await fs.promises.writeFile(full, archive.raw.subarray(f.at, f.at + f.n), { mode: f.x ? 0o755 : 0o644 });
    }
  };
  await Promise.all(Array.from({ length: parallel }, worker));
  return jobs.length;
}

/**
 * Bytes from an http(s) or file URL, at most `max` bytes (the pinned size). Node's fetch follows GitHub's redirect to
 * its download host. It does not use HTTP(S)_PROXY: behind a proxy this fails and the caller falls back to npm.
 */
export async function fetchBytes(url, { max = 512 * 1024 * 1024, timeoutMs = 120_000 } = {}) {
  if (url.startsWith('file:')) {
    const b = fs.readFileSync(fileURLToPath(url));
    if (b.length > max) throw new Error(`${url} is larger than its pinned size`);
    return b;
  }
  if (!/^https?:\/\//.test(url)) throw new Error(`unsupported bundle URL: ${url}`);
  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}${res.status === 404 ? ' (no such release asset, or the repository is private)' : ''}`);
  const chunks = [];
  let got = 0;
  for await (const c of res.body) {
    got += c.length;
    if (got > max) throw new Error(`${url} is larger than its pinned size`);
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

/** The release pins in a checkout or app copy (plugin/release-sums.json), or null. */
export function readPins(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, ...PINS_REL.split('/')), 'utf8')); } catch { return null; }
}

/** Where the archive comes from: AUTOPILOT_BUNDLE_BASE (tests, mirrors; the pinned hash still decides) or the release. */
export const assetUrl = (pins, asset, env = process.env) => (env.AUTOPILOT_BUNDLE_BASE ? env.AUTOPILOT_BUNDLE_BASE.replace(/\/?$/, '/') : pins.base) + asset.file;

/**
 * Do these pins describe the runtime this checkout needs? Same version, same lockfile (LF-normalized), an archive for
 * this platform. Returns {asset} or {why} (the reason the npm route is used instead).
 */
export function pinsFor(pins, { version, lockText, key = platformKey(), env = process.env }) {
  if (env.AUTOPILOT_NO_BUNDLE === '1') return { why: 'AUTOPILOT_NO_BUNDLE=1' };
  if (!pins) return { why: 'this copy has no release pins (plugin/release-sums.json): not a release build' };
  if (pins.version !== version) return { why: `the release pins are for ${pins.version}, this is ${version}` };
  if (!lockText || pins.lockSha !== lockSha(lockText)) return { why: 'the lockfile differs from the one the bundles were built from' };
  const asset = pins.assets?.[key];
  if (!asset || !/^[0-9a-f]{64}$/.test(asset.sha256 ?? '') || !/^[\w.-]+$/.test(asset.file ?? '') || !(asset.size > 0)) return { why: `no prebuilt bundle for ${key}` };
  if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/releases\/download\/v\d+\.\d+\.\d+\/$/.test(pins.base ?? '')) return { why: 'the release pins name no GitHub release' };
  return { asset };
}

/** Download the archive and check it against the pinned hash and size. Throws {hashMismatch: true} on a mismatch. */
export async function fetchVerified(pins, asset, env = process.env) {
  const url = assetUrl(pins, asset, env);
  // the timeout grows with the size (a slow link should finish, not drop to the slower npm route): at least 50 KB/s
  const buf = await fetchBytes(url, { max: asset.size, timeoutMs: Math.max(120_000, Math.round(asset.size / 50)) });
  const got = sha256(buf);
  if (got !== asset.sha256) {
    const e = new Error(`the downloaded bundle ${asset.file} does not match its pinned SHA-256 (got ${got.slice(0, 12)}, pinned ${asset.sha256.slice(0, 12)}): refused, nothing from it was unpacked or run`);
    e.hashMismatch = true;
    throw e;
  }
  return { buf, url };
}

/** Remove leftovers of crashed attempts next to `target` (`<target>.bundle-<pid>`, `<target>.tmp-<pid>`). */
function sweep(target) {
  const dir = path.dirname(target);
  const base = path.basename(target);
  try {
    for (const n of fs.readdirSync(dir)) if (n.startsWith(`${base}.`) && /\.(bundle|tmp)-\d+$/.test(n)) fs.rmSync(path.join(dir, n), { recursive: true, force: true });
  } catch { /* none */ }
}

/**
 * The plugin and npx route: put the bundle's node_modules into depDir (the launcher's shared runtime folder). Called
 * under the launcher's install lock. Temp folder + rename: a half-extracted runtime is never used.
 */
export async function runtimeFromBundle({ root, depDir, version, lockText, env = process.env, say = () => {}, boot = globalThis.__autopilotBoot }) {
  // the boot route hands over its pins (the unpacked app copy has no pins file) and the archive it already verified
  const pins = readPins(root) ?? (boot?.pins && boot.pins.appId === path.basename(path.resolve(root)) ? boot.pins : null);
  const pick = pinsFor(pins, { version, lockText, env });
  if (!pick.asset) return { ok: false, why: pick.why };
  const t0 = Date.now();
  let buf;
  let archive = null;
  if (boot?.buf && sha256(boot.buf) === pick.asset.sha256) { buf = boot.buf; archive = boot.archive ?? null; } // re-checked: same pin, no second download
  else {
    say(`downloading the prebuilt runtime (${(pick.asset.size / 1e6).toFixed(1)} MB, ${pick.asset.file})`);
    buf = (await fetchVerified(pins, pick.asset, env)).buf;
  }
  if (boot) { boot.buf = null; boot.archive = null; } // free them
  archive ??= await readArchive(buf, { maxRaw: pick.asset.rawSize || undefined });
  sweep(depDir); // under the lock: nobody else is extracting here
  const tmp = `${depDir}.bundle-${process.pid}`;
  const n = await extractTo(archive, tmp, (p) => (p.startsWith('node_modules/') ? p : null));
  if (!n) throw new Error('the bundle holds no runtime');
  fs.copyFileSync(path.join(root, 'package.json'), path.join(tmp, 'package.json'));
  fs.writeFileSync(path.join(tmp, '.autopilot-bundle.json'), JSON.stringify({ file: pick.asset.file, sha256: pick.asset.sha256, at: new Date().toISOString() }) + '\n');
  fs.rmSync(depDir, { recursive: true, force: true }); // a partial npm install from an earlier, failed attempt
  try { fs.renameSync(tmp, depDir); } catch { await new Promise((r) => setTimeout(r, 500)); fs.renameSync(tmp, depDir); } // Windows: an indexer may hold it briefly
  return { ok: true, sec: (Date.now() - t0) / 1000, files: n };
}

// ---------- the boot file (release asset autopilot-<tag>-boot.mjs = this file + `await bootMain(<pins>)`) ----------

const homeDir = (env) => path.resolve(env.AUTOPILOT_HOME || path.join(os.homedir(), '.autopilot'));
const complete = (dir) => fs.existsSync(path.join(dir, MARKER)) && fs.existsSync(path.join(dir, 'plugin', 'bin', 'autopilot-mcp.mjs'));

/**
 * Start Autopilot from the release bundle: the Cursor button and the `node -e` install line load this (pinned by its
 * own hash in the line), and it pins the archive hashes. First run: download the archive for this platform, verify,
 * unpack app + node_modules into AUTOPILOT_HOME/app/<appId>/ (temp folder + rename + marker). Later runs: start at
 * once (the launcher's K2 check re-hashes the app files at every start). No arguments = the MCP server on stdio;
 * otherwise the autopilot CLI with those arguments (e.g. `install`). A download that fails falls back to the npx route
 * of the same tag; a hash mismatch stops. Only the ~200 app files are unpacked here; the launcher answers MCP at once and
 * unpacks the runtime (node_modules) from the same verified archive in the background.
 */
export async function bootMain(pins, { argv = process.argv.slice(1).filter((a) => a !== '--'), env = process.env } = {}) {
  const say = (s) => process.stderr.write(`[autopilot] ${s}\n`);
  const home = homeDir(env);
  if (!/^[\w.-]+-[0-9a-f]{10}$/.test(pins.appId ?? '')) throw new Error('bad pins: appId');
  const appsDir = path.join(home, 'app');
  const dir = path.join(appsDir, pins.appId);
  const launcher = path.join(dir, 'plugin', 'bin', 'autopilot-mcp.mjs');
  // P2 N1: the launcher gets the pins (and, on the first run, the verified archive) in-process: it unpacks the runtime
  // into AUTOPILOT_HOME/plugin-data/deps itself, after it has started answering MCP (runtimeFromBundle)
  globalThis.__autopilotBoot = { pins, buf: null };
  let fresh = false;
  if (!complete(dir)) {
    const asset = pins.assets?.[platformKey()];
    if (!asset) return fallback(pins, argv, `no prebuilt bundle for ${platformKey()}`);
    let buf;
    const t0 = Date.now();
    try {
      say(`downloading Autopilot ${pins.tag} (${(asset.size / 1e6).toFixed(1)} MB)`);
      buf = (await fetchVerified(pins, asset, env)).buf;
    } catch (e) {
      if (e.hashMismatch) { say(e.message); process.exit(1); }
      return fallback(pins, argv, e.message);
    }
    const archive = await readArchive(buf, { maxRaw: asset.rawSize || undefined });
    fs.mkdirSync(appsDir, { recursive: true });
    const tmp = `${dir}.tmp-${process.pid}`;
    fs.rmSync(tmp, { recursive: true, force: true });
    await extractTo(archive, tmp, (p) => (p.startsWith('node_modules/') ? null : p)); // the app files only (~200)
    Object.assign(globalThis.__autopilotBoot, { buf, archive });
    fs.writeFileSync(path.join(tmp, MARKER), JSON.stringify({ from: asset.file, sha256: asset.sha256, at: new Date().toISOString() }) + '\n');
    // rename first; only a folder that is still incomplete after a failed rename is a crashed attempt to clear
    for (let tries = 0; ; tries++) {
      try { fs.renameSync(tmp, dir); break; } catch (e) {
        if (complete(dir)) { fs.rmSync(tmp, { recursive: true, force: true }); break; } // another start won
        if (tries >= 2) throw e;
        fs.rmSync(dir, { recursive: true, force: true });
        await new Promise((r) => setTimeout(r, 400)); // Windows: Defender or the indexer may hold the new files briefly
      }
    }
    say(`unpacked into ${dir} in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    fresh = true;
  }
  // K2 pruning must not remove this copy: record it where the prune rule looks (app-copy-lib bootRefs; refreshed at
  // every start, a ref unused for 14 days no longer protects its copy)
  try {
    fs.mkdirSync(path.join(home, 'boot'), { recursive: true });
    const ref = path.join(home, 'boot', `${pins.appId}.json`);
    fs.writeFileSync(`${ref}.${process.pid}`, JSON.stringify({ dir, tag: pins.tag, at: new Date().toISOString() }) + '\n');
    fs.renameSync(`${ref}.${process.pid}`, ref);
  } catch { /* best effort */ }
  // older copies, only after a new one was unpacked (hashing every copy costs ~1 s), later and off the start path
  if (fresh) setTimeout(async () => {
    try {
      const app = await import(pathToFileURL(path.join(dir, 'plugin', 'bin', 'app-copy-lib.mjs')).href);
      const p = app.planApp(dir, appsDir);
      app.pruneApps(p, (d) => app.namedIn([...app.loadConfigList(appsDir), ...app.usualConfigs(env), ...app.scheduleFiles(home), ...app.bootRefs(home)], d));
    } catch { /* next new copy */ }
  }, 30_000).unref();
  process.argv = argv.length ? [process.argv[0], launcher, 'cli', ...argv] : [process.argv[0], launcher];
  await import(pathToFileURL(launcher).href);
}

/** The npm route of the same tag (today's path), with the same stdio, when the bundle cannot be downloaded. */
function fallback(pins, argv, why) {
  process.stderr.write(`[autopilot] prebuilt bundle unavailable (${why}); falling back to npx ${pins.npxSpec} (slower: npm installs it)\n`);
  if (!/^github:[\w.-]+\/[\w.-]+#v\d+\.\d+\.\d+$/.test(pins.npxSpec ?? '')) process.exit(1);
  const win = process.platform === 'win32';
  // Windows needs a shell for npx.cmd: quote what cmd would split or run (spaces, & | < > ^ ( ))
  const q = (a) => (win && /[\s&|<>^()"]/.test(a) ? `\"${a.replace(/"/g, '""')}\"` : a);
  const r = spawnSync(win ? 'npx.cmd' : 'npx', ['-y', '--ignore-scripts', pins.npxSpec, ...(argv.length ? argv : ['mcp'])].map(q), { stdio: 'inherit', shell: win, windowsHide: true });
  process.exit(r.status ?? 1);
}

/**
 * The one-line loader (Cursor button config, terminal line): fetch the boot file (30 s timeout), check it against its
 * pinned hash, keep it in AUTOPILOT_HOME/boot/<sha>.mjs (temp file + rename), import it. No "!", "$", backticks,
 * backslashes or double quotes, so the same text works inside double quotes in bash, zsh, PowerShell and cmd. A boot
 * file that cannot be fetched falls back to npx; one that does not match its hash stops.
 */
export function loaderScript({ bootUrl, bootFile, bootSha, npxSpec }) {
  for (const [k, v] of Object.entries({ bootUrl, bootFile, bootSha, npxSpec })) if (/['"$`!\\\s]/.test(String(v))) throw new Error(`loader: unsafe ${k}`);
  return [
    "const f=require('fs'),p=require('path'),c=require('crypto'),e=process.env,",
    "H=e.AUTOPILOT_HOME||p.join(require('os').homedir(),'.autopilot'),",
    `S='${bootSha}',B=p.join(H,'boot',S+'.mjs'),h=b=>c.createHash('sha256').update(b).digest('hex'),`,
    "U=e.AUTOPILOT_BUNDLE_BASE?(e.AUTOPILOT_BUNDLE_BASE.endsWith('/')?e.AUTOPILOT_BUNDLE_BASE:e.AUTOPILOT_BUNDLE_BASE+'/')",
    `+'${bootFile}':'${bootUrl}';`,
    '(async()=>{let b=null;try{b=f.readFileSync(B)}catch(x){}',
    'if((b?h(b)==S:false)==false){let r;', // (b&&..)==false would be false for b=null
    "try{r=await fetch(U,{signal:AbortSignal.timeout(30000)});if(r.ok==false)throw Error('HTTP '+r.status);b=Buffer.from(await r.arrayBuffer())}",
    "catch(x){console.error('[autopilot] could not fetch the boot file ('+x.message+'), falling back to npx');",
    `process.exit(require('child_process').spawnSync(process.platform=='win32'?'npx.cmd':'npx',['-y','--ignore-scripts','${npxSpec}'].concat(process.argv.length>1?process.argv.slice(1):['mcp']).map(a=>process.platform=='win32'&&/[ &|<>^()]/.test(a)?String.fromCharCode(34)+a+String.fromCharCode(34):a),{stdio:'inherit',shell:process.platform=='win32'}).status??1)}`,
    "if((h(b)==S)==false){console.error('[autopilot] the boot file does not match its pinned SHA-256: refused');process.exit(1)}",
    "f.mkdirSync(p.dirname(B),{recursive:true});f.writeFileSync(B+'.'+process.pid,b);f.renameSync(B+'.'+process.pid,B)}",
    "await import(require('url').pathToFileURL(B).href)})().catch(x=>{console.error('[autopilot] '+(x&&x.stack||x));process.exit(1)})",
  ].join('');
}
