// P2 H2: clean starts. A learned flow must replay from nothing (verify clears the site's storage first): it either
// starts on a page that needs no state, or gets a setup prefix (the shortest learned flow on the same site that makes
// the state and reaches the start page), or is marked needsSetup with the reason.
import type { Flow, FlowStep, Postcondition } from '../../contracts/flow.js';
import { canonicalUrl, finishSteps, noteOf, paramsOf, type StepDraft } from './compile.js';
import { hasApprovedAncestor, isApproved, listFlows, pickVersion, saveNewVersion } from './store.js';
import { makeReview, matchesPending, matchesRejected } from './review.js';

/** Learn-only fields stored (and signed) with a flow next to the contract's Flow. */
export type LearnedExtras = {
  /** Learned from an exploring run (suite flow, verify-explore): replayed only when named, never offered by intent. */
  learnedFrom?: 'explore';
  /** The flow starts on a page that needs state no learned flow makes yet. */
  needsSetup?: { reason: string; startUrl: string };
  /** Its first `steps` steps are the setup prefix taken from that flow version. */
  setup?: { from: { id: string; version: number }; steps: number };
};
export type LearnedFlow = Flow & LearnedExtras;

/** The learn-only fields a new version (repair, relearn) keeps from the version it was made from. */
export function carryExtras(f: Flow): LearnedExtras {
  const x = f as LearnedFlow;
  return { ...(x.learnedFrom ? { learnedFrom: x.learnedFrom } : {}), ...(x.needsSetup ? { needsSetup: x.needsSetup } : {}), ...(x.setup ? { setup: x.setup } : {}) };
}
export type LearnedDraft = Omit<Flow, 'version'> & LearnedExtras;

