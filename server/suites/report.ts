// C3: suite run reports (runs/suites/<site>/<stamp>.json + .md), the diff against earlier runs, the per-site state
// (leftovers a failed cleanup left behind) and the run index (runs/suites/index.jsonl) the cockpit and `suite list` read.
import fs from 'node:fs';
import path from 'node:path';
import { paths } from '../config.js';
import { table } from '../sites.js';
import type { CheckResult, FlowStatus } from './checks.js';
import type { Verdict3 } from '../../contracts/verdict.js'; // P2 E1
import type { OracleSummary } from '../oracles-repro.js'; // P2 I2
import { countsLine, ledgerMarkdown, type LedgerRow } from './ledger.js'; // P2 I1

export const REPORT_VERSION = 1;
export const KEEP_REPORTS = 60;

export type Attempt = {
  taskId?: string; state: string; status: FlowStatus; ms: number; summary?: string; note?: string;
  modelCalls?: number; costUsd?: number; checks: CheckResult[]; steps: { text: string; result: string; note?: string }[];
  evidence: { runFile?: string; scenarioReport?: string; evidenceFile?: string };
};
export type CleanupRow = { status: 'pass' | 'fail' | 'error'; taskId?: string; note?: string; leftovers: { title?: string; url?: string }[] };
export type FlowRow = {
  id: string; title: string; status: FlowStatus; note?: string; expect: 'pass' | 'blocked';
  attempts: Attempt[]; ms: number; modelCalls: number; costUsd: number; unverified?: boolean; flaky?: boolean;
  blockedBy?: string; cleanup?: CleanupRow; verifiedFlow?: string;
  /** P2 E3: the run repaired a learned flow, e.g. "repaired 1 step (pending review, locator moved): flows diff x@v3". */
  healed?: string;
  /** P2 E3: the run was strict replay (no heal). */
  strict?: boolean;
  /** Diff vs the last earlier run that ran this flow. */
  previous?: { status: FlowStatus; at: string };
  change?: 'broke' | 'fixed' | 'new' | 'still failing' | 'changed';
  /** First run of the current failing streak (fail/error). */
  failingSince?: string;
  /** P2 E1 (WAVE2 item 7): three-valued result; cannot-tell is never a pass. `why` says why it is not a pass. */
  verdict?: Verdict3;
  why?: string;
  /** P2 H3: the flow ran as a section of this lean session task (its time, calls and cost are on SuiteRun.lean). */
  shared?: string;
};
/** P2 H3: one lean session (several flows in one operator task). */
export type LeanRun = { taskId: string; flows: string[]; state: string; ms: number; modelCalls: number; costUsd: number; costUnknown?: boolean; windowed: boolean; /** P2 I1 */ ledger?: LedgerRow[] };
export type SuiteRun = {
  version: number; site: string; suiteFile: string; suiteHash: string;
  startedAt: string; finishedAt: string; partial: boolean; trigger: 'manual' | 'schedule';
  flows: FlowRow[];
  counts: Record<FlowStatus, number>;
  exitCode: number; exitReason: string;
  costUsd: number; file?: string; markdown?: string;
  /** Leftover entries this run recorded (test data that may still be on the site). */
  newLeftovers?: number;
  /** P2 H1: test orders in this run (server/test-orders.ts). */
  testOrders?: { origin: string; placed: number; downgraded: string[] };
  /** P2 H3: budget, model calls and wall time of the whole run (costUsd includes lean sessions). */
  budget?: 'lean' | 'full';
  modelCalls?: number;
  ms?: number;
  lean?: LeanRun[];
  /** P2 I2: oracle findings of this run's tasks (0 model calls), reproduced from a clean start where possible. */
  oracles?: OracleSummary;
};

export const SUITE_RUNS_DIR = () => path.join(paths.runs, 'suites');
export const siteRunsDir = (site: string) => path.join(SUITE_RUNS_DIR(), site);
export const INDEX_FILE = () => path.join(SUITE_RUNS_DIR(), 'index.jsonl');
export const stateFile = (site: string) => path.join(paths.home, 'suites', `.${site}.state.json`);

