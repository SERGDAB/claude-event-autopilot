#!/usr/bin/env node
// Runs the TypeScript CLI through tsx so no build step is needed.
//
// P2 L1: `npx -y github:<owner>/<repo> mcp` (the Cursor button) runs from npm's npx cache, which npx re-installs on
// every start of a git spec; on Windows that fails (EBUSY) while Autopilot still has files open there (tsx's esbuild,
// the daemon). So from a packed copy, `mcp` first makes the stable copy in AUTOPILOT_HOME/app (plain JS, before tsx
// loads anything from the npx folder) and runs the plugin launcher from there: it answers MCP at once and installs or
// links the shared runtime. AUTOPILOT_NO_APP_COPY=1 runs the server in place.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let routed = false;
if (process.argv[2] === 'mcp' && process.argv.length === 3 && process.env.AUTOPILOT_NO_APP_COPY !== '1') {
  const app = await import('../plugin/bin/app-copy-lib.mjs');
  if (app.isPackedCopy(root)) {
    const home = path.resolve(process.env.AUTOPILOT_HOME || path.join(os.homedir(), '.autopilot'));
    const appsDir = path.join(home, 'app');
    const p = app.planApp(root, appsDir);
    // P2 K2: also replaces a copy whose files no longer match its hash (planApp says 'repair'). When that fails (a busy
    // copy), the copy's launcher still starts and answers the client with its refusal instead of a crash.
    try { app.makeApp(p); } catch (e) {
      process.stderr.write(`[autopilot] ${e.message}\n`);
      if (!fs.existsSync(p.launcher)) process.exit(1);
    }
    // P2 K2 (WAVE-IJL B2): prune here too (one new copy per release otherwise, forever): same rule as install, keep the
    // newest other copy and any copy an agent config names; a busy copy (a running server on Windows) stays for next time
    try { app.pruneApps(p, (d) => app.namedIn([...app.loadConfigList(appsDir), ...app.usualConfigs(), ...app.scheduleFiles(home), ...app.bootRefs(home)], d)); } catch /* P2 N1: bootRefs */ { /* next start */ }
    process.argv.splice(2, 1); // the launcher with no argument is the MCP server
    routed = true;
    await import(pathToFileURL(p.launcher).href);
  }
}
// P2 N1: the runtime packages are devDependencies, so `npx -y github:<repo>#<tag> <command>` installs none of them
// (seconds instead of minutes). Such a packed copy has no tsx: make the stable app copy (plain JS, as for `mcp`) and run
// the command through its launcher's `cli` mode, which gets the runtime (prebuilt bundle, or npm ci) and then runs it.
if (!routed && process.env.AUTOPILOT_NO_APP_COPY !== '1') {
  const app = await import('../plugin/bin/app-copy-lib.mjs');
  let hasTsx = true;
  try { fs.accessSync(fileURLToPath(import.meta.resolve('tsx/esm/api'))); } catch { hasTsx = false; }
  if (!hasTsx && app.isPackedCopy(root)) {
    const home = path.resolve(process.env.AUTOPILOT_HOME || path.join(os.homedir(), '.autopilot'));
    const p = app.planApp(root, path.join(home, 'app'));
    try { app.makeApp(p); } catch (e) { process.stderr.write(`[autopilot] ${e.message}\n`); if (!fs.existsSync(p.launcher)) process.exit(1); }
    process.argv = [process.argv[0], p.launcher, 'cli', ...process.argv.slice(2)];
    routed = true;
    await import(pathToFileURL(p.launcher).href);
  }
}
if (!routed) {
  const { register } = await import('tsx/esm/api').catch(() => { // P2 N1: a clear line instead of ERR_MODULE_NOT_FOUND
    process.stderr.write('[autopilot] tsx is not installed here: in a clone run npm ci; from npx unset AUTOPILOT_NO_APP_COPY\n');
    process.exit(1);
  });
  register();
  await import('../cli/autopilot.ts');
}