/** Pages that only make sense with state: a cart, a checkout, an account, an order, a confirmation (English + Norwegian). */
const STATEFUL = /(?:^|[/#?=&._-])(cart|basket|bag|handlekurv|kurv|handlevogn|checkout|check-out|kasse|kassen|payment|betaling|account|my-account|konto|min-side|minside|profile|profil|orders?|ordre|bestillinger|confirm|confirmation|bekreft|bekreftelse|receipt|kvittering|thank-you|thankyou|takk|logout|logg-ut|settings|innstillinger|dashboard|wishlist|onskeliste)(?=$|[/#?=&._-])/i;

/** True when the page (path + fragment) needs state to show what a flow acts on. The site root never does. */
export function statefulPage(url: string | undefined): boolean {
  if (!url) return false;
  try { const u = new URL(url); return STATEFUL.test(`${u.pathname}${u.hash}`); } catch { return false; }
}

const NOT_STATE = new Set(['link', 'tab', 'heading', 'img', 'treeitem']);
/** A step that can make state: a button-like click, a fill, a select, a key press. Following a link makes none. */
export function stateMaking(s: Pick<FlowStep, 'kind'> & { target?: { role: string } }): boolean {
  if (s.kind === 'fill' || s.kind === 'select' || s.kind === 'press') return true;
  return s.kind === 'click' && !!s.target && !NOT_STATE.has(s.target.role);
}

/** The URL a postcondition pins (`^<escaped canonical url>$`), or undefined. */
export function urlOfPost(p: Postcondition | undefined): string | undefined {
  const m = p?.urlMatches ? /^\^(.*)\$$/.exec(p.urlMatches) : null;
  if (!m) return undefined;
  const u = m[1].replace(/\\(.)/g, '$1');
  return /^https?:\/\//.test(u) ? u : undefined;
}

type AnyStep = StepDraft | FlowStep;
const urlReached = (s: AnyStep): string | undefined => (s.kind === 'goto' ? canonicalUrl(s.url) : urlOfPost(s.post));
export const checkedSteps = (steps: AnyStep[]) => steps.filter((s) => s.kind !== 'goto' && !!(s.post.urlMatches || s.post.visible || s.post.absent)).length;

/**
 * Where a flow starts to depend on state it did not make: the first step that reaches a stateful page (by a goto or a
 * click) before any state-making step. Null: the flow starts clean.
 */
export function dependentStart(steps: AnyStep[]): { index: number; url: string } | null {
  let made = false;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (stateMaking(s as never)) made = true; // a button that adds to the cart and opens it made its own state
    const at = urlReached(s);
    if (at && !made && statefulPage(at)) return { index: i, url: at };
  }
  return null;
}

const bare = (s: AnyStep): StepDraft => { const { id: _i, label: _l, ...rest } = s as FlowStep; void _i; void _l; return rest as StepDraft; };
const hasCard = (s: AnyStep) => 'value' in s && typeof s.value === 'string' && /\{\{\s*card:/.test(s.value);

export type Prefix = { from: { id: string; version: number }; steps: StepDraft[]; verified: boolean };

/**
 * The setup prefix for a start page: among the site's flows that start clean, have no task params and no card or
 * final-pay step in the part used, the steps up to the first step that reaches `url` after a state-making step.
 * Verified flows first, then the fewest steps.
 */
export function findPrefix(domain: string, url: string, excludeId?: string): Prefix | null {
  let best: Prefix | null = null;
  for (const sum of listFlows(domain)) {
    if (sum.domain !== domain || sum.id === excludeId) continue;
    const f = pickVersion(sum.id) as LearnedFlow | null;
    if (!f || f.needsSetup || f.review?.state === 'pending' || f.review?.state === 'rejected') continue;
    if (dependentStart(f.steps)) continue;
    let made = false;
    for (let i = 0; i < f.steps.length; i++) {
      const s = f.steps[i];
      if ((s as { finalPay?: boolean }).finalPay || hasCard(s)) break;
      if (stateMaking(s as never)) made = true;
      if (i > 0 && made && s.kind !== 'goto' && urlReached(s) === url) { // reached by the site (a click), not a typed URL
        const part = f.steps.slice(0, i + 1);
        if (paramsOf(part).length) break; // a prefix's task params would collide with the flow's own (review answer 5)
        const cand: Prefix = { from: { id: f.id, version: f.version }, steps: part.map(bare), verified: isApproved(f) };
        if (!best || (cand.verified && !best.verified) || (cand.verified === best.verified && cand.steps.length < best.steps.length)) best = cand;
        break;
      }
    }
  }
  return best;
}

const gotoOf = (url: string): StepDraft => ({ kind: 'goto', url, post: { urlMatches: `^${url.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$` } });
const pathOf = (url: string) => { try { const u = new URL(url); return `${u.pathname}${u.hash}`; } catch { return url; } };

/**
 * Give step drafts a clean start: unchanged when they start clean; else the steps from the dependent point on, behind
 * a setup prefix, or behind a goto to that page with needsSetup.
 */
export function withSetup(steps: StepDraft[], domain: string, selfId?: string): { steps: StepDraft[] } & Pick<LearnedExtras, 'needsSetup' | 'setup'> {
  const dep = dependentStart(steps);
  if (!dep) return { steps };
  const rest = steps.slice(dep.index + 1);
  const p = findPrefix(domain, dep.url, selfId);
  if (p) return { steps: [...p.steps, ...rest], setup: { from: p.from, steps: p.steps.length } };
  const head = steps[dep.index].kind === 'goto' ? steps[dep.index] : gotoOf(dep.url);
  return {
    steps: [head, ...rest],
    needsSetup: { startUrl: dep.url, reason: `it starts on ${pathOf(dep.url)}, which needs state (a cart, a login, an order) that no learned flow on ${domain} makes and reaches yet` },
  };
}

/**
 * Retry the needsSetup flows of a site: one whose start page a clean flow now reaches gets a new version with that
 * prefix (a candidate; a pending review when it changes an approved flow). Returns the ids that got one.
 */
export function resolvePendingSetups(domain: string, redact: (s: string) => string = (s) => s): string[] {
  const done: string[] = [];
  for (const sum of listFlows(domain)) {
    if (sum.domain !== domain) continue;
    const f = pickVersion(sum.id) as LearnedFlow | null;
    if (!f?.needsSetup) continue;
    const p = findPrefix(domain, f.needsSetup.startUrl, f.id);
    if (!p) continue;
    const drafts = [...p.steps, ...f.steps.slice(f.steps[0]?.kind === 'goto' ? 1 : 0).map(bare)];
    const steps = finishSteps(drafts);
    if (matchesRejected(f.id, steps) !== null || matchesPending(f.id, steps) !== null) continue;
    const { version: _v, needsSetup: _n, review: _r, ...base } = f;
    void _v; void _n; void _r;
    const draft: LearnedDraft = {
      ...base, steps, params: paramsOf(steps), setup: { from: p.from, steps: p.steps.length }, status: 'candidate',
      provenance: { taskIds: f.provenance.taskIds, parent: { id: f.id, version: f.version } },
      ...(hasApprovedAncestor(f.id, f.version) ? { review: makeReview({ from: f.version, old: f.steps, neu: steps, how: 'relearn', redact }) } : {}),
    };
    draft.note = noteOf(draft) + `\nSetup: the first ${p.steps.length} steps come from ${p.from.id} v${p.from.version}.`;
    saveNewVersion(draft, (v) => noteOf({ ...draft, version: v }) + `\nSetup: the first ${p.steps.length} steps come from ${p.from.id} v${p.from.version}.\n`);
    done.push(f.id);
  }
  return done;
}
