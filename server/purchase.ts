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
import { isProcessorHostName, processorHostOf, processorName } from './card-frames.js'; // P2 T2: processor checkout pages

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
/**
 * Latest top-page URL seen in browser tool inputs/results (Playwright "Page URL:", navigate).
 * P2 T2: `how` the browser got there, for the processor chain rule (below): 'typed' = a URL the model typed (a
 * navigate's own input), 'model' = a page the model picked (back/forward, a tab, a script), 'page' = what the page
 * showed after an action or by itself (a click, a redirect). Default 'page'.
 */
export function observePageUrl(url: string, taskId?: string, how: NavHow = 'page') {
  if (!/^https?:\/\//i.test(url)) return;
  pages.set(taskId ?? '', { url, seq: ++pageSeq });
  noteStretch(taskId ?? '', url, how); // P2 T2
}
export const pageUrl = (taskId?: string): string | undefined => {
  const own = taskId ? pages.get(taskId) : undefined;
  const none = pages.get('');
  return (own && (!none || own.seq > none.seq) ? own : none)?.url;
};
export const pageDomain = (taskId?: string) => domainOf(pageUrl(taskId));

// ---------- P2 T2: processor checkout pages (the chain rule) ----------
// A purchase approved for merchant M may continue on an exact processor checkout host P (card-frames.ts
// PROCESSOR_HOSTS: checkout.stripe.com; checkout.pay.localhost for local test shops). The task's own browser is tracked
// site by site from what browser results show: a "stretch" is the run of pages on one host. The stretch on P continues
// M's purchase only when:
//   - the site right before it was M (M's site or a subdomain of it; never another processor page),
//   - the page itself took the tab there: the task acted on M's page (a click, a key, a form; noted after the call ran:
//     server/wallet.ts scrubHook) after M was entered and after the model's own last navigation (a
//     typed URL, back/forward, a new tab or tab switch; noted before the call runs, server/wallet.ts wrap, so one that
//     errors after moving the tab counts too). So a typed Stripe URL, a typed shop URL that the shop redirects (an open
//     redirect would let a typed link pick the checkout session) or a page that forwards by itself after being opened
//     never count. A page script, or a key that navigates, on M taints M for good (it could rewire the shop's button).
//   - nothing the model picked since P was entered (another session URL typed on the same host, back, a tab, a script),
//   - M's last page was seen at most 15 minutes before P, and P was entered at most 15 minutes ago.
// Redirect hops inside one action that no browser result shows (M -> X -> P) are not seen (documented residual).
export const PROCESSOR_WINDOW_MS = 15 * 60_000;
export type NavHow = 'typed' | 'model' | 'page';
/** first/last: wall clock (ms, for the 15-minute window); seq: the order stamp when it was entered (see stamp()). */
type Stretch = { host: string; url: string; first: number; last: number; seq: number; byPage: boolean; tainted?: boolean; prev?: { host: string; last: number } };
const stretches = new Map<string, Stretch>();
/** Per task: when the model last navigated by its own choice, and when the task last acted on a page (ms). */
const lastNav = new Map<string, number>();
const lastAct = new Map<string, number>();
const hostOfUrl = (u: string): string => { try { return new URL(u).hostname.toLowerCase().replace(/\.$/, ''); } catch { return ''; } };
/** A monotonic clock for the order of navigations and actions (two in one millisecond still have an order). */
let tick = 0;
const stamp = () => (tick = Math.max(tick + 1, Date.now()));
/** A URL the model typed, with or without a scheme ("checkout.stripe.com/c/pay/x"): its host, or undefined. */
function typedHost(v: unknown): string | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined;
  const s = v.trim();
  const h = hostOfUrl(/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[a-z0-9.-]+:\d/i.test(s) ? s : `http://${s}`);
  return h || undefined;
}
const sameSite = (a: string, b: string) => siteMatches(a, b) || siteMatches(b, a);

