// P2 B2: learn and replay. Registers the TaskHooks (server/hooks.ts): the recorder (tool use/result), the compiler (task
// end), the known-flow prompt line, and the flow_run / flow_repair internal tools. Imported once from server/plugins.ts.
import { registerHooks } from '../hooks.js';
import type { BrowserGuard, Bus, Redactor, TaskControl } from '../types.js';
import { approvedPurchases } from '../purchase.js';
import { buildSteps, compileFlow, finishSteps, noteOf, paramsOf, sameSteps } from './compile.js';
import { readProfileEntries } from './placeholders.js';
import { actionsSince, dropRecording, notePurchase, onToolResult, onToolUse, recording } from './recorder.js';
import { forgetTask } from './replay.js';
import { dropLearnState, flowForTask, flowTools, learnState, promptLine, strictTask } from './tools.js';
import { hasApprovedAncestor, loadFlow, logRejection, markVerified, pickVersion, saveNewVersion } from './store.js';
import { makeReview, matchesPending, matchesRejected, reviewLine, trimCommon } from './review.js'; // P2 E3

export { markVerified } from './store.js';

/** Learn hooks need the bus and redactor (from the internal tools' deps, built per operator session). */
let shared: { bus?: Bus; redactor?: Redactor } = {};
const log = (...a: unknown[]) => console.error('[learn]', ...a);

import { MIN_STRONG_CHECKS, compileExplore, isExploring } from './explore.js'; // P2 H2
import { carryExtras, withSetup, type LearnedDraft } from './setup.js'; // P2 H2
import { readDraft, saveDraft } from './store.js'; // P2 H2
import { commitSink, fixtureSink, holdFixtures } from './fixtures.js'; // P2 I3
import { flowStartUrl } from './cache.js'; // P2 I3
import { dropFresh, freshBefore, startFresh } from './fresh.js'; // P2 M3
export { MIN_STRONG_CHECKS };

