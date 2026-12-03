// P2 C1: data retention. Deletes old run data inside AUTOPILOT_HOME, and nothing else:
//   runs/<ts>-<task>.jsonl, runs/*.report.md          older than runsDays
//   runs/<task>/ (evidence, frames)                    older than evidenceDays (age = newest file inside)
//   runs/evals/*                                       older than runsDays
//   .playwright-mcp/*                                  older than playwrightFilesDays
//   logs/daemon.out.*, the pre-C1 home server.log      older than logsDays
//   then the oldest deletable run entries until those entries fit in maxRunsMB.
// Never: runs/outcomes.jsonl, runs/golden/, vault, wallet, flows, sites, receipts, uploads, config/settings, tasks.jsonl,
// anything outside the home, symlinks/junctions (never followed), or entries of tasks that are not finished.
// Files modified in the last hour are always kept. Locked files (EBUSY/EPERM) are skipped, not fatal.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { paths, readSettings } from './config.js';

export type RetentionSettings = { runsDays: number; evidenceDays: number; playwrightFilesDays: number; logsDays: number; maxRunsMB: number };
export const DEFAULT_RETENTION: RetentionSettings = { runsDays: 30, evidenceDays: 14, playwrightFilesDays: 2, logsDays: 30, maxRunsMB: 2048 };
const DAY = 86_400_000;
const RECENT_MS = 3600_000;

export function retentionSettings(over: Partial<RetentionSettings> = {}): RetentionSettings {
  const s = readSettings().retention ?? {};
  const out = { ...DEFAULT_RETENTION };
  for (const k of Object.keys(out) as (keyof RetentionSettings)[]) {
    const v = over[k] ?? s[k];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = v;
  }
  return out;
}