/**
 * The navigations a browser call makes by the model's own choice: a typed URL ({host}) or an unknown place ({}).
 * Empty for calls that act on the page (click, type, keys) or only read it. Pure.
 */
export function modelNavigationOf(tool: string, input: Record<string, unknown>): { host?: string }[] {
  if (Array.isArray(input.actions))
    return (input.actions as { name?: string; input?: Record<string, unknown> }[]).flatMap((a) => modelNavigationOf(String(a?.name ?? ''), a?.input ?? {}));
  const t = tool.replace(/^mcp__.+?__/, '').toLowerCase();
  const action = typeof input.action === 'string' ? input.action.toLowerCase() : '';
  if (/back|forward|history|reload|refresh/.test(t)) return [{}];
  if (/navigate|goto|go_to|open_url|^open$|new_page/.test(t)) { const h = typedHost(input.url); return [h && !/^(back|forward)$/i.test(String(input.url).trim()) ? { host: h } : {}]; }
  if (/(^|_)tabs?(_|$)/.test(t)) return /^(list)?$/.test(action) && !/new|create|select|switch|close/.test(t) ? [] : [{}];
  if (/evaluate|run_code|javascript|script|close/.test(t)) return [{}];
  if (/press|key/.test(t) || action === 'key') {
    const k = String(input.key ?? input.text ?? '');
    if (/browser_?(back|forward)|alt\+(arrow)?(left|right)|(meta|cmd|command)\+(\[|\]|(arrow)?(left|right))/i.test(k)) return [{}];
  }
  return [];
}

type NavNote = { key: string; at: number; prevNav?: number; stretch?: Stretch; prevTainted?: boolean };
/**
 * Before a browser call runs (server/wallet.ts wrap): note a navigation the model picks (and taint the current site
 * for a page script or a key that navigates). Returns what to undo when the call is refused, or null.
 */
export function noteModelNavigation(taskId: string | undefined, tool: string, input: Record<string, unknown>): NavNote | null {
  const navs = modelNavigationOf(tool, input);
  if (!navs.length) return null;
  const key = taskId ?? '';
  const note: NavNote = { key, at: stamp(), prevNav: lastNav.get(key) };
  lastNav.set(key, note.at);
  const t = tool.replace(/^mcp__.+?__/, '').toLowerCase();
  const all = Array.isArray(input.actions) ? (input.actions as { name?: string }[]).map((a) => String(a?.name ?? '').toLowerCase()).join(' ') : t;
  if (/evaluate|run_code|javascript|script|press|key|close|computer/.test(all)) { // may move the tab later, or rewire the page
    const cur = stretches.get(key);
    if (cur) { note.stretch = cur; note.prevTainted = cur.tainted; cur.tainted = true; }
  }
  return note;
}
/** The call was refused (it never ran): undo what noteModelNavigation noted for it. */
export function forgetModelNavigation(_taskId: string | undefined, note: NavNote | null) {
  if (!note) return;
  if (lastNav.get(note.key) === note.at) { if (note.prevNav === undefined) lastNav.delete(note.key); else lastNav.set(note.key, note.prevNav); }
  if (note.stretch) note.stretch.tainted = note.prevTainted;
}
/** After a browser call ran and before its result's page is observed (server/wallet.ts scrubHook): it acted on the page. */
export function noteActedOnPage(taskId: string | undefined, tool: string, input: Record<string, unknown>) {
  if (isActingCall(tool, input) || input.submit === true) lastAct.set(taskId ?? '', stamp());
}
/** How a browser result's own page URL was reached (server/wallet.ts scrubHook): after a model navigation, the model's. */
export function resultHow(tool: string, input: Record<string, unknown>): NavHow {
  return modelNavigationOf(tool, input).length ? 'model' : 'page';
}

