// P2 I3: where suite fixtures (made-up test values) live, and the local-test-host rule.
// AUTOPILOT_HOME/suites/fixtures/<origin key>.json, signed like a flow (an edit by anything but this code is ignored).
// One file per origin (localhost:8088 and localhost:5173 are different apps). Names are append-only: a name, once
// written, always means the same value, so a verified flow never silently types something else.
// Kept apart from fixtures.ts (the safety rules) so placeholders.ts can resolve values without an import cycle.
import fs from 'node:fs';
import path from 'node:path';
import { paths } from '../config.js';
import { readSigned, safeSegment, writeSigned } from './store.js';

/** localhost, 127.0.0.1 (any 127.x), [::1], *.localhost, *.test: the only hosts that get fixtures. */
export function isLocalTestHost(host: string | undefined): boolean {
  if (!host) return false;
  const h = host.toLowerCase().replace(/\.$/, '');
  return /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|::1)$/.test(h) || /\.localhost$/.test(h) || /\.test$/.test(h);
}

/** The origin a URL belongs to, only when it is a local test host (http/https). */
export function localOrigin(url: string | undefined): string | undefined {
  try {
    const u = new URL(url ?? '');
    return /^https?:$/.test(u.protocol) && isLocalTestHost(u.hostname) ? u.origin : undefined;
  } catch { return undefined; }
}

export const FIXTURES_DIR = () => path.join(paths.home, 'suites', 'fixtures');
const PENDING_DIR = () => path.join(FIXTURES_DIR(), '_pending');
/** "http://bugbash.localhost:8090" -> "bugbash.localhost-8090" (scheme kept when it is https). */
export const originKey = (origin: string) => {
  const u = new URL(origin);
  return safeSegment(`${u.protocol === 'https:' ? 'https-' : ''}${u.hostname}-${u.port || (u.protocol === 'https:' ? '443' : '80')}`);
};
const fileOf = (origin: string) => path.join(FIXTURES_DIR(), `${originKey(origin)}.json`);
const pendingFile = (taskId: string) => path.join(PENDING_DIR(), `${safeSegment(taskId)}.json`);

export type FixtureFile = { origin: string; values: Record<string, string>; at: string };
export type PendingFixtures = { taskId: string; origin: string; values: Record<string, string>; at: string };

/** The committed fixture values of an origin ({} when none, or when the file is not validly signed). */
export function readFixtures(origin: string): Record<string, string> {
  try {
    const f = readSigned<FixtureFile>(fileOf(origin));
    return f && f.origin === origin && f.values && typeof f.values === 'object' ? { ...f.values } : {};
  } catch { return {}; }
}

/** Values of runs that did not pass yet (all tasks on that origin): names they claimed are taken. */
export function pendingFixtures(origin: string): Record<string, string> {
  const out: Record<string, string> = {};
  let names: string[] = [];
  try { names = fs.readdirSync(PENDING_DIR()); } catch { return out; }
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    const f = readSigned<PendingFixtures>(path.join(PENDING_DIR(), n));
    if (f && f.origin === origin) for (const [k, v] of Object.entries(f.values ?? {})) if (!(k in out)) out[k] = v;
  }
  return out;
}

/**
 * Add names to the origin's file. Append-only: a name that exists with another value is NOT changed (returns its name
 * in `conflicts`, and the caller must not use a flow that relies on it).
 */
export function commitFixtures(origin: string, values: Record<string, string>): { added: string[]; conflicts: string[] } {
  const unlock = lock(fileOf(origin)); // the daemon and the CLI both commit: no lost update
  try { return commitLocked(origin, values); } finally { unlock(); }
}

/** A tiny cross-process lock (exclusive create; a lock older than 10 s is stale). Waits up to ~3 s, then goes ahead. */
function lock(file: string): () => void {
  const l = `${file}.lock`;
  fs.mkdirSync(path.dirname(l), { recursive: true });
  for (let i = 0; i < 60; i++) {
    try { fs.writeFileSync(l, String(process.pid), { flag: 'wx' }); return () => { try { fs.rmSync(l, { force: true }); } catch { /* gone */ } }; } catch {
      try { if (Date.now() - fs.statSync(l).mtimeMs > 10_000) fs.rmSync(l, { force: true }); } catch { /* gone */ }
      const until = Date.now() + 50; while (Date.now() < until) { /* short spin: sync callers */ }
    }
  }
  return () => {};
}

function commitLocked(origin: string, values: Record<string, string>): { added: string[]; conflicts: string[] } {
  const have = readFixtures(origin);
  const added: string[] = [];
  const conflicts: string[] = [];
  for (const [k, v] of Object.entries(values)) {
    if (!(k in have)) { have[k] = v; added.push(k); } else if (have[k] !== v) conflicts.push(k);
  }
  if (added.length) {
    fs.mkdirSync(FIXTURES_DIR(), { recursive: true });
    writeSigned(fileOf(origin), { origin, values: have, at: new Date().toISOString() } satisfies FixtureFile);
  }
  return { added, conflicts };
}

export const PENDING_MAX_AGE_MS = 2 * 24 * 3600_000;
/** A run's values wait here until the run passes (onFlowPassed commits them); swept after two days like drafts. */
export function savePending(p: PendingFixtures) {
  if (!Object.keys(p.values).length) return;
  fs.mkdirSync(PENDING_DIR(), { recursive: true });
  writeSigned(pendingFile(p.taskId), p);
  try {
    for (const n of fs.readdirSync(PENDING_DIR())) {
      const f = path.join(PENDING_DIR(), n);
      if (Date.now() - fs.statSync(f).mtimeMs > PENDING_MAX_AGE_MS) fs.rmSync(f, { force: true });
    }
  } catch { /* best effort */ }
}
export function readPending(taskId: string): PendingFixtures | null {
  if (!fs.existsSync(pendingFile(taskId))) return null;
  return readSigned<PendingFixtures>(pendingFile(taskId));
}
export function dropPending(taskId: string) { try { fs.rmSync(pendingFile(taskId), { force: true }); } catch { /* gone */ } }
