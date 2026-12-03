// P2 (Phase 0): BrowserGuard, the one pre/post chain for every browser action (operator today; hands-mode MCP tools and
// replay steps next). Same chain the operator built inline before:
//   pre  = wallet.wrap(withVault(gate))           - card placeholders only under an approved purchase, vault values only
//                                                    on their own site, then the permission gate
//   post = wallet.scrubHook(vaultScrubHook(...))  - vault/TOTP scrub, card scrub, payment-page hiding, page URL tracking
import type { CanUseTool, HookCallbackMatcher } from '@anthropic-ai/claude-agent-sdk';
import type { BrowserGuard, Redactor, TaskControl } from './types.js';
import { registerVault, vaultScrubHook, withVault } from './vault.js';
import { createWalletGuard, registerWallet, type WalletGuard } from './wallet.js';
import { pageDomain, resetPurchases } from './purchase.js';
import { logError } from './log.js'; // P2 C1: structured log
import { armBeforeAct, disarmAfterAct } from './page-truth.js'; // P2 M5

export interface GuardDeps {
  gate: CanUseTool;
  redactor: Redactor;
  /** The running task's control (or null). */
  getCtl: () => TaskControl | null;
  /** The operator's last navigated domain for the running task (fallback when no page URL was seen). */
  getDomain: () => string | undefined;
}

export type BrowserGuardImpl = BrowserGuard & {
  /** The SDK PostToolUse matcher (what `post` runs), for query({ hooks }). */
  hook: HookCallbackMatcher;
  wallet: WalletGuard;
};

// P2 B3: optional extras around the chain, registered by server/evidence.ts (imported from plugins.ts).
export interface GuardExtras {
  /** Before the permission chain. Returns a deny message or null. */
  before?(tool: string, input: Record<string, unknown>, ctl: TaskControl | null, signal?: AbortSignal): Promise<string | null>;
  /** After the scrub, with the scrubbed output. Returns the output the model sees (same object = unchanged). */
  after?(tool: string, input: Record<string, unknown>, scrubbed: unknown, toolUseId: string | undefined, ctl: TaskControl | null): Promise<unknown>;
}
const extras: GuardExtras = {};
export function setGuardExtras(x: GuardExtras) { Object.assign(extras, x); }
// P2 C4: more "before" checks (real-Chrome tab/site scope, hostile sites), run first, in registration order.
const checks: NonNullable<GuardExtras['before']>[] = [];
export function addGuardCheck(f: NonNullable<GuardExtras['before']>): () => void {
  checks.push(f);
  return () => { const i = checks.indexOf(f); if (i >= 0) checks.splice(i, 1); };
}
/** P2 C4: checks on the (scrubbed) result; return the output the model sees (the same object = unchanged). */
type AfterCheck = (tool: string, input: Record<string, unknown>, output: unknown, ctl: TaskControl | null, toolUseId?: string) => Promise<unknown> | unknown; // P2 H3: + toolUseId
const afterChecks: AfterCheck[] = [];
export function addGuardAfter(f: AfterCheck): () => void {
  afterChecks.push(f);
  return () => { const i = afterChecks.indexOf(f); if (i >= 0) afterChecks.splice(i, 1); };
}