function noteStretch(key: string, url: string, how: NavHow) {
  const host = hostOfUrl(url);
  if (!host) return;
  const now = Date.now();
  const cur = stretches.get(key);
  const nav = lastNav.get(key) ?? 0;
  if (cur && cur.host === host) {
    // on a processor page, anything the model picked since it was entered (another session URL typed on the same host,
    // a reload, back, a tab, a script) ends the chain
    if (cur.byPage && isProcessorHostName(host) && (how !== 'page' || nav >= cur.seq)) cur.byPage = false;
    cur.last = now; cur.url = url;
    return;
  }
  // a new site: entered by the page itself only after an action on the site before (after that site was entered) that
  // came after the model's last navigation. A click on X that lands on M, which then forwards by itself, does not count.
  const byPage = !!cur && how === 'page' && !cur.tainted && (lastAct.get(key) ?? 0) > Math.max(nav, cur.seq);
  stretches.set(key, { host, url, first: now, last: now, seq: stamp(), byPage, ...(cur ? { prev: { host: cur.host, last: cur.last } } : {}) });
  while (stretches.size > 200) stretches.delete(stretches.keys().next().value!);
}

/**
 * P2 T2: the processor page this task's browser is on now, entered from M by the page itself within the window
 * (the chain rule): {p, m, url}, or null. `m` is the host of the site before (M's site).
 */
export function processorChain(taskId: string | undefined): { p: string; m: string; url: string } | null {
  if (!taskId) return null;
  const cur = stretches.get(taskId);
  if (!cur || !cur.byPage || !cur.prev || !isProcessorHostName(cur.host) || isProcessorHostName(cur.prev.host)) return null;
  // P2 T2: a model navigation since P was entered ends it at once, before any page shows where it went (a navigate that
  // errored after moving the tab, a script whose result shows no page URL)
  if ((lastNav.get(taskId) ?? 0) >= cur.seq) return null;
  const now = Date.now();
  if (now - cur.first > PROCESSOR_WINDOW_MS || cur.first - cur.prev.last > PROCESSOR_WINDOW_MS) return null;
  const u = pageUrl(taskId); // the page the task is on now (a newer no-task page wins there: then no chain)
  if (!u || hostOfUrl(u) !== cur.host) return null;
  return { p: cur.host, m: cur.prev.host, url: u };
}

// ---------- purchase scopes ----------

