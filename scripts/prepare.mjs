#!/usr/bin/env node
// P2 L1, P2 N1: `npm run sync-lock` (no longer the npm `prepare` hook: npm's git fetcher installed every dev package in
// its clone to run it, which made `npx -y github:...` take minutes). Two jobs, both quick:
//   1. plugin/runtime-lock.json = a copy of package-lock.json. npm never packs package-lock.json, and the plugin
//      launcher (plugin/bin/autopilot-mcp.mjs) needs the lockfile to install the exact runtime from a packed copy
//      (`autopilot install` run through npx copies the package to ~/.autopilot/app). Gitignored: generated here.
//   2. the cockpit: scripts/build-web.mjs (restores the committed web-dist/, builds only when there is none).
// Never fails an install.
import { copyFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
try {
  const lock = join(root, 'package-lock.json');
  if (existsSync(lock)) copyFileSync(lock, join(root, 'plugin', 'runtime-lock.json'));
} catch (e) {
  console.error(`[autopilot] could not copy the lockfile for packed installs (${e?.message ?? e})`);
}
const r = spawnSync(process.execPath, [join(root, 'scripts', 'build-web.mjs'), ...process.argv.slice(2)], { cwd: root, stdio: 'inherit' });
process.exit(r.status ?? 0);
