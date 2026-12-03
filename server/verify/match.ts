// P2 E1: `autopilot verify` step 2. Maps diff signals to learned flows and site-suite flows, and decides what runs:
// learned replays first (no model), suite flows for changed files no learned flow covers, a short read-only exploratory
// check for changed pages no flow covers, and a smoke set of learned flows when changed code maps to nothing. Pure.
import type { Flow } from '../../contracts/flow.js';
import type { FileSignals, Signals } from './diff.js';
import { wordsOf } from './diff.js';

export type FlowFeatures = { routes: string[]; labels: string[]; words: string[] };
export type Candidate = {
  tier: 'learned' | 'suite';
  id: string;
  title: string;
  score: number;
  /** Human reasons, e.g. 'route /checkout (app/checkout/page.tsx) matches step s4 URL'. */
  why: string[];
  /** Changed files this candidate covers. */
  covers: string[];
  /** Learned flows: the version to replay. */
  version?: number;
  verified?: boolean;
  /** Selected only as part of the smoke set (changed code mapped to nothing). */
  smoke?: boolean;
};
export type NotRun = { id: string; why: string };
export type ExplorePlan = { routes: string[]; labels: string[]; files: string[] };
export type VerifyPlan = {
  learned: Candidate[];
  /** Every matching suite flow; run.ts runs those covering files no learned flow decided. */
  suite: Candidate[];
  explore: ExplorePlan | null;
  /** ui/code files that map to no flow. */
  unmapped: string[];
  notRun: NotRun[];
  /** Only docs/tests/images/lockfiles changed. */
  nothingToVerify: boolean;
  files: { path: string; kind: FileSignals['kind']; mappedTo: string[] }[];
};

