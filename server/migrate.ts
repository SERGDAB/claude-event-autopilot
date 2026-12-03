// P2 C1: home upgrades. AUTOPILOT_HOME/version.json holds { homeVersion, minReader, updatedAt, by }.
// The daemon runs pending migrations at start (server/boot.ts, under the daemon's single-instance lock, before any
// other module touches state). Rules:
//  - a home without version.json that holds no user state is fresh: stamped CURRENT, nothing runs;
//  - one with state but no stamp is v1;
//  - steps run in order; the stamp moves after each successful step, so a failed step re-runs next start;
//  - a home stamped newer than this code still runs if its minReader <= CURRENT (additive changes), otherwise this
//    (older) Autopilot refuses to start with a clear message instead of corrupting newer files.
import fs from 'node:fs';
import path from 'node:path';

export const CURRENT_HOME_VERSION = 3;
/** Oldest code version that can still read a home written by this version (bump only for breaking layouts). */
export const MIN_READER = 3; // P2 K1: an older Autopilot reads the encrypted vault as empty and would overwrite it

export type Migration = { from: number; to: number; what: string; run(home: string): void };

export const MIGRATIONS: Migration[] = [
  {
    from: 1, to: 2, what: 'stamp the home (no file changes)',
    // Example of the pattern: read old files, write new ones with writeAtomic(), never delete user data in a migration.
    run() { /* no-op */ },
  },
  {
    // P2 K1: the vault is encrypted and the wallet bound to the PIN on first use (vault.ts, wallet.ts); this stamp keeps
    // an older Autopilot (which would read the vault as empty and write over it) from starting on this home
    from: 2, to: 3, what: 'encrypted vault and PIN-bound wallet (older versions must not write here)',
    run() { /* no-op: the files move on first use */ },
  },
];

export type VersionFile = { homeVersion: number; minReader: number; updatedAt: string; by: string };
export const versionFile = (home: string) => path.join(home, 'version.json');

/** Files that mean "this home has user state". */
const STATE = ['tasks.jsonl', 'config.json', '.env.vault', 'wallet.enc', 'approval-pin.json', 'settings.json', 'spend.jsonl', 'flows', 'receipts', path.join('runs', 'outcomes.jsonl')];

export function readVersion(home: string): VersionFile | null {
  try {
    const j = JSON.parse(fs.readFileSync(versionFile(home), 'utf8'));
    return typeof j?.homeVersion === 'number' ? { minReader: 1, ...j } : null;
  } catch { return null; }
}

export function writeAtomic(file: string, text: string, mode = 0o600) {
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w', mode);
  try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

function stamp(home: string, v: number, by: string, prev?: VersionFile | null) {
  writeAtomic(versionFile(home), JSON.stringify({ homeVersion: v, minReader: Math.max(MIN_READER, prev?.minReader ?? 1), updatedAt: new Date().toISOString(), by }, null, 2) + '\n', 0o644);
}

export type MigrateResult =
  | { ok: true; from: number; to: number; ran: string[]; fresh?: boolean; newerHome?: boolean }
  | { ok: false; from: number; to: number; ran: string[]; error: string; fix: string };

export function migrateHome(home: string, o: { by?: string; migrations?: Migration[]; current?: number } = {}): MigrateResult {
  const by = o.by ?? 'autopilot';
  const list = o.migrations ?? MIGRATIONS;
  const current = o.current ?? CURRENT_HOME_VERSION;
  const v = readVersion(home);
  if (!v) {
    const hasState = STATE.some((f) => fs.existsSync(path.join(home, f)));
    if (!hasState) {
      try { stamp(home, current, by); } catch (e) { return { ok: false, from: 0, to: current, ran: [], error: `could not write ${versionFile(home)}: ${(e as Error).message}`, fix: `Check that ${home} is writable and the disk is not full.` }; }
      return { ok: true, from: current, to: current, ran: [], fresh: true };
    }
  }
  let at = v?.homeVersion ?? 1;
  const from = at;
  if (at > current) {
    if ((v?.minReader ?? 1) <= current) return { ok: true, from, to: at, ran: [], newerHome: true };
    return { ok: false, from, to: current, ran: [], error: `This Autopilot home (${home}) was upgraded by a newer Autopilot (home version ${at}); this copy understands up to ${current}.`, fix: 'Update the Autopilot plugin (or close older Claude Code sessions that still run the old version), then try again.' };
  }
  const ran: string[] = [];
  while (at < current) {
    const step = list.find((m) => m.from === at);
    if (!step) return { ok: false, from, to: current, ran, error: `no migration from home version ${at}`, fix: 'Reinstall Autopilot; if it persists, report this.' };
    try { step.run(home); stamp(home, step.to, by, v); } catch (e) {
      return { ok: false, from, to: current, ran, error: `migration ${step.from}->${step.to} (${step.what}) failed: ${(e as Error).message}`, fix: `Nothing was deleted. Free disk space / check permissions on ${home}, then start Autopilot again.` };
    }
    ran.push(`${step.from}->${step.to}: ${step.what}`);
    at = step.to;
  }
  if (v && at === v.homeVersion && ran.length === 0) return { ok: true, from, to: at, ran };
  if (!v && ran.length === 0) { try { stamp(home, at, by); } catch { /* next start */ } }
  return { ok: true, from, to: at, ran };
}
