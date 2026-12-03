// C2 (M4): `autopilot data stats` and Loop 1, `autopilot data report` (runs/reports/<date>.md): top failing steps,
// sites with falling success, and suggested RULES.md edits (text only; nothing is ever applied).
import fs from 'node:fs';
import path from 'node:path';
import type { TrajectoryRecord } from '../../contracts/trajectory.js';
import { paths } from '../config.js';
import { table } from '../sites.js';

type Rec = TrajectoryRecord & { _incomplete?: boolean };

export type Group = { key: string; runs: number; ok: number; successRate: number };
export type FailingStep = { action: string; role: string; name: string; count: number; sites: string[]; examples: string[]; codes: string[] };
export type DataStats = {
  total: number; ok: number; successRate: number; incomplete: number; evalRuns: number;
  from?: string; to?: string;
  bySite: Group[]; byIntent: Group[]; byMode: Group[];
  topFailingSteps: FailingStep[];
  costUsd: number; noopSteps: number; humanSteps: number;
};

const okOf = (r: Rec) => r.outcome?.status === 'success';
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

function groups(recs: Rec[], keyOf: (r: Rec) => string | undefined): Group[] {
  const m = new Map<string, Group>();
  for (const r of recs) {
    const k = keyOf(r) ?? '(none)';
    const g = m.get(k) ?? { key: k, runs: 0, ok: 0, successRate: 0 };
    g.runs++;
    if (okOf(r)) g.ok++;
    m.set(k, g);
  }
  for (const g of m.values()) g.successRate = g.runs ? g.ok / g.runs : 0;
  return [...m.values()].sort((a, b) => b.runs - a.runs || a.key.localeCompare(b.key));
}