async function taskEnded(task: { id: string; state: string; goal: string; intent?: string; params?: Record<string, unknown> }) {
  const rec = recording(task.id);
  const st = learnState(task.id);
  try {
    if (task.state !== 'done') return;
    // a later, code-checked successful replay verifies that version
    for (const r of st.replays) {
      if (r.fromStart && r.complete && r.strong >= MIN_STRONG_CHECKS) {
        const f = loadFlow(r.flowId, r.version);
        // P2 E3: 'replay' never approves a reviewed change that is pending (the user or an eval must)
        if (f && f.status !== 'verified' && markVerified(r.flowId, r.version, 'replay')) {
          shared.bus?.emit({ t: 'toast', level: 'info', text: `Flow ${r.flowId} v${r.version} is now verified (replayed with every check passing).` });
        }
      }
    }
    if (!rec.finishCalled) return;
    if (Array.isArray(task.params?.leanSections)) return; // P2 H3: a lean session walks several flows: not one learnable flow
    await Promise.all(rec.work);
    const redact = (s: string) => shared.redactor?.redact(s) ?? s;
    if (st.strict && (st.strictFailed || st.failed)) return; // P2 E3: strict replay never relearns a failed flow
    if (st.failed) {
      // A replay failed and the model finished the task by hand without flow_repair: the flow's steps before the
      // failure plus what the model did after it become a new candidate version (so a broken flow gets relearned).
      const f = st.failed;
      const tail = actionsSince(task.id, f.seq);
      const sink = fixtureSink(flowStartUrl(f.flow), task.id); // P2 I3: made-up values on a local test host
      const built = buildSteps(tail, { domain: f.flow.domain, params: f.params, profile: readProfileEntries(), redact, ...(f.params.item ? { item: f.params.item } : {}), ...(sink ? { fixtures: sink } : {}) });
      if (!built.ok || !built.steps.length) { log(`no fallback version for ${f.flow.id}: ${built.ok ? 'no actions' : built.code}`); return; }
      // the model started over with a navigation: its own actions are the whole flow
      const kept = built.steps[0].kind === 'goto' ? []
        : f.flow.steps.slice(0, f.acted ? f.index + 1 : f.index).map(({ id: _i, label: _l, ...rest }) => rest as never);
      const steps = finishSteps([...kept, ...built.steps]);
      if (matchesRejected(f.flow.id, steps) !== null) { log(`relearn of ${f.flow.id} equals a rejected version; not saved`); return; } // P2 E3
      const dup = matchesPending(f.flow.id, steps); // P2 E3: the same change is already waiting for review
      if (dup !== null) { log(`relearn of ${f.flow.id} equals pending v${dup}; not saved again`); return; }
      const d = trimCommon(f.flow.steps, steps); // P2 E3: the change the user reviews
      const draft = {
        id: f.flow.id, domain: f.flow.domain, intent: f.flow.intent, params: paramsOf(steps), steps,
        ...(f.flow.stopBefore || (steps.some((s) => (s as { finalPay?: boolean }).finalPay) && !rec.purchaseApproved) ? { stopBefore: 'payment' as const } : {}),
        note: '', status: 'candidate' as const, ...carryExtras(f.flow), // P2 H2
        provenance: { taskIds: [...new Set([...f.flow.provenance.taskIds, task.id])], parent: { id: f.flow.id, version: f.flow.version } },
        // P2 E3: a change to an approved flow is reviewed; a flow nobody approved yet stays a plain candidate
        ...(hasApprovedAncestor(f.flow.id, f.flow.version) ? { review: makeReview({ from: f.flow.version, old: d.old, neu: d.neu, how: 'relearn', taskId: task.id, redact }) } : {}),
      };
      draft.note = noteOf(draft);
      if (!commitSink(sink)) { log(`no fallback version for ${f.flow.id}: a test value name now means another value`); return; } // P2 I3
      const saved = saveNewVersion(draft, (v) => noteOf({ ...draft, version: v }) + `\n\nRelearned from v${f.flow.version} after step ${f.index + 1} failed (pending review).\n`);
      shared.bus?.emit({ t: 'toast', level: 'info', text: `Relearned ${saved.id} v${saved.version} (candidate${saved.review ? `, ${reviewLine(saved)}` : ''}) after a failed replay.${saved.review ? ` Review: autopilot flows diff ${saved.id}@v${saved.version}` : ''}` });
      return;
    }
    if (rec.usedFlow) return; // replayed tasks don't compile again; repairs saved their own version
    // P2 H2: an exploring run (suite flow, verify-explore) compiles into a draft; the CLI's onFlowPassed makes it a
    // candidate only if the run passed its checks
    if (isExploring(task.intent)) {
      const inp = { taskId: task.id, goal: task.goal, intent: task.intent, params: task.params, actions: rec.actions, purchaseApproved: false, profile: readProfileEntries(), redact };
      const legacy = compileFlow({ ...inp, intent: task.intent }); // what the all-or-nothing compile says (before/after log)
      const h2 = compileExplore(inp); // P2 I3: what H2's compile (no fixtures) says, for the before/after log
      const ex = compileExplore({ ...inp, fixtures: true, ...(rec.failSeq !== undefined ? { failSeq: rec.failSeq } : {}) }); // P2 I3: made-up values on a local test host -> fixtures; P2 M3: failSeq
      // P2 M3: a run that asked for a clean start and did not get one before its first action is never complete (cacheable)
      if (ex.ok && freshBefore(task.id, rec.actions.find((a) => a.ok)?.at) === false) { for (const d of ex.file.drafts) delete (d as { complete?: boolean }).complete; log(`clean start of ${task.id} missing or late: not complete`); }
      if (ex.ok) holdFixtures(ex.fixtures); // P2 I3: committed by onFlowPassed when the run passed
      log(`fixtures for ${task.id}: ${ex.ok ? `${Object.keys(ex.fixtures?.added ?? {}).length} new name(s) [${Object.keys(ex.fixtures?.added ?? {}).join(', ')}]` : '-'}; without fixtures: ${h2.ok ? `${h2.file.drafts.length} segment(s) [${h2.file.drafts.map((d) => `${d.id} ${d.steps.length} steps`).join(', ')}]` : h2.code}`); // P2 I3: names only, never values
      if (!ex.ok) { // an empty draft: the CLI hook need not wait for one
        saveDraft(task.id, { taskId: task.id, domain: '', at: new Date().toISOString(), drafts: [], stops: [{ code: ex.code, step: 0 }] });
        log(`no draft from ${task.id}: ${ex.code} (old compile: ${legacy.ok ? 'ok' : legacy.code})`);
        return;
      }
      saveDraft(task.id, ex.file);
      log(`draft from ${task.id} (${task.intent}): ${ex.file.drafts.length} segment(s) [${ex.file.drafts.map((d) => `${d.id} ${d.steps.length} steps`).join(', ')}]` +
        `${ex.file.stops.length ? `; stopped at ${ex.file.stops.map((x) => `${x.code}@${x.step}${x.kind ? `/${x.kind}` : ''}`).join(', ')}` : ''}` +
        `; old compile: ${legacy.ok ? `ok (${legacy.draft.steps.length} steps)` : `${legacy.code}@${legacy.step ?? '-'}${legacy.kind ? `/${legacy.kind}` : ''}`}`);
      return;
    }
    const res = compileFlow({
      taskId: task.id, goal: task.goal, intent: task.intent, params: task.params, actions: rec.actions,
      purchaseApproved: rec.purchaseApproved, profile: readProfileEntries(), redact, fixtures: true, // P2 I3
    });
    if (!res.ok) {
      if (res.code !== 'no_actions') logRejection({ taskId: task.id, code: res.code, step: res.step, kind: res.kind });
      log(`no flow learned from ${task.id}: ${res.code} (${res.reason})`);
      return;
    }
    { // P2 H2: a clean start: setup prefix from another flow of the site, or needsSetup with the reason
      const fin = withSetup(res.draft.steps.map(({ id: _i, label: _l, ...r }) => r as never), res.draft.domain, res.draft.id);
      if (fin.setup || fin.needsSetup) {
        const steps = finishSteps(fin.steps);
        Object.assign(res.draft as LearnedDraft, { steps, params: paramsOf(steps), ...(fin.setup ? { setup: fin.setup } : {}), ...(fin.needsSetup ? { needsSetup: fin.needsSetup } : {}) });
        res.draft.note = noteOf(res.draft);
      }
    }
    const latest = pickVersion(res.draft.id);
    if (latest && sameSteps(latest.steps, res.draft.steps)) { log(`flow ${res.draft.id} unchanged (v${latest.version})`); return; }
    if (latest && matchesRejected(res.draft.id, res.draft.steps) !== null) { log(`flow ${res.draft.id} equals a rejected version; not saved`); return; } // P2 E3
    if (latest && matchesPending(res.draft.id, res.draft.steps) !== null) { log(`flow ${res.draft.id} equals a pending version; not saved again`); return; } // P2 E3
    // P2 E3: a by-hand run that changes an approved flow is a reviewable change too (never auto-verified by a replay);
    // a flow nobody approved yet stays a plain candidate
    const d = latest && hasApprovedAncestor(latest.id, latest.version) ? trimCommon(latest.steps, res.draft.steps) : null;
    const draft = latest ? { ...res.draft, provenance: { ...res.draft.provenance, parent: { id: latest.id, version: latest.version } },
      ...(d ? { review: makeReview({ from: latest.version, old: d.old, neu: d.neu, how: 'relearn', taskId: task.id, redact }) } : {}) } : res.draft;
    if (!commitSink(res.fixtures)) { log(`no flow learned from ${task.id}: a test value name now means another value`); return; } // P2 I3 // committed right before the save
    const saved = saveNewVersion(draft, (v) => noteOf({ ...draft, version: v }) + '\n');
    shared.bus?.emit({ t: 'toast', level: 'info', text: `Learned flow ${saved.id} v${saved.version} (candidate, ${saved.steps.length} steps${saved.review ? `, ${reviewLine(saved)}` : ''}).` });
    log(`learned ${saved.id} v${saved.version} (${saved.steps.length} steps)`);
  } catch (e) {
    log('task end failed', e);
  } finally {
    // P2 H2: an exploring run that ended without a draft (no finish_task, a replay, a throw) gets an empty one, so the
    // CLI hook does not wait for it
    try { if (isExploring(task.intent) && !readDraft(task.id)) saveDraft(task.id, { taskId: task.id, domain: '', at: new Date().toISOString(), drafts: [], stops: [{ code: 'not_compiled', step: 0 }] }); } catch { /* best effort */ }
    dropRecording(task.id);
    dropLearnState(task.id);
    dropFresh(task.id); // P2 M3
    forgetTask(task.id);
  }
}