export function createBrowserGuard(deps: GuardDeps): BrowserGuardImpl {
  registerVault(deps.redactor);
  const wallet = createWalletGuard({ redactor: deps.redactor, getCtl: deps.getCtl, getDomain: deps.getDomain });
  void registerWallet(deps.redactor);
  // P2 B2: when the operator has not navigated in this task (a flow replay made the navigations), vault values follow
  // the task's page domain (last "- Page URL:" seen, as the wallet does). Unchanged when the operator has a domain.
  // P2 G1 (B1): the page domain first, and both must agree (a redirect to another host leaves the last navigation on the
  // old site: the vault value is then refused, not typed on the new page). Same rule as the gate's site scope.
  const chain = wallet.wrap(withVault(deps.gate, () => [pageDomain(deps.getCtl()?.task.id), deps.getDomain()].filter((d): d is string => !!d), () => deps.getCtl()?.task.id)); // P2 M4: + task id (the field's real frame)
  const scrub = wallet.scrubHook(vaultScrubHook(deps.redactor));
  // P2 B3: extras around the same chain (server/evidence.ts registers them via setGuardExtras):
  //   before the chain: wait while a bot-wall hand-off is open, pace navigations (may deny);
  //   after the scrub:  evidence + wall check + a short note appended to the SCRUBBED output (never the raw one).
  const pre: CanUseTool = async (tool, input, opts) => {
    for (const c of checks) { // P2 C4
      let why: string | null = null;
      try { why = await c(tool, input ?? {}, deps.getCtl(), opts?.signal); } catch (e) { console.error('[guard] check failed', e); why = 'Autopilot could not check this action (internal error); not allowed.'; }
      if (why) return { behavior: 'deny', message: why };
    }
    if (extras.before) {
      let why: string | null = null;
      try { why = await extras.before(tool, input ?? {}, deps.getCtl(), opts?.signal); } catch (e) { logError('guard', 'before failed', e); }
      if (why) return { behavior: 'deny', message: why };
    }
    const res = await chain(tool, input, opts);
    // P2 M5: right before the browser gets the call: arm the click guard and judge the element again (server/page-truth.ts)
    if (res?.behavior === 'allow' && /^mcp__/.test(tool)) {
      const why = await armBeforeAct(deps.getCtl()?.task.id, tool, input ?? {}, (opts as { toolUseID?: string } | undefined)?.toolUseID);
      if (why) return { behavior: 'deny', message: why };
    }
    return res;
  };
  const hook: HookCallbackMatcher = {
    hooks: [async (input, toolUseId, opts) => {
      let r: Record<string, any> = {};
      // P2 M5: the click guard of this call goes now; when it stopped the click the result says so (first, unmissable)
      const stopped = await disarmAfterAct(deps.getCtl()?.task.id, (input as { tool_use_id?: string }).tool_use_id ?? toolUseId).catch(() => null);
      if (stopped) {
        const note = { type: 'text', text: `[Autopilot stopped this click: ${stopped}. Nothing was clicked. Take a fresh snapshot and decide again.]` };
        const raw = (input as { tool_response?: unknown }).tool_response;
        const content = Array.isArray(raw) ? raw : raw && typeof raw === 'object' && Array.isArray((raw as { content?: unknown }).content) ? (raw as { content: unknown[] }).content : [];
        input = { ...(input as object), tool_response: [note, ...content.filter((c) => (c as { type?: string })?.type === 'text')] } as typeof input;
      }
      for (const h of scrub.hooks) r = ((await h(input, toolUseId, opts)) ?? {}) as Record<string, any>;
      if (stopped && !(r.hookSpecificOutput && 'updatedMCPToolOutput' in r.hookSpecificOutput)) r = { ...r, hookSpecificOutput: { ...(r.hookSpecificOutput ?? {}), hookEventName: 'PostToolUse', updatedMCPToolOutput: (input as { tool_response?: unknown }).tool_response } };
      if (!extras.after && !afterChecks.length) return r; // P2 C4: + afterChecks
      const i = input as { tool_name?: string; tool_input?: Record<string, unknown>; tool_response?: unknown; tool_use_id?: string };
      try {
        const hso = r.hookSpecificOutput as { updatedMCPToolOutput?: unknown } | undefined;
        const base = hso && 'updatedMCPToolOutput' in hso ? hso.updatedMCPToolOutput : i.tool_response;
        let out = extras.after ? await extras.after(i.tool_name ?? '', i.tool_input ?? {}, base, i.tool_use_id ?? toolUseId, deps.getCtl()) : base;
        for (const f of afterChecks) { // P2 C4: may hide a result (fails closed)
          try { out = await f(i.tool_name ?? '', i.tool_input ?? {}, out, deps.getCtl(), i.tool_use_id ?? toolUseId); } // P2 H3: + toolUseId
          catch (e) { logError('guard', 'after check failed', e); out = [{ type: 'text', text: '[Autopilot could not check this result; it is hidden.]' }]; }
        }
        if (out === base) return r;
        return { ...r, hookSpecificOutput: { ...(hso ?? {}), hookEventName: 'PostToolUse', updatedMCPToolOutput: out } };
      } catch (e) {
        logError('guard', 'after failed', e);
        return r; // the scrubbed result stands
      }
    }],
  };

  return {
    pre,
    hook,
    wallet,
    async post(tool, input, response, toolUseId) {
      const hookInput = { hook_event_name: 'PostToolUse', tool_name: tool, tool_input: input, tool_response: response, tool_use_id: toolUseId } as never;
      let r: Record<string, any> = {};
      for (const h of hook.hooks) r = ((await h(hookInput, toolUseId, { signal: new AbortController().signal })) ?? {}) as Record<string, any>;
      const out = r.hookSpecificOutput as { updatedMCPToolOutput?: unknown } | undefined;
      return out && 'updatedMCPToolOutput' in out ? out.updatedMCPToolOutput : response;
    },
    suppressFrame: (id) => wallet.suppressFrame(id),
    reset(taskId) { wallet.reset(); resetPurchases(taskId); },
  };
}