export function countStatuses(rows: Pick<FlowRow, 'status'>[]): Record<FlowStatus, number> {
  const c: Record<FlowStatus, number> = { pass: 0, fail: 0, blocked: 0, skipped: 0, error: 0 };
  for (const r of rows) c[r.status]++;
  return c;
}

/** Earlier reports of a site, newest first. */
export function previousRuns(site: string, dir = siteRunsDir(site)): SuiteRun[] {
  let names: string[] = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort().reverse(); } catch { return []; }
  const out: SuiteRun[] = [];
  for (const n of names) {
    try { const r = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')) as SuiteRun; if (r.version === REPORT_VERSION && Array.isArray(r.flows)) out.push(r); } catch { /* skip */ }
  }
  return out;
}

const BAD = new Set<FlowStatus>(['fail', 'error']);
/** Worse than OK: fail/error, or blocked where the flow is expected to pass. */
const isBad = (r: Pick<FlowRow, 'status' | 'expect'>) => BAD.has(r.status) || (r.status === 'blocked' && r.expect !== 'blocked');

/** Fill previous/change/failingSince for each flow from the newest earlier run that ran it (skipped rows don't count). */
export function applyDiff(rows: FlowRow[], prior: SuiteRun[], startedAt: string): void {
  for (const r of rows) {
    if (r.status === 'skipped') continue;
    let prev: { row: FlowRow; at: string } | undefined;
    for (const run of prior) {
      const p = run.flows.find((f) => f.id === r.id && f.status !== 'skipped');
      if (p) { prev = { row: p, at: run.startedAt }; break; }
    }
    if (!prev) { r.change = 'new'; if (isBad(r)) r.failingSince = startedAt; continue; }
    r.previous = { status: prev.row.status, at: prev.at };
    const wasBad = isBad(prev.row), nowBad = isBad(r);
    if (nowBad) r.failingSince = wasBad ? (prev.row.failingSince ?? prev.at) : startedAt;
    if (!wasBad && nowBad) r.change = 'broke';
    else if (wasBad && !nowBad) r.change = 'fixed';
    else if (wasBad && nowBad) r.change = 'still failing';
    else if (prev.row.status !== r.status) r.change = 'changed';
  }
}

const when = (iso: string) => iso.slice(0, 16).replace('T', ' ');

/** One line per change, e.g. "login broke since 2026-12-01 03:00 (was pass)". */
export function diffLines(run: Pick<SuiteRun, 'flows'>): string[] {
  const out: string[] = [];
  for (const f of run.flows) {
    if (f.change === 'broke') out.push(`${f.id} broke since ${when(f.previous!.at)} (was ${f.previous!.status}, now ${f.status})`);
    else if (f.change === 'fixed') out.push(`${f.id} fixed (was ${f.previous!.status} on ${when(f.previous!.at)})`);
    else if (f.change === 'still failing') out.push(`${f.id} still failing since ${when(f.failingSince ?? f.previous!.at)}`);
    else if (f.change === 'changed') out.push(`${f.id}: ${f.previous!.status} → ${f.status}`);
    if (f.flaky) out.push(`${f.id} is flaky (failed, then passed on the retry)`);
  }
  return out;
}

/** CI exit code: 0 ok · 1 a flow failed/errored/got worse, a cleanup failed or leftovers remain · 3 degraded (nothing verified ran). */
export function exitFor(rows: FlowRow[], leftovers = 0): { code: number; reason: string } {
  const bad = rows.filter((r) => BAD.has(r.status));
  if (bad.length) return { code: 1, reason: `${bad.length} flow(s) failed: ${bad.map((r) => r.id).join(', ')}` };
  const broke = rows.filter((r) => r.change === 'broke');
  if (broke.length) return { code: 1, reason: `worse than the last run: ${broke.map((r) => `${r.id} (${r.previous?.status} → ${r.status})`).join(', ')}` };
  const cleanup = rows.filter((r) => r.cleanup && r.cleanup.status !== 'pass');
  if (cleanup.length) return { code: 1, reason: `cleanup failed for ${cleanup.map((r) => r.id).join(', ')}; test data may be left on the site` };
  if (leftovers) return { code: 1, reason: `${leftovers} leftover record(s): test data may still be on the site (autopilot suite leftovers <site>)` };
  const ran = rows.filter((r) => r.status === 'pass' || r.status === 'blocked');
  if (!ran.length) return { code: 3, reason: 'degraded: no flow ran (all skipped)' };
  if (!rows.some((r) => r.status === 'pass' && !r.unverified)) return { code: 3, reason: 'degraded: no pass was backed by a code check' };
  // P2 E1: cannot-tell never counts as a pass (a skipped flow and a declared human-only block are not cannot-tell here)
  const unsure = rows.filter((r) => r.status === 'pass' && r.unverified);
  if (unsure.length) return { code: 3, reason: `degraded: cannot tell for ${unsure.map((r) => r.id).join(', ')} (the pass rests on the operator report only)` };
  return { code: 0, reason: 'ok' };
}

