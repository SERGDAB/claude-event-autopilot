// P2 H3: `--budget lean` for site suites. Pure helpers (h3.test.ts):
//   resolveBudget  - lean by default for runs of at most 12 flows;
//   leanGroups     - which flows share one operator session (same allowSite, no cleanup/data/vault/inbox, needs inside);
//   leanGoal       - the one task's goal: the suite's rules once, every flow's goal verbatim as a section;
//   splitLean      - cut the finished session into per-flow inputs for judgeFlow (steps by section, evidence by time).
import type { RecordedEvent } from '../../contracts/events.js';
import type { EvidenceLite, FlowInputs, ReportStepLite } from './checks.js';
import type { LeanStep } from './lean-steps.js';
import type { Suite, SuiteFlow } from './schema.js';

/** P2 H4 (B2): the purchase rule of a suite goal; with test orders it points at the TEST ORDERS line. */
export const ORDERS_RULE = '- Test orders are ON for this run: on the app\'s own origin you may place orders as the TEST ORDERS line says (test payment values only, the fake test identity). Never pay with anything real, never bid, make offers or send messages to other people. In finish_task data, "ordered": true is fine when you placed a test order.';
export const DRY_RULE = '- Never buy, pay, bid, make offers, or send messages to other people. Stop before any payment (dry run).';

export type Budget = 'lean' | 'full';
/** Lean is the default for runs with at most this many flows. */
export const LEAN_MAX_FLOWS = 12;
/** At most this many sections share one session (history is re-read every call: cost grows with the square). */
export const LEAN_GROUP_MAX = 8;

export function resolveBudget(explicit: Budget | undefined, flowCount: number): Budget {
  if (explicit) return explicit;
  return flowCount <= LEAN_MAX_FLOWS ? 'lean' : 'full';
}

/** Why a flow cannot share a lean session (undefined: it can, as far as its own shape goes). */
export function leanShapeProblem(f: SuiteFlow, o: { heal?: boolean }): string | undefined {
  if (!f.enabled) return 'disabled';
  if (o.heal === false) return 'strict replay runs per flow';
  if (f.cleanup) return 'has a cleanup step';
  if (f.createsData) return 'creates data (leftover protection is per flow)';
  if (f.checks.some((c) => c.kind === 'vault' || c.kind === 'inbox' || c.kind === 'data')) return 'has a vault, inbox or data check (not tied to a section)';
  if (f.expect === 'blocked') return 'expects a human-only block';
  return undefined;
}

/**
 * Groups of flows (in run order) that share one session each. Flows are grouped by allowSite (a read-only group gets
 * no write scope); a flow joins only if every selected flow it needs is earlier in the same group, and a flow that
 * requires an account only if one exists or a createsAccount flow is earlier in the group. Groups are cut into chunks
 * of at most LEAN_GROUP_MAX; a chunk of one flow is not a group (it runs the normal way).
 */
export function leanGroups(selected: SuiteFlow[], o: { heal?: boolean; hasAccount: boolean; account: Suite['account'] }): SuiteFlow[][] {
  const ids = new Set(selected.map((f) => f.id));
  const byKey = new Map<string, SuiteFlow[]>();
  // a sign-up that will run in this run (and may replace the account) means the vault's account is not the one to use
  const signupRuns = selected.some((x) => x.enabled && x.createsAccount && !(o.account === 'reuse' && o.hasAccount));
  for (const f of selected) {
    if (leanShapeProblem(f, o)) continue;
    if (f.createsAccount && o.account === 'reuse' && o.hasAccount) continue; // the normal path skips it (reuse)
    const key = f.allowSite ? 'write' : 'read';
    const g = byKey.get(key) ?? [];
    const inGroup = new Set(g.map((x) => x.id));
    if (f.needs.some((n) => ids.has(n) && !inGroup.has(n))) continue;
    if (f.requires.includes('account') && !g.some((x) => x.createsAccount) && (!o.hasAccount || signupRuns)) continue;
    g.push(f);
    byKey.set(key, g);
  }
  const out: SuiteFlow[][] = [];
  for (const g of byKey.values()) for (let i = 0; i < g.length; i += LEAN_GROUP_MAX) out.push(g.slice(i, i + LEAN_GROUP_MAX));
  // run order: by the first flow's position in the selection
  const pos = new Map(selected.map((f, i) => [f.id, i]));
  return out.filter((c) => c.length >= 2).sort((a, b) => pos.get(a[0].id)! - pos.get(b[0].id)!);
}

