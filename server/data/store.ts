// C2 (M4): trajectory files on disk. AUTOPILOT_HOME/data/trajectories/YYYY-MM/<taskId>.json (one record per task,
// rewritten atomically), blobs in data/blobs/<sha256>.txt (only with data.blobs=true), settings from settings.json.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { TrajectoryRecord } from '../../contracts/trajectory.js';
import { paths } from '../config.js';
import { readOutcomes, OUTCOMES_FILE } from '../outcomes.js';
import { findSecret, type SecretSet } from './scrub.js';

export const DATA_DIR = () => path.join(paths.home, 'data');
export const TRAJ_DIR = () => path.join(DATA_DIR(), 'trajectories');
export const BLOB_DIR = () => path.join(DATA_DIR(), 'blobs');
export const BLOB_DAYS = 30;
/** A record still "running" this long after its last write is shown as incomplete (daemon crash or kill). */
export const STALE_MS = 60 * 60 * 1000;

const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;

export interface DataSettings { record: boolean; blobs: boolean }

/** settings.json `{"data": {"record": false, "blobs": true}}` (or flat "data.record"); env AUTOPILOT_DATA_RECORD=0 wins. */
export function dataSettings(): DataSettings {
  let s: Record<string, unknown> = {};
  try { s = JSON.parse(fs.readFileSync(path.join(paths.home, 'settings.json'), 'utf8')) ?? {}; } catch { /* none */ }
  const d = (s.data && typeof s.data === 'object' ? s.data : {}) as Record<string, unknown>;
  const pick = (k: string, def: boolean) => {
    const v = d[k] ?? s[`data.${k}`];
    return typeof v === 'boolean' ? v : def;
  };
  const env = process.env.AUTOPILOT_DATA_RECORD;
  const record = env === '0' || env === 'false' ? false : env === '1' || env === 'true' ? true : pick('record', true);
  return { record, blobs: pick('blobs', false) };
}

export function recordFile(rec: Pick<TrajectoryRecord, 'run_id' | 'started_at'>): string {
  if (!SAFE_ID.test(rec.run_id)) throw new Error('unsafe task id');
  return path.join(TRAJ_DIR(), rec.started_at.slice(0, 7), `${rec.run_id}.json`);
}

/** Every string in a JSON value, with its field path (for the fail-closed check). */
export function* stringsOf(v: unknown, at = ''): Generator<[string, string]> {
  if (typeof v === 'string') yield [at, v];
  else if (Array.isArray(v)) for (let i = 0; i < v.length; i++) yield* stringsOf(v[i], `${at}[${i}]`);
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { yield [`${at}.${k}#key`, k]; yield* stringsOf(x, `${at}.${k}`); }
}