const secs = (ms: number) => (ms >= 60_000 ? `${(ms / 60_000).toFixed(1)} min` : `${Math.round(ms / 1000)} s`);
const icon: Record<FlowStatus, string> = { pass: 'PASS', fail: 'FAIL', blocked: 'BLOCKED', skipped: 'skipped', error: 'ERROR' };
const label = (f: FlowRow) => `${icon[f.status]}${f.status === 'pass' && f.unverified ? ' (reported only)' : ''}${f.status === 'blocked' && f.expect === 'blocked' ? ' (expected)' : ''}` +
  (f.verdict === 'cannot-tell' && f.status !== 'skipped' ? ' · cannot tell' : ''); // P2 E1

export function runTable(run: SuiteRun): string {
  const body = run.flows.map((f) => [
    f.id, label(f), f.attempts.length ? String(f.attempts.length) : '-', f.shared ? 'shared' : f.ms ? secs(f.ms) : '-', f.shared ? 'shared' : f.modelCalls ? String(f.modelCalls) : '-', // P2 H3
    f.shared ? 'shared' : f.costUsd ? `$${f.costUsd.toFixed(3)}` : '-', f.change ?? '', [f.healed, f.note].filter(Boolean).join(' · ').replace(/\s+/g, ' ').slice(0, 90), // P2 E3: healed first
  ]);
  const c = run.counts;
  return `${table(['Flow', 'Result', 'Tries', 'Time', 'Calls', 'Cost', 'Change', 'Note'], body)}\n` +
    `${run.site}: ${c.pass} pass, ${c.fail} fail, ${c.blocked} blocked, ${c.skipped} skipped, ${c.error} error · ${spendLine(run)} · exit ${run.exitCode} (${run.exitReason})` +
    (run.oracles ? `
oracles: ${run.oracles.counts.confirmed} confirmed bug(s), ${run.oracles.counts.unconfirmed} unconfirmed, ${run.oracles.counts.flaky} not reproduced (0 model calls)` : '') + // P2 I2
    (run.lean ?? []).filter((l) => l.ledger?.length).map((l) => `\n${countsLine(l.ledger!)}`).join(''); // P2 I1
}

/** P2 H3: "$0.42 · 37 model calls · 6.1 min · budget lean (1 shared session)". */
export function spendLine(run: Pick<SuiteRun, 'costUsd' | 'modelCalls' | 'ms' | 'budget' | 'lean'>): string {
  const lean = run.lean?.length ? ` (${run.lean.length} shared session${run.lean.length > 1 ? 's' : ''}${run.lean.some((l) => l.costUnknown) ? ', a cost unknown' : ''})` : '';
  return [`$${run.costUsd.toFixed(2)}`, run.modelCalls !== undefined ? `${run.modelCalls} model calls` : '', run.ms !== undefined ? `${(run.ms / 60000).toFixed(1)} min` : '',
    run.budget ? `budget ${run.budget}${lean}` : ''].filter(Boolean).join(' · ');
}

