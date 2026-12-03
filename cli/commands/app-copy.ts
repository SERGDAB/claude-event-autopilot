// P2 L1: the zero-clone install. `npx -y github:<owner>/<repo> install` runs Autopilot from npm's npx cache, which npm
// may delete or replace at any time. So before wiring any agent, `install` copies the package (no node_modules) to
// AUTOPILOT_HOME/app/<version>-<hash>/ and points every agent at the launcher there (plugin/bin/autopilot-mcp.mjs:
// answers MCP instantly, installs its runtime into AUTOPILOT_HOME/plugin-data from plugin/runtime-lock.json, links
// node_modules). Then it runs the launcher's `prepare` once so the first agent start is instant.
// The copy logic is plain JS in plugin/bin/app-copy-lib.mjs (bin/autopilot.mjs uses it before tsx loads); this file
// gives it types and adds prepareRuntime.
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT } from '../../server/config.js';

export type AppPlan = { from: string; dir: string; id: string; action: 'create' | 'unchanged' | 'repair'; prune: string[]; launcher: string; skill: string };
type Lib = {
  LAUNCHER_REL: string;
  isPackedCopy(root: string): boolean;
  appId(root: string): string;
  planApp(root: string, appsDir: string): AppPlan;
  makeApp(p: AppPlan): void;
  removeTree(dir: string): void;
  pruneApps(p: AppPlan, inUse?: (dir: string) => boolean): { removed: string[]; kept: string[] };
  namedIn(configFiles: string[], dir: string): boolean;
  verifyApp(dir: string): { ok: boolean; checked: boolean; why?: string }; // P2 K2
  saveConfigList(appsDir: string, configFiles: string[]): void;
  loadConfigList(appsDir: string): string[];
  releaseSpec(root: string): string | null;
  scheduleFiles(apHome: string, home?: string): string[];
  usualConfigs(env?: NodeJS.ProcessEnv, home?: string, platform?: NodeJS.Platform): string[];
  bootRefs(apHome: string): string[]; // P2 N1
};
const lib = (await import(pathToFileURL(path.join(REPO_ROOT, 'plugin', 'bin', 'app-copy-lib.mjs')).href)) as Lib;

export const { LAUNCHER_REL, isPackedCopy, appId, planApp, makeApp, removeTree, pruneApps, namedIn, verifyApp, saveConfigList, loadConfigList, releaseSpec, scheduleFiles, usualConfigs, bootRefs } = lib;

/** Install the runtime now (the launcher's `prepare`, without the delegate-mode operator binary). */
export function prepareRuntime(launcher: string): { ok: boolean; sec: number } {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [launcher, 'prepare', '--runtime-only'], { stdio: ['ignore', 2, 2], windowsHide: true, timeout: 15 * 60_000 });
  return { ok: r.status === 0, sec: Math.round((Date.now() - t0) / 1000) };
}
