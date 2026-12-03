// P2 B2: learned flows on disk. AUTOPILOT_HOME/flows/<domain>/<slug>.v<N>.json (one record per version), a prose note
// <slug>.v<N>.md, and <slug>.meta.json (run counts, last ok/fail per version). Every JSON file is signed with an HMAC
// (key in ~/.autopilot-keys/flows-<hash>.key, outside the home; P2 E3 comment fix): a flow edited by anything but this module (e.g. the operator's Write tool) is
// ignored, so a flow can't be turned into "verified" or lose its finalPay/stopBefore by editing the file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Flow } from '../../contracts/flow.js';
import { paths } from '../config.js';

export const FLOWS_DIR = () => path.join(paths.home, 'flows');
/**
 * The signing key lives OUTSIDE the Autopilot home (the operator's file tools and read-only shell are confined to the
 * home and the task's project dir), one key per home: ~/.autopilot-keys/flows-<hash of home>.key.
 * AUTOPILOT_FLOWS_KEY_DIR overrides the directory (tests).
 */
const KEY_FILE = () => path.join(process.env.AUTOPILOT_FLOWS_KEY_DIR ?? path.join(os.homedir(), '.autopilot-keys'),
  `flows-${createHash('sha256').update(path.resolve(paths.home).toLowerCase()).digest('hex').slice(0, 16)}.key`);
const log = (...a: unknown[]) => console.error('[learn]', ...a);

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/** A Windows-safe path segment: [a-z0-9.-], no leading/trailing dots or dashes, no "..", no reserved names, ≤ 64 chars. */
export function safeSegment(s: string): string {
  let out = s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9.-]+/g, '-').replace(/\.{2,}/g, '.').replace(/-{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '').slice(0, 64).replace(/[.-]+$/g, '');
  if (!out) out = 'x';
  if (RESERVED.test(out)) out = `_${out}`;
  return out;
}

/** "nordic-mugs.localhost/buy-mug" -> [domain, slug], or null if not a clean id (no traversal, no odd characters). */
export function parseFlowId(id: string): { domain: string; slug: string } | null {
  const m = /^([^/\\]+)\/([^/\\@]+)$/.exec(id.trim());
  if (!m) return null;
  const [domain, slug] = [m[1], m[2]];
  if (safeSegment(domain) !== domain || safeSegment(slug) !== slug) return null;
  return { domain, slug };
}

export const flowIdOf = (domain: string, slug: string) => `${safeSegment(domain)}/${safeSegment(slug)}`;

// ---------- signing ----------