/** First field that still holds a known secret: { field, tag } (never the value), or null. */
/** Fields we generate ourselves (ids, times, hashes): checked by shape instead of by secret scan (no false drops). */
const STRUCTURAL = /(?:#key|\.(?:started_at|ended_at|run_id|titleHash|snapHash|blob|evidence_ref|rules_hash|schema|autopilot_version|state|mode|action|source|decision|kind|status|code))$/;
const SHAPE = /^[A-Za-z0-9_:./#+-]{0,120}$/;

export function secretIn(v: unknown, set: SecretSet): { field: string; tag: string } | null {
  for (const [field, s] of stringsOf(v)) {
    if (STRUCTURAL.test(field) && SHAPE.test(s)) continue;
    const tag = findSecret(s, set);
    if (tag) return { field, tag };
  }
  return null;
}

function atomicWrite(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  try { fs.renameSync(tmp, file); } catch (e) {
    // Windows: a reader may hold the target briefly; retry once by replacing in place
    try { fs.copyFileSync(tmp, file); } finally { try { fs.unlinkSync(tmp); } catch { /* gone */ } }
    if (!fs.existsSync(file)) throw e;
  }
}

/**
 * Write a record after the fail-closed check. Returns false (and writes nothing; an old copy of the same record is
 * deleted) when a known secret is still present.
 */
export function writeRecord(rec: TrajectoryRecord, set: SecretSet): { ok: boolean; file: string; hit?: { field: string; tag: string } } {
  const file = recordFile(rec);
  const hit = secretIn(rec, set);
  if (hit) {
    try { fs.rmSync(file, { force: true }); } catch { /* none */ }
    return { ok: false, file, hit };
  }
  atomicWrite(file, JSON.stringify(rec, null, 1));
  return { ok: true, file };
}

/** Store a scrubbed blob (content-addressed). Returns its hash, or undefined if it failed the secret check. */
export function writeBlob(text: string, set: SecretSet): string | undefined {
  if (findSecret(text, set)) return undefined;
  const h = createHash('sha256').update(text).digest('hex');
  const f = path.join(BLOB_DIR(), `${h}.txt`);
  if (!fs.existsSync(f)) atomicWrite(f, text);
  return h;
}

export function listRecordFiles(): string[] {
  const out: string[] = [];
  let months: string[] = [];
  try { months = fs.readdirSync(TRAJ_DIR()).filter((m) => /^\d{4}-\d{2}$/.test(m)).sort(); } catch { return out; }
  for (const m of months) {
    try { for (const f of fs.readdirSync(path.join(TRAJ_DIR(), m)).sort()) if (f.endsWith('.json')) out.push(path.join(TRAJ_DIR(), m, f)); } catch { /* skip */ }
  }
  return out;
}

export type LoadedRecord = TrajectoryRecord & { _file: string; _incomplete?: boolean };

export function readRecord(file: string): LoadedRecord | undefined {
  try {
    const r = JSON.parse(fs.readFileSync(file, 'utf8')) as TrajectoryRecord;
    if (r?.schema !== 'ap.traj/1' || !Array.isArray(r.steps)) return undefined;
    const out: LoadedRecord = { ...r, _file: file };
    if (r.state === 'running') {
      const age = Date.now() - fs.statSync(file).mtimeMs;
      if (age > STALE_MS) out._incomplete = true;
    }
    return out;
  } catch { return undefined; }
}

/** All records (ended and stale-running), oldest first, optionally since an ISO date. */
export function loadRecords(o: { since?: string; includeRunning?: boolean } = {}): LoadedRecord[] {
  const out: LoadedRecord[] = [];
  for (const f of listRecordFiles()) {
    const r = readRecord(f);
    if (!r) continue;
    if (r.state === 'running' && !r._incomplete && !o.includeRunning) continue;
    if (o.since && r.started_at < o.since) continue;
    out.push(r);
  }
  return out.sort((a, b) => a.started_at.localeCompare(b.started_at));
}

/** Copy the latest 👍/👎 from runs/outcomes.jsonl into the records. Returns how many records changed. */
export function syncVerdicts(file = OUTCOMES_FILE()): number {
  const verdicts = new Map<string, 1 | -1>();
  for (const r of readOutcomes(file)) if (r.verdict) verdicts.set(r.taskId, r.verdict === 'up' ? 1 : -1);
  if (!verdicts.size) return 0;
  let n = 0;
  for (const f of listRecordFiles()) {
    const id = path.basename(f, '.json');
    const v = verdicts.get(id);
    if (v === undefined) continue;
    try {
      const r = JSON.parse(fs.readFileSync(f, 'utf8')) as TrajectoryRecord;
      if (r.labels?.user_rating === v) continue;
      r.labels = { ...(r.labels ?? {}), user_rating: v };
      atomicWrite(f, JSON.stringify(r, null, 1));
      n++;
    } catch { /* skip */ }
  }
  return n;
}

/** The verdict for one task from the outcome log (at first write). */
export function verdictOf(taskId: string): 1 | -1 | null {
  const r = readOutcomes().find((x) => x.taskId === taskId);
  return r?.verdict === 'up' ? 1 : r?.verdict === 'down' ? -1 : null;
}

let lastPrune = 0;
/** Delete blobs older than BLOB_DAYS (at most once a day per process unless forced). */
export function pruneBlobs(force = false, now = Date.now()): number {
  if (!force && now - lastPrune < 24 * 3600_000) return 0;
  lastPrune = now;
  let n = 0;
  try {
    for (const f of fs.readdirSync(BLOB_DIR())) {
      const p = path.join(BLOB_DIR(), f);
      try { if (now - fs.statSync(p).mtimeMs > BLOB_DAYS * 86400_000) { fs.rmSync(p, { force: true }); n++; } } catch { /* skip */ }
    }
  } catch { /* no blobs */ }
  return n;
}

/** Delete everything (no task) or one task's record and the blobs no other record references. */
export function purge(taskId?: string): { records: number; blobs: number } {
  if (!taskId) {
    const records = listRecordFiles().length;
    let blobs = 0;
    try { blobs = fs.readdirSync(BLOB_DIR()).length; } catch { /* none */ }
    fs.rmSync(DATA_DIR(), { recursive: true, force: true });
    return { records, blobs };
  }
  if (!SAFE_ID.test(taskId)) throw new Error('not a task id');
  const files = listRecordFiles().filter((f) => path.basename(f, '.json') === taskId);
  const mine = new Set<string>();
  for (const f of files) for (const s of readRecord(f)?.steps ?? []) if (s.obs?.blob) mine.add(s.obs.blob);
  for (const f of files) fs.rmSync(f, { force: true });
  const still = new Set<string>();
  for (const f of listRecordFiles()) for (const s of readRecord(f)?.steps ?? []) if (s.obs?.blob) still.add(s.obs.blob);
  let blobs = 0;
  for (const h of mine) if (!still.has(h) && /^[0-9a-f]{64}$/.test(h)) { fs.rmSync(path.join(BLOB_DIR(), `${h}.txt`), { force: true }); blobs++; }
  return { records: files.length, blobs };
}