export type ApprovedPurchase = Purchase & { approvalId: string; at: number; recorded?: boolean; finalClicks?: number; ledgerId?: string; /** P2 T2: the processor checkout host it was paid on (the ledger row's `via`) */ via?: string }; // P2: finalClicks; P2 G1: ledgerId (spend ledger row id, kept across a re-request)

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
// P2 T2: amounts with the currency before ("Betal NOK 10,00", "kr 10,00", "$1,234.56", "€ 9,90") as well as after
// ("128 kr", "10,00 NOK", "99,-"), and en-US thousands ("1,234.56 kr" was read as 234.56). Spaces, no-break spaces
// (U+00A0, U+202F), dots and commas group thousands.
const AMOUNT_NUM = String.raw`(\d{1,3}(?:[ \u00A0\u202F.,'\u2019]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)`; // P2 T2 (review): + ' and ’ (de-CH "NOK 1’500.00")
const CUR_BEFORE = String.raw`(nok|sek|dkk|isk|eur|usd|gbp|chf|us\$|kr\.?|€|\$|£)`;
const CUR_AFTER = String.raw`(kroner|krone|kr|nok|sek|dkk|isk|eur|usd|gbp|chf|€|\$|£|,-)`;
// P2 T2 (review): two regexes run on their own, so their matches may overlap (the number-first form can no longer eat
// the currency of the amount after it), and only spaces on the same line between a currency and its number: newlines
// and tabs, which innerText puts between blocks and table cells, never join them ("Pikachu 151\nNOK 10,00" was read as
// 151 NOK, "Antall 1\nNOK 1 500,00" as 1 NOK).
const MONEY_CUR_FIRST = new RegExp(String.raw`(?<![\p{L}\p{N}_$])${CUR_BEFORE}[   ]{0,2}${AMOUNT_NUM}(?![\p{N}])`, 'giu');
const MONEY_NUM_FIRST = new RegExp(String.raw`(?<![\p{N}.,])${AMOUNT_NUM}[   ]?${CUR_AFTER}(?![\p{L}\p{N}_])`, 'giu');
/** "1 234,56" -> 1234.56, "1,234.56" -> 1234.56, "10,00" -> 10, "12.345" -> 12345 (three digits after the last mark: grouping). */
function amountValue(s: string): number {
  const t = s.replace(/[\s\u00A0\u202F'\u2019]/g, ''); // P2 T2 (review): + ' and ’
  const last = Math.max(t.lastIndexOf(','), t.lastIndexOf('.'));
  if (last < 0) return Number(t);
  if (t.length - last - 1 === 3) return Number(t.replace(/[.,]/g, ''));
  return Number(`${t.slice(0, last).replace(/[.,]/g, '')}.${t.slice(last + 1)}`);
}
/** The currency a token names: an ISO code, 'KR' (any krone), '$' (any dollar), or undefined (",-"). */
function currencyOf(tok: string): string | undefined {
  const t = tok.toLowerCase().replace(/\.$/, '');
  if (t === ',-') return undefined;
  if (t === 'kr' || t === 'krone' || t === 'kroner') return 'KR';
  return ({ '€': 'EUR', '£': 'GBP', '$': '$', 'us$': 'USD' } as Record<string, string>)[t] ?? t.toUpperCase();
}
/** P2 T2: does a shown currency fit the approved ISO currency? (none shown, the same code, kr for a krone, $ for a dollar) */
export function currencyFits(shown: string | undefined, approved: string): boolean {
  const a = approved.toUpperCase();
  return !shown || shown === a || (shown === 'KR' && /^(NOK|SEK|DKK|ISK)$/.test(a)) || (shown === '$' && /D$/.test(a));
}
/** P2 T2: every money amount in a text: value, currency (see currencyOf) and the text as shown. Pure. */
export function moneyIn(text: string): { value: number; currency?: string; raw: string }[] {
  const out: { value: number; currency?: string; raw: string }[] = [];
  // P2 T2 (review): every reading of both forms, in text order (a number may be read twice: the larger reading is never
  // lost, so a check against the approved total fails closed)
  const t = text.slice(0, 100_000);
  const hits = [
    ...[...t.matchAll(MONEY_CUR_FIRST)].map((m) => ({ m, tok: m[1], num: m[2] })),
    ...[...t.matchAll(MONEY_NUM_FIRST)].map((m) => ({ m, tok: m[2], num: m[1] })),
  ].sort((a, b) => (a.m.index ?? 0) - (b.m.index ?? 0));
  for (const { m, tok, num } of hits) {
    const value = amountValue(num);
    const currency = currencyOf(tok);
    if (Number.isFinite(value)) out.push({ value, ...(currency ? { currency } : {}), raw: m[0].replace(/\s+/g, ' ').trim() });
  }
  return out;
}
function amountsIn(input: Record<string, unknown>): number[] {
  const out: number[] = [];
  for (const k of LABEL_KEYS) {
    const v = input[k];
    if (typeof v === 'string') out.push(...moneyIn(v).map((a) => a.value)); // P2 T2: the shared parser (currency before or after)
  }
  return out;
}
const labelOf =(input: Record<string, unknown>) => LABEL_KEYS.map((k) => input[k]).filter((v) => typeof v === 'string').join(' ');
const byTask = new Map<string, Map<string, ApprovedPurchase>>();

export function approvedPurchases(taskId: string): ApprovedPurchase[] {
  return [...(byTask.get(taskId)?.values() ?? [])];
}

/**
 * The approved purchase of this task whose merchant covers `domain` (the top page's domain).
 * P2 T2: a processor checkout host is never a merchant's own site (a purchase on "localhost" or "stripe.com" does not
 * cover checkout.pay.localhost / checkout.stripe.com): only purchaseOnPage reaches it, through the chain rule.
 */
export function approvedPurchase(taskId: string, domain: string | undefined): ApprovedPurchase | undefined {
  if (!domain || isProcessorHostName(domain)) return undefined; // P2 T2
  return approvedPurchases(taskId).find((p) => siteMatches(p.merchant, domain));
}

/**
 * P2 T2: the approved purchase that covers the page the task is on, and the processor host when that page is a
 * processor checkout page M sent the browser to (chain rule; card-frames.ts processorHostOf for the scheme and the
 * local-shop rule). Never on a processor page for a dry run, a test-orders run or a call with no task.
 * Used by the purchase gate, the wallet guard and request_purchase; everything else keeps approvedPurchase (M only).
 */
export function purchaseOnPage(task: Pick<Task, 'id' | 'dryRun' | 'kind' | 'testOrders'> | undefined, domain: string | undefined): { p: ApprovedPurchase; via?: string } | undefined {
  if (!task || !domain) return undefined;
  const d = domain.toLowerCase().replace(/\.$/, '');
  if (!isProcessorHostName(d)) { const p = approvedPurchase(task.id, d); return p ? { p } : undefined; }
  if (!task.id || isTestOrders(task) || task.dryRun === true || (task.kind === 'scenario' && task.dryRun !== false)) return undefined;
  const ch = processorChain(task.id);
  if (!ch || ch.p !== d) return undefined;
  const p = approvedPurchases(task.id).find((x) => siteMatches(x.merchant, ch.m) && processorHostOf(ch.url, x.merchant) === ch.p);
  // P2 T2 (review): autopay never covers a payment on a processor page, also when it approved the purchase on the
  // shop's own page first: request_purchase on P asks the user (autoApprovedOnProcessor gives the refusal)
  return p && !p.autoApproved ? { p, via: ch.p } : undefined;
}

/** P2 T2 (review): the shop's autopay-approved purchase the processor page P would continue, if that is why none covers P. */
export function autoApprovedOnProcessor(task: Pick<Task, 'id' | 'dryRun' | 'kind' | 'testOrders'> | undefined, domain: string | undefined): ApprovedPurchase | undefined {
  if (!task?.id || !domain) return undefined;
  const d = domain.toLowerCase().replace(/\.$/, '');
  if (!isProcessorHostName(d)) return undefined;
  const ch = processorChain(task.id);
  if (!ch || ch.p !== d) return undefined;
  return approvedPurchases(task.id).find((x) => x.autoApproved && siteMatches(x.merchant, ch.m) && processorHostOf(ch.url, x.merchant) === ch.p);
}
/** P2 T2 (review): the refusal for a payment page whose shop purchase autopay approved. */
export const AUTO_ON_PROCESSOR = (p: ApprovedPurchase, via: string) =>
  `Autopay approved the purchase at ${p.merchant}, but autopay never covers paying on ${processorName(via)} (${via}). Call request_purchase here on this payment page (merchant "${p.merchant}", the total it shows): the user approves it, then pay.`;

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
  if (taskId === undefined) { byTask.clear(); pages.clear(); stretches.clear(); lastNav.clear(); lastAct.clear(); return; } // P2 T2: + the chain state
  byTask.delete(taskId);
  pages.delete(taskId);
  pages.delete('');
  for (const k of [taskId, '']) { stretches.delete(k); lastNav.delete(k); lastAct.delete(k); } // P2 T2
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
// P2 T2: the page a judged view's element is on (its tab's top URL) and, for a final pay on a processor page, the money
// amounts that page shows (server/page-truth.ts reads them). No entry = the element was not checked on a page.
const judgedPages = new WeakMap<object, { url: string; amounts?: string }>();
export function markJudgedPage(view: object, page: { url: string; amounts?: string }) { judgedPages.set(view, page); }

/**
 * P2 T2: the final pay click on a processor page P for purchase p: the element must have been checked on P itself (page
 * truth), and the amounts on the button and the page must be readable, in the approved currency and not above the
 * approved total. Returns a deny message or null.
 */
function processorPayCheck(view: Record<string, unknown>, p: ApprovedPurchase, via: string): string | null {
  const jp = judgedPages.get(view);
  if (!jp || processorHostOf(jp.url, p.merchant) !== via)
    return `Autopilot could not check this pay button on the payment page (${via}) itself, so it is not pressed. Take a fresh snapshot and click the pay button by its ref (one click, not in a batch).`;
  // P2 T2 (review): each text on its own (a number at the end of one never pairs with a currency at the start of the next)
  const shown = [...LABEL_KEYS.map((k) => view[k]), view.page_names, ...(jp.amounts ?? '').split(' | ')]
    .flatMap((v) => (typeof v === 'string' ? moneyIn(v) : []));
  if (!shown.length)
    return `Autopilot could not read the amount on this payment page (${via}), so pay is not pressed. Read the page (snapshot): if it shows no total, hand off with ask_user kind "payment".`;
  const foreign = shown.find((a) => !currencyFits(a.currency, p.currency));
  if (foreign) return `The payment page shows ${foreign.raw}, not ${p.currency} as the user approved. Do not pay; tell the user.`;
  const over = shown.filter((a) => a.value > p.total + 0.5).sort((a, b) => b.value - a.value)[0];
  if (over) return `The payment page shows ${over.raw} but the user approved ${money(p.total, p.currency)}. Read the new total and call request_purchase again; do not click.`;
  return null;
}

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
  const on = purchaseOnPage(task, domain); // P2 T2: the merchant's own page, or a processor page it sent the browser to
  const p = on?.p;
  const via = on?.via;
  if (isFinalPayClick(tool, view)) { // P2 M1: view
    const dry = task.dryRun === true || (task.kind === 'scenario' && task.dryRun !== false);
    if (dry) return { behavior: 'deny', message: 'dryRun: stop at the payment step. Do not press pay/place-order; finish_task with the cart, delivery and total.' };
    const autoP = !p ? autoApprovedOnProcessor(task, domain) : undefined; // P2 T2 (review)
    if (autoP) return { behavior: 'deny', message: AUTO_ON_PROCESSOR(autoP, domain!.toLowerCase()) };
    if (!p && isProcessorHostName(domain)) // P2 T2
      return { behavior: 'deny', message: `This pay button is on a payment page (${domain}) that has no approved purchase from the shop that sent you there (it must be reached by clicking the shop's own pay / continue button on the shop's page, within 15 minutes, with no URL typed on the way, and request_purchase called with the shop as merchant). Do not pay here; go back to the shop's checkout or tell the user.` };
    if (!p) return { behavior: 'deny', message: `This looks like a final pay/place-order click on ${domain ?? 'an unknown page'}: call request_purchase first (with the order summary and total), then click again.` };
    // P2 G1 (S11): a batch would skip the click count, the amount check and the pending ledger row: never pay in a batch
    if (Array.isArray(input.actions)) return { behavior: 'deny', message: 'Press the final pay/place-order button on its own (one click action, not inside a batch).' };
    // P2: the button must not show more than the user approved (total rising after approval).
    const over = amountsIn(typeof view.page_names === 'string' ? { ...view, label: view.page_names } : view).find((n) => n > p.total + 0.5); // P2 M1: the button's own names when judged
    if (over !== undefined) return { behavior: 'deny', message: `The pay button shows ${over} but the user approved ${p.total} ${p.currency}. Read the new total and call request_purchase again; do not click.` };
    // P2 T2: on a processor page: the element checked on that page, the page's amounts readable, in the approved
    // currency and not above the approved total
    if (via) { const why = processorPayCheck(view, p, via); if (why) return { behavior: 'deny', message: why }; }
    // P2: one final-pay click per approval; a second only if the first changed nothing (evidence no-op).
    const clicks = p.finalClicks ?? 0;
    // (the async bank-challenge check in server/evidence.ts runs before a 2nd click and refuses it while one shows)
    if (clicks >= 3) // P2: room to fix a form error and retry; every repeat first passes the bank-dialog check
      return { behavior: 'deny', message: 'Pay was already pressed 3 times under this approval. Read the page for an error message and report it. If it shows a bank / 3-D Secure / BankID approval, call ask_user kind "bank_approval" and wait: never click it yourself. Otherwise read the page and report.' };
    // P2 G1 (B2): the first pay click may move money: a pending ledger row counts toward the limits from now on, whether
    // or not the task ever reaches finish_task (settled there; only the user voids it). No row, no click (fail closed).
    const why = notePending(task, p, via); // P2 T2: + via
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
    const why = notePending(task, p, via); // P2 T2: + via
    if (why) return { behavior: 'deny', message: why };
  }
  // card placeholders under an approved purchase: the wallet guard already checked everything else
  if (p && !Array.isArray(input.actions) && /\{\{\s*card\s*:/i.test(JSON.stringify(input))) {
    // P2 G1 (B2): typed card details can be submitted without a pay click (Enter, submit: true): count from here
    const why = notePending(task, p, via); // P2 T2: + via
    return why ? { behavior: 'deny', message: why } : { behavior: 'allow', updatedInput: input };
  }
  // P2 G1 (B2): a key press / form submit under an approved purchase on its page can submit the payment form
  if (p && (isSubmitKey(tool, input))) { const why = notePending(task, p, via); if (why) return { behavior: 'deny', message: why }; } // P2 T2: + via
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

/**
 * Write this purchase's pending ledger row once (idempotent). Returns a deny message when the ledger cannot be written.
 * P2 T2: `via` = the processor checkout host this money step runs on: the purchase (and its ledger rows) keep merchant
 * M and add `via`.
 */
function notePending(task: Task, p: ApprovedPurchase, via?: string): string | null {
  if (via && !p.via) p.via = via; // P2 T2: approved on M (or on P), paid on P
  if (p.recorded) return null;
  const id = p.ledgerId ?? p.approvalId;
  // the ledger, not a memory flag: a row the user cleared while the task still runs is written again on the next step
  const cur = pendingSpend().find((e) => e.id === id); // a re-request with another total updates the row (last wins)
  if (cur && cur.total === p.total && cur.currency === p.currency && cur.via === p.via) return null; // P2 T2: + via
  try {
    recordSpend({ id, status: 'pending', merchant: p.merchant, total: p.total, currency: p.currency, taskId: task.id, time: new Date().toISOString(), items: p.items, ...(p.via ? { via: p.via } : {}) }); // P2 T2: + via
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
  ctx: { taskShops?: string[]; firstEver?: boolean; /** P2 K1: the saved card opens only with the PIN */ pinBound?: boolean; /** P2 T2: paid on a processor checkout page */ via?: string } = {},
): { auto: boolean; reason: string } {
  const no = (reason: string) => ({ auto: false, reason });
  if (policy.mode !== 'autopay') return no(`payment mode is ${policy.mode}`);
  if (!hasCard) return no('no wallet card');
  if (p.payment !== 'card') return no('autopay covers card payments only');
  // P2 T2: a purchase paid on a processor's page the shop sent the browser to is always the user's decision
  if (ctx.via) return no(`it is paid on ${processorName(ctx.via)} (${ctx.via}), not on the shop's own page`);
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
  // P2 T2: on a processor checkout page (Stripe Checkout) the purchase is the shop's (M) that sent the browser there
  let via: string | undefined;
  if (isProcessorHostName(domain)) {
    const ch = processorChain(ctl.task.id);
    if (!ch || ch.p !== domain.toLowerCase())
      return { ok: false, text: `This payment page (${domain}) was not reached by a click on a shop's own page (within 15 minutes, with no URL typed, tab switched or page script on the way; a typed checkout link does not count, even one the shop redirects), so Autopilot takes no purchase here. Open the shop's page and click its own pay / continue button to get here.` };
    const m = normalizeSite(ch.m);
    if (!siteMatches(merchant, ch.m))
      return { ok: false, text: siteMatches(merchant, domain) || isProcessorHostName(merchant)
        ? `merchant must be the shop, not its payment page: this ${processorName(domain)} page (${domain}) was opened by ${m}. Call request_purchase with merchant "${m}".`
        : `merchant ${merchant} is not the shop that sent you to this payment page (${m}). Call request_purchase with merchant "${m}".` };
    if (processorHostOf(ch.url, merchant) !== ch.p)
      return { ok: false, text: `${domain} takes payments only for local test shops; ${merchant} is not one. Do not pay here; tell the user.` };
    via = ch.p;
  } else if (!siteMatches(merchant, domain))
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
  // P2 T2 (review): on a processor page an autopay approval from the shop's page is not enough: the user approves it here
  if (prev && prev.currency === currency && a.total <= prev.total && !(via && prev.autoApproved))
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
  const purchase: Purchase & { via?: string } = { // P2 T2: + via (the cockpit and the ledger keep merchant = the shop)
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
    ...(via ? { via } : {}),
  };
  const decision = autopayDecision(policy, { merchant, total: a.total, currency, payment: a.payment }, spent, first, !!card,
    { taskShops: taskShops(task), firstEver: firstPurchaseEver(), pinBound: walletVersion() === 2, ...(via ? { via } : {}) }); // P2 K1; P2 T2: + via
  const where = via ? `${merchant}, paid on ${processorName(via)} (${via})` : merchant; // P2 T2
  const lines = [
    ...(via ? [`${where}.`] : []), // P2 T2
    ...a.items.map((i) => `${i.qty} × ${i.name} — ${money(i.price, currency)}`),
    ...(a.shipping !== undefined ? [`Shipping: ${money(a.shipping, currency)}`] : []),
    `Total: ${money(a.total, currency)} (${a.payment}${purchase.card ? `, ${purchase.card}` : ''})`,
    ...(a.summary ? [a.summary] : []),
    ...(policy.mode === 'autopay' && !decision.auto ? [`Needs your approval: ${decision.reason}.`] : []),
  ];
  const action = `Pay ${money(a.total, currency)} at ${where}`; // P2 T2: names the payment page too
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

  const head = `${decision.auto ? 'Auto-approved' : 'Approved'}: ${money(a.total, currency)} at ${where}.`; // P2 T2: where
  // P2 T2: on the processor page: what goes in its other fields, and where the order is confirmed
  const onP = via
    ? ` On this ${processorName(via)} page: the email as plain text (your own inbox address for ${merchant}); name on card {{card:default/name}}; ` +
      'country and postal code from the profile; leave "save my info" (Link) unchecked; press its pay button once. It returns you to the shop: the order is confirmed there.'
    : '';
  const tail = `Then click the final pay/place-order button (allowed now on this site).${onP} If the shop shows 3-D Secure/BankID, ` +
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
    if (typeof d.merchant === 'string' && !siteMatches(p.merchant, normalizeSite(d.merchant)) && !(p.via && normalizeSite(d.merchant) === p.via)) continue; // P2 T2: or its payment page
    // P2 G1 (B2): same id as the pending row written at the pay click -> settles it (counted once)
    recordSpend({ id: p.ledgerId ?? p.approvalId, status: 'settled', merchant: p.merchant, total: p.total, currency: p.currency, taskId, time: new Date().toISOString(), items: p.items, ...(p.via ? { via: p.via } : {}) }); // P2 T2: + via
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
      'If the shop itself sent you on to Stripe Checkout (checkout.stripe.com) to pay, call it there with merchant = the shop\'s domain (not Stripe) and the total Stripe shows. ' + // P2 T2
      'The reply says what to do next (type the wallet card, or hand off with ask_user kind "payment"). If the total grows, call it again. ' +
      'Never ask for card details in chat.',
      {
        merchant: z.string().describe('The shop\'s domain as in the address bar, e.g. "elkjop.no" (on Stripe Checkout: the shop that sent you there)'), // P2 T2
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