function key(): Buffer {
  try {
    const hex = fs.readFileSync(KEY_FILE(), 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(hex)) return Buffer.from(hex, 'hex');
  } catch { /* first use */ }
  const k = randomBytes(32);
  fs.mkdirSync(path.dirname(KEY_FILE()), { recursive: true, mode: 0o700 });
  fs.writeFileSync(KEY_FILE(), k.toString('hex') + '\n', { mode: 0o600 });
  try { fs.chmodSync(KEY_FILE(), 0o600); } catch { /* Windows */ }
  return k;
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

/** The MAC covers the file's place (domain dir + name) too, so a signed file can't be copied over another flow/version. */
const placeOf = (file: string) => `${path.basename(path.dirname(file))}/${path.basename(file)}`;
const sign = (file: string, body: unknown) => createHmac('sha256', key()).update(`${placeOf(file)}\n${canonical(body)}`).digest('hex');

export function writeSigned(file: string, body: unknown) { // P2 I3: exported (fixtures, step cache)
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ body, sig: sign(file, body) }, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

export function readSigned<T>(file: string): T | null { // P2 I3: exported
  let j: { body?: T; sig?: string };
  try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  if (!j || typeof j.sig !== 'string' || j.body === undefined) { log(`unsigned flow file ignored: ${path.basename(file)}`); return null; }
  const want = Buffer.from(sign(file, j.body), 'hex');
  const got = Buffer.from(j.sig, 'hex');
  if (want.length !== got.length || !timingSafeEqual(want, got)) { log(`flow file with a bad signature ignored: ${path.basename(file)}`); return null; }
  return j.body;
}

// ---------- flows ----------

const dirOf = (domain: string) => path.join(FLOWS_DIR(), safeSegment(domain));
const versionFile = (domain: string, slug: string, v: number) => path.join(dirOf(domain), `${slug}.v${v}.json`);
const noteFile = (domain: string, slug: string, v: number) => path.join(dirOf(domain), `${slug}.v${v}.md`);
const metaFile = (domain: string, slug: string) => path.join(dirOf(domain), `${slug}.meta.json`);

/** Version numbers present on disk for a flow (signed or not), ascending. */
function versionsOnDisk(domain: string, slug: string): number[] {
  let names: string[] = [];
  try { names = fs.readdirSync(dirOf(domain)); } catch { return []; }
  const re = new RegExp(`^${slug.replace(/[.]/g, '\\.')}\\.v(\\d{1,6})\\.json$`);
  return names.map((n) => re.exec(n)).filter(Boolean).map((m) => Number(m![1])).sort((a, b) => a - b);
}

/** Load one version (or the latest valid one). Null if missing or not validly signed. */
export function loadFlow(id: string, version?: number): Flow | null {
  const p = parseFlowId(id);
  if (!p) return null;
  const vs = version !== undefined ? [version] : versionsOnDisk(p.domain, p.slug).reverse();
  for (const v of vs) {
    const f = readSigned<Flow>(versionFile(p.domain, p.slug, v));
    if (f && f.id === id && f.version === v) return f;
  }
  return null;
}

/** All valid versions of a flow, ascending. */
export function loadVersions(id: string): Flow[] {
  const p = parseFlowId(id);
  if (!p) return [];
  return versionsOnDisk(p.domain, p.slug).map((v) => loadFlow(id, v)).filter((f): f is Flow => !!f);
}

/** Save a new version (version = highest on disk + 1). Writes the signed JSON and the prose note. */
export function saveNewVersion(draft: Omit<Flow, 'version'>, noteMd?: string | ((version: number) => string)): Flow {
  const p = parseFlowId(draft.id);
  if (!p) throw new Error(`bad flow id ${draft.id}`);
  let version = (versionsOnDisk(p.domain, p.slug).pop() ?? 0) + 1;
  // P2 H2: claim the number with an exclusive create, so two writers (the daemon and a CLI hook) never share a version
  fs.mkdirSync(dirOf(p.domain), { recursive: true });
  for (;;) {
    try { fs.closeSync(fs.openSync(versionFile(p.domain, p.slug, version), 'wx')); break; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      version++;
    }
  }
  const flow: Flow = { ...draft, version };
  try { writeSigned(versionFile(p.domain, p.slug, version), flow); } catch (e) { try { fs.rmSync(versionFile(p.domain, p.slug, version), { force: true }); } catch { /* gone */ } throw e; } // P2 H2
  const md = typeof noteMd === 'function' ? noteMd(version) : noteMd;
  if (md !== undefined) fs.writeFileSync(noteFile(p.domain, p.slug, version), md);
  return flow;
}

/** Rewrite an existing version (status change only; used by markVerified and the live-test helper). */
export function rewriteFlow(flow: Flow) {
  const p = parseFlowId(flow.id);
  if (!p) throw new Error(`bad flow id ${flow.id}`);
  writeSigned(versionFile(p.domain, p.slug, flow.version), flow);
}

// ---------- meta: runs and verification ----------

export type RunStats = { ok: number; fail: number; lastOk?: number; lastFail?: number; /** P2 E3: failures since the last ok */ failStreak?: number };
export type FlowMeta = { runs: Record<string, RunStats>; verified: number[] };

export function loadMeta(id: string): FlowMeta {
  const p = parseFlowId(id);
  const m = p ? readSigned<FlowMeta>(metaFile(p.domain, p.slug)) : null;
  return { runs: m?.runs ?? {}, verified: m?.verified ?? [] };
}

function saveMeta(id: string, m: FlowMeta) {
  const p = parseFlowId(id);
  if (p) writeSigned(metaFile(p.domain, p.slug), m);
}

export function recordRun(id: string, version: number, ok: boolean, now = Date.now()) {
  const m = loadMeta(id);
  const r = m.runs[String(version)] ?? { ok: 0, fail: 0 };
  if (ok) { r.ok++; r.lastOk = now; r.failStreak = 0; } else { r.fail++; r.lastFail = now; r.failStreak = (r.failStreak ?? 0) + 1; } // P2 E3: streak
  m.runs[String(version)] = r;
  saveMeta(id, m);
}

/**
 * Mark a version verified (after a code-checked successful replay, an eval pass, or a user's thumbs-up / approval).
 * P2 E3: `by` says who. A version with a review (a repair or relearn) is a change someone must accept:
 *   - 'user' (thumbs-up in the cockpit, `autopilot flows approve` in a real terminal) approves any pending change;
 *   - 'eval' (eval harness, suite pass) approves only a `locator_moved` change (WAVE2: only that kind is auto-accepted);
 *   - 'replay' (a strong replay at task end) never approves a pending change.
 * A rejected or superseded version is never verified. Returns true if the version is (now) verified.
 */
export function markVerified(flowId: string, version: number, by: 'user' | 'eval' | 'replay' = 'eval'): boolean {
  if (by !== 'user' && /\.f\d+$/.test(flowId)) return false; // P2 M3: learned from a run that did not pass: only the user verifies it
  const f = loadFlow(flowId, version);
  if (!f) return false;
  const rv = f.review;
  if (rv?.state === 'rejected' || rv?.state === 'superseded') return false; // P2 E3
  const chain = chainOf(flowId, version);
  if (chain.some((g) => g.review?.state === 'rejected')) return false; // P2 E3: built on a change the user rejected
  const pendingChain = chain.filter((g) => g.review?.state === 'pending');
  if (pendingChain.length) {
    if (by === 'replay') return false;
    // an eval approves only when EVERY unapproved change below this version is a locator move
    if (by === 'eval' && pendingChain.some((g) => g.review!.label !== 'locator_moved')) return false;
  }
  const now = new Date().toISOString();
  const review = rv && rv.state === 'pending' ? { ...rv, state: 'approved' as const, by: by === 'user' ? 'user' as const : 'eval' as const, decidedAt: now } : rv;
  if (f.status !== 'verified' || review !== rv) rewriteFlow({ ...f, status: 'verified', ...(review ? { review } : {}) });
  const m = loadMeta(flowId);
  if (!m.verified.includes(version)) m.verified.push(version);
  saveMeta(flowId, m);
  // P2 E3: older pending versions (its own chain and stale siblings from repeated repairs) are superseded
  if (review && review !== rv) {
    for (const g of loadVersions(flowId))
      if (g.version < version && g.review?.state === 'pending') rewriteFlow({ ...g, review: { ...g.review, state: 'superseded', decidedAt: now } });
  }
  return true;
}

/** P2 E3: reject a reviewed version and every pending version built on it: they are never offered or run again. */
export function rejectVersion(flowId: string, version: number): boolean {
  const f = loadFlow(flowId, version);
  if (!f || !f.review) return false;
  const now = new Date().toISOString();
  rewriteFlow({ ...f, status: 'candidate', review: { ...f.review, state: 'rejected', by: 'user', decidedAt: now } });
  for (const g of loadVersions(flowId)) {
    if (g.version <= version || g.review?.state !== 'pending') continue;
    if (chainOf(flowId, g.version).some((x) => x.version === version)) rewriteFlow({ ...g, status: 'candidate', review: { ...g.review, state: 'rejected', by: 'user', decidedAt: now } });
  }
  const m = loadMeta(flowId);
  m.verified = m.verified.filter((v) => v !== version);
  saveMeta(flowId, m);
  return true;
}

/** P2 E3: `version` or one of its ancestors is approved (a change to it is a reviewable change). */
export function hasApprovedAncestor(flowId: string, version: number): boolean {
  const seen = new Set<number>();
  let cur = loadFlow(flowId, version);
  while (cur && !seen.has(cur.version)) {
    if (isApproved(cur)) return true;
    seen.add(cur.version);
    const p = cur.provenance.parent;
    cur = p && p.id === flowId ? loadFlow(flowId, p.version) : null;
  }
  return false;
}

/** P2 E3: an approved version (verified, and its review, if any, approved). Only these run in strict replay. */
export const isApproved = (f: Flow) => f.status === 'verified' && (!f.review || f.review.state === 'approved');

/**
 * P2 E3: `version` and its ancestors (provenance.parent) down to, not including, the nearest approved one, newest
 * first. Repairs v3 -> v4 -> v5 on approved v2 give [v5, v4, v3].
 */
export function chainOf(flowId: string, version: number): Flow[] {
  const out: Flow[] = [];
  const seen = new Set<number>();
  let cur = loadFlow(flowId, version);
  while (cur && !seen.has(cur.version)) {
    seen.add(cur.version);
    if (out.length && isApproved(cur)) break;
    out.push(cur);
    const p = cur.provenance.parent;
    cur = p && p.id === flowId ? loadFlow(flowId, p.version) : null;
  }
  return out;
}

/**
 * The version to offer: the newest verified one, unless a newer candidate exists and the verified one failed more
 * recently than it last passed (the site changed and the candidate is its repair). No verified version: the newest.
 * P2 E3: rejected/superseded versions are never offered; a pending reviewed change is offered only after the verified
 * version failed twice in a row (one flaky failure must not switch to an unreviewed change); `strict` offers only an
 * approved version, or null.
 */
export function pickVersion(id: string, opts: { strict?: boolean } = {}): Flow | null {
  const all = loadVersions(id).filter((f) => f.review?.state !== 'rejected' && f.review?.state !== 'superseded'
    && !(f.review && chainOf(id, f.version).some((g) => g.review?.state === 'rejected'))); // P2 E3: nothing built on a rejected change
  if (!all.length) return null;
  if (opts.strict) return [...all].reverse().find(isApproved) ?? null; // P2 E3
  const newest = all[all.length - 1];
  const verified = [...all].reverse().find((f) => f.status === 'verified');
  if (!verified || verified === newest) return newest;
  const r = loadMeta(id).runs[String(verified.version)];
  const brokeLast = !!r?.lastFail && (!r.lastOk || r.lastFail > r.lastOk);
  if (newest.review?.state === 'pending' && (r?.failStreak ?? (brokeLast ? 1 : 0)) < 2) return verified; // P2 E3
  return brokeLast ? newest : verified;
}

export type FlowSummary = { id: string; domain: string; version: number; status: Flow['status']; steps: number; params: string[]; intent: string; lastOk?: number; versions: number; /** P2 E3 */ pendingReview?: number[] };

export function listFlows(domain?: string): FlowSummary[] {
  let domains: string[] = [];
  try { domains = fs.readdirSync(FLOWS_DIR()).filter((d) => !d.startsWith('_')); } catch { return []; }
  if (domain) domains = domains.filter((d) => d === safeSegment(domain) || d.endsWith('.' + safeSegment(domain)) || safeSegment(domain).endsWith('.' + d));
  const out: FlowSummary[] = [];
  for (const d of domains) {
    let names: string[] = [];
    try { names = fs.readdirSync(path.join(FLOWS_DIR(), d)); } catch { continue; }
    const slugs = new Set(names.map((n) => /^(.+)\.v\d+\.json$/.exec(n)?.[1]).filter((s): s is string => !!s));
    for (const slug of slugs) {
      const id = `${d}/${slug}`;
      const f = pickVersion(id);
      if (!f) continue;
      const meta = loadMeta(id);
      const lastOk = Math.max(0, ...Object.values(meta.runs).map((r) => r.lastOk ?? 0)) || undefined;
      out.push({ id, domain: f.domain, version: f.version, status: f.status, steps: f.steps.length, params: f.params.map((p) => p.name),
        intent: f.intent, ...(lastOk ? { lastOk } : {}), versions: versionsOnDisk(d, slug).length,
        ...pendingOf(id) }); // P2 E3
    }
  }
  return out;
}

/** P2 E3: versions of a flow waiting for review. */
function pendingOf(id: string): { pendingReview?: number[] } {
  const pr = loadVersions(id).filter((v) => v.review?.state === 'pending').map((v) => v.version);
  return pr.length ? { pendingReview: pr } : {};
}

// ---------- P2 H2: drafts (flows compiled from exploring runs, waiting for the run's verdict) ----------

const DRAFTS_DIR = () => path.join(FLOWS_DIR(), '_drafts');
const draftFile = (taskId: string) => path.join(DRAFTS_DIR(), `${safeSegment(taskId)}.json`);
export const DRAFT_MAX_AGE_MS = 2 * 24 * 3600_000;

/** Save a task's drafts (signed like a flow); drafts older than two days are swept. */
export function saveDraft<T>(taskId: string, body: T) {
  writeSigned(draftFile(taskId), body);
  try {
    for (const n of fs.readdirSync(DRAFTS_DIR())) {
      const f = path.join(DRAFTS_DIR(), n);
      if (Date.now() - fs.statSync(f).mtimeMs > DRAFT_MAX_AGE_MS) fs.rmSync(f, { force: true });
    }
  } catch { /* best effort */ }
}
/** A task's drafts, or null (none, or not validly signed). */
export function readDraft<T>(taskId: string): T | null {
  if (!fs.existsSync(draftFile(taskId))) return null;
  return readSigned<T>(draftFile(taskId));
}
export function dropDraft(taskId: string) { try { fs.rmSync(draftFile(taskId), { force: true }); } catch { /* gone */ } }

/** Append one rejection (reason code, step index and kind only: never values or labels). */
export function logRejection(r: { taskId: string; domain?: string; code: string; step?: number; kind?: string }) {
  try {
    fs.mkdirSync(FLOWS_DIR(), { recursive: true });
    fs.appendFileSync(path.join(FLOWS_DIR(), '_rejected.jsonl'), JSON.stringify({ ts: new Date().toISOString(), ...r }) + '\n');
  } catch { /* best effort */ }
}