registerHooks({
  onTaskStart(ctl: TaskControl) {
    recording(ctl.task.id);
    void startFresh(ctl.task, undefined, () => { const r = recording(ctl.task.id); return r.seq > 0 || r.pending.size > 0; }); // P2 M3: an exploring suite run on a local test host starts from a cleared origin (as its replay will)
    const st = learnState(ctl.task.id);
    // P2 E3: strict replay remembers the approved flow it must replay
    st.ctl = ctl;
    if (strictTask(ctl.task)) {
      st.strict = true;
      try { const f = flowForTask(ctl.task, undefined, true); if (f) st.strictFlow = { id: f.id, version: f.version }; } catch (e) { log('strict flow lookup failed', e); }
    }
  },
  onToolUse(taskId, id, name, input) {
    if (name === 'mcp__autopilot__finish_task') notePurchase(taskId, approvedPurchases(taskId).length > 0);
    onToolUse(taskId, id, name, input);
  },
  // P2 E3: checked inside finish_task itself (no race with the hook stream): a strict task may not finish without a
  // complete replay of the approved version it was given (no silent by-hand heal)
  finishVeto(taskId) {
    const st = learnState(taskId);
    if (!st.strict) return null;
    if (st.strictFailed) return st.strictFailed;
    const want = st.strictFlow;
    if (want && !st.replays.some((r) => r.flowId === want.id && r.version === want.version && r.complete && r.fromStart))
      return `strict replay: the known flow ${want.id} v${want.version} was not replayed (no heal)`;
    return null;
  },
  onToolResult(taskId, id, block) { onToolResult(taskId, id, block); },
  onTaskEnd(task) { void taskEnded(task); },
  promptLines(task) { return promptLine(task); },
  internalTools(deps: unknown) {
    const d = deps as { bus: Bus; redactor: Redactor; getCtl: () => TaskControl | null; guard?: BrowserGuard };
    shared = { bus: d.bus, redactor: d.redactor };
    return flowTools({ bus: d.bus, redactor: d.redactor, getCtl: d.getCtl, ...(d.guard ? { guard: d.guard } : {}) });
  },
});
