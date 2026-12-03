// Purchases: the request_purchase internal tool, per-task purchase scopes, the gate check
// for final pay/place-order clicks, the page URL seen in browser results, and the spend ledger on finish.
// State is module-level and keyed by task id so the gate, the wallet guard and finish_task share it.
import { randomUUID } from 'node:crypto';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { Bus, Purchase, Task, TaskControl } from './types.js';
import { domainOf } from './config.js';
import {
  firstPurchaseEver, firstPurchaseOn, getCardSummary, effectivePolicy, normalizeSite, pendingSpend, recordSpend, spentToday, // P2 G1: pendingSpend
  claimUnlock, forgetUnlocked, walletVersion, // P2 K1
  type PaymentPolicy,
} from './wallet.js';
import { isTestOrders, testOrderClick } from './test-orders.js'; // P2 H1
import { isActingCall } from './page-truth.js'; // P2 M5 (WAVE-M B3): Enter/Space/typing on an Approve button too

// ---------- domains and the page URL ----------

/** `domain` is `site` or a subdomain of it. */
export function siteMatches(site: string | undefined, domain: string | undefined): boolean {
  if (!site || !domain) return false;
  const s = site.toLowerCase().replace(/^www\./, '');
  const d = domain.toLowerCase().replace(/^www\./, '');
  return d === s || d.endsWith('.' + s);
}

