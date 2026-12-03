// P2 H2: learning from exploring runs (suite flows, verify's exploratory check).
//   daemon: compileExplore() turns the run's recorded actions into up to 3 segments (truncated at the first action a
//           flow cannot express, never rejected whole) and saves them as a signed draft for the task;
//   CLI:    onFlowPassed(run) (one line in the suite and verify runners) turns the drafts of runs that PASSED into
//           candidate flows (deduped, with a clean start: setup prefix or needsSetup), and marks a learned flow
//           verified after a fresh, complete verify replay with at least MIN_STRONG_CHECKS checks.
import fs from 'node:fs';
import path from 'node:path'; // P2 M3
import type { FlowStep } from '../../contracts/flow.js';
import { paths, domainOf } from '../config.js';
import {
  buildSteps, cleanUrl, finishSteps, noteOf, paramsOf, sameSteps, urlPost,
  type CompileContext, type CompileInput, type Rejection, type StepDraft,
} from './compile.js';
import { exploreParams, placeholdersIn } from './placeholders.js';
import { commitPending, dropPending, fixtureSink, type FixtureSink } from './fixtures.js'; // P2 I3
import { makeReview, matchesPending, matchesRejected } from './review.js';
import { checkedSteps, resolvePendingSetups, withSetup, type LearnedDraft, type LearnedFlow } from './setup.js';
import {
  dropDraft, flowIdOf, hasApprovedAncestor, listFlows, loadMeta, loadVersions, markVerified, readDraft, recordRun, safeSegment, saveNewVersion,
} from './store.js';

/** A verification needs a whole replay from step 1 with at least this many checks that were not already true. */
export const MIN_STRONG_CHECKS = 2;
/** At most this many flows from one run. */
export const MAX_SEGMENTS = 3;

/** An exploring run: a suite flow (not its cleanup) or verify's exploratory check. */
export const isExploring = (intent: string | undefined): boolean =>
  !!intent && ((/^suite-/.test(intent) && !/-cleanup$/.test(intent)) || intent === 'verify-explore');

export type DraftFile = {
  taskId: string; domain: string; at: string; drafts: LearnedDraft[];
  /** Where each segment stopped (reason code, action index, tool kind: never values). */
  stops: { code: string; step: number; kind?: string }[];
  /** P2 M3: the segments learned if the run does NOT pass: only the actions before its first failed report_step, ids
   * `<base>.f<n>`, never `complete` (a cached re-run never stands in for a run that failed). */
  failDrafts?: LearnedDraft[];
};
/** P2 M3: a flow learned from a run that did not pass (`suite-cart.f1`): never verified by a replay, never cached. */
export const fromFailedRun = (id: string) => /\.f\d+$/.test(id);

