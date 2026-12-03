// P2 E1: the daemon side of `autopilot verify`: a task runner (server/runtime.ts registerRunner, like hands mode) that
// replays ONE learned flow with no model at all. It claims tasks with intent "verify-replay" from the CLI, calls the
// replay engine directly through its own BrowserGuard (same gate, vault and purchase rules as the operator), and returns
// the full ReplayResult as task data. Strict by construction: no flow_repair, no relearning (the recorder compiles only
// after finish_task, which never runs here), no run stats and no "verified" marks: verify never changes a flow.
// Imported once from server/plugins.ts.
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import type { Flow, FlowStep, Locator } from '../../contracts/flow.js';
import type { WriteOutcome } from '../../contracts/verdict.js';
import type { Bus, Redactor, TaskControl, TaskStats } from '../types.js';
import { BROWSER, paths } from '../config.js';
import { createGate } from '../gate.js';
import { createBrowserGuard, type BrowserGuardImpl } from '../guard.js';
import { getBrowserHost } from '../browser-host.js';
import { callHooks } from '../hooks.js';
import { pageDomain } from '../purchase.js';
import { onRuntime, registerRunner, type TaskRunner } from '../runtime.js';
import { loadFlow } from '../learn/store.js';
import { pickPage, runFlow, writeOutcomeOf, type ReplayResult } from '../learn/replay.js';
import { readProfileEntries, resolveNonSecret } from '../learn/placeholders.js';
import { logError } from '../log.js';

export const VERIFY_INTENT = 'verify-replay';