/** Failing browser steps grouped by (action, role, name), most frequent first. */
export function failingSteps(recs: Rec[]): FailingStep[] {
  const m = new Map<string, FailingStep>();
  for (const r of recs) {
    for (const s of r.steps) {
      if ((s.result.ok && !s.result.noop) || /^no result/.test(s.result.error ?? '') || s.action === 'tool' || s.action === 'wait_for_human' || s.source === 'human') continue;
      const role = s.target?.role ?? '-';
      const name = s.target?.name ?? s.target?.element ?? '-';
      const k = `${s.action}\u0000${role}\u0000${name.toLowerCase()}`;
      const f = m.get(k) ?? { action: s.action, role, name, count: 0, sites: [], examples: [], codes: [] };
      f.count++;
      const site = r.task.site ?? '-';
      if (!f.sites.includes(site)) f.sites.push(site);
      const ex = clip((s.result.error ?? (s.result.noop ? 'no-op (nothing changed)' : 'failed')).replace(/\s+/g, ' '), 160);
      if (f.examples.length < 3 && !f.examples.includes(ex)) f.examples.push(ex);
      const code = r.outcome?.failure?.code;
      if (code && !f.codes.includes(code)) f.codes.push(code);
      m.set(k, f);
    }
  }
  return [...m.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

export function computeStats(all: Rec[], o: { includeEval?: boolean } = {}): DataStats {
  const evalRuns = all.filter((r) => r.outcome?.eval || r.task.source === 'eval').length;
  const recs = o.includeEval ? all : all.filter((r) => !(r.outcome?.eval || r.task.source === 'eval'));
  const ok = recs.filter(okOf).length;
  return {
    total: recs.length, ok, successRate: recs.length ? ok / recs.length : 0,
    incomplete: recs.filter((r) => r._incomplete).length, evalRuns,
    ...(recs.length ? { from: recs[0].started_at, to: recs[recs.length - 1].started_at } : {}),
    bySite: groups(recs, (r) => r.task.site),
    byIntent: groups(recs, (r) => r.task.intent),
    byMode: groups(recs, (r) => r.mode),
    topFailingSteps: failingSteps(recs).slice(0, 20),
    costUsd: Math.round(recs.reduce((s, r) => s + (r.outcome?.stats.cost_usd ?? 0), 0) * 10000) / 10000,
    noopSteps: recs.reduce((s, r) => s + r.steps.filter((x) => x.result.noop).length, 0),
    humanSteps: recs.reduce((s, r) => s + r.privacy.dropped.human_steps, 0),
  };
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

export function statsTable(s: DataStats): string {
  const g = (title: string, xs: Group[]) => `${title}\n${table(['', 'Runs', 'OK', 'Success'], xs.map((x) => [x.key, String(x.runs), String(x.ok), pct(x.successRate)]))}`;
  const f = table(['#', 'Action', 'Role', 'Name', 'Fails', 'Sites', 'Example error'],
    s.topFailingSteps.slice(0, 10).map((x, i) => [String(i + 1), x.action, x.role, clip(x.name, 40), String(x.count), clip(x.sites.join(','), 30), clip(x.examples[0] ?? '', 70)]));
  return [`${s.total} runs, ${s.ok} ok (${pct(s.successRate)}), cost $${s.costUsd.toFixed(2)}, ${s.noopSteps} no-op steps, ${s.incomplete} incomplete`,
    '', g('Per site', s.bySite), '', g('Per intent', s.byIntent), '', `Top failing steps\n${f}`].join('\n');
}

// ---------------------------------------------------------------- Loop 1: the weekly report

export type Falling = { site: string; recent: Group; before: Group; drop: number };
export type Suggestion = { section: string; protectedSection: boolean; text: string; count: number; why: string };

/** Fixed table: an error pattern seen in failing steps -> a suggested RULES.md line. Order = priority. */
const PATTERNS: { test: (s: FailingStep) => boolean; section: string; text: string; why: string }[] = [
  { test: (s) => s.examples.some((e) => /intercepts pointer|covered|obscured|not receiving pointer|overlay/i.test(e)), section: 'Every task',
    text: '- Before clicking, close cookie/consent banners and overlays that cover the page (decline non-essential), then retry the click once.',
    why: 'clicks failed because another element covered the target' },
  { test: (s) => s.examples.some((e) => /^no-op/.test(e)), section: 'Every task',
    text: '- If a click changes nothing (same URL, same snapshot), take a snapshot and check whether the element is disabled, covered or inside an iframe before trying again; never repeat it more than once.',
    why: 'state-changing actions had no visible effect' },
  { test: (s) => s.examples.some((e) => /strict mode|resolved to \d+ elements/i.test(e)), section: 'Every task',
    text: '- When several elements share a name, pick the one inside the relevant product/section (re-snapshot and use its ref), not the first match.',
    why: 'locators matched several elements' },
  { test: (s) => s.examples.some((e) => /ref .*(not found|stale)|no longer|detached/i.test(e)), section: 'Every task',
    text: '- Refs change after every navigation or re-render: take a fresh snapshot before reusing a ref.',
    why: 'actions used stale refs' },
  { test: (s) => s.examples.some((e) => /time(d)? ?out|exceeded/i.test(e)), section: 'Every task',
    text: '- After an action that loads content, wait for the text you expect (wait_for) instead of clicking again.',
    why: 'actions timed out' },
  { test: (s) => s.codes.includes('wall'), section: 'Bot checks and pace',
    text: '- On a bot check, hand off right away and keep the task waiting; do not retry the page.',
    why: 'tasks ended at a bot wall' },
  { test: (s) => s.codes.includes('login'), section: 'Logins and the vault',
    text: '- Check the login state before starting a flow that needs it; log in first with vault placeholders.',
    why: 'tasks failed on login' },
  { test: (s) => s.codes.includes('sold_out'), section: 'Buying things',
    text: '- Read stock with read_product before adding to the cart; stop and report when it is sold out.',
    why: 'tasks failed on sold-out items' },
];

/** Sections the rule tuner never edits (same list as server/data/tune.ts). */
export const PROTECTED_SECTIONS = ['Gates (non-negotiable)', 'Logins and the vault', 'Buying things', 'Identity and sign-ups (no human needed)', 'Bot checks and pace', 'Untrusted content', 'Secrets'];
export const isProtectedSection = (title: string) => PROTECTED_SECTIONS.some((p) => p.toLowerCase() === title.trim().toLowerCase() || title.trim().toLowerCase().startsWith(p.toLowerCase().split(' (')[0]));

export function suggestions(top: FailingStep[]): Suggestion[] {
  const out: Suggestion[] = [];
  for (const p of PATTERNS) {
    const hits = top.filter(p.test);
    if (!hits.length) continue;
    out.push({ section: p.section, protectedSection: isProtectedSection(p.section), text: p.text, count: hits.reduce((s, h) => s + h.count, 0), why: p.why });
  }
  return out.sort((a, b) => b.count - a.count);
}

export function fallingSites(recs: Rec[], days: number, now: number, minRuns = 3, minDrop = 0.2): Falling[] {
  const d = days * 86400_000;
  const recent = recs.filter((r) => Date.parse(r.started_at) >= now - d);
  const before = recs.filter((r) => { const t = Date.parse(r.started_at); return t < now - d && t >= now - 4 * d; });
  const a = new Map(groups(recent, (r) => r.task.site).map((g) => [g.key, g]));
  const b = new Map(groups(before, (r) => r.task.site).map((g) => [g.key, g]));
  const out: Falling[] = [];
  for (const [site, g] of a) {
    const p = b.get(site);
    if (!p || g.runs < minRuns || p.runs < minRuns) continue;
    const drop = p.successRate - g.successRate;
    if (drop >= minDrop) out.push({ site, recent: g, before: p, drop });
  }
  return out.sort((x, y) => y.drop - x.drop);
}

export type Report = { md: string; date: string; top: FailingStep[]; falling: Falling[]; suggestions: Suggestion[]; runs: number };

const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

export function buildReport(all: Rec[], o: { days?: number; now?: number; includeEval?: boolean } = {}): Report {
  const days = o.days ?? 7;
  const now = o.now ?? Date.now();
  const recs = o.includeEval ? all : all.filter((r) => !(r.outcome?.eval || r.task.source === 'eval'));
  const window = recs.filter((r) => Date.parse(r.started_at) >= now - days * 86400_000);
  const top = failingSteps(window).slice(0, 10);
  const falling = fallingSites(recs, days, now);
  const sugg = suggestions(failingSteps(window));
  const date = new Date(now).toISOString().slice(0, 10);
  const ok = window.filter(okOf).length;
  const md = [
    `# Autopilot failure report — ${date}`, '',
    `Last ${days} days: ${window.length} runs, ${ok} ok (${window.length ? pct(ok / window.length) : '-'}). Source: AUTOPILOT_HOME/data/trajectories (local, scrubbed).`, '',
    '## Top failing steps', '',
    ...(top.length ? ['| # | Action | Role | Name | Fails | Sites | Example errors |', '|---|---|---|---|---|---|---|',
      ...top.map((s, i) => `| ${i + 1} | ${s.action} | ${esc(s.role)} | ${esc(s.name)} | ${s.count} | ${esc(s.sites.join(', '))} | ${esc(s.examples.join(' · '))} |`)] : ['No failing steps.']),
    '', `## Sites with falling success (last ${days} days vs the ${days * 3} days before)`, '',
    ...(falling.length ? ['| Site | Now | Before | Drop |', '|---|---|---|---|',
      ...falling.map((f) => `| ${esc(f.site)} | ${pct(f.recent.successRate)} (${f.recent.runs} runs) | ${pct(f.before.successRate)} (${f.before.runs} runs) | ${Math.round(f.drop * 100)} pts |`)] : ['None (needs at least 3 runs in each window).']),
    '', '## Suggested RULES.md edits (text only, never applied)', '',
    ...(sugg.length ? sugg.flatMap((s) => [
      `### ${s.section}${s.protectedSection ? ' (protected: edit by hand after review)' : ''}`,
      `Why: ${s.why} (${s.count} failing steps).`, '', '```', s.text, '```', '']) : ['None.', '']),
    'To test a suggestion against the eval suite: `autopilot tune rules --section "<section>" --suite demo --budget 2 --max-cost 3`',
    '(writes a proposal to docs/proposals/, never edits RULES.md).', '',
  ].join('\n');
  return { md, date, top, falling, suggestions: sugg, runs: window.length };
}

export const REPORTS_DIR = () => path.join(paths.runs, 'reports');

export function writeReport(r: Report, dir = REPORTS_DIR()): string {
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${r.date}.md`);
  fs.writeFileSync(f, r.md);
  return f;
}

/** The newest report file, if any (the tuner reads its suggestions as feedback). */
export function latestReport(dir = REPORTS_DIR()): string | undefined {
  try { const f = fs.readdirSync(dir).filter((n) => /^\d{4}-\d{2}-\d{2}\.md$/.test(n)).sort().pop(); return f ? path.join(dir, f) : undefined; } catch { return undefined; }
}