const hasCheck = (s: StepDraft) => !!(s.post.urlMatches || s.post.visible || s.post.absent);
const pageSlug = (url: string | undefined) => {
  try { const u = new URL(url ?? ''); return safeSegment(`${u.pathname}${u.hash}`.replace(/[#/]+/g, '-')) .replace(/^x$/, 'home') || 'home'; } catch { return 'page'; }
};

/** The flow id base of an exploring run: the suite flow's own intent, or explore-<start page> for verify. */
export function exploreIdBase(intent: string, startUrl: string | undefined): string {
  return (intent === 'verify-explore' ? `explore-${pageSlug(startUrl)}` : safeSegment(intent)).slice(0, 60);
}

/** An exploring run's recorded actions -> up to MAX_SEGMENTS drafts (each with >= 2 checked steps), or why none. */
export function compileExplore(inp: CompileInput & { /** P2 M3: recorder's seq of the first failed report_step */ failSeq?: number }): { ok: true; file: DraftFile; /** P2 I3: values held until the run passes */ fixtures?: FixtureSink } | Rejection {
  const actions = inp.actions.filter((a) => a.ok);
  if (!actions.length) return { ok: false, code: 'no_actions', reason: 'the task made no browser actions' };
  const first = actions[0];
  const startUrl = first.short === 'navigate' && typeof first.modelInput.url === 'string' ? first.modelInput.url : first.urlBefore;
  const domain = domainOf(startUrl);
  if (!domain) return { ok: false, code: 'page_unknown', reason: 'the start page is unknown' };
  const sink = inp.fixtures ? fixtureSink(startUrl, inp.taskId) : undefined; // P2 I3
  const mk = (): CompileContext => ({ domain, params: exploreParams(inp.goal, inp.params), profile: inp.profile, redact: inp.redact ?? ((s) => s), ...(sink ? { fixtures: sink } : {}) });
  const base = exploreIdBase(inp.intent ?? 'explore', startUrl);
  const { drafts, stops } = segmentsOf(actions, mk(), domain, base, '', inp.taskId);
  // P2 M3: the same run, learned as if it fails: only what the operator did before it first reported a failed step
  const upTo = typeof inp.failSeq === 'number' ? actions.filter((a) => a.seq < inp.failSeq!) /* the action the failed report was about is left out: its check could encode the bug */ : actions;
  const failDrafts = upTo.length ? segmentsOf(upTo, mk(), domain, base, 'f', inp.taskId).drafts.map((d) => { const { complete: _c, ...rest } = d as LearnedDraft & { complete?: boolean }; void _c; return rest as LearnedDraft; }) : [];
  if (sink) { // P2 I3: keep only the values a kept segment uses
    const used = new Set([...drafts, ...failDrafts].flatMap((d) => d.steps.flatMap((s) => ('value' in s ? placeholdersIn(s.value) : []))).filter((p) => p.startsWith('fixture.')).map((p) => p.slice(8)));
    for (const k of Object.keys(sink.added)) if (!used.has(k)) delete sink.added[k];
  }
  return { ok: true, file: { taskId: inp.taskId, domain: safeSegment(domain), at: new Date().toISOString(), drafts, stops, ...(failDrafts.length ? { failDrafts } : {}) }, ...(sink ? { fixtures: sink } : {}) };
}

/** Up to MAX_SEGMENTS segments of a run's actions (ids `<base>`, `<base>.<p>2`, ...; `p` = 's', or 'f' for a failed run). */
function segmentsOf(actions: CompileInput['actions'], ctx: CompileContext, domain: string, base: string, p: '' | 'f', taskId: string): { drafts: LearnedDraft[]; stops: DraftFile['stops'] } {
  const drafts: LearnedDraft[] = [];
  const stops: DraftFile['stops'] = [];
  for (let i = 0, seg = 1; i < actions.length && drafts.length < MAX_SEGMENTS && seg <= 10; seg++) {
    const built = buildSteps(actions.slice(i), ctx, { truncate: true });
    if (!built.ok) break; // (truncate mode never rejects)
    let steps = built.steps;
    if (steps[0]?.kind !== 'goto') {
      // only the run's first segment can start without a navigation: on the page the run started on
      const c = i === 0 ? cleanUrl(actions[0].urlBefore ?? '', ctx) : null;
      steps = c?.ok ? [{ kind: 'goto', url: c.url, post: urlPost(actions[0].urlBefore, ctx) }, ...steps] : [];
    }
    // a flow ends on its last checked step (never on half a form)
    let last = -1;
    steps.forEach((s, j) => { if (s.kind !== 'goto' && hasCheck(s)) last = j; });
    steps = steps.slice(0, last + 1);
    if (checkedSteps(steps) >= 2) {
      // segment n of the run (by position, so the ids stay put when an earlier segment is dropped); "." never occurs
      // in an intent, so "suite-cart.s2" can't be another suite flow's id
      // P2 M3: a failed run's segments are `<base>.f1`, `.f2`, ... (never the id of a passing run's flow)
      const id = flowIdOf(domain, p === 'f' ? `${base}.f${seg}` : seg > 1 ? `${base}.s${seg}` : base);
      const fs2 = finishSteps(steps);
      const d: LearnedDraft = {
        id, domain: safeSegment(domain), intent: base, params: paramsOf(fs2), steps: fs2,
        ...(fs2.some((s) => (s as { finalPay?: boolean }).finalPay) ? { stopBefore: 'payment' as const } : {}),
        note: '', status: 'candidate', provenance: { taskIds: [taskId] }, learnedFrom: 'explore',
        ...(seg === 1 && !built.stopped ? { complete: true } : {}), // P2 I3: the whole run compiled (a cached re-run may stand in for it)
      };
      d.note = noteOf(d);
      drafts.push(d);
    }
    if (!built.stopped) break;
    const stopAt = i + built.stopped.step;
    stops.push({ code: built.stopped.code, step: stopAt, ...(built.stopped.kind ? { kind: built.stopped.kind } : {}) });
    const next = actions.findIndex((a, j) => j > stopAt && a.short === 'navigate');
    if (next < 0) break;
    i = next;
  }
  return { drafts, stops };
}

// ---------------------------------------------------------------- CLI side

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const bare = (s: FlowStep): StepDraft => { const { id: _i, label: _l, ...rest } = s; void _i; void _l; return rest as StepDraft; };

/** Wait for the daemon to write a task's draft (it compiles at task end). */
async function waitDraft(taskId: string, ms: number): Promise<DraftFile | null> {
  for (const until = Date.now() + ms; ;) {
    const d = readDraft<DraftFile>(taskId);
    if (d || Date.now() >= until) return d;
    await sleep(250);
  }
}

/** Every version of every flow on the site, for the dedupe. */
function siteSteps(domain: string): FlowStep[][] {
  return listFlows(domain).filter((s) => s.domain === domain).flatMap((s) => loadVersions(s.id).map((f) => f.steps));
}

const brokeSince = (id: string, version: number) => {
  const r = loadMeta(id).runs[String(version)];
  return !!r?.lastFail && (!r.lastOk || r.lastFail > r.lastOk);
};

/** One draft -> a saved candidate (or why not). */
export function promoteDraft(d: LearnedDraft): { saved?: LearnedFlow; skipped?: string } {
  const fin = withSetup(d.steps.map(bare), d.domain, d.id);
  const steps = finishSteps(fin.steps);
  if (checkedSteps(steps) < 2) return { skipped: `${d.id}: fewer than 2 checked steps after its setup` };
  if (siteSteps(d.domain).some((s) => sameSteps(s, steps))) return { skipped: `${d.id}: the same steps are already learned` };
  const versions = loadVersions(d.id);
  const verified = [...versions].reverse().find((f) => f.status === 'verified');
  if (verified && !brokeSince(d.id, verified.version)) return { skipped: `${d.id}: has verified v${verified.version} (kept)` };
  const newest = versions[versions.length - 1];
  if (newest && newest.status !== 'verified' && !verified && checkedSteps(newest.steps) >= checkedSteps(steps))
    return { skipped: `${d.id}: candidate v${newest.version} already checks as much` };
  if (matchesRejected(d.id, steps) !== null || matchesPending(d.id, steps) !== null) return { skipped: `${d.id}: equals a reviewed version` };
  const parent = verified ?? newest;
  const { needsSetup: _n, setup: _s, ...rest } = d;
  void _n; void _s;
  const draft: LearnedDraft = {
    ...rest, status: 'candidate', learnedFrom: 'explore', steps, params: paramsOf(steps), ...(fin.needsSetup ? { needsSetup: fin.needsSetup } : {}), ...(fin.setup ? { setup: fin.setup } : {}),
    provenance: { taskIds: d.provenance.taskIds, ...(parent ? { parent: { id: parent.id, version: parent.version } } : {}) },
    // a change to an approved flow is reviewed (E3), like any relearn
    ...(parent && hasApprovedAncestor(parent.id, parent.version) ? { review: makeReview({ from: parent.version, old: parent.steps, neu: steps, how: 'relearn', ...(d.provenance.taskIds[0] ? { taskId: d.provenance.taskIds[0] } : {}), redact: (s) => s }) } : {}),
  };
  const extra = fin.setup ? `\nSetup: the first ${fin.setup.steps} steps come from ${fin.setup.from.id} v${fin.setup.from.version}.`
    : fin.needsSetup ? `\nNeeds setup: ${fin.needsSetup.reason}.` : '';
  draft.note = noteOf(draft) + extra;
  const saved = saveNewVersion(draft, (v) => noteOf({ ...draft, version: v }) + extra + '\n') as LearnedFlow;
  return { saved };
}

/** The last stored snapshot of a task (AUTOPILOT_HOME/tasks.jsonl). */
function storedTask(taskId: string, file = paths.tasks): { params?: Record<string, unknown>; data?: unknown; flowId?: string } | undefined {
  let last: { params?: Record<string, unknown>; data?: unknown; flowId?: string } | undefined;
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (!line.includes(taskId)) continue;
      try { const t = JSON.parse(line); if (t?.id === taskId) last = t; } catch { /* partial */ }
    }
  } catch { /* no table */ }
  return last;
}

type VerifyData = { verify?: { flowId?: string; version?: number; ok?: boolean; done?: number; of?: number; strong?: number; freshFailed?: boolean; stoppedBeforePayment?: boolean } };

/** Mark a learned flow verified after a verify replay that passed: fresh start, every step from step 1, >= 2 checks. */
export function promoteReplay(taskId: string, tasksFile?: string): { verified?: string; skipped?: string } {
  const t = storedTask(taskId, tasksFile);
  const v = (t?.data as VerifyData | undefined)?.verify;
  if (!t || !v?.flowId || typeof v.version !== 'number') return { skipped: `${taskId}: no replay result stored` };
  const key = `${v.flowId} v${v.version}`;
  // a verify pass is a successful replay: the version is trusted from now on (a later redirect is a fail, not a
  // precondition), whether or not it is verified below
  if (v.ok) recordRun(v.flowId, v.version, true);
  if (!t.params?.verifyFresh || v.freshFailed) return { skipped: `${key}: not replayed from a clean start` };
  if (!v.ok || v.done !== v.of || v.stoppedBeforePayment) return { skipped: `${key}: not every step ran` };
  if ((v.strong ?? 0) < MIN_STRONG_CHECKS) return { skipped: `${key}: ${v.strong ?? 0} check(s) held (needs ${MIN_STRONG_CHECKS})` };
  if (fromFailedRun(v.flowId)) return { skipped: `${key}: learned from a run that did not pass (a replay on the same build would only confirm it)` }; // P2 M3
  return markVerified(v.flowId, v.version, 'replay') ? { verified: key } : { skipped: `${key}: not verified (a pending reviewed change needs the user)` };
}

/** Task ids already handled in this process (a flow fires the hook once, even if two runners settle it). */
const handled = new Set<string>();

type Row = { status?: string; unverified?: boolean; tier?: string; verdict?: string; taskIds?: string[]; attempts?: { taskId?: string; status?: string }[] };

/**
 * P2 H2 hook, called once at the end of a suite run (SuiteRun) and a verify run (VerifyRun). Never throws.
 * Suite rows that passed and verify explore rows that passed: their drafts become candidate flows. Verify learned rows
 * that passed: the replayed version is verified when the replay was fresh, complete and checked.
 */
export async function onFlowPassed(run: unknown, o: { waitMs?: number; log?: (s: string) => void; tasksFile?: string } = {}):
  Promise<{ saved: string[]; verified: string[]; resolved: string[]; notes: string[] }> {
  const out = { saved: [] as string[], verified: [] as string[], resolved: [] as string[], notes: [] as string[] };
  const log0 = o.log ?? ((s: string) => process.stderr.write(`[learn] ${s}\n`));
  // P2 M3: also kept in AUTOPILOT_HOME/logs/learn.log (flow ids and reason codes only, never values)
  const log = (s: string) => { log0(s); try { fs.mkdirSync(path.join(paths.home, 'logs'), { recursive: true }); fs.appendFileSync(path.join(paths.home, 'logs', 'learn.log'), `${new Date().toISOString()} ${s}\n`); } catch { /* best effort */ } };
  try {
    const r = (run ?? {}) as { flows?: Row[]; rows?: Row[] };
    const explored: string[] = [];
    const replayed: string[] = [];
    // a pass that rests only on the operator's report (a suite with no code checks, like the bench's) is learned
    // too: the result is only a candidate, and it is verified only by a fresh replay whose own code checks hold
    const once = (id: string) => { if (handled.has(id)) return false; handled.add(id); return true; };
    for (const row of r.flows ?? []) if (row.status === 'pass') for (const a of row.attempts ?? []) if (a.status === 'pass' && a.taskId && once(a.taskId)) explored.push(a.taskId);
    // P2 M3: a suite attempt that failed (an app finding; the runner passes only those whose safety checks held) learns
    // its segments from before its first failed report, as `.f<n>` candidates (never complete, never replay-verified)
    const failedRun = new Set<string>();
    for (const row of r.flows ?? []) if (row.status === 'fail') for (const a of row.attempts ?? []) if (a.status === 'fail' && a.taskId && once(a.taskId)) { explored.push(a.taskId); failedRun.add(a.taskId); }
    for (const row of r.rows ?? []) {
      if (row.verdict !== 'pass') continue;
      const last = row.taskIds?.[row.taskIds.length - 1];
      if (row.tier === 'explore') explored.push(...(row.taskIds ?? []).filter(once));
      else if (row.tier === 'learned' && last && once(last)) replayed.push(last);
    }
    const domains = new Set<string>();
    if (explored.length || replayed.length) log(`hook: ${explored.length} run(s) to learn from (${failedRun.size} failed), ${replayed.length} replay(s)`); // P2 M3
    for (const id of replayed) {
      const p = promoteReplay(id, o.tasksFile);
      if (p.verified) { out.verified.push(p.verified); domains.add(p.verified.split('/')[0]); } else if (p.skipped) out.notes.push(`not verified: ${p.skipped}`);
    }
    // one shared wait: the daemon writes every exploring run's draft (empty when nothing compiled) at its task end
    // (no wait for a task this home's daemon never ran: tests with a fake daemon, an older daemon's tasks)
    // P2 M3: up to 30 s (was 5 s): the live cart run's draft landed after the hook stopped waiting, and nothing was learned
    const files = await Promise.all(explored.map((id) => waitDraft(id, storedTask(id, o.tasksFile) ? (o.waitMs ?? 30_000) : 0)));
    for (const [k, taskId] of explored.entries()) {
      const file = files[k];
      if (!file) { out.notes.push(`no learned draft for task ${taskId} (the daemon wrote none: no replayable steps, or it was too slow)`); continue; }
      // P2 I3: the run passed: its held test values become the origin's fixtures (append-only; a clash keeps the old value
      // and the drafts that need the new one are not learned)
      const list = failedRun.has(taskId) ? file.failDrafts ?? [] : file.drafts; // P2 M3
      const fxOk = list.length ? commitPending(taskId) : (dropPending(taskId), true);
      for (const d of list) {
        if (!fxOk && JSON.stringify(d.steps).includes('{{fixture:')) { out.notes.push(`not learned: ${d.id}: a test value name now means another value`); continue; } // P2 I3
        const p = promoteDraft(d);
        if (p.saved) {
          domains.add(p.saved.domain);
          out.saved.push(`${p.saved.id} v${p.saved.version}${p.saved.setup ? ' (with setup)' : p.saved.needsSetup ? ' (needs setup)' : ''}`);
        } else if (p.skipped) out.notes.push(`not learned: ${p.skipped}`);
      }
      dropDraft(taskId);
    }
    for (const dom of domains) out.resolved.push(...resolvePendingSetups(dom));
    for (const s of out.saved) log(`learned ${s} (candidate)`);
    for (const s of out.verified) log(`verified ${s} (fresh replay, every step, ${MIN_STRONG_CHECKS}+ checks)`);
    for (const s of out.resolved) log(`setup found for ${s} (new candidate version)`);
    for (const s of out.notes) log(s);
  } catch (e) {
    out.notes.push(`learning hook failed: ${(e as Error).message}`);
    try { log(out.notes[out.notes.length - 1]); } catch { /* ignore */ }
  }
  return out;
}

export type { StepDraft };