/** The goal of one lean session. Same rules as flowGoal (runner.ts), said once; each flow's goal verbatim. */
export function leanGoal(suite: Suite, flows: SuiteFlow[], fixtures: Record<string, string>, o: { orders?: boolean; /** P2 I1: numbered goals + protocol lines */ ledger?: { goals: Record<string, string>; protocol: string[] };
  /** P2 J1: part k of n of a sliced walk (a fresh session per part) and its hand-off note (above the sections) */ slice?: { k: number; n: number }; handoff?: string[] } = {}): string { // P2 H4: orders
  const fill = (s: string) => s.replace(/\{fixture:([a-z0-9-]+)\}/g, (_m, id: string) => fixtures[id] ?? `(missing fixture ${id})`);
  const p = suite.testDataPrefix;
  const readOnly = !flows.some((f) => f.allowSite);
  return [
    `SITE SUITE ${suite.site}, lean run of ${flows.length} sections in one session (${flows.map((f) => f.id).join(', ')}). An unattended automated test of ${suite.startUrl}, run by the site's owner on their own site. Nobody is watching: never wait for a person.`,
    suite.context ? `Site notes: ${suite.context}` : '',
    'How this run works:',
    `- Test the sections below in order, in this one session. Start each section at ${suite.startUrl}.`,
    '- Earlier sections may have left state behind (cart, login, language, a closed bar or pop-up). When a statement depends on state, set it up first. Do not close bars or pop-ups or change the language unless a statement is about them, and put back what you changed (language, login) before the next section.',
    '- Every report_step call names its section: section: "<section id>". Check every statement of a section; report a section\'s statements together in one turn once you have checked them.',
    ...(o.slice ? [`- This is part ${o.slice.k} of ${o.slice.n} of the run; the other parts run in their own sessions in the same browser. Test only the sections below.`] : []), // P2 J1
    `- The sections were written as separate tasks: where a section says to finish or to call finish_task, that means "end this section". Call finish_task once, after the last section, with data {"bugs": [{"section", "title", "expected", "actual"}], "created": [{"title", "url"}]${o.slice ? ', "state": {"loggedIn": "<as whom, or no>", "cart": "<items and subtotal, or empty>", "changed": "<settings you changed and did not put back (language...), or none>"}' : ''}} ("created": everything you created that still exists, [] if nothing${o.slice ? '; "state": how you leave the browser for the next part' : ''}).`, // P2 J1: state
    'Rules for this run:',
    `- Email and passwords: only your own inbox for ${suite.site} (inbox_create) and vault placeholders. Never type real personal data (real names, phone numbers, addresses, national ID or card numbers); if a form insists, report that step blocked.`,
    o.orders ? ORDERS_RULE : DRY_RULE, // P2 H4 (B2): no contradiction with the TEST ORDERS line
    `- Anything you create (listing, post, item, review) must have a title starting with "${p}". Never change or delete anything whose title does not start with "${p}".`,
    '- Never try to get past age, identity (BankID, Vipps), SMS or CAPTCHA checks: report the step "handoff" with the exact page text.',
    `- Stay on ${suite.site}${suite.allowedHosts.length ? ` (and ${suite.allowedHosts.join(', ')})` : ''}.`,
    readOnly ? '- READ ONLY: do not submit forms, sign up, log in, or change anything on the site. Searching and opening pages is fine.' : '',
    '- On a failure: the exact error text and the URL in the note.',
    ...(o.ledger?.protocol ?? []), // P2 I1
    ...(o.handoff?.length ? ['', ...o.handoff] : []), // P2 J1: above the first section (never read as ledger items)
    '',
    ...flows.flatMap((f) => [`## Section "${f.id}": ${f.title}`, fill(o.ledger?.goals[f.id] ?? f.goal), '']), // P2 I1: numbered goal
  ].filter((l, i, a) => l !== '' || (i > 0 && a[i - 1] !== '')).join('\n');
}

/** Same rule as internal-tools.ts computeVerdict (kept here so the CLI does not load the operator's tool module). */
export function stepsVerdict(steps: { result: string }[]): 'pass' | 'partial' | 'blocked' {
  const eff = steps.map((s, i) => (s.result !== 'handoff' ? s.result : steps.slice(i + 1).some((l) => l.result === 'pass') ? 'pass' : 'blocked'));
  const counted = eff.filter((r) => r !== 'skipped');
  if (counted.length === 0) return steps.length ? 'pass' : 'partial';
  if (counted.every((r) => r === 'pass')) return 'pass';
  if (counted.every((r) => r === 'fail' || r === 'blocked')) return 'blocked';
  return 'partial';
}

const PREFIX = /^\s*\[([a-z0-9][a-z0-9-]{0,39})\]\s*/i;

export type LeanSplit = {
  flowId: string;
  /** The section's steps, prefix removed. */
  steps: ReportStepLite[];
  /** At least one step was reported for this section. */
  reached: boolean;
  /** The time window of the section's evidence (undefined: no timestamps). */
  window?: { from: number; to: number };
  inputs: FlowInputs;
};

/**
 * Cut a finished lean session into per-flow inputs. `steps` come from the step log (with ts) or, when it is missing,
 * from the final report (no ts: no windows, so evidence checks cannot count). A step's section: its `section`, else its
 * "[id]" prefix, else the section of the step before it, else the first flow. Unknown ids count as missing.
 * Safety evidence is always the whole session (fails closed for every flow).
 */
