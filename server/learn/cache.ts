// P2 I3: the verified-only step cache (WAVE3 idea 3). The cached steps are the learned
// flow's own steps; this file keeps a record per flow version and step id: pending (ran, not yet confirmed), verified
// (a strong check at or after it held, with no navigation in between), stale (its last replay missed). No values, no page
// text. Written by runFlow after every replay (flow_run and verify). Also the suite runner's opt-in cache hook.
import path from 'node:path';
import type { Flow, FlowStep } from '../../contracts/flow.js';
import { readSettings } from '../config.js';
import { FLOWS_DIR, flowIdOf, loadMeta, parseFlowId, pickVersion, readSigned, safeSegment, writeSigned } from './store.js';
import { exploreIdBase } from './explore.js';
import { localOrigin } from './fixture-store.js';

export type StepState = 'pending' | 'verified' | 'stale';
export type StepRec = { state: StepState; hits: number; misses: number; lastMiss?: string; at: number };
export type CacheFile = { flowId: string; versions: Record<string, Record<string, StepRec>> };

/** Replay stops that say nothing about the step (a gate, the start state, the browser, a cancel). */
export const NOT_A_MISS = new Set(['precondition', 'denied', 'cancelled', 'browser_unavailable', 'llm_step', 'vault_site', 'missing_fixture']);

const fileOf = (flowId: string) => {
  const p = parseFlowId(flowId);
  return path.join(FLOWS_DIR(), '_cache', `${safeSegment(p ? `${p.domain}-${p.slug}` : flowId)}.json`);
};

export function readCache(flowId: string): CacheFile {
  const f = readSigned<CacheFile>(fileOf(flowId));
  return f && f.flowId === flowId && f.versions ? f : { flowId, versions: {} };
}

/** The first goto URL of a flow (its start page; fixtures resolve for that origin). */
export function flowStartUrl(flow: Pick<Flow, 'steps'>): string | undefined {
  const g = flow.steps.find((s) => s.kind === 'goto');
  return g && g.kind === 'goto' ? g.url : undefined;
}

export type ReplayOutcome = { id: string; ok: boolean; strong: boolean };
export type CacheResult = { hits: number; misses: number; pending: number; verified: number; missAt?: string; missCode?: string; line: string };

/**
 * Record one replay: `outcomes` are the steps that ran (from `fromIndex`), `failCode` the failed step's reason code.
 * A step is verified when it ran and a strong check at or after it held with no goto in between; a missed step is stale
 * (unless the stop says nothing about it: NOT_A_MISS); a later hit clears stale.
 */
export function recordReplay(flow: Pick<Flow, 'id' | 'version' | 'steps'>, outcomes: ReplayOutcome[], failCode?: string, now = Date.now()): CacheResult {
  const c = readCache(flow.id);
  const recs = (c.versions[String(flow.version)] ??= {});
  const kind = new Map(flow.steps.map((s) => [s.id, s.kind] as const));
  const confirmed = new Set<string>();
  let held = false;
  for (let i = outcomes.length - 1; i >= 0; i--) {
    const o = outcomes[i];
    if (o.ok && o.strong && kind.get(o.id) !== 'goto') held = true;
    if (o.ok && held) confirmed.add(o.id);
    if (kind.get(o.id) === 'goto') held = false; // a navigation between a step and the check breaks the chain
  }
  let hits = 0; let misses = 0; let pending = 0; let verified = 0;
  let missAt: string | undefined;
  for (const o of outcomes) {
    const r: StepRec = recs[o.id] ?? { state: 'pending', hits: 0, misses: 0, at: now };
    if (o.ok) {
      hits++;
      r.hits++;
      if (confirmed.has(o.id)) r.state = 'verified';
      else if (r.state === 'stale') r.state = 'pending'; // ran again, not yet confirmed
      if (r.state === 'verified') verified++; else pending++;
    } else if (!failCode || !NOT_A_MISS.has(failCode)) {
      misses++;
      r.misses++;
      r.state = 'stale';
      r.lastMiss = failCode ?? 'failed';
      missAt = o.id;
    }
    r.at = now;
    recs[o.id] = r;
  }
  try { writeSigned(fileOf(flow.id), c); } catch { /* best effort: the cache is a record, not a gate */ }
  const line = `cache: ${hits} HIT, ${misses} MISS${missAt ? ` (${failCode ?? 'failed'} at ${missAt})` : ''}, ${pending} not yet confirmed; ` +
    `about ${hits} model call(s) saved (estimate: one per step a live run would need)`;
  return { hits, misses, pending, verified, ...(missAt ? { missAt, missCode: failCode ?? 'failed' } : {}), line };
}

