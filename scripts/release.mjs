#!/usr/bin/env node
// P2 K2 (WAVE-IJL B2): prepare a release tag. Never pushes, never touches a remote: publishing is the maintainers' call.
//   node scripts/release.mjs                    check the release commit (exit 1 with one line per problem)
//   node scripts/release.mjs --set-version X.Y.Z  write the version (package.json, package-lock.json, both plugin
//                                               manifests), regenerate every install line and the skill copy, refresh
//                                               plugin/runtime-lock.json; then commit it yourself
//   node scripts/release.mjs --bundles [--platforms a,b]  P2 N1: build the prebuilt runtime bundles from HEAD into
//                                               dist/release (scripts/build-bundles.mjs), write plugin/release-sums.json,
//                                               regenerate the install lines; then commit those yourself
//   node scripts/release.mjs --tag              run the checks, then make the annotated tag v<version> on HEAD locally
//   add --json for one JSON line; --root <dir> runs on another checkout (tests)
// Checks: one version everywhere; every install line pinned to v<version> (install-links --check); the plugin skill
// copy in sync; plugin/runtime-lock.json equal to package-lock.json; the manifests valid; launch-check --local on the
// working tree's files; the bundle pins describe HEAD (P2 N1); the tag not taken; a clean tree (for --tag). After --tag it prints the push lines, unrun.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const root = path.resolve(opt('--root') ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const rel = (f) => path.join(root, ...f.split('/'));
const readJson = (f) => JSON.parse(fs.readFileSync(rel(f), 'utf8'));
const node = (script, args = []) => spawnSync(process.execPath, [rel(script), ...args], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 120_000 });
const git = (args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
const MANIFESTS = ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json'];

/** Write `version` into a JSON file, keeping its indentation, line endings and key order. */
function setJsonVersion(f, version, also = () => {}) {
  const raw = fs.readFileSync(rel(f), 'utf8');
  const j = JSON.parse(raw);
  if (j.version === undefined) return false; // a manifest without a version (the Claude plugin) stays without one
  j.version = version;
  also(j);
  const indent = /^([ \t]+)"/m.exec(raw)?.[1] ?? 2;
  let out = JSON.stringify(j, null, indent) + '\n';
  if (raw.includes('\r\n')) out = out.replace(/\n/g, '\r\n');
  fs.writeFileSync(rel(f), out);
  return true;
}

/**
 * P2 N1: plugin/release-sums.json against HEAD. No pins: a warning (installs fall back to npm). Pins for another
 * version, from a working tree, for another lockfile, or whose appId is not HEAD's (minus the release metadata): a
 * problem. Stages HEAD's app files the way scripts/build-bundles.mjs does (git archive + npm pack --dry-run).
 */
export async function bundleCheck(version, { stage = true, forTag = false, pinsFile = rel('plugin/release-sums.json') } = {}) {
  const problems = [];
  const warnings = [];
  let pins = null;
  try { pins = JSON.parse(fs.readFileSync(pinsFile, 'utf8')); } catch { /* none */ }
  if (!pins) { warnings.push('no prebuilt bundles (plugin/release-sums.json): installs of this release fall back to npm (node scripts/release.mjs --bundles builds them)'); return { problems, warnings }; }
  const fix = 'rebuild: node scripts/release.mjs --bundles, commit plugin/release-sums.json and the install lines';
  if (pins.version !== version) problems.push(`plugin/release-sums.json is for ${pins.version}, package.json is ${version}: ${fix}`);
  if (pins.from !== 'HEAD') problems.push(`plugin/release-sums.json was built from a working tree, not a commit: ${fix}`);
  const lib = await import(pathToFileURL(rel('plugin/bin/bundle-lib.mjs')).href);
  if (pins.lockSha !== lib.lockSha(fs.readFileSync(rel('package-lock.json'), 'utf8'))) problems.push(`plugin/release-sums.json names another lockfile: ${fix}`);
  for (const k of lib.PLATFORMS) if (!pins.assets?.[k]) warnings.push(`no prebuilt bundle for ${k}: installs there fall back to npm`);
  if (stage && root === path.resolve(path.join(path.dirname(fileURLToPath(import.meta.url)), '..'))) {
    const os = await import('node:os');
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-release-stage-'));
    try {
      const { stageApp } = await import(pathToFileURL(rel('scripts/build-bundles.mjs')).href);
      const { appId } = await import(pathToFileURL(rel('plugin/bin/app-copy-lib.mjs')).href);
      const id = appId(stageApp(work, 'git').app);
      // a problem for the tag; before it (later commits on the way to the next release) only a warning
      if (id !== pins.appId) (forTag ? problems : warnings).push(`the bundles were built from other code (pinned app ${pins.appId}, HEAD is ${id}): ${fix}`);
    } catch (e) { problems.push(`could not stage HEAD to check the bundles: ${e.message}`); }
    finally { fs.rmSync(work, { recursive: true, force: true }); }
  }
  return { problems, warnings };
}

export async function checks({ forTag = false } = {}) {
  const p = [];
  const pkg = readJson('package.json');
  const version = pkg.version;
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) p.push(`package.json "version" is not X.Y.Z: ${version}`);
  const tag = `v${version}`;
  for (const f of MANIFESTS) {
    const v = readJson(f).version;
    if (v !== undefined && v !== version) p.push(`${f} has version ${v}, package.json has ${version}: node scripts/release.mjs --set-version ${version}`);
  }
  const lock = readJson('package-lock.json');
  if (lock.version !== version || lock.packages?.['']?.version !== version) p.push(`package-lock.json has version ${lock.version}: node scripts/release.mjs --set-version ${version}`);
  const runtimeLock = (() => { try { return fs.readFileSync(rel('plugin/runtime-lock.json'), 'utf8'); } catch { return null; } })();
  if (runtimeLock !== fs.readFileSync(rel('package-lock.json'), 'utf8')) p.push('plugin/runtime-lock.json differs from package-lock.json: node scripts/prepare.mjs (or --set-version) and commit it');
  for (const [script, args] of [['scripts/install-links.mjs', ['--check']], ['scripts/sync-plugin-skill.mjs', ['--check']], ['scripts/check-manifests.mjs', []]]) {
    const r = node(script, args);
    if (r.status !== 0) p.push(`${script} ${args.join(' ')}: ${(r.stderr || r.stdout).trim().split(/\r?\n/).slice(0, 4).join(' | ')}`);
  }
  // the same checks launch-check runs against GitHub, on the files as they are now (a stand-in for the tag)
  const lc = await import(pathToFileURL(rel('scripts/launch-check.mjs')).href);
  const { slugFrom } = await import(pathToFileURL(rel('scripts/install-links.mjs')).href);
  const res = await lc.checkRelease({ slug: slugFrom(pkg), tag, tagExists: true, get: async (f) => { try { return fs.readFileSync(rel(f), 'utf8'); } catch { return null; } } });
  for (const c of res.checks.filter((c) => !c.ok)) p.push(`launch check [${c.line}] ${c.what}${c.note ? `: ${c.note}` : ''}`);
  if (git(['rev-parse', '-q', '--verify', `refs/tags/${tag}`]).status === 0) p.push(`tag ${tag} already exists here: bump with --set-version`);
  const dirty = git(['status', '--porcelain']).stdout.trim();
  const warnings = [];
  // P2 N1: the prebuilt bundles' pins must describe THIS commit (else the Cursor button would ship other code under
  // this tag): built from a commit, for this version and lockfile, and the commit's app files hash to the pinned appId
  const b = await bundleCheck(version, { forTag });
  p.push(...b.problems);
  warnings.push(...b.warnings);
  if (dirty) (forTag ? p : warnings).push(`the working tree has uncommitted changes (${dirty.split(/\r?\n/).length} files): commit first`);
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim();
  if (branch !== 'main') warnings.push(`HEAD is on ${branch}, not main: the tag should name a commit that is on main`);
  return { ok: p.length === 0, tag, version, problems: p, warnings };
}