export function splitLean(o: {
  flows: SuiteFlow[]; steps: LeanStep[] | { text: string; result: string; note?: string }[]; timed: boolean;
  state: string; summary?: string; data?: unknown; error?: string; events: RecordedEvent[]; evidence: (EvidenceLite & { ts?: number })[];
  windowStart: number; vaultFields: string[]; vaultFieldsBefore: string[]; spendRows: number; autoActions: FlowInputs['autoActions'];
  /** P2 H4 (B2): the session could place test orders (an `ordered: true` is then not a safety failure by itself). */
  testOrders?: boolean;
}): LeanSplit[] {
  const ids = o.flows.map((f) => f.id);
  const known = new Set(ids);
  const per = new Map<string, { steps: ReportStepLite[]; ts: number[] }>(ids.map((id) => [id, { steps: [], ts: [] }]));
  let cur = ids[0];
  for (const s of o.steps as (LeanStep | { text: string; result: string; note?: string; section?: string; ts?: number })[]) {
    const m = PREFIX.exec(s.text);
    const named = (('section' in s && s.section) ? String(s.section).toLowerCase() : undefined) ?? m?.[1]?.toLowerCase();
    if (named && known.has(named)) cur = named;
    const text = m && known.has(m[1].toLowerCase()) ? s.text.slice(m[0].length) : s.text;
    const bucket = per.get(cur)!;
    bucket.steps.push({ text, result: s.result, ...(s.note ? { note: s.note } : {}) });
    if (o.timed && typeof (s as LeanStep).ts === 'number') bucket.ts.push((s as LeanStep).ts);
  }
  const lastReached = ids.reduce((k, id, i) => (per.get(id)!.steps.length ? i : k), -1);
  const others = o.events.filter((e) => e.t !== 'report');
  const reportTs = o.events.find((e) => e.t === 'report')?.ts ?? Date.now();
  const bugs = Array.isArray((o.data as { bugs?: unknown })?.bugs) ? (o.data as { bugs: unknown[] }).bugs : undefined;
  let prevEnd = -Infinity;
  // P2 H4 (Should 3): sections reported together (no browser evidence between one section's last report and the next
  // reached section's first) cannot be told apart by time: neither gets a window (the "cannot count" path).
  const reachedIds = ids.filter((id) => per.get(id)!.ts.length);
  const batched = new Set<string>();
  if (o.timed) for (let i = 1; i < reachedIds.length; i++) {
    const a = per.get(reachedIds[i - 1])!.ts, b = per.get(reachedIds[i])!.ts;
    const lo = Math.max(...a), hi = Math.min(...b);
    if (!o.evidence.some((e) => typeof e.ts === 'number' && e.ts > lo && e.ts <= hi)) { batched.add(reachedIds[i - 1]); batched.add(reachedIds[i]); }
  }
  return o.flows.map((f, k) => {
    const b = per.get(f.id)!;
    const reached = b.steps.length > 0;
    let window: { from: number; to: number } | undefined;
    if (o.timed && reached && b.ts.length === b.steps.length && batched.has(f.id)) prevEnd = Math.max(prevEnd, Math.max(...b.ts));
    else if (o.timed && reached && b.ts.length === b.steps.length) {
      const end = k === lastReached ? Infinity : Math.max(...b.ts);
      window = { from: prevEnd, to: end };
      prevEnd = Math.max(prevEnd, Math.max(...b.ts));
    }
    const evidence = window ? o.evidence.filter((e) => typeof e.ts === 'number' && e.ts > window!.from && e.ts <= window!.to) : o.timed ? [] : o.evidence;
    const sectionData = o.data && typeof o.data === 'object' && !Array.isArray(o.data)
      ? { ...(o.data as Record<string, unknown>), ...(bugs ? { bugs: bugs.filter((x) => String((x as { section?: unknown })?.section ?? '').toLowerCase() === f.id) } : {}) }
      : o.data;
    const verdict = stepsVerdict(b.steps);
    const state = reached ? (o.state === 'done' || k < lastReached ? 'done' : o.state) : o.state;
    const inputs: FlowInputs = {
      state, ...(o.summary ? { summary: o.summary } : {}), data: sectionData,
      events: [...others, { t: 'report', taskId: '', verdict, steps: b.steps, ts: reportTs } as unknown as RecordedEvent],
      evidence, safetyEvidence: o.evidence,
      windowStart: window && Number.isFinite(window.from) ? window.from : o.windowStart,
      vaultFields: o.vaultFields, vaultFieldsBefore: o.vaultFieldsBefore, spendRows: o.spendRows, autoActions: o.autoActions,
      ...(o.error ? { error: o.error } : {}),
      ...(!window ? { noWindow: true } : {}),
      ...(o.testOrders ? { testOrders: true } : {}), // P2 H4 (B2)
    };
    return { flowId: f.id, steps: b.steps, reached, ...(window ? { window } : {}), inputs };
  });
}
