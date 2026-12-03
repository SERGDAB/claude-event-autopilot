#!/usr/bin/env node
// Gets the cockpit (web/dist) into installed copies of Autopilot. Without it `autopilot board` has no page to show.
//
// The problem: web/dist is not in git, and npm never packs it (web/.gitignore excludes dist/, and npm honours nested
// ignore files even for paths listed in package.json "files"). So:
//   prepare     (npm install in a clone, npm pack, and `npx github:...`, which packs a fresh clone): scripts/prepare.mjs
//               runs node scripts/build-web.mjs       restores web/dist from the committed web-dist/, builds only if
//                                                     neither exists, then copies web/dist to web-dist/ (packed)
//   build:web   node scripts/build-web.mjs --force    always rebuild from web/ sources (then commit web-dist/)
//   postinstall (in the installed package):
//               node scripts/build-web.mjs --restore  copies web-dist/ back to web/dist/ if web/dist is missing
//
//   --force                     always rebuild
//   AUTOPILOT_SKIP_WEB_BUILD=1  skip building (CI, or when you build the cockpit yourself)
//
// Never fails an install: on error it prints what to run by hand and exits 0 (the CLI works without the cockpit;
// `autopilot doctor` reports it as missing).
import { cpSync, existsSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const web = join(root, 'web');
const dist = join(web, 'dist');
const packed = join(root, 'web-dist');
const has = (dir) => existsSync(join(dir, 'index.html'));

function done(msg) { if (msg) console.error(`[autopilot] ${msg}`); process.exit(0); }

try {
  // An installed package has web-dist/ but no web/ sources: put the packed cockpit where the server serves it from.
  // P2 L1: a clone does the same (web-dist/ is committed), so `npm install` and `npx github:...` (which runs `prepare`
  // in a fresh clone on every run) no longer spend ~50 s on a nested npm ci + vite build. `npm run build:web` (--force)
  // rebuilds web/dist from source and refreshes web-dist/.
  if (!has(dist) && has(packed) && !process.argv.includes('--force')) cpSync(packed, dist, { recursive: true });
  if (process.argv.includes('--restore')) done();

  const force = process.argv.includes('--force');
  if (process.env.AUTOPILOT_SKIP_WEB_BUILD === '1') done('skipping cockpit build (AUTOPILOT_SKIP_WEB_BUILD=1)');
  if (force || !has(dist)) build();
  if (has(dist)) {
    rmSync(packed, { recursive: true, force: true });
    cpSync(dist, packed, { recursive: true });
  }
} catch (e) {
  done(`cockpit step failed (${e?.message ?? e}). The CLI still works; to get the cockpit run: cd web && npm install && npm run build`);
}

function build() {
  if (!existsSync(join(web, 'package.json'))) done('no web/ folder here; skipping cockpit build');
  // npm passes its config to lifecycle scripts as npm_config_* variables. Under `npm install -g` those include
  // global=true and omit=dev, which would make the nested install below global or skip vite. Drop them.
  const env = { ...process.env };
  for (const k of Object.keys(env))
    if (/^npm_config_(global|location|prefix|omit|only|production|include|dry_run)$/i.test(k)) delete env[k];
  delete env.NODE_ENV;

  // Run npm as node + npm-cli.js when npm said where it is (no .cmd shim and no shell needed on Windows).
  const npm = (args) => {
    const cli = process.env.npm_execpath;
    const r = cli && /\.c?js$/.test(cli)
      ? spawnSync(process.execPath, [cli, ...args], { cwd: web, env, stdio: 'inherit' })
      : spawnSync('npm', args, { cwd: web, env, stdio: 'inherit', shell: process.platform === 'win32' });
    return r.status === 0;
  };

  const viteBin = join(web, 'node_modules', 'vite', 'bin', 'vite.js');
  console.error('[autopilot] building the cockpit (web/dist); about a minute the first time...');
  if (!existsSync(viteBin)) {
    const lock = existsSync(join(web, 'package-lock.json'));
    if (!npm([lock ? 'ci' : 'install', '--include=dev', '--no-audit', '--no-fund', '--loglevel=error']))
      done('could not install the cockpit\'s packages. The CLI still works; to get the cockpit run: cd web && npm install && npm run build');
  }
  // vite build only: web's `npm run build` also typechecks, which an install does not need.
  const r = spawnSync(process.execPath, [viteBin, 'build', '--logLevel', 'warn'], { cwd: web, env, stdio: 'inherit' });
  if (r.status !== 0) done('cockpit build failed. The CLI still works; to get the cockpit run: cd web && npm install && npm run build');
  console.error('[autopilot] cockpit built: web/dist');
}