// P2 Q2: compare real paths: on macOS /var is a symlink to /private/var, so a plain compare missed when run from a temp
// folder and the script silently did nothing (exit 0, no output; found by CI on macOS)
const realOrSame = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const isMain = process.argv[1] && realOrSame(process.argv[1]) === realOrSame(fileURLToPath(import.meta.url));
if (isMain) {
  const out = (j, text) => { if (argv.includes('--json')) console.log(JSON.stringify(j)); else console.log(text); };
  const setTo = opt('--set-version');
  if (setTo) {
    if (!/^\d+\.\d+\.\d+$/.test(setTo)) { console.error('--set-version wants X.Y.Z'); process.exit(2); }
    setJsonVersion('package.json', setTo);
    setJsonVersion('package-lock.json', setTo, (j) => { if (j.packages?.['']) j.packages[''].version = setTo; });
    for (const f of MANIFESTS) setJsonVersion(f, setTo);
    fs.copyFileSync(rel('package-lock.json'), rel('plugin/runtime-lock.json'));
    // P2 N1: bundle pins of another version are stale (the install lines then fall back to npx until --bundles)
    try { if (JSON.parse(fs.readFileSync(rel('plugin/release-sums.json'), 'utf8')).version !== setTo) fs.rmSync(rel('plugin/release-sums.json')); } catch { /* none */ }
    for (const s of ['scripts/install-links.mjs', 'scripts/sync-plugin-skill.mjs']) {
      const r = node(s);
      if (r.status !== 0) { console.error(`${s} failed: ${r.stderr || r.stdout}`); process.exit(1); }
    }
    out({ ok: true, version: setTo, tag: `v${setTo}` }, `version ${setTo}: install lines now pin v${setTo}. Review the diff, commit it, then: node scripts/release.mjs --tag`);
    process.exit(0);
  }
  if (argv.includes('--bundles')) { // P2 N1: build the prebuilt runtime bundles from HEAD (local only, nothing uploaded)
    const pass = ['--platforms', '--quality', '--out'].flatMap((o) => (opt(o) ? [o, opt(o)] : []));
    const b = spawnSync(process.execPath, [rel('scripts/build-bundles.mjs'), ...pass], { cwd: root, stdio: 'inherit', windowsHide: true });
    if (b.status !== 0) process.exit(b.status ?? 1);
    const l = node('scripts/install-links.mjs');
    if (l.status !== 0) { console.error(`install-links failed: ${l.stderr || l.stdout}`); process.exit(1); }
    console.log('Install lines regenerated with the boot loader. Commit plugin/release-sums.json, README.md and docs/INSTALL.md, then: node scripts/release.mjs --tag');
    process.exit(0);
  }
  const forTag = argv.includes('--tag');
  const c = await checks({ forTag });
  if (!c.ok) {
    out({ ...c }, [`release ${c.tag}: NOT ready`, ...c.problems.map((x) => `  - ${x}`), ...c.warnings.map((w) => `  (warning) ${w}`)].join('\n'));
    process.exit(1);
  }
  if (!forTag) {
    out({ ...c }, [`release ${c.tag}: ready to tag (node scripts/release.mjs --tag)`, ...c.warnings.map((w) => `  (warning) ${w}`)].join('\n'));
    process.exit(0);
  }
  const r = git(['tag', '-a', c.tag, '-m', `Autopilot ${c.tag}`]);
  if (r.status !== 0) { console.error(`git tag failed: ${r.stderr}`); process.exit(1); }
  const head = git(['rev-parse', '--short', 'HEAD']).stdout.trim();
  out({ ...c, tagged: c.tag, commit: head }, [
    `made the local tag ${c.tag} on ${head}. Nothing was pushed.`,
    ...c.warnings.map((w) => `  (warning) ${w}`),
    'When the maintainers decide to publish:', // P2 P1: no internal doc name in public output
    `  git push origin main && git push origin ${c.tag}`,
    `  then, with the repository public: node scripts/launch-check.mjs --tag ${c.tag}`,
    // P2 N1: the release assets (built by --bundles), uploaded by the maintainers, never here
    ...(fs.existsSync(rel('plugin/release-sums.json')) ? (() => { const s = JSON.parse(fs.readFileSync(rel('plugin/release-sums.json'), 'utf8')); const files = [...Object.values(s.assets ?? {}).map((a) => a.file), s.boot?.file].filter(Boolean).map((f) => `dist/release/${f}`); return [`  and the prebuilt bundles (the pins name them; check: sha256sum -c dist/release/SHA256SUMS):`, `  gh release create ${c.tag} --verify-tag --title "Autopilot ${c.tag}" ${files.join(' ')} dist/release/SHA256SUMS`]; })() : []),
    `To undo the local tag: git tag -d ${c.tag}`,
  ].join('\n'));
}
