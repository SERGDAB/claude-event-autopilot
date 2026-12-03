// P2 B2: the replay engine. Runs a Flow's steps on the shared browser page with Playwright locators. Every step is first
// put through BrowserGuard.pre as a synthetic Playwright MCP call (so approvals, dry runs, the purchase gate and
// vault/card substitution apply exactly as for the model) and its result through BrowserGuard.post (page URL tracking,
// payment-page hiding, file sweeps). Only non-secret placeholders (task, profile, inbox) are resolved here; vault and
// card values exist only inside the guard's updatedInput for the one Playwright call. The first failed step stops the
// run and is returned with a short page excerpt so the model can repair just that step.
import type { BrowserContext, Frame, Locator as PwLocator, Page } from 'playwright-core';
import type { Flow, FlowStep, FrameRef, Locator, Postcondition } from '../../contracts/flow.js';
import type { BrowserGuard, Bus, TaskControl } from '../types.js';
import { domainOf } from '../config.js';
import { approvedPurchase, pageDomain, pageUrl, purchaseGate, siteMatches } from '../purchase.js';
import { callHooks } from '../hooks.js';
import { locatorCode, type Scope } from './locator.js'; // P2 M3: Scope
import { resolveNonSecret, type ProfileEntry } from './placeholders.js';
import { loadMeta } from './store.js'; // P2 H2
import type { LearnedFlow } from './setup.js'; // P2 H2
import { flowStartUrl, recordReplay } from './cache.js'; // P2 I3
import { localOrigin } from './fixture-store.js'; // P2 I3

export const STEP_TIMEOUT_MS = 5000;
/** Tasks in which replay already pressed a final pay step (never twice). */
const paidTasks = new Set<string>();
export const forgetTask = (taskId: string) => { paidTasks.delete(taskId); };
const PLAYWRIGHT = 'mcp__playwright__browser_';

export interface ReplayDeps {
  guard: BrowserGuard;
  ctl: TaskControl;
  bus: Bus;
  context: () => Promise<BrowserContext>;
  profile: ProfileEntry[];
  /** Mask known secrets in text going back to the model. */
  redact: (s: string) => string;
  /** False once this task is no longer the running one (cancelled, timed out, reset): stop without touching shared state. */
  isCurrent?: () => boolean;
  /** P2 I3: strict replay (no heal): a missed step is reported stale (REPLAY_STALE). */
  strict?: boolean;
}

export type StepOutcome = { id: string; ok: boolean; strong: boolean; ms: number };

export type ReplayResult = {
  ok: boolean;
  flowId: string;
  version: number;
  /** Steps completed (1-based count including those before `fromIndex`). */
  done: number;
  of: number;
  fromIndex: number;
  outcomes: StepOutcome[];
  url: string;
  excerpt: string;
  stoppedBeforePayment?: boolean;
  /** Failure: the step and a short reason code + text (our own words, no page or Playwright error text). */
  failedIndex?: number;
  failedStep?: FlowStep;
  reason?: string;
  /** The guard denied the step: not repairable by changing the locator. */
  denied?: boolean;
  /** The failed step's action DID run (only its check or the site check failed): it must not simply be done again. */
  acted?: boolean;
  /** P2 I3: the step cache line (HIT / MISS + reason / pending / model calls saved). */
  cache?: string;
  /** P2 I3: strict replay and a step missed: REPLAY_STALE (no heal, no model call for it). */
  stale?: boolean;
};

/** P2 E1 (WAVE2 item 7): did the replay's last write take effect? An action that ran but whose check failed is
 * "cannot-tell", never "failed": it must not simply be done again (re-read the page first). */
export function writeOutcomeOf(r: Pick<ReplayResult, 'ok' | 'acted' | 'denied'>): import('../../contracts/verdict.js').WriteOutcome {
  return r.ok ? 'done' : r.acted ? 'cannot-tell' : 'failed';
}