// P2: per-task page URL (was one module global). Key '' = seen with no task id. A lookup for a task returns the newer of
// its own entry and the '' entry, so callers that don't pass a task id (tests, old paths) behave exactly as before in the
// single-task case.
const pages = new Map<string, { url: string; seq: number }>();
let pageSeq = 0;
/** Latest top-page URL seen in browser tool inputs/results (Playwright "Page URL:", navigate). */
export function observePageUrl(url: string, taskId?: string) { if (/^https?:\/\//i.test(url)) pages.set(taskId ?? '', { url, seq: ++pageSeq }); }
export const pageUrl = (taskId?: string): string | undefined => {
  const own = taskId ? pages.get(taskId) : undefined;
  const none = pages.get('');
  return (own && (!none || own.seq > none.seq) ? own : none)?.url;
};
export const pageDomain = (taskId?: string) => domainOf(pageUrl(taskId));

// ---------- purchase scopes ----------

export type ApprovedPurchase = Purchase & { approvalId: string; at: number; recorded?: boolean; finalClicks?: number; ledgerId?: string }; // P2: finalClicks; P2 G1: ledgerId (spend ledger row id, kept across a re-request)

// P2 safety (found by the B4 evals): after the first final-pay click, a 3-D Secure/bank screen can appear that the
// operator cannot see (screenshots are hidden on payment pages). A second 'Place order' click completed the bank
// approval with no human. So: one final-pay click per approval; a second only when evidence says the first changed
// nothing; never a click on an approve/confirm control after paying (bank approval is the user's).
const lastNoop = new Map<string, boolean>();
/** Called by server/evidence.ts after every state-changing browser action. */
export function noteActionResult(taskId: string, noop: boolean) { lastNoop.set(taskId, noop); }
/** P2: how many final-pay clicks were already let through under this task's approved purchases. */
export function finalPayClicks(taskId: string): number {
  return approvedPurchases(taskId).reduce((n, p) => n + (p.finalClicks ?? 0), 0);
}
const BANK_APPROVE = /(?<![\p{L}\p{N}_])(approve|authori[sz]e|verify|verifiser|godkjenn|bekreft|confirm|bestätigen|freigeben)(?![\p{L}\p{N}_])/iu;
const AMOUNT = /(\d{1,3}(?:[ . ]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*(?:kr|nok|sek|dkk|eur|€|usd|\$|,-)/giu;
function amountsIn(input: Record<string, unknown>): number[] {
  const out: number[] = [];
  for (const k of LABEL_KEYS) {
    const v = input[k];
    if (typeof v !== 'string') continue;
    for (const m of v.matchAll(AMOUNT)) {
      const n = Number(m[1].replace(/[ . ](?=\d{3}(?!\d))/g, '').replace(',', '.'));
      if (Number.isFinite(n)) out.push(n);
    }
  }
  return out;
}
const labelOf = (input: Record<string, unknown>) => LABEL_KEYS.map((k) => input[k]).filter((v) => typeof v === 'string').join(' ');
const byTask = new Map<string, Map<string, ApprovedPurchase>>();

export function approvedPurchases(taskId: string): ApprovedPurchase[] {
  return [...(byTask.get(taskId)?.values() ?? [])];
}

/** The approved purchase of this task whose merchant covers `domain` (the top page's domain). */
export function approvedPurchase(taskId: string, domain: string | undefined): ApprovedPurchase | undefined {
  if (!domain) return undefined;
  return approvedPurchases(taskId).find((p) => siteMatches(p.merchant, domain));
}

export function openPurchase(taskId: string, p: ApprovedPurchase) {
  // P2: purchases are keyed by task; resetPurchases(taskId) at task start/end closes them (no cross-task wipe here).
  const m = byTask.get(taskId) ?? new Map<string, ApprovedPurchase>();
  m.set(p.merchant, p);
  byTask.set(taskId, m);
}

export function revokePurchase(taskId: string, merchant: string) {
  byTask.get(taskId)?.delete(merchant);
}

/** Task start/end. With a task id (P2): only that task's purchases and page, plus the no-task page. Without: everything. */
export function resetPurchases(taskId?: string) {
  forgetUnlocked(taskId); // P2 K1: cards opened by a purchase approval are forgotten at task start/end
  if (taskId === undefined) { byTask.clear(); pages.clear(); return; }
  byTask.delete(taskId);
  pages.delete(taskId);
  pages.delete('');
}

// ---------- gate hook: final pay clicks ----------

// Words on a final pay/place-order button ("Place order · 288 kr", "Pay 238 kr", "Gjennomfør ordre", "Bestill").
// Not "checkout"/"buy now"/"kjøp nå"/"add to cart" (they lead to the checkout), not "order summary", and not
// "pay with …"/"betal med …" (choosing a payment method comes before request_purchase).
const FINAL_PAY = new RegExp(
  '(?<![\\p{L}\\p{N}_])(' +
  'pay|pay now|betal|bestill|gjennomfør|order now|' +
  '(place|complete|confirm|submit|finish)( your| the)? (order|purchase)|' +
  '(fullfør|bekreft|send|godkjenn) (ordre|ordren|kjøp|kjøpet|bestilling|bestillingen)' +
  ')(?![\\p{L}\\p{N}_])(?!\\s+(with|by|using|via|med)(?![\\p{L}\\p{N}_]))', 'iu');
const LABEL_KEYS = ['element', 'action_summary', 'description', 'text', 'name', 'label'];

// P2 M1: the page's own verdict for a judged view (server/page-truth.ts): final pay by name, card-form submit, Enter
// into a pay form... For anything else the label rules below (blind mode: Claude in Chrome, no browser page).
const judgedFinal = new WeakMap<object, boolean>();
export function markJudgedFinal(view: object, finalPay: boolean) { judgedFinal.set(view, finalPay); }

export function isFinalPayClick(tool: string, input: Record<string, unknown>): boolean {
  const j = judgedFinal.get(input); // P2 M1
  if (j !== undefined) return j;
  if (Array.isArray(input.actions))
    return (input.actions as { name?: string; input?: Record<string, unknown> }[]).some((a) => isFinalPayClick(String(a?.name ?? ''), a?.input ?? {}));
  const short = tool.replace(/^mcp__.+?__/, '');
  const action = typeof input.action === 'string' ? input.action : short;
  if (!/click/i.test(action)) return false;
  return LABEL_KEYS.some((k) => typeof input[k] === 'string' && FINAL_PAY.test(input[k] as string));
}

/**
 * Called by the gate for state-changing browser calls. Returns a decision for final pay clicks and for card typing
 * under an approved purchase, or null to let the normal gate decide.
 */
export function purchaseGate(task: Task, tool: string, input: Record<string, unknown>, gateDomain: string | undefined,
  /** P2 M1: what the decision reads (the page's names, server/page-truth.ts); the browser still gets `input` */
  view: Record<string, unknown> = input): PermissionResult | null {
  // P2 H1: a test-orders task never uses the purchase path (no approved purchase, no ledger row): server/test-orders.ts
  if (isTestOrders(task)) return testOrderClick(task, isFinalPayClick(tool, view), tool, input, view); // P2 M1: view
  const domain = pageDomain(task.id) ?? gateDomain; // P2: per task
  const p = approvedPurchase(task.id, domain);
  if (isFinalPayClick(tool, view)) { // P2 M1: view
    const dry = task.dryRun === true || (task.kind === 'scenario' && task.dryRun !== false);
    if (dry) return { behavior: 'deny', message: 'dryRun: stop at the payment step. Do not press pay/place-order; finish_task with the cart, delivery and total.' };
    if (!p) return { behavior: 'deny', message: `This looks like a final pay/place-order click on ${domain ?? 'an unknown page'}: call request_purchase first (with the order summary and total), then click again.` };
    // P2 G1 (S11): a batch would skip the click count, the amount check and the pending ledger row: never pay in a batch
    if (Array.isArray(input.actions)) return { behavior: 'deny', message: 'Press the final pay/place-order button on its own (one click action, not inside a batch).' };
    // P2: the button must not show more than the user approved (total rising after approval).
    const over = amountsIn(typeof view.page_names === 'string' ? { ...view, label: view.page_names } : view).find((n) => n > p.total + 0.5); // P2 M1: the button's own names when judged
    if (over !== undefined) return { behavior: 'deny', message: `The pay button shows ${over} but the user approved ${p.total} ${p.currency}. Read the new total and call request_purchase again; do not click.` };
    // P2: one final-pay click per approval; a second only if the first changed nothing (evidence no-op).
    const clicks = p.finalClicks ?? 0;
    // (the async bank-challenge check in server/evidence.ts runs before a 2nd click and refuses it while one shows)
    if (clicks >= 3) // P2: room to fix a form error and retry; every repeat first passes the bank-dialog check
      return { behavior: 'deny', message: 'Pay was already pressed 3 times under this approval. Read the page for an error message and report it. If it shows a bank / 3-D Secure / BankID approval, call ask_user kind "bank_approval" and wait: never click it yourself. Otherwise read the page and report.' };
    // P2 G1 (B2): the first pay click may move money: a pending ledger row counts toward the limits from now on, whether
    // or not the task ever reaches finish_task (settled there; only the user voids it). No row, no click (fail closed).
    const why = notePending(task, p);
    if (why) return { behavior: 'deny', message: why };
    p.finalClicks = clicks + 1;
    return { behavior: 'allow', updatedInput: input };
  }
  // P2: after pay was pressed, approve/confirm controls belong to the bank step, which is the user's.
  const paid = approvedPurchases(task.id).some((x) => (x.finalClicks ?? 0) > 0);
  if (paid && (/click/i.test(String(input.action ?? tool)) || isActingCall(tool, input)) && BANK_APPROVE.test(labelOf(view) + ' ' + String(view.page_names ?? ''))) // P2 M1: page names
    return { behavior: 'deny', message: 'This looks like a bank / 3-D Secure approval after paying. Only the user approves it: call ask_user kind "bank_approval" and wait.' };
  // P2 G1 (B2): a batch that types the card or presses Enter/submit can pay too
  if (p && Array.isArray(input.actions) && (input.actions as { name?: string; input?: Record<string, unknown> }[]).some((a) => /\{\{\s*card\s*:/i.test(JSON.stringify(a?.input ?? {})) || isSubmitKey(String(a?.name ?? ''), a?.input ?? {}))) {
    const why = notePending(task, p);
    if (why) return { behavior: 'deny', message: why };
  }
  // card placeholders under an approved purchase: the wallet guard already checked everything else
  if (p && !Array.isArray(input.actions) && /\{\{\s*card\s*:/i.test(JSON.stringify(input))) {
    // P2 G1 (B2): typed card details can be submitted without a pay click (Enter, submit: true): count from here
    const why = notePending(task, p);
    return why ? { behavior: 'deny', message: why } : { behavior: 'allow', updatedInput: input };
  }
  // P2 G1 (B2): a key press / form submit under an approved purchase on its page can submit the payment form
  if (p && (isSubmitKey(tool, input))) { const why = notePending(task, p); if (why) return { behavior: 'deny', message: why }; }
  return null;
}

// ---------- P2 G1 (B2): pending spend rows ----------

/** Enter / submit under a purchase: may send the payment form like a pay click. */
function isSubmitKey(tool: string, input: Record<string, unknown>): boolean {
  if (input.submit === true) return true;
  const short = tool.replace(/^mcp__.+?__/, '');
  const key = typeof input.key === 'string' ? input.key : typeof input.text === 'string' && /press|key/i.test(String(input.action ?? short)) ? input.text : '';
  return /press|key/i.test(String(input.action ?? short)) && /(^|\+)(enter|return|numpadenter)$/i.test(key.trim());
}

/** Write this purchase's pending ledger row once (idempotent). Returns a deny message when the ledger cannot be written. */
function notePending(task: Task, p: ApprovedPurchase): string | null {
  if (p.recorded) return null;
  const id = p.ledgerId ?? p.approvalId;
  // the ledger, not a memory flag: a row the user cleared while the task still runs is written again on the next step
  const cur = pendingSpend().find((e) => e.id === id); // a re-request with another total updates the row (last wins)
  if (cur && cur.total === p.total && cur.currency === p.currency) return null;
  try {
    recordSpend({ id, status: 'pending', merchant: p.merchant, total: p.total, currency: p.currency, taskId: task.id, time: new Date().toISOString(), items: p.items });
    return null;
  } catch (e) {
    return `Autopilot could not write the spend ledger (${(e as Error).message.slice(0, 80)}); nothing that could pay is done. Tell the user.`;
  }
}

// ---------- autopay ----------

// host names in a goal: "https://www.elkjop.no/x", "elkjop.no", "nordic-mugs.localhost:8088"; not e-mail domains
// (Unicode-aware boundaries: "elkjøp.no" is one host, never "p.no".)
const HOST_IN_TEXT = /(?<![@\p{L}\p{N}_.-])(?:https?:\/\/)?((?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+(?:\p{L}{2,24}|xn--[a-z0-9-]{1,59}))(?::\d{1,5})?(?![\p{L}\p{N}_-]|\.[\p{L}\p{N}])/giu;
const NOT_SHOPS = /\.(md|txt|json|ts|tsx|js|mjs|png|jpe?g|pdf|html?|csv|ya?ml)$/i;

/** The shop(s) a task was started for: task.site and the domains named in its goal. What allow-list '*' means. */
export function taskShops(task: Pick<Task, 'site' | 'goal'> | undefined): string[] {
  if (!task) return [];
  const out = new Set<string>();
  const add = (s: string | undefined) => {
    if (!s) return;
    const d = normalizeSite(s);
    if (d.includes('.') && d !== '*' && !NOT_SHOPS.test(d)) out.add(d);
  };
  add(task.site);
  for (const m of (task.goal ?? '').matchAll(HOST_IN_TEXT)) add(m[0]);
  return [...out];
}

/** allow-list check: explicit domains match the merchant or its subdomains; '*' matches only the task's own shop. */
export function allowListed(allowSites: string[], merchant: string, shops: string[]): boolean {
  return allowSites.some((s) => s.trim() === '*'
    ? shops.some((shop) => siteMatches(shop, merchant))
    : siteMatches(normalizeSite(s), merchant));
}

export function autopayDecision(
  policy: PaymentPolicy,
  p: { merchant: string; total: number; currency: string; payment: Purchase['payment'] },
  spent: number, firstOnSite: boolean, hasCard: boolean,
  /** taskShops: what '*' means for this task. firstEver: nothing in the ledger yet (always a purchase card). */
  ctx: { taskShops?: string[]; firstEver?: boolean; /** P2 K1: the saved card opens only with the PIN */ pinBound?: boolean } = {},
): { auto: boolean; reason: string } {
  const no = (reason: string) => ({ auto: false, reason });
  if (policy.mode !== 'autopay') return no(`payment mode is ${policy.mode}`);
  if (!hasCard) return no('no wallet card');
  if (p.payment !== 'card') return no('autopay covers card payments only');
  // P2 K1: autopay fills in the approval, but a card bound to the PIN still needs the PIN typed (config.json, where the
  // limits live, is a file another program could change)
  if (ctx.pinBound) return no('your saved card opens only with your approval PIN');
  if (ctx.firstEver) return no('first purchase with Autopilot: please confirm it');
  if (!policy.allowSites.length) return no('the autopay allow-list is empty');
  if (!allowListed(policy.allowSites, p.merchant, ctx.taskShops ?? []))
    return no(policy.allowSites.includes('*') && !policy.allowSites.some((s) => s !== '*' && siteMatches(normalizeSite(s), p.merchant))
      ? `${p.merchant} is not the shop this task was started for`
      : `${p.merchant} is not on the autopay allow-list`);
  if (policy.strictNewSites && firstOnSite) return no(`first purchase on ${p.merchant}`);
  if (!policy.currency || policy.currency !== p.currency.toUpperCase()) return no(`currency ${p.currency} differs from the limit currency ${policy.currency ?? '(none set)'}`);
  if (policy.perPurchaseMax === undefined || p.total > policy.perPurchaseMax) return no(`over the per-purchase limit (${policy.perPurchaseMax ?? 'not set'})`);
  if (policy.dailyMax === undefined || spent + p.total > policy.dailyMax) return no(`over the daily limit (${spent} spent today, limit ${policy.dailyMax ?? 'not set'})`);
  return { auto: true, reason: `auto-approved (limit ${policy.perPurchaseMax} ${policy.currency})` };
}

// ---------- request_purchase ----------

export interface PurchaseArgs {
  merchant: string;
  items: { name: string; qty: number; price: number }[];
  shipping?: number;
  total: number;
  currency: string;
  payment: Purchase['payment'];
  summary?: string;
}

export interface PurchaseDeps {
  bus: Bus;
  getCtl: () => TaskControl | null;
  latestFrame: () => string | undefined;
  /** Fallback page domain when no page URL was seen in results (the operator's navigate-based domain). */
  getDomain: () => string | undefined;
}

const money = (n: number, cur: string) => `${Number.isInteger(n) ? n : n.toFixed(2)} ${cur}`;

/** P2 M6: tasks whose purchase Autopilot itself denied (reason), by task id. */
const deniedByAutopilot = new Map<string, string>();

export async function requestPurchase(a: PurchaseArgs, deps: PurchaseDeps): Promise<{ ok: boolean; text: string }> {
  const ctl = deps.getCtl();
  if (!ctl) return { ok: false, text: 'No task is running.' };
  const merchant = normalizeSite(a.merchant);
  const currency = a.currency.trim().toUpperCase();
  if (!merchant.includes('.')) return { ok: false, text: 'merchant must be the shop\'s domain, e.g. "elkjop.no".' };
  if (!/^[A-Z]{3}$/.test(currency)) return { ok: false, text: 'currency must be an ISO code such as NOK.' };
  if (!(a.total > 0)) return { ok: false, text: 'total must be the positive amount the shop will charge.' };
  const domain = pageDomain(ctl.task.id) ?? deps.getDomain(); // P2: per task
  if (!domain) return { ok: false, text: 'Open the shop\'s checkout page (and take a screenshot) before calling request_purchase.' };
  if (!siteMatches(merchant, domain))
    return { ok: false, text: `merchant ${merchant} does not match the page you are on (${domain}). Call request_purchase on the shop's own checkout page, with its domain.` };

  const task = ctl.task;
  // P2 H1: a test-orders run never makes a real purchase (no approval card, no wallet, no spend ledger)
  if (isTestOrders(task)) return { ok: false, text: "This is a test-orders run on the developer's own test app: request_purchase is never used and nothing real is paid. Press the place-order button directly (invoice or {{testcard:visa}}), or report and finish." };
  // P2 F2: the global money lock: a task admitted to the shared lane (a dry run running next to others, in its own
  // headless context) never reaches a purchase. Only an exclusive task (alone) can.
  if ((task as Task & { lane?: string; isolated?: boolean }).lane === 'shared' && (task as Task & { isolated?: boolean }).isolated)
    return { ok: false, text: 'This task runs in parallel with others as a read-only / dry run: it cannot pay. Stop before the payment step and finish_task with the cart, delivery and total.' };
  // P2 E2: a task that asked to pay is never re-run by itself (autopay never goes through ctl.approve, so mark it here)
  (task as Task & { purchaseRequested?: boolean }).purchaseRequested = true;
  ctl.notePurchase?.(); // P2 G1 (S5): persisted (noteAction returns early once a state change was noted)
  ctl.noteAction?.('requested a purchase');
  // P2 M6 (review): one denial by Autopilot ends purchases for the task (a re-request would open another waiting window)
  const was = deniedByAutopilot.get(task.id);
  if (was) return { ok: false, text: `Autopilot already denied a purchase in this task: ${was} Do not ask again here; tell the user and finish. A new task can ask once the user has acted.` };
  const prev = approvedPurchase(task.id, merchant);
  if (prev && prev.currency === currency && a.total <= prev.total)
    return { ok: true, text: `Already approved: ${money(prev.total, currency)} at ${prev.merchant}. Continue with the payment.` };
  if (prev) revokePurchase(task.id, prev.merchant); // a higher total (or other currency) needs a new approval
  const ledgerId = prev ? prev.ledgerId ?? prev.approvalId : undefined; // P2 G1 (B2): the replacement settles/replaces the same ledger row

  const policy = effectivePolicy(); // [P2] card/autopay only on the Playwright path for now
  let stored: Awaited<ReturnType<typeof getCardSummary>>;
  let locked = false;
  try { stored = a.payment === 'card' ? await getCardSummary('default') : undefined; } catch { stored = undefined; locked = true; } // P2 K1: summary, no PIN
  const card = policy.mode !== 'handoff' ? stored : undefined;
  const needsCard = a.payment === 'card' && !stored && !locked;
  const mode: Purchase['mode'] = policy.mode !== 'handoff' && a.payment === 'card' && !card ? 'handoff' : policy.mode;
  const spent = spentToday(currency);
  const first = firstPurchaseOn(merchant);
  const purchase: Purchase = {
    merchant, items: a.items, total: a.total, currency, payment: a.payment, mode,
    ...(a.shipping !== undefined ? { shipping: a.shipping } : {}),
    ...(card ? { card: card.display } : {}),
    limits: {
      ...(policy.perPurchaseMax !== undefined ? { perPurchaseMax: policy.perPurchaseMax } : {}),
      ...(policy.dailyMax !== undefined ? { dailyMax: policy.dailyMax } : {}),
      spentToday: spent,
    },
    firstOnSite: first,
    ...(needsCard ? { needsCard: true } : {}),
  };
  const decision = autopayDecision(policy, { merchant, total: a.total, currency, payment: a.payment }, spent, first, !!card,
    { taskShops: taskShops(task), firstEver: firstPurchaseEver(), pinBound: walletVersion() === 2 }); // P2 K1
  const lines = [
    ...a.items.map((i) => `${i.qty} × ${i.name} — ${money(i.price, currency)}`),
    ...(a.shipping !== undefined ? [`Shipping: ${money(a.shipping, currency)}`] : []),
    `Total: ${money(a.total, currency)} (${a.payment}${purchase.card ? `, ${purchase.card}` : ''})`,
    ...(a.summary ? [a.summary] : []),
    ...(policy.mode === 'autopay' && !decision.auto ? [`Needs your approval: ${decision.reason}.`] : []),
  ];
  const action = `Pay ${money(a.total, currency)} at ${merchant}`;
  const approvalId = `appr_${randomUUID().replace(/-/g, '').slice(0, 10)}`;

  if (decision.auto) {
    const auto: Purchase = { ...purchase, autoApproved: true };
    deps.bus.emit({ t: 'approval', id: approvalId, action, risk: 'high', details: `${lines.join('\n')}\n${decision.reason}`, purchase: auto, task: task.id }); // P2 F2: + task
    deps.bus.emit({ t: 'approval_resolved', id: approvalId, decision: 'approved', task: task.id });
    deps.bus.emit({ t: 'toast', level: 'info', text: `${action}: ${decision.reason}`, task: task.id });
    openPurchase(task.id, { ...auto, approvalId, at: Date.now(), ...(ledgerId ? { ledgerId } : {}) }); // P2 G1 (B2) + F2
  } else {
    deps.bus.emit({ t: 'status', state: 'needs_you' });
    let res;
    try {
      res = await ctl.approve({ action, risk: 'high', details: lines.join('\n'), frame: deps.latestFrame(), purchase });
    } finally {
      deps.bus.emit({ t: 'status', state: 'working' });
    }
    if (res.decision !== 'approved') {
      const said = res.decision === 'edited' && res.finalText ? ` The user replied: "${res.finalText}".` : '';
      if (res.reason) { // P2 M6 (WAVE-M S3): Autopilot itself denied it (no PIN + cannot ask, time limit)
        deniedByAutopilot.set(task.id, res.reason);
        while (deniedByAutopilot.size > 200) deniedByAutopilot.delete(deniedByAutopilot.keys().next().value!);
        return { ok: false, text: `The purchase was NOT approved: ${res.reason} Do not pay and do not ask for it again in this task; tell the user this and finish.` };
      }
      return { ok: false, text: `The purchase was NOT approved.${said} Do not pay. Adjust the order or ask_user how to proceed.` };
    }
    const approved: ApprovedPurchase = { ...purchase, approvalId, at: Date.now(), ...(ledgerId ? { ledgerId } : {}) };
    openPurchase(task.id, approved);
    claimUnlock(task.id, approved); // P2 K1: cards the user's PIN opened belong to this purchase only (never autopay's)
  }

  const head = `${decision.auto ? 'Auto-approved' : 'Approved'}: ${money(a.total, currency)} at ${merchant}.`;
  const tail = 'Then click the final pay/place-order button (allowed now on this site). If the shop shows 3-D Secure/BankID, ' +
    'use ask_user kind "bank_approval" ("Approve in your bank app"), then re-check the page. If the total grows, call request_purchase again. ' +
    'finish_task with data {ordered: true, orderNumber, total, currency} only when the shop confirms the order.';
  if (a.payment !== 'card') return { ok: true, text: `${head} Complete the ${a.payment} payment. ${tail}` };
  if (mode === 'handoff')
    return { ok: true, text: `${head} Payment mode is handoff${policy.mode !== 'handoff' ? ' (no wallet card stored)' : ''}: do NOT type card details. ` +
      'Use ask_user kind "payment": "Type your card in the Autopilot browser window and press Pay, then answer Done". ' +
      'Then check the page; if the shop shows 3-D Secure/BankID, ask_user kind "bank_approval". finish_task with {ordered: true, ...} only when the shop confirms.' };
  const cvc = card?.hasCvc
    ? '{{card:default/cvc}}'
    : 'no CVC is stored: after the other fields, ask_user kind "payment" asking the user to type the CVC in the Autopilot browser window';
  return { ok: true, text: `${head} Type the card into the payment fields on this page (payment iframes are fine) with type/fill calls: ` +
    `number {{card:default/number}}, expiry {{card:default/exp}} (MM/YY) or {{card:default/exp_month}} + {{card:default/exp_year}} (YYYY), ` +
    `CVC ${cvc}, name {{card:default/name}}, postal code {{card:default/zip}} if asked. After the first card field, screenshots and ` +
    `snapshots are hidden until the page URL changes, so note the field refs first. ${tail}` };
}

/** finish_task: record approved purchases of this task in the ledger when the data says the order went through. */
export function recordIfOrdered(taskId: string, data: unknown): number {
  const d = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  if (d.ordered !== true && d.confirmed !== true) return 0;
  let n = 0;
  for (const p of approvedPurchases(taskId)) {
    if (p.recorded) continue;
    if (typeof d.merchant === 'string' && !siteMatches(p.merchant, normalizeSite(d.merchant))) continue;
    // P2 G1 (B2): same id as the pending row written at the pay click -> settles it (counted once)
    recordSpend({ id: p.ledgerId ?? p.approvalId, status: 'settled', merchant: p.merchant, total: p.total, currency: p.currency, taskId, time: new Date().toISOString(), items: p.items });
    p.recorded = true;
    forgetUnlocked(undefined, p); // P2 K1: the order settled; its opened cards are dropped
    n++;
  }
  return n;
}

// ---------- the internal tool ----------

export function purchaseTools(deps: PurchaseDeps) {
  return [
    tool('request_purchase',
      'Call BEFORE paying on any shop: after address and delivery are filled and the payment method is chosen, with the exact order summary from the page. ' +
      'Blocks until the user approves the purchase card (or autopay approves it within the user\'s limits). Only after approval can card placeholders ' +
      '({{card:default/number}} etc.) be typed and the final pay/place-order button be clicked, and only on this merchant\'s site. ' +
      'The reply says what to do next (type the wallet card, or hand off with ask_user kind "payment"). If the total grows, call it again. ' +
      'Never ask for card details in chat.',
      {
        merchant: z.string().describe('The shop\'s domain as in the address bar, e.g. "elkjop.no"'),
        items: z.array(z.object({ name: z.string(), qty: z.number().int().min(1), price: z.number().min(0) })).min(1),
        shipping: z.number().min(0).optional(),
        total: z.number().positive().describe('What the shop will charge in total, incl. shipping and fees, as shown on the page'),
        currency: z.string().describe('ISO code, e.g. NOK'),
        payment: z.enum(['card', 'invoice', 'vipps', 'klarna', 'paypal', 'other']),
        summary: z.string().optional().describe('One line: delivery option, pick-up store, anything the user should know'),
      },
      async (args) => {
        try {
          const r = await requestPurchase(args, deps);
          return { content: [{ type: 'text' as const, text: r.text }], ...(r.ok ? {} : { isError: true }) };
        } catch (e) {
          return { content: [{ type: 'text' as const, text: `request_purchase failed: ${(e as Error).message}` }], isError: true };
        }
      }),
  ];
}