/** "30d", "12h", "90m", "2w" -> ms. */
export function parseAge(s: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*(m|h|d|w)?$/i.exec(s.trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = (m[2] ?? 'd').toLowerCase();
  return n * ({ m: 60_000, h: 3600_000, d: DAY, w: 7 * DAY } as Record<string, number>)[unit];
}

type Entry = { path: string; kind: 'file' | 'dir'; mtimeMs: number; bytes: number; taskId?: string; sized: boolean };
export type CleanupResult = { dryRun: boolean; deleted: { path: string; bytes: number }[]; bytes: number; skipped: { path: string; why: string }[]; settings: RetentionSettings };

const TASK_RE = /(t_[a-z0-9]{10})/;
/** Exactly the shapes Autopilot writes in runs/: <stamp>-t_xxxxxxxxxx.jsonl / .report.md, and t_xxxxxxxxxx/ dirs. */
const RUN_FILE = /^[\w.-]+-t_[a-z0-9]{10}\.(jsonl|report\.md)$/;
const RUN_DIR = /^t_[a-z0-9]{10}$/;

/** lstat walk: size and newest mtime of a tree; symlinks/junctions are not followed (and make the tree "unsafe"). */
function measure(p: string): { bytes: number; newest: number; unsafe: boolean } {
  let st: fs.Stats;
  try { st = fs.lstatSync(p); } catch { return { bytes: 0, newest: 0, unsafe: false }; }
  if (st.isSymbolicLink()) return { bytes: 0, newest: st.mtimeMs, unsafe: true };
  if (!st.isDirectory()) return { bytes: st.size, newest: st.mtimeMs, unsafe: false };
  let bytes = 0; let newest = 0; let unsafe = false; // a dir's own mtime changes when it is created/listed: use its files
  let names: string[] = [];
  try { names = fs.readdirSync(p); } catch { return { bytes, newest, unsafe: true }; }
  for (const n of names) {
    const m = measure(path.join(p, n));
    bytes += m.bytes; newest = Math.max(newest, m.newest); unsafe ||= m.unsafe;
  }
  return { bytes, newest: names.length ? newest : st.mtimeMs, unsafe };
}

/** Delete a file or a tree bottom-up with lstat; never follows links. Returns bytes removed; throws nothing. */
function remove(p: string, skipped: CleanupResult['skipped']): number {
  let st: fs.Stats;
  try { st = fs.lstatSync(p); } catch { return 0; }
  if (st.isSymbolicLink()) { skipped.push({ path: p, why: 'link (never followed)' }); return 0; }
  if (st.isDirectory()) {
    let n = 0;
    let names: string[] = [];
    try { names = fs.readdirSync(p); } catch { skipped.push({ path: p, why: 'unreadable' }); return 0; }
    for (const c of names) n += remove(path.join(p, c), skipped);
    try { fs.rmdirSync(p); } catch { /* not empty (a locked or linked child stayed) */ }
    return n;
  }
  try { fs.unlinkSync(p); return st.size; } catch (e) { skipped.push({ path: p, why: (e as NodeJS.ErrnoException).code ?? 'error' }); return 0; }
}

/** Non-terminal task ids from the durable task table (works without the daemon). */
function liveTaskIds(tasksFile: string): Set<string> {
  const ids = new Set<string>();
  let text = '';
  try { text = fs.readFileSync(tasksFile, 'utf8'); } catch { return ids; }
  const last = new Map<string, string>();
  for (const l of text.split(/\r?\n/)) { try { const j = JSON.parse(l); if (j?.id) last.set(j.id, j.state); } catch { /* torn */ } }
  for (const [id, st] of last) if (!['done', 'failed', 'cancelled'].includes(st)) ids.add(id);
  return ids;
}

function list(dir: string, filter: (name: string, st: fs.Stats) => boolean): Entry[] {
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out: Entry[] = [];
  for (const n of names) {
    const p = path.join(dir, n);
    let st: fs.Stats;
    try { st = fs.lstatSync(p); } catch { continue; }
    if (st.isSymbolicLink() || !filter(n, st)) continue;
    const m = measure(p);
    if (m.unsafe) continue; // a tree with links inside is left alone
    out.push({ path: p, kind: st.isDirectory() ? 'dir' : 'file', mtimeMs: m.newest, bytes: m.bytes, taskId: TASK_RE.exec(n)?.[1], sized: true });
  }
  return out;
}

/** Refuse to sweep a home a test did not choose (tests must set AUTOPILOT_HOME before importing config). */
function guardHome(home: string) {
  const real = path.resolve(home);
  if (real === path.parse(real).root) throw new Error('refusing to clean a drive root');
  if ((process.env.AUTOPILOT_TEST === '1' || process.env.AUTOPILOT_CI === '1') && real === path.join(os.homedir(), '.autopilot'))
    throw new Error('refusing to clean the real ~/.autopilot from a test (set AUTOPILOT_HOME first)');
}

export function cleanup(o: { dryRun?: boolean; olderThanMs?: number; settings?: Partial<RetentionSettings>; now?: number; home?: string } = {}): CleanupResult {
  const home = o.home ?? paths.home;
  guardHome(home);
  const now = o.now ?? Date.now();
  const s = retentionSettings(o.settings);
  const runs = path.join(home, 'runs');
  const live = liveTaskIds(path.join(home, 'tasks.jsonl'));
  const res: CleanupResult = { dryRun: !!o.dryRun, deleted: [], bytes: 0, skipped: [], settings: s };
  const ageOf = (days: number) => (o.olderThanMs ?? days * DAY);

  // Run entries: run files, reports, per-task dirs. Never outcomes.jsonl, golden/, evals/ (handled below).
  const NEVER = new Set(['outcomes.jsonl', 'golden', 'evals']);
  const runEntries = list(runs, (n, st) => !NEVER.has(n) && (st.isDirectory() ? RUN_DIR.test(n) : RUN_FILE.test(n)));
  const evalEntries = list(path.join(runs, 'evals'), () => true);
  const pwEntries = list(path.join(home, '.playwright-mcp'), () => true);
  const logEntries = [
    ...list(path.join(home, 'logs'), (n) => /^daemon\.out\.\d+$/.test(n)),
    ...list(home, (n, st) => n === 'server.log' && st.isFile()), // pre-C1 location
  ];

  const candidates: { e: Entry; maxAge: number }[] = [
    ...runEntries.map((e) => ({ e, maxAge: ageOf(e.kind === 'dir' ? s.evidenceDays : s.runsDays) })),
    ...evalEntries.map((e) => ({ e, maxAge: ageOf(s.runsDays) })),
    ...pwEntries.map((e) => ({ e, maxAge: ageOf(s.playwrightFilesDays) })),
    ...logEntries.map((e) => ({ e, maxAge: ageOf(s.logsDays) })),
  ];
  const protectedEntry = (e: Entry) => now - e.mtimeMs < RECENT_MS || (!!e.taskId && live.has(e.taskId));
  const gone = new Set<string>();
  const del = (e: Entry) => {
    const bytes = o.dryRun ? e.bytes : remove(e.path, res.skipped);
    gone.add(e.path);
    res.deleted.push({ path: path.relative(home, e.path), bytes });
    res.bytes += bytes;
  };
  for (const { e, maxAge } of candidates) {
    if (protectedEntry(e)) continue;
    if (now - e.mtimeMs > maxAge) del(e);
  }
  // Size cap over the deletable run entries only (golden/outcomes/evals never count against it).
  const capBytes = s.maxRunsMB > 0 ? s.maxRunsMB * 1024 * 1024 : Infinity; // 0 = no size cap
  const left = runEntries.filter((e) => !gone.has(e.path)).sort((a, b) => a.mtimeMs - b.mtimeMs);
  let total = left.reduce((n, e) => n + e.bytes, 0);
  for (const e of left) {
    if (total <= capBytes) break;
    if (protectedEntry(e)) continue;
    total -= e.bytes;
    del(e);
  }
  return res;
}

/** Daemon: one sweep a few minutes after start, then daily. Returns a stop function. */
export function scheduleCleanup(onResult: (r: CleanupResult | Error) => void, firstMs = 2 * 60_000): () => void {
  const runOnce = () => { try { onResult(cleanup()); } catch (e) { onResult(e as Error); } };
  const t1 = setTimeout(runOnce, firstMs); t1.unref();
  const t2 = setInterval(runOnce, DAY); t2.unref();
  return () => { clearTimeout(t1); clearInterval(t2); };
}