const stripPh = (s: string) => s.replace(/\{\{[^}]*\}\}/g, ' ').replace(/\s+/g, ' ').trim();
const normLabel = (s: string) => stripPh(s).toLowerCase().replace(/[·•|:,.!?()[\]"“”'’]+/g, ' ').replace(/\s+/g, ' ').trim();

/** Segments of a route or URL path+hash ('/#/checkout' -> ['checkout']). */
export function segments(route: string): string[] {
  return route.toLowerCase().split(/[/#?]+/).map((s) => s.trim()).filter((s) => s && s !== '.' && s !== '^' && s !== '$');
}

/** A regex source from a postcondition, as a plain path (best effort): '^http://x\\.localhost:8088/#/checkout$' -> '/#/checkout'. */
export function routeOfPattern(src: string): string {
  const plain = src.replace(/^\^/, '').replace(/\$$/, '').replace(/\\(.)/g, '$1').replace(/\(\?:[^)]*\)\??|\.\*|\.\+|[()?*+]/g, '');
  try { const u = new URL(plain); return `${u.pathname}${u.hash}`; } catch { return plain.replace(/^[a-z]+:\/\/[^/#]+/i, ''); }
}

/** Is `want` (from the diff) a contiguous run of `have`'s segments? ':param' and '[id]' segments match anything. */
export function routeMatches(want: string, have: string): boolean {
  const w = segments(want);
  const h = segments(have);
  if (!w.length || !h.length || w.length > h.length) return false;
  const eq = (a: string, b: string) => a === b || a.startsWith(':') || b.startsWith(':') || /^\[.*\]$/.test(a) || /^\[.*\]$/.test(b);
  for (let i = 0; i + w.length <= h.length; i++) if (w.every((s, k) => eq(s, h[i + k]))) return true;
  return false;
}

export function labelMatches(want: string, have: string): boolean {
  const w = normLabel(want);
  const h = normLabel(have);
  if (w.length < 3 || !h) return false;
  if (w === h) return true;
  return new RegExp(`(^| )${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( |$)`).test(h) && (w.includes(' ') || w.length >= 4);
}

export function learnedFeatures(f: Flow): FlowFeatures {
  const routes: string[] = [];
  const labels: string[] = [];
  for (const s of f.steps) {
    if (s.kind === 'goto') { try { const u = new URL(s.url); routes.push(`${u.pathname}${u.hash}`); } catch { /* placeholder URL */ } }
    if ('target' in s && s.target) labels.push(s.target.name);
    if (s.post.urlMatches) routes.push(routeOfPattern(s.post.urlMatches));
    if (s.post.visible) labels.push(s.post.visible.name);
    if (s.post.absent) labels.push(s.post.absent.name);
  }
  const lab = [...new Set(labels.map(stripPh).filter(Boolean))];
  return { routes: [...new Set(routes)], labels: lab, words: wordsOf([f.id, f.intent, ...lab, ...routes].join(' ')) };
}

export function suiteFeatures(flow: { id: string; title: string; goal: string; checks: { kind: string; pattern?: string }[] }): FlowFeatures {
  const routes = new Set<string>();
  for (const m of flow.goal.matchAll(/https?:\/\/[^\s"'<>)]+/g)) { try { const u = new URL(m[0].replace(/[.,;]+$/, '')); routes.add(`${u.pathname}${u.hash}`); } catch { /* skip */ } }
  for (const m of flow.goal.matchAll(/(^|[\s(])(#?\/[a-z0-9][a-z0-9\-_/#]*)/gi)) routes.add(m[2]);
  for (const c of flow.checks) if ((c.kind === 'url') && c.pattern) routes.add(routeOfPattern(c.pattern));
  const labels = [...flow.goal.matchAll(/["“]([^"”]{3,60})["”]/g)].map((m) => m[1]);
  return { routes: [...routes].filter((r) => segments(r).length), labels, words: wordsOf(`${flow.id} ${flow.title} ${flow.goal}`) };
}

/** Score one flow against the diff. */
export function scoreFlow(feat: FlowFeatures, sig: Signals): { score: number; why: string[]; covers: string[] } {
  const why: string[] = [];
  const covers = new Set<string>();
  let route = 0, label = 0;
  const words = new Set<string>();
  for (const f of sig.files) {
    if (f.kind === 'other') continue;
    for (const r of f.routes) {
      const hit = feat.routes.find((h) => routeMatches(r.value, h));
      if (hit) { route = Math.max(route, r.strong ? 3 : 2); covers.add(f.path); if (why.length < 6) why.push(`route ${r.value} (${f.path}${r.strong ? '' : ', context'}) matches the flow's ${hit}`); }
    }
    for (const l of f.labels) {
      const hit = feat.labels.find((h) => labelMatches(l.value, h));
      if (hit) { label = 3; covers.add(f.path); if (why.length < 6) why.push(`label "${l.value}" (${f.path}) matches "${stripPh(hit)}"`); }
    }
    const shared = f.words.filter((w) => feat.words.includes(w.value));
    if (shared.length) { for (const w of shared) words.add(w.value); if (shared.length >= 2 || route || label) covers.add(f.path); }
  }
  const w = Math.min(words.size, 3);
  if (w) why.push(`shared words: ${[...words].slice(0, 5).join(', ')}`);
  const score = route + label + w;
  const selected = score >= 3 || words.size >= 2;
  return { score: selected ? score : 0, why: selected ? why : [], covers: selected ? [...covers] : [] };
}

const originOf = (u: string) => { try { return new URL(u).origin; } catch { return ''; } };

/** Learned flows whose every goto is on the target origin (a flow recorded on another port/host is never replayed). */
export function eligibleLearned(flows: Flow[], targetOrigin: string): { ok: Flow[]; notRun: NotRun[] } {
  const ok: Flow[] = [];
  const notRun: NotRun[] = [];
  for (const f of flows) {
    const gotos = f.steps.filter((s): s is Extract<Flow['steps'][number], { kind: 'goto' }> => s.kind === 'goto');
    const other = gotos.map((s) => originOf(s.url)).find((o) => o !== targetOrigin);
    if (!gotos.length) notRun.push({ id: f.id, why: 'the flow has no start URL' });
    else if (other !== undefined) notRun.push({ id: f.id, why: `recorded on ${other || 'a URL with a placeholder'}, not ${targetOrigin}` });
    else ok.push(f);
  }
  return { ok, notRun };
}

export type SuiteFlowLite = { id: string; title: string; goal: string; enabled: boolean; allowSite: boolean; checks: { kind: string; pattern?: string }[] };

export function planVerify(o: {
  signals: Signals;
  learned: Flow[];
  targetOrigin: string;
  suite?: { site: string; flows: SuiteFlowLite[]; notRunWhy?: string };
  /** Non-local target without --allow-writes: suite flows that change state are not run. */
  readOnly: boolean;
  max: number;
  /** --flow: only these ids (learned flow ids or suite flow ids). */
  only?: string[];
}): VerifyPlan {
  const files = o.signals.files;
  const relevant = files.filter((f) => f.kind !== 'other');
  const notRun: NotRun[] = [];
  const { ok, notRun: wrongOrigin } = eligibleLearned(o.learned, o.targetOrigin);
  notRun.push(...wrongOrigin);
  const byId = new Map<string, Flow>();
  for (const f of ok) { const prev = byId.get(f.id); if (!prev) byId.set(f.id, f); } // caller passes one version per id

  const learnedAll: Candidate[] = [...byId.values()].map((f) => {
    const s = o.only?.length ? { score: o.only.includes(f.id) ? 9 : 0, why: o.only.includes(f.id) ? ['named with --flow'] : [], covers: relevant.map((x) => x.path) } : scoreFlow(learnedFeatures(f), o.signals);
    return { tier: 'learned' as const, id: f.id, title: `${f.intent} on ${f.domain}`, score: s.score, why: s.why, covers: s.covers, version: f.version, verified: f.status === 'verified' };
  });
  const rank = (a: Candidate, b: Candidate) => b.score - a.score || Number(!!b.verified) - Number(!!a.verified) || a.id.localeCompare(b.id);
  let learned = learnedAll.filter((c) => c.score > 0).sort(rank);

  const suite: Candidate[] = [];
  if (o.suite) {
    if (o.suite.notRunWhy) notRun.push({ id: `suite ${o.suite.site}`, why: o.suite.notRunWhy });
    else {
      for (const f of o.suite.flows) {
        if (!f.enabled) continue;
        const s = o.only?.length ? { score: o.only.includes(f.id) ? 9 : 0, why: ['named with --flow'], covers: relevant.map((x) => x.path) } : scoreFlow(suiteFeatures(f), o.signals);
        if (!s.score) continue;
        if (o.readOnly && f.allowSite) { notRun.push({ id: `${o.suite.site}/${f.id}`, why: 'changes state on a non-local target (pass --allow-writes to run it)' }); continue; }
        suite.push({ tier: 'suite', id: f.id, title: f.title, score: s.score, why: s.why, covers: s.covers });
      }
      suite.sort(rank);
    }
  }

  const covered = new Set([...learned, ...suite].flatMap((c) => c.covers));
  const unmapped = relevant.filter((f) => !covered.has(f.path)).map((f) => f.path);

  // Smoke set: changed ui/code that maps to nothing -> every other eligible learned flow (free to replay), verified first.
  if (unmapped.length && !o.only?.length) {
    const rest = learnedAll.filter((c) => !learned.some((l) => l.id === c.id))
      .sort((a, b) => Number(!!b.verified) - Number(!!a.verified) || a.id.localeCompare(b.id));
    learned = [...learned, ...rest.map((c) => ({ ...c, smoke: true, why: [`smoke: ${unmapped.length} changed file(s) map to no flow`], covers: [] }))];
  }
  if (learned.length > o.max) {
    for (const c of learned.slice(o.max)) notRun.push({ id: c.id, why: `over --max ${o.max}` });
    learned = learned.slice(0, o.max);
  }

  // Exploratory: changed UI routes no flow covers, or UI changes on a host with no flows at all.
  const noFlows = !byId.size && !suite.length && !(o.suite && !o.suite.notRunWhy && o.suite.flows.length);
  const uiUncovered = relevant.filter((f) => f.kind === 'ui' && !covered.has(f.path) && (f.routes.length > 0 || noFlows));
  const explore: ExplorePlan | null = !o.only?.length && (uiUncovered.length || (noFlows && relevant.length))
    ? {
      routes: [...new Set((uiUncovered.length ? uiUncovered : relevant).flatMap((f) => f.routes.map((r) => r.value)))].slice(0, 10),
      labels: [...new Set((uiUncovered.length ? uiUncovered : relevant).flatMap((f) => f.labels.filter((l) => l.strong).map((l) => l.value)))].slice(0, 20),
      files: (uiUncovered.length ? uiUncovered : relevant).map((f) => f.path).slice(0, 30),
    }
    : null;

  const mappedTo = (p: string) => [...learned, ...suite].filter((c) => c.covers.includes(p)).map((c) => `${c.tier}:${c.id}`);
  return {
    learned, suite, explore, unmapped, notRun,
    nothingToVerify: !relevant.length && !o.only?.length,
    files: files.map((f) => ({ path: f.path, kind: f.kind, mappedTo: mappedTo(f.path) })),
  };
}