export function runMarkdown(run: SuiteRun): string {
  const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  const diff = diffLines(run);
  const lines = [
    `# Site suite ${run.site} — ${when(run.startedAt)}${run.partial ? ' (partial)' : ''}`, '',
    `${run.counts.pass} pass · ${run.counts.fail} fail · ${run.counts.blocked} blocked · ${run.counts.skipped} skipped · ${run.counts.error} error · cost ${spendLine(run)} · exit ${run.exitCode} (${esc(run.exitReason)})`, '',
    ...(run.lean?.length ? ['## Shared sessions (budget lean)', '', ...run.lean.map((l) => `- task ${l.taskId} (${l.state}): ${l.flows.join(', ')} · ${secs(l.ms)} · ${l.modelCalls} model calls · ${l.costUnknown ? 'cost unknown' : `$${l.costUsd.toFixed(3)}`}${l.windowed ? '' : ' · steps without timestamps: evidence checks did not count'}`), ''] : []), // P2 H3
    ...(run.lean ?? []).filter((l) => l.ledger?.length).flatMap((l) => [`## Statement ledger (task ${l.taskId})`, '', ...ledgerMarkdown(l.ledger!), '']), // P2 I1
    ...(diff.length ? ['## Since last run', '', ...diff.map((d) => `- ${d}`), ''] : []),
    ...(run.testOrders ? [`**Test orders on ${run.testOrders.origin}**: ${run.testOrders.placed} placed (test values only, no real money; log: test-orders.jsonl)${run.testOrders.downgraded.length ? `; turned off in ${run.testOrders.downgraded.length} task(s): ${esc(run.testOrders.downgraded.join('; '))}` : ''}`, ''] : []), // P2 H1
    ...oracleLines(run, esc), // P2 I2
    '| Flow | Result | Tries | Time | Model calls | Cost | Change | Note |', '|---|---|---|---|---|---|---|---|',
    ...run.flows.map((f) => `| ${f.id} | ${label(f)} | ${f.attempts.length || '-'} | ${f.shared ? 'shared' : f.ms ? secs(f.ms) : '-'} | ${f.shared ? 'shared' : f.modelCalls || '-'} | ${f.shared ? 'shared' : f.costUsd ? `$${f.costUsd.toFixed(3)}` : '-'} | ${f.change ?? ''} | ${esc(f.note ?? '')} |`),
    '', '## Flows', '',
  ];
  for (const f of run.flows) {
    lines.push(`### ${f.id}: ${f.title} — ${label(f)}`);
    if (f.healed) lines.push(`> Healed: ${esc(f.healed)}`); // P2 E3
    if (f.note) lines.push(`> ${esc(f.note)}`);
    if (f.verdict === 'cannot-tell' && f.why && f.status !== 'skipped') lines.push(`> Cannot tell: ${esc(f.why)}`); // P2 E1
    f.attempts.forEach((a, n) => {
      lines.push('', `Attempt ${n + 1}: ${a.status} (task ${a.taskId ?? '-'}, ${secs(a.ms)}, state ${a.state})${a.summary ? ` — ${esc(a.summary)}` : ''}`);
      for (const s of a.steps) lines.push(`- step: ${s.result} — ${esc(s.text)}${s.note ? ` — ${esc(s.note)}` : ''}`);
      for (const c of a.checks) lines.push(`- ${c.ok ? 'ok' : c.source === 'info' ? 'info' : 'FAILED'} [${c.source}] ${esc(c.name)}${c.note ? ` — ${esc(c.note)}` : ''}`);
      const ev = [a.evidence.runFile && `run: ${a.evidence.runFile}`, a.evidence.scenarioReport && `report: ${a.evidence.scenarioReport}`, a.evidence.evidenceFile && `evidence: ${a.evidence.evidenceFile}`].filter(Boolean);
      if (ev.length) lines.push(`- evidence: ${ev.join(' · ')}`);
    });
    if (f.cleanup) lines.push(`- cleanup: ${f.cleanup.status}${f.cleanup.note ? ` — ${esc(f.cleanup.note)}` : ''}${f.cleanup.leftovers.length ? ` — leftovers: ${esc(JSON.stringify(f.cleanup.leftovers))}` : ''}`);
    if (f.verifiedFlow) lines.push(`- learned flow ${f.verifiedFlow} marked verified`);
    lines.push('');
  }
  return lines.join('\n');
}