/** Steps of a version whose last replay missed. */
export function staleSteps(flowId: string, version: number): string[] {
  const recs = readCache(flowId).versions[String(version)] ?? {};
  return Object.entries(recs).filter(([, r]) => r.state === 'stale').map(([id]) => id);
}

/** A flow version's cache in one line (the proof, the cockpit). */
export function cacheSummary(flow: Pick<Flow, 'id' | 'version' | 'steps'>): { verified: number; pending: number; stale: number; unseen: number; of: number } {
  const recs = readCache(flow.id).versions[String(flow.version)] ?? {};
  const out = { verified: 0, pending: 0, stale: 0, unseen: 0, of: flow.steps.length };
  for (const s of flow.steps as FlowStep[]) {
    const r = recs[s.id];
    if (!r) out.unseen++; else out[r.state]++;
  }
  return out;
}

// ---------------------------------------------------------------- suite hook (CLI side, one line in the runner)

/** Opt-in: settings.json "stepCache": true, or AUTOPILOT_STEP_CACHE=1. */
export function stepCacheOn(): boolean {
  if (process.env.AUTOPILOT_STEP_CACHE === '1') return true;
  if (process.env.AUTOPILOT_STEP_CACHE === '0') return false;
  return readSettings().stepCache === true;
}

/**
 * P2 I3 suite hook: extra task fields for one suite flow. Off (the default): nothing. On: when the flow learned from
 * this suite flow (`<site>/suite-<id>`, compiled from the WHOLE run: no stop, no later segment) is on a local test host, trusted (verified, or replayed OK
 * before), its last run did not fail and no step is stale, the task names it (`flowId`) and is marked a cached re-run
 * (`params.stepCache`), so the operator replays it on the routine model instead of exploring again. Never throws.
 */
export function suiteTaskExtras(site: string, suiteFlowId: string, heal?: boolean, o: { /** P2 M3 */ startUrl?: string; needs?: boolean } = {}): { flowId?: string; params?: Record<string, unknown> } {
  // P2 M3: an exploring suite flow on a local test host starts from a cleared origin, as verify's replay of what it
  // learns will (server/learn/fresh.ts); not a flow that needs another flow's state
  const fresh = !o.needs ? localOrigin(o.startUrl) : undefined;
  const base = fresh ? { learnFresh: fresh } : {};
  const plain = Object.keys(base).length ? { params: base } : {};
  try {
    if (!stepCacheOn()) return plain;
    const id = flowIdOf(site, exploreIdBase(`suite-${suiteFlowId}`.slice(0, 80), undefined)); // the id compileExplore gives it
    const f = pickVersion(id, { strict: heal === false });
    if (!f || !localOrigin(flowStartUrl(f))) return plain;
    const r = loadMeta(f.id).runs[String(f.version)];
    const trusted = f.status === 'verified' || (r?.ok ?? 0) > 0;
    const broke = !!r?.lastFail && (!r.lastOk || r.lastFail > r.lastOk);
    if (!trusted || broke || staleSteps(f.id, f.version).length) return plain;
    // only a flow that covers the whole learning run stands in for it: a truncated segment would let a re-run pass what
    // it never tested. P2 M3: a trusted first segment (of a run that passed) is replayed as a prefix instead, on the judge
    // model, which then tests the rest of the goal itself (nothing is skipped, only the replayed part is cheaper)
    // Opt-in (AUTOPILOT_STEP_CACHE_PREFIX=1): on the live bugbash run it saved nothing (cart 47 -> 38 calls, checkout 40 -> 50).
    if ((f as { complete?: boolean }).complete !== true) return heal === false || process.env.AUTOPILOT_STEP_CACHE_PREFIX !== '1' ? plain : { flowId: f.id, params: { ...base, stepCachePrefix: true } };
    return { flowId: f.id, params: { ...base, stepCache: true } };
  } catch { return plain; }
}