class StepError extends Error {
  constructor(public code: string, msg: string, public denied = false) { super(msg); }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const originOf = (u: string) => { try { return new URL(u).origin; } catch { return ''; } };
const canonical = (u: string) => { try { const x = new URL(u); return `${x.origin}${x.pathname}${x.hash}`; } catch { return u; } };

/** The page replay acts on: the one at the task's last seen page URL, else the newest open page. */
export async function pickPage(ctx: BrowserContext, taskId: string): Promise<Page> {
  const pages = ctx.pages().filter((p) => !p.isClosed());
  const want = pageUrl(taskId);
  // P2 E1: the NEWEST page at that URL (an older tab left at the same URL must not take over a replay in a new tab)
  return (want && [...pages].reverse().find((p) => p.url() === want)) || pages[pages.length - 1] || ctx.newPage();
}

/** Resolve the frame chain: each child frame must match the recorded origin (and title/name when recorded). */
async function frameFor(page: Page, frames: FrameRef[], deadline: number): Promise<Frame> {
  let cur = page.mainFrame();
  if (frames[0] && originOf(page.url()) !== frames[0].origin) throw new StepError('wrong_origin', `the page is not on ${frames[0].origin}`);
  for (const f of frames.slice(1)) {
    let found: Frame[] = [];
    for (;;) {
      found = [];
      for (const cf of cur.childFrames()) {
        if (originOf(cf.url()) !== f.origin) continue;
        if (f.title || f.name) {
          const el = await cf.frameElement().catch(() => null);
          if (!el) continue;
          if (f.title && (await el.getAttribute('title').catch(() => null)) !== f.title) continue;
          if (f.name && (await el.getAttribute('name').catch(() => null)) !== f.name) continue;
        }
        found.push(cf);
      }
      if (found.length || Date.now() > deadline) break;
      await sleep(150);
    }
    if (found.length === 0) throw new StepError('frame_not_found', `no iframe from ${f.origin} on the page`);
    if (found.length > 1) throw new StepError('frame_ambiguous', `several iframes from ${f.origin} match`);
    cur = found[0];
  }
  return cur;
}

/** Wait for exactly one match (or the nth). */
/** P2 M3: the one element a chained locator's scope names (exactly one, or its nth), or why not. */
async function scopeOf(frame: Frame, w: Scope, resolve: (s: string) => string, deadline: number): Promise<PwLocator> {
  for (;;) {
    let s = frame.getByRole(w.role as Parameters<Page['getByRole']>[0], w.name ? { name: resolve(w.name), ...(w.exact ? { exact: true } : {}) } : {});
    if (w.text) s = s.filter({ hasText: resolve(w.text) });
    const n = await s.count().catch(() => 0);
    if (typeof w.nth === 'number' ? n > w.nth : n === 1) return typeof w.nth === 'number' ? s.nth(w.nth) : s;
    if (Date.now() > deadline) {
      const what = `${w.role}${w.name ? ` “${resolve(w.name)}”` : ''}${w.text ? ` with “${resolve(w.text)}”` : ''}`;
      if (n === 0) throw new StepError('not_found', `no ${what} on the page`);
      throw new StepError('ambiguous', `${n} elements match ${what}`);
    }
    await sleep(150);
  }
}

async function element(frame: Frame, l: Locator, name: string, deadline: number, resolve: (s: string) => string = (s) => s): Promise<PwLocator> {
  const w = (l as { within?: Scope }).within; // P2 M3: a chained locator: the element inside its one scope element
  const root: Frame | PwLocator = w ? await scopeOf(frame, w, resolve, deadline) : frame;
  const base = root.getByRole(l.role as Parameters<Page['getByRole']>[0], name ? { name, ...(l.exact ? { exact: true } : {}) } : {});
  for (;;) {
    const n = await base.count().catch(() => 0);
    if (typeof l.nth === 'number' ? n > l.nth : n === 1) return typeof l.nth === 'number' ? base.nth(l.nth) : base;
    // P2 I3: a name learned without its count ("Cart" from "Cart 2") matches as a substring, so "Go to cart" matches too;
    // the element whose name STARTS with it (then only digits/punctuation) is the one the run used, if exactly one does
    if (n > 1 && name && !l.exact && typeof l.nth !== 'number') {
      const e = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // learned from "Cart (2)": the one with a count; else the one named exactly that; else the one that starts with it
      const tries = (l as { counted?: boolean }).counted ? [new RegExp(`^\\s*${e}\\s*\\(?\\d{1,4}\\)?\\s*$`, 'i')]
        : [new RegExp(`^\\s*${e}\\s*$`, 'i'), new RegExp(`^\\s*${e}[\\s\\d()·•|:,.-]*$`, 'i')];
      for (const re of tries) {
        const pre = root.getByRole(l.role as Parameters<Page['getByRole']>[0], { name: re });
        if ((await pre.count().catch(() => 0)) === 1) return pre;
      }
    }
    if (Date.now() > deadline) {
      if (n === 0) throw new StepError('not_found', `no ${l.role}${name ? ` named “${name}”` : ''}${w ? ` in that ${w.role}` : ''} on the page`); // P2 M3
      throw new StepError('ambiguous', `${n} elements match ${l.role}${name ? ` “${name}”` : ''}${w ? ` in that ${w.role}` : ''}`);
    }
    await sleep(150);
  }
}

/** Resolves when the DOM has had no mutations for 250 ms (max 2.5 s). Our own script, not the model's. */
async function settle(page: Page) {
  await page.waitForLoadState('domcontentloaded', { timeout: STEP_TIMEOUT_MS }).catch(() => {});
  // Node-side timeout too: a page that breaks setTimeout/MutationObserver must not hang the replay
  await Promise.race([
    page.evaluate(() => new Promise<void>((resolve) => {
      let t: ReturnType<typeof setTimeout>;
      const done = () => { obs.disconnect(); resolve(); };
      const obs = new MutationObserver(() => { clearTimeout(t); t = setTimeout(done, 250); });
      obs.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
      t = setTimeout(done, 250);
      setTimeout(done, 2500);
    })).catch(() => {}),
    sleep(3000),
  ]);
}

/** Check a postcondition once against the live page. Visible/absent are checked in the top page. */
export async function postHolds(page: Page, post: Postcondition, resolve: (s: string) => string): Promise<boolean> {
  if (post.urlMatches && !new RegExp(post.urlMatches).test(canonical(page.url()))) return false;
  const vis = async (p: { role: string; name: string }) => {
    const loc = page.getByRole(p.role as Parameters<Page['getByRole']>[0], { name: resolve(p.name) });
    const n = await loc.count().catch(() => 0);
    for (let i = 0; i < Math.min(n, 5); i++) if (await loc.nth(i).isVisible().catch(() => false)) return true;
    return false;
  };
  if (post.visible && !(await vis(post.visible))) return false;
  if (post.absent && (await vis(post.absent))) return false;
  return true;
}

const hasCheck = (p: Postcondition) => !!(p.urlMatches || p.visible || p.absent);

/** P2 I3: what a step must change: the URL (no query) and the body's aria snapshot (texts, field values, states). Null when
 * the page cannot be read (then nothing is concluded). Compared in memory only, never stored. */
async function fingerprint(page: Page): Promise<string | null> {
  try { return `${canonical(page.url())}\n${await page.locator('body').ariaSnapshot({ timeout: 2000 })}`; } catch { return null; }
}
/** P2 I3: did the page change from p0 (polled for up to 2 s after the DOM settled)? Unreadable counts as changed. */
async function changedSince(page: Page, fp0: string): Promise<boolean> {
  for (const until = Date.now() + 2000; ;) {
    const fp = await fingerprint(page);
    if (fp === null || fp !== fp0) return true;
    if (Date.now() >= until) return false;
    await sleep(200);
  }
}

/** A short aria-snapshot excerpt of the page (main region if there is one), scrubbed by the guard like a snapshot. */
async function excerptOf(page: Page, guard: BrowserGuard, max = 4000): Promise<string> {
  let yaml = '';
  try {
    const main = page.locator('main');
    yaml = (await main.count()) === 1 ? await main.ariaSnapshot({ timeout: 2000 }) : await page.locator('body').ariaSnapshot({ timeout: 2000 });
  } catch { yaml = '(page could not be read)'; }
  if (yaml.length > max) yaml = yaml.slice(0, max) + '\n…';
  const text = `### Page\n- Page URL: ${page.url()}\n### Snapshot\n\`\`\`yaml\n${yaml}\n\`\`\``;
  const out = await guard.post(`${PLAYWRIGHT}snapshot`, {}, { content: [{ type: 'text', text }] }).catch(() => ({ content: [{ type: 'text', text: '(hidden)' }] }));
  const c = (out as { content?: { type: string; text?: string }[] })?.content ?? [];
  return c.map((x) => x.text ?? '').join('\n').replace(/^### Page\n- Page URL: \S+\n### Snapshot\n/, '');
}

/** The synthetic Playwright MCP call for a step (placeholders as stored; task/profile values resolved). */
function syntheticCall(step: FlowStep, name: string, value: string | undefined, url: string | undefined, n: number, of: number):
  { tool: string; input: Record<string, unknown> } {
  const target = `replay:${step.id}`;
  switch (step.kind) {
    case 'goto': return { tool: `${PLAYWRIGHT}navigate`, input: { url } };
    case 'click': return {
      tool: `${PLAYWRIGHT}click`,
      // finalPay: an element text the purchase gate's FINAL_PAY pattern always matches, so the gate decides too
      input: { element: step.finalPay ? `Place order (final pay step): ${name}` : `${name} (replay step ${n}/${of})`, target },
    };
    case 'fill': return { tool: `${PLAYWRIGHT}type`, input: { element: `${name} (replay step ${n}/${of})`, target, text: value } };
    case 'select': return { tool: `${PLAYWRIGHT}select_option`, input: { element: `${name} (replay step ${n}/${of})`, target, values: [value] } };
    case 'press': return { tool: `${PLAYWRIGHT}press_key`, input: { key: step.key, ...(step.target ? { element: `${name} (replay step ${n}/${of})`, target } : {}) } };
    default: return { tool: `${PLAYWRIGHT}unknown`, input: {} };
  }
}

/** P2 H2: the same page, ignoring the query, a trailing slash and an empty fragment. */
export function samePage(a: string, b: string): boolean {
  const n = (u: string) => canonical(u).replace(/#\/?$/, '').replace(/\/$/, '').replace(/\/(?=#|$)/, '');
  return n(a) === n(b);
}

/**
 * P2 H2: replay precondition after a goto on a version that is not trusted yet: the page answered (< 400) and stayed
 * where the flow expects (the goto URL, or the URL the learning run saw after it); for a needsSetup flow, also the
 * element its next step acts on is there. Else a `precondition` stop (denied: not the app's fault, not repairable).
 */
async function precondition(page: Page, step: Extract<FlowStep, { kind: 'goto' }>, status: number, url: string,
  needsSetup: LearnedFlow['needsSetup'], next: FlowStep | undefined, resolve: (s: string) => string, notActed: () => void) {
  const stop = (msg: string) => { notActed(); return new StepError('precondition', msg, true); };
  if (status >= 400) throw stop(`the page answered HTTP ${status}`);
  const now = page.url();
  const seen = step.post.urlMatches ? new RegExp(step.post.urlMatches).test(canonical(now)) : false;
  if (!samePage(now, url) && !seen) {
    // our own words: the path only, with anything that could be an id, an e-mail or a token masked
    let where = '(another page)';
    try {
      const u = new URL(now);
      where = `${u.pathname}${u.hash}`.split(/([/#?&=])/).map((p) => (/@|\d{4,}|[A-Za-z0-9_-]{24,}/.test(p) ? '…' : p)).join('').slice(0, 60);
    } catch { /* as is */ }
    throw stop(`the page redirected to ${where}${needsSetup ? ` (needs setup: ${needsSetup.reason})` : ' (the state it needs, such as a cart or a login, is missing)'}`);
  }
  if (needsSetup && next && 'target' in next && next.target) {
    try {
      const deadline = Date.now() + STEP_TIMEOUT_MS;
      const frame = await frameFor(page, next.target.frames, deadline);
      await element(frame, next.target, resolve(next.target.name), deadline, resolve); // P2 M3: resolve
    } catch { throw stop(`needs setup: ${needsSetup.reason}`); }
  }
}

/**
 * Run `flow` from step `fromIndex`. Stops at the first failure, at a final pay step the task may not press, or at a
 * guard denial. Never throws for step problems (returns ok:false).
 */
export async function runFlow(flow: Flow, params: Record<string, string>, deps: ReplayDeps, fromIndex = 0): Promise<ReplayResult> {
  const r = await runFlowInner(flow, params, deps, fromIndex);
  try { // P2 I3: the step cache record (never values or page text)
    const c = recordReplay(flow, r.outcomes, r.ok ? undefined : (r.reason ?? 'failed').split(':')[0]);
    r.cache = c.line;
    if (deps.strict && !r.ok && c.missAt) r.stale = true;
    console.error('[learn]', `${flow.id} v${flow.version}: ${c.line}`);
  } catch { /* best effort */ }
  return r;
}

async function runFlowInner(flow: Flow, params: Record<string, string>, deps: ReplayDeps, fromIndex = 0): Promise<ReplayResult> {
  const { guard, ctl, bus } = deps;
  const task = ctl.task;
  const of = flow.steps.length;
  const outcomes: StepOutcome[] = [];
  const res = (page: Page | undefined, extra: Partial<ReplayResult>): Promise<ReplayResult> => (async () => ({
    ok: false, flowId: flow.id, version: flow.version, done: fromIndex + outcomes.filter((o) => o.ok).length, of, fromIndex, outcomes,
    url: page ? page.url() : '', excerpt: page ? await excerptOf(page, guard) : '', ...extra,
  }))();
  const startUrl = flowStartUrl(flow); // P2 I3: fixtures resolve for the flow's start origin
  const resolve = (s: string) => {
    try { return resolveNonSecret(s, { params, profile: deps.profile, domain: flow.domain, ...(startUrl ? { origin: startUrl } : {}) }); } catch (e) {
      // P2 I3: a missing test value is a setup problem of this home, not the app's fault (not a miss, cannot-tell)
      if (/fixture/.test((e as Error).message)) throw new StepError('missing_fixture', (e as Error).message, true);
      throw e;
    }
  };

  // P2 H2: a version that is verified or has replayed OK before is trusted: on it a redirected goto is a real failure;
  // on any other version it means the state the flow starts from is missing (cannot tell, not the app's fault)
  const trusted = flow.status === 'verified' || (loadMeta(flow.id).runs[String(flow.version)]?.ok ?? 0) > 0;
  const needsSetup = (flow as LearnedFlow).needsSetup;
  let ctx: BrowserContext;
  try { ctx = await deps.context(); } catch { return res(undefined, { reason: 'browser_unavailable: the browser could not be opened', failedIndex: fromIndex, failedStep: flow.steps[fromIndex] }); }
  let page = await pickPage(ctx, task.id);

  for (let i = fromIndex; i < of; i++) {
    const current = () => !ctl.signal.aborted && (deps.isCurrent?.() ?? true);
    if (!current()) return res(undefined, { reason: 'cancelled: the task is no longer running', failedIndex: i, failedStep: flow.steps[i], denied: true });
    const step = flow.steps[i];
    const n = i + 1;
    const t0 = Date.now();
    const toolUseId = `replay_${task.id}_${flow.version}_${step.id}_${t0.toString(36)}`;
    bus.emit({ t: 'replay', taskId: task.id, flowId: flow.id, version: flow.version, state: 'step', step: n, of });

    // Final pay: same decision as the gate (dry run, scenario, approved purchase), plus the flow's stopBefore.
    if ((step as { finalPay?: boolean }).finalPay) {
      const domain = domainOf(page.url()) ?? pageDomain(task.id);
      const gate = purchaseGate(task, `${PLAYWRIGHT}click`, { element: 'Place order' }, domain);
      if (gate?.behavior === 'deny' || !approvedPurchase(task.id, domain) || paidTasks.has(task.id))
        return res(page, { ok: true, stoppedBeforePayment: true });
    }

    let name = '';
    let value: string | undefined;
    let url: string | undefined;
    let tool = '';
    let input: Record<string, unknown> = {};
    let response: unknown;
    let strong = false;
    let started = false;
    let acted = false;
    const newPages: Page[] = [];
    const onPage = (p: Page) => { newPages.push(p); };
    // The guard's post hook runs for every step that reached the guard (page URL tracking, hiding, sweeps), even on failure.
    const finishStep = async () => {
      if (!started || !current()) return; // a cancelled task's late result must not move the next task's page URL
      const scrubbed = await guard.post(tool, input, response, toolUseId).catch(() => response);
      const isError = !!(response as { isError?: boolean })?.isError;
      callHooks('onToolResult', task.id, toolUseId, { type: 'tool_result', tool_use_id: toolUseId, content: (scrubbed as { content?: unknown })?.content ?? [], ...(isError ? { is_error: true } : {}) });
      bus.emit({ t: 'tool_end', id: toolUseId, ok: !isError, ms: Date.now() - t0 });
    };
    try {
      if (step.kind === 'llm') throw new StepError('llm_step', 'this step needs the model');
      if (step.kind === 'goto') url = resolve(step.url);
      if ('target' in step && step.target) name = resolve(step.target.name);
      const shownName = name || ('target' in step && step.target ? step.target.role : ''); // P2 M3: a nameless element inside a scope
      if (step.kind === 'fill' || step.kind === 'select') value = /^\{\{\s*(vault|card)\s*:/.test(step.value) ? step.value : resolve(step.value);
      ({ tool, input } = syntheticCall(step, shownName, value, url, n, of)); // P2 M3: shownName

      // vault values: only on their own site, checked against the live page and the target frame
      const vault = typeof value === 'string' ? /^\{\{\s*vault:([a-z0-9.-]+)\//i.exec(value) : null;
      if (vault) {
        const hosts = [domainOf(page.url()), ...('target' in step && step.target ? step.target.frames.slice(1).map((f) => domainOf(f.origin)) : [])];
        if (hosts.some((h) => !siteMatches(vault[1], h))) throw new StepError('vault_site', `a ${vault[1]} login can only be typed on ${vault[1]}`, true);
      }

      // Live View frame before a write step, so an approval card shows the page as it is now
      if (step.kind !== 'goto' && !guard.suppressFrame(undefined)) {
        const jpeg = await page.screenshot({ type: 'jpeg', quality: 50, timeout: 3000 }).catch(() => null);
        if (jpeg) bus.emit({ t: 'frame', jpegBase64: jpeg.toString('base64'), domain: domainOf(page.url()) });
      }

      bus.emit({ t: 'tool_start', id: toolUseId, kind: 'browser', label: `Replay ${n}/${of}: ${step.label}`, domain: flow.domain });
      started = true;
      callHooks('onToolUse', task.id, toolUseId, tool, input);
      if (!current()) throw new StepError('cancelled', 'the task is no longer running', true);
      const pre = await guard.pre(tool, await (await import('../page-truth.js')).replayTruth(input, page, step as never, name, 5000, resolve /* P2 M6: scope templates */), { signal: ctl.signal, /* P2 M1: page truth for the gate */ toolUseID: toolUseId, mcpServer: { name: 'playwright', source: 'replay' } } as Parameters<BrowserGuard['pre']>[2]);
      if (!pre || pre.behavior !== 'allow') throw new StepError('denied', (pre as { message?: string })?.message ?? 'denied', true);
      const upd = (pre.updatedInput ?? input) as Record<string, unknown>;

      const pre0 = hasCheck(step.post) ? await postHolds(page, step.post, resolve).catch(() => false) : false;
      // P2 I3 anti-masking: a step the learning run saw change the page, whose own check is missing or already true, must
      // change the page again (URL + aria snapshot); otherwise it is a mismatch, never a pass
      const watch = (step as { expectChange?: boolean }).expectChange === true && !!localOrigin(startUrl) && (step.kind === 'click' || step.kind === 'press')
        && (!('target' in step) || !step.target || step.target.frames.length === 1) && (!hasCheck(step.post) || pre0);
      const fp0 = watch ? await fingerprint(page) : null;
      const urlBefore = page.url();
      ctx.on('page', onPage);
      const deadline = Date.now() + STEP_TIMEOUT_MS;
      let gotoStatus = 0;
      if (step.kind === 'goto') {
        acted = true;
        try {
          gotoStatus = (await page.goto(String(upd.url), { waitUntil: 'domcontentloaded', timeout: 15_000 }))?.status() ?? 0;
        } catch (e) { // P2 H2
          if (!trusted) { acted = false; throw new StepError('precondition', 'the page could not be reached', true); }
          throw e;
        }
      } else if (step.kind === 'press' && !step.target) {
        acted = true;
        await page.keyboard.press(step.key);
      } else if ('target' in step && step.target) {
        const frame = await frameFor(page, step.target.frames, deadline);
        const el = await element(frame, step.target, name, deadline, resolve); // P2 M3: resolve
        await el.waitFor({ state: 'visible', timeout: Math.max(500, deadline - Date.now()) });
        const frameOrigin = originOf(frame.url());
        if (step.target.frames.length > 1 && frameOrigin !== step.target.frames[step.target.frames.length - 1].origin)
          throw new StepError('wrong_origin', 'the iframe changed origin');
        if (!current()) throw new StepError('cancelled', 'the task is no longer running', true);
        acted = true;
        if (step.kind === 'click') await el.click({ timeout: STEP_TIMEOUT_MS });
        else if (step.kind === 'fill') await el.fill(String(upd.text ?? ''), { timeout: STEP_TIMEOUT_MS });
        else if (step.kind === 'select') {
          const v = String((upd.values as unknown[] | undefined)?.[0] ?? '');
          await el.selectOption({ label: v }, { timeout: STEP_TIMEOUT_MS }).catch(() => el.selectOption(v, { timeout: STEP_TIMEOUT_MS }));
        } else if (step.kind === 'press') await el.press(step.key, { timeout: STEP_TIMEOUT_MS });
        if (step.target.frames.length > 1 && originOf(frame.url()) !== frameOrigin) throw new StepError('wrong_origin', 'the iframe changed origin during the step');
      }
      // the pay click went through: replay never presses a final pay step again in this task (the purchase itself stays
      // open so finish_task still records the spend)
      if ((step as { finalPay?: boolean }).finalPay) paidTasks.add(task.id);
      await settle(page);
      ctx.off('page', onPage);
      if (newPages.length) throw new StepError('new_tab', 'the step opened a new tab');
      if (fp0 !== null && !(await changedSince(page, fp0))) throw new StepError('no_change', 'the step ran but changed nothing on the page'); // P2 I3
      if (step.kind === 'goto' && !trusted) await precondition(page, step, gotoStatus, url ?? '', i === 0 ? needsSetup : undefined,
        flow.steps[i + 1], resolve, () => { acted = false; }); // P2 H2
      const shown = step.kind === 'goto' ? `page.goto('${url}')` : step.kind === 'press' && !step.target ? `page.keyboard.press('${step.key}')`
        : `${locatorCode((step as { target: Locator }).target, `'${name.replace(/'/g, "\\'")}'`)}.${step.kind === 'click' ? 'click()' : step.kind === 'fill' ? `fill('${(step as { value: string }).value}')` : step.kind === 'select' ? `selectOption('${(step as { value: string }).value}')` : `press('${(step as { key: string }).key}')`}`;
      response = { content: [{ type: 'text', text: `### Ran Playwright code\n\`\`\`js\nawait ${shown};\n\`\`\`\n### Page\n- Page URL: ${page.url()}\n- Page Title: ${await page.title().catch(() => '')}` }] };

      if (!siteMatches(flow.domain, domainOf(page.url()))) throw new StepError('left_site', `the page left ${flow.domain}`);
      // postcondition (polled)
      if (hasCheck(step.post)) {
        let ok = false;
        const until = Date.now() + STEP_TIMEOUT_MS;
        while (!(ok = await postHolds(page, step.post, resolve).catch(() => false)) && Date.now() < until) await sleep(200);
        if (!ok) throw new StepError('postcondition', step.post.urlMatches ? 'the page did not reach the expected URL' : `the expected ${step.post.visible?.role ?? 'element'} did not appear`);
        strong = step.kind !== 'goto' && !pre0; // a goto's URL check proves nothing about the site
      }
      outcomes.push({ id: step.id, ok: true, strong, ms: Date.now() - t0 });
    } catch (e) {
      ctx.off('page', onPage);
      const ambiguous = (e as { stepKind?: string })?.stepKind === 'ambiguous'; // P2 M6: page truth saw what element() would call ambiguous
      const se = e instanceof StepError ? e : ambiguous ? new StepError('ambiguous', String((e as Error).message)) : new StepError('action_failed', /timeout/i.test(String((e as Error)?.message)) ? 'the element did not respond in time' : 'the browser action failed');
      outcomes.push({ id: step.id, ok: false, strong: false, ms: Date.now() - t0 });
      if (!response) response = { content: [{ type: 'text', text: `### Error\nReplay step ${n} failed: ${se.message}\n### Page\n- Page URL: ${page.url()}` }], isError: true };
      await finishStep();
      return res(page, { failedIndex: i, failedStep: step, reason: `${se.code}: ${deps.redact(se.message)}`, ...(se.denied ? { denied: true } : {}), ...(acted ? { acted: true } : {}) });
    }
    await finishStep();
    page = await pickPage(ctx, task.id).catch(() => page);
  }
  ctl.addDomain(flow.domain);
  return res(page, { ok: true });
}