/** What the task's data carries back to the CLI (redacted by the TaskManager on finish). */
export type VerifyReplayData = {
  verify: {
    flowId: string; version: number; status: Flow['status'];
    ok: boolean; done: number; of: number; strong: number;
    failedIndex?: number; failedStep?: { id: string; label: string; kind: FlowStep['kind'] };
    reason?: string; code?: string; acted?: boolean; denied?: boolean; stoppedBeforePayment?: boolean;
    write: WriteOutcome;
    /** Code check after a flow that ends on a form: the form's submit button is there, visible and enabled.
     * error: the check itself could not run (never a verdict on the app). */
    submit?: { ok: boolean; note: string; error?: boolean };
    /** A clean start was asked for and could not be made (the replay ran on the existing state). */
    freshFailed?: boolean;
    url: string;
    screens: string[];
    ms: number;
  };
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isLocalOrigin = (o: string) => { try { return /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$|\.localhost$|\.test$/i.test(new URL(o).hostname); } catch { return false; } };
const FORM_CONTROL = /^(radio|checkbox|switch|combobox|textbox|searchbox|spinbutton|option|listbox)$/;

/** After a flow that ends by filling a form: does that form still have a usable submit button? Never clicks it. */
export async function submitCheck(page: Page, step: FlowStep | undefined, resolve: (s: string) => string): Promise<{ ok: boolean; note: string; error?: boolean } | undefined> {
  if (!step || !('target' in step) || !step.target) return undefined;
  // the flow ends on a form: its last step typed, selected or ticked a form control
  if (step.kind !== 'fill' && step.kind !== 'select' && !(step.kind === 'click' && FORM_CONTROL.test(step.target.role))) return undefined;
  const t: Locator = step.target;
  if (t.frames.length > 1) return undefined; // inside an iframe (a payment field): not ours to judge
  try {
    const field = page.getByRole(t.role as Parameters<Page['getByRole']>[0], { name: resolve(t.name), ...(t.exact ? { exact: true } : {}) }).nth(t.nth ?? 0);
    if (!(await field.count())) return { ok: false, note: `the last field (${t.role} “${resolve(t.name)}”) is gone` };
    const form = field.locator('xpath=ancestor::form[1]');
    if (!(await form.count())) return undefined; // not in a <form>: nothing to say
    const buttons = form.locator('button[type="submit"], button:not([type]), input[type="submit"], input[type="image"]');
    const n = await buttons.count();
    if (!n) return { ok: false, note: 'the form has no submit button' };
    for (let i = 0; i < Math.min(n, 10); i++) {
      const b = buttons.nth(i);
      if ((await b.isVisible().catch(() => false)) && (await b.isEnabled().catch(() => false)) && (await b.getAttribute('aria-disabled').catch(() => null)) !== 'true')
        return { ok: true, note: `submit button ${JSON.stringify(((await b.textContent().catch(() => '')) ?? '').trim().slice(0, 60))} is enabled` };
    }
    return { ok: false, note: `the form's submit button is ${n === 1 ? 'disabled or hidden' : `missing or disabled (${n} found, none usable)`}` };
  } catch (e) {
    return { ok: false, error: true, note: `could not check the form: ${(e as Error).message.slice(0, 120)}` };
  }
}

export function createVerifyRunner(deps: { bus: Bus; redactor: Redactor }): TaskRunner {
  const { bus, redactor } = deps;
  let current: TaskControl | null = null;
  const gate = createGate(() => ({ home: paths.home, ctl: current, careful: false, bus }));
  let guard: BrowserGuardImpl | null = null;
  const getGuard = () => (guard ??= createBrowserGuard({ gate, redactor, getCtl: () => current, getDomain: () => pageDomain(current?.task.id) }));

  async function replayOnce(ctl: TaskControl): Promise<{ data?: VerifyReplayData; error?: string }> {
    const t = ctl.task;
    const version = Number((t.params as Record<string, unknown> | undefined)?.verifyVersion);
    const raw = ((t.params as Record<string, unknown> | undefined)?.verifyParams ?? {}) as Record<string, unknown>;
    const params: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) if (/^[a-z][a-z0-9_]{0,30}$/i.test(k) && (typeof v === 'string' || typeof v === 'number') && !/[{}\r\n]/.test(String(v))) params[k] = String(v).slice(0, 200);
    const flow = t.flowId && Number.isInteger(version) ? loadFlow(t.flowId, version) : null;
    if (!flow) return { error: `learned flow ${t.flowId ?? '?'} v${version} not found or not validly signed` };
    if (BROWSER !== 'playwright') return { error: 'learned replay needs the Autopilot (Playwright) browser; this home uses another browser mode' };
    const missing = flow.params.filter((p) => p.required && !params[p.name]).map((p) => p.name);
    if (missing.length) return { error: `missing flow params: ${missing.join(', ')}` };
    const started = Date.now();
    const g = getGuard();
    const profile = readProfileEntries();
    const resolve = (s: string) => resolveNonSecret(s, { params, profile, domain: flow.domain });
    // A fresh start for the app under test (local targets only, the CLI decides): clear the origin's cookies and storage
    // in Autopilot's own browser profile, so a cart or session left by an earlier run cannot change the result.
    // A new tab too (sessionStorage is per tab); it is the newest page, so the replay picks it, and it is closed after.
    const fresh = (t.params as Record<string, unknown> | undefined)?.verifyFresh;
    const startOrigin = (() => { const g0 = flow.steps.find((s) => s.kind === 'goto'); try { return g0 && g0.kind === 'goto' ? new URL(g0.url).origin : ''; } catch { return ''; } })();
    let freshPage: Page | undefined;
    let freshFailed = false;
    // only the flow's own start origin, and only a local one: a task can never wipe another site's state
    // P2 G1 (S6): never in the user's real Chrome (it would wipe their own cookies and storage for that site)
    const realChrome = await import('../real-chrome.js').then((m) => m.realChromeConsented()).catch(() => true);
    if (typeof fresh === 'string' && realChrome) freshFailed = true;
    else if (typeof fresh === 'string' && fresh === startOrigin && isLocalOrigin(fresh)) {
      try {
        const ctx = await getBrowserHost().context();
        freshPage = await ctx.newPage();
        const cdp = await ctx.newCDPSession(freshPage);
        await cdp.send('Storage.clearDataForOrigin', { origin: fresh, storageTypes: 'cookies,local_storage,indexeddb,websql,cache_storage,service_workers' });
        await cdp.detach().catch(() => {});
      } catch (e) { freshFailed = true; logError('verify', 'could not start from a clean state', e); }
    } else if (fresh !== undefined) freshFailed = true;
    try {
      bus.emit({ t: 'replay', taskId: t.id, flowId: flow.id, version: flow.version, state: 'start', step: 0, of: flow.steps.length });
      const r: ReplayResult = await runFlow(flow, params, {
        guard: g, ctl, bus, context: () => getBrowserHost().context(), profile,
        redact: (s) => redactor.redact(s), isCurrent: () => current === ctl,
      }, 0);
      let page: Page | undefined;
      try { page = await pickPage(await getBrowserHost().context(), t.id); } catch { /* browser gone */ }
      const submit = r.ok && !r.stoppedBeforePayment && page ? await submitCheck(page, flow.steps[flow.steps.length - 1], resolve) : undefined;
      const screens: string[] = [];
      if (page && (!r.ok || submit?.ok === false || process.env.AUTOPILOT_VERIFY_SCREENS === 'all') && !g.suppressFrame(undefined)) {
        try {
          const dir = path.join(paths.runs, t.id.replace(/[^a-z0-9_-]/gi, '_'));
          fs.mkdirSync(dir, { recursive: true });
          const file = path.join(dir, `verify-${r.ok ? 'end' : `step${(r.failedIndex ?? 0) + 1}`}.jpg`);
          const jpeg = await page.screenshot({ type: 'jpeg', quality: 60, timeout: 4000 });
          fs.writeFileSync(file, jpeg);
          screens.push(file);
        } catch (e) { logError('verify', 'screenshot failed', e); }
      }    bus.emit({ t: 'replay', taskId: t.id, flowId: flow.id, version: flow.version, state: r.ok ? 'done' : 'abandoned', step: r.ok ? r.done : (r.failedIndex ?? 0) + 1, of: r.of });
    const code = r.reason ? r.reason.split(':')[0] : undefined;
    const data: VerifyReplayData = {
      verify: {
        flowId: flow.id, version: flow.version, status: flow.status, ok: r.ok, done: r.done, of: r.of,
        strong: r.outcomes.filter((o) => o.ok && o.strong).length,
        ...(r.failedIndex !== undefined ? { failedIndex: r.failedIndex } : {}),
        ...(r.failedStep ? { failedStep: { id: r.failedStep.id, label: r.failedStep.label, kind: r.failedStep.kind } } : {}),
        ...(r.reason ? { reason: r.reason.slice(0, 300) } : {}), ...(code ? { code } : {}),
        ...(r.acted ? { acted: true } : {}), ...(r.denied ? { denied: true } : {}), ...(r.stoppedBeforePayment ? { stoppedBeforePayment: true } : {}),
        write: writeOutcomeOf(r), ...(submit ? { submit } : {}), ...(freshFailed ? { freshFailed: true } : {}), url: r.url.replace(/[?].*$/, ''), screens, ms: Date.now() - started,
      },
    };
    return { data };
    } finally {
      if (freshPage && !freshPage.isClosed()) {
        try { if (freshPage.context().pages().length > 1) await freshPage.close(); } catch { /* gone */ }
      }
    }
  }

  return {
    claims: (task) => task.intent === VERIFY_INTENT && !!task.flowId,
    async run(ctl) {
      current = ctl;
      const started = Date.now();
      getGuard().reset(ctl.task.id);
      callHooks('onTaskStart', ctl);
      try {
        const { data, error } = await replayOnce(ctl);
        if (ctl.signal.aborted) return;
        if (error || !data) { ctl.fail(error ?? 'replay did not run'); return; }
        const v = data.verify;
        const summary = v.ok
          ? `Replayed ${v.flowId} v${v.version}: ${v.done}/${v.of} steps, ${v.strong} check(s) held${v.submit ? `; ${v.submit.note}` : ''}.`
          : `Replay of ${v.flowId} v${v.version} stopped at step ${(v.failedIndex ?? 0) + 1}/${v.of}: ${v.reason ?? 'failed'}.`;
        ctl.finish(redactor.redact(summary), data, { ms: Date.now() - started, modelCalls: 0 });
      } catch (e) {
        logError('verify', 'replay crashed', e);
        if (!ctl.signal.aborted) ctl.fail(`verify replay crashed: ${(e as Error).message}`);
      } finally {
        getGuard().reset(ctl.task.id);
        const stats: TaskStats = { ms: Date.now() - started, modelCalls: 0 };
        try { callHooks('onTaskEnd', ctl.task, stats); } catch (e) { logError('verify', 'task end hooks', e); }
        if (current === ctl) current = null;
      }
    },
    async interrupt() { await sleep(0); }, // runFlow checks ctl.signal before and during every step
  };
}

if (!process.env.AUTOPILOT_VERIFY_NO_REGISTER) {
  onRuntime(({ bus, redactor }) => { registerRunner(createVerifyRunner({ bus, redactor })); });
}