// P2 I2: the oracle findings section (confirmed first; "not reproduced" ones are listed but not counted as bugs).
function oracleLines(run: SuiteRun, esc: (s: string) => string): string[] {
  const o = run.oracles;
  if (!o?.findings.length) return [];
  const row = (f: OracleSummary['findings'][number]) => `- **${f.severity}** ${f.kind}: ${esc(f.title)}${f.detail ? ` — "${esc(f.detail)}"` : ''}${f.url ? ` — ${esc(f.url)}` : ''} (task ${f.task}, step ${f.seq})` +
    `${f.repro.reason ? ` — ${esc(f.repro.reason)}` : ''}${f.flow ? ` — regression flow ${f.flow} (candidate)` : ''}`;
  const by = (st: string) => o.findings.filter((f) => f.repro.status === st);
  return ['## Oracle findings (code checks, 0 model calls)', '',
    `${o.counts.confirmed} confirmed by a replay from a clean start · ${o.counts.unconfirmed} unconfirmed (could not replay) · ${o.counts.flaky} not reproduced${o.note ? ` · ${esc(o.note)}` : ''}`, '',
    ...(by('confirmed').length ? ['Confirmed:', ...by('confirmed').map(row), ''] : []),
    ...(by('unconfirmed').length ? ['Unconfirmed:', ...by('unconfirmed').map(row), ''] : []),
    ...(by('flaky').length ? ['Seen once, not reproduced (flaky or state-dependent):', ...by('flaky').map(row), ''] : [])];
}

export function writeRun(run: SuiteRun): string {
  const dir = siteRunsDir(run.site);
  fs.mkdirSync(dir, { recursive: true });
  const stamp = run.startedAt.replace(/[:]/g, '').replace('.', '-').replace('T', '_'); // ms kept: two quick runs never collide
  const file = path.join(dir, `${stamp}.json`);
  run.file = file;
  run.markdown = file.replace(/\.json$/, '.md');
  fs.writeFileSync(file, JSON.stringify(run, null, 2));
  fs.writeFileSync(run.markdown, runMarkdown(run));
  fs.appendFileSync(INDEX_FILE(), JSON.stringify(indexRow(run)) + '\n');
  prune(dir);
  return file;
}

export type IndexRow = { site: string; at: string; finishedAt: string; counts: Record<FlowStatus, number>; exitCode: number; partial: boolean; trigger: string; file?: string; changes: string[]; flows: { id: string; status: FlowStatus }[] };
export const indexRow = (r: SuiteRun): IndexRow => ({
  site: r.site, at: r.startedAt, finishedAt: r.finishedAt, counts: r.counts, exitCode: r.exitCode, partial: r.partial, trigger: r.trigger,
  ...(r.file ? { file: r.file } : {}), changes: diffLines(r), flows: r.flows.map((f) => ({ id: f.id, status: f.status })),
});

/** Last run per site from the index (newest last line wins). */
export function lastRuns(file = INDEX_FILE()): IndexRow[] {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const by = new Map<string, IndexRow>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line) as IndexRow; if (typeof r.site === 'string' && r.counts) by.set(r.site, r); } catch { /* partial line */ }
  }
  return [...by.values()].sort((a, b) => a.site.localeCompare(b.site));
}

function prune(dir: string) {
  try {
    const names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort();
    for (const n of names.slice(0, Math.max(0, names.length - KEEP_REPORTS))) {
      fs.rmSync(path.join(dir, n), { force: true });
      fs.rmSync(path.join(dir, n.replace(/\.json$/, '.md')), { force: true });
    }
  } catch { /* best effort */ }
}

// ---------- per-site state: leftovers from failed cleanups ----------
export type SiteState = { leftovers: { flow: string; at: string; items: { title?: string; url?: string }[]; note?: string }[] };
export function readState(site: string): SiteState {
  try { const s = JSON.parse(fs.readFileSync(stateFile(site), 'utf8')); return { leftovers: Array.isArray(s.leftovers) ? s.leftovers : [] }; } catch { return { leftovers: [] }; }
}
export function writeState(site: string, s: SiteState) {
  fs.mkdirSync(path.dirname(stateFile(site)), { recursive: true });
  fs.writeFileSync(stateFile(site), JSON.stringify(s, null, 2));
}
