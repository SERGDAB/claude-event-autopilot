// P2 E1: `autopilot verify` results: the row/run types, exit codes, the terminal table and the compact markdown for a
// pull-request comment (`gh pr comment --body-file`). The markdown carries flow ids, verdicts, our own reason codes, step
// labels (fill steps show placeholders, never values) and, for suite/explore rows, the operator's short note (which can quote
// page text such as an error message), all cut and escaped; no images, no page excerpts, no typed values.
import type { Verdict3, Verdict3Counts, WriteOutcome } from '../../contracts/verdict.js';
import { table } from '../sites.js';
import { countsLine, type LedgerRow } from '../suites/ledger.js'; // P2 I1

export const VERIFY_REPORT_VERSION = 1;
/** GitHub's comment limit is 65,536 characters; stay well under it. */
export const MD_LIMIT = 60_000;

export type VerifyRow = {
  tier: 'learned' | 'suite' | 'explore';
  id: string;
  title: string;
  verdict: Verdict3;
  /** Why it is not a pass (or what a pass covered). */
  why?: string;
  /** Learned replays: did the last write take effect? */
  write?: WriteOutcome;
  /** Why this flow was picked from the diff. */
  selectedBecause: string[];
  smoke?: boolean;
  /** Code checks that held (learned: strong postconditions; suite/explore: code checks). */
  checks?: number;
  attempts: number;
  ms: number;
  modelCalls: number;
  costUsd: number;
  taskIds: string[];
  evidence: { runFiles: string[]; evidenceFiles: string[]; reports: string[]; screens: string[] };
};

export type VerifyRun = {
  version: number;
  startedAt: string;
  finishedAt: string;
  cwd: string;
  base: string;
  mergeBase: string;
  target: string;
  targetLocal: boolean;
  rows: VerifyRow[];
  counts: Verdict3Counts;
  exitCode: number;
  exitReason: string;
  files: { path: string; kind: string; mappedTo: string[] }[];
  notRun: { id: string; why: string }[];
  proposedFlows: { title: string; steps: string[] }[];
  nothingToVerify: boolean;
  timedOut: boolean;
  modelCalls: number;
  costUsd: number;
  /** P2 H3: wall time, budget, and the lean suite sessions' numbers (in modelCalls/costUsd too; rows show "shared"). */
  ms?: number;
  budget?: 'lean' | 'full';
  shared?: { modelCalls: number; costUsd: number; ms: number };
  dir?: string;
  json?: string;
  markdown?: string;
  /** P2 H1: test orders in this run (server/test-orders.ts). */
  testOrders?: { origin: string; placed: number; downgraded: string[] };
  /** P2 I1: the statement ledger of the suite's lean session(s). */
  ledger?: LedgerRow[];
};

export const EXIT = { pass: 0, fail: 1, start: 2, timeout: 3, cannotTell: 4 } as const;

/** Precedence: a failure beats a timeout beats cannot-tell. (2, could not start, is decided before any flow runs.) */
export function verifyExit(rows: Pick<VerifyRow, 'verdict' | 'id'>[], timedOut: boolean, nothingToVerify: boolean): { code: number; reason: string } {
  const fail = rows.filter((r) => r.verdict === 'fail');
  if (fail.length) return { code: EXIT.fail, reason: `${fail.length} flow(s) failed: ${fail.map((r) => r.id).join(', ')}` };
  if (timedOut) return { code: EXIT.timeout, reason: 'the --timeout was reached before every flow ran' };
  const unsure = rows.filter((r) => r.verdict === 'cannot-tell');
  if (unsure.length) return { code: EXIT.cannotTell, reason: `cannot tell for ${unsure.map((r) => r.id).join(', ')}` };
  if (nothingToVerify) return { code: EXIT.pass, reason: 'nothing to verify: only docs, tests, images or lockfiles changed' };
  if (!rows.length) return { code: EXIT.cannotTell, reason: 'no flow could be selected or run for this change' };
  return { code: EXIT.pass, reason: `${rows.length} flow(s) passed` };
}

const secs = (ms: number) => (ms >= 60_000 ? `${(ms / 60_000).toFixed(1)} min` : `${(ms / 1000).toFixed(1)} s`);
const ICON: Record<Verdict3, string> = { pass: 'PASS', fail: 'FAIL', 'cannot-tell': 'CANNOT TELL' };
const MD_ICON: Record<Verdict3, string> = { pass: '✅ pass', fail: '❌ fail', 'cannot-tell': '⚠️ cannot tell' };

/** Markdown-safe one-liner: no table breaks, no HTML, no @mentions, no links or images, cut to n chars. */
export function mdSafe(s: string, n = 160): string {
  const t = s.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  const cut = t.length > n ? t.slice(0, n - 1) + '…' : t;
  return cut.replace(/[\\`*_{}[\]|#!]/g, (c) => `\\${c}`).replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/@/g, '@​').replace(/(https?):\/\//gi, '$1&#58;//').replace(/\bwww\./gi, 'www&#46;');
}

/** Inside a code span: drop backticks and line breaks (nothing else is interpreted there). */
export const codeSafe = (s: string, n = 120) => { const t = s.replace(/[`\r\n\t]+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };

export function verifyTable(run: VerifyRun): string {
  const body = run.rows.map((r) => [r.tier, r.id, ICON[r.verdict], r.ms ? secs(r.ms) : '-', String(r.modelCalls), (r.why ?? '').replace(/\s+/g, ' ').slice(0, 100)]);
  const c = run.counts;
  return `${body.length ? table(['Tier', 'Flow', 'Verdict', 'Time', 'Calls', 'Why'], body) + '\n' : ''}` +
    `verify ${run.target}: ${c.pass} pass, ${c.fail} fail, ${c['cannot-tell']} cannot tell · ${run.modelCalls} model call(s) · $${run.costUsd.toFixed(2)}${run.ms !== undefined ? ` · ${secs(run.ms)}` : ''}${run.budget ? ` · budget ${run.budget}` : ''} · exit ${run.exitCode} (${run.exitReason})`; // P2 H3: cost, time, budget
}

/** The compact PR comment. `evidenceNote` tells readers where the files are (e.g. the workflow artifact). */
export function verifyMarkdown(run: VerifyRun, o: { evidenceNote?: string } = {}): string {
  const c = run.counts;
  const head = run.exitCode === EXIT.pass ? '✅' : run.exitCode === EXIT.fail ? '❌' : '⚠️';
  const rel = (f: string) => (run.dir && f.startsWith(run.dir) ? f.slice(run.dir.length + 1).replace(/\\/g, '/') : f.replace(/\\/g, '/').split('/').slice(-2).join('/'));
  const lines: string[] = [
    '<!-- autopilot-verify -->',
    `### ${head} Autopilot verify: ${mdSafe(run.exitReason, 200)}`, '',
    `${c.pass} pass · ${c.fail} fail · ${c['cannot-tell']} cannot tell · target \`${codeSafe(run.target, 100)}\`${run.targetLocal ? '' : ' (remote)'} · ` +
      `diff vs \`${mdSafe(run.base, 60)}\` (${run.mergeBase.slice(0, 8)}) · ${run.modelCalls} model call(s) · $${run.costUsd.toFixed(2)} · ${secs(Date.parse(run.finishedAt) - Date.parse(run.startedAt))} · exit ${run.exitCode}`, '', // P2 H3: + cost
  ];
  if (run.testOrders) lines.push(`**Test orders on \`${codeSafe(run.testOrders.origin, 100)}\`**: ${run.testOrders.placed} placed (test values only, no real money)${run.testOrders.downgraded.length ? `; turned off: ${mdSafe(run.testOrders.downgraded.join('; '), 300)}` : ''}`, ''); // P2 H1
  if (run.rows.length) {
    lines.push('| Flow | How | Verdict | Why | Time |', '|---|---|---|---|---|');
    for (const r of run.rows) {
      const how = r.tier === 'learned' ? `replay${r.smoke ? ' (smoke)' : ''}` : r.tier === 'suite' ? 'suite' : 'explore';
      lines.push(`| ${mdSafe(r.id, 80)} | ${how} | ${MD_ICON[r.verdict]} | ${mdSafe(r.why ?? (r.checks !== undefined ? `${r.checks} code check(s) held` : ''), 220)} | ${r.ms ? secs(r.ms) : '-'} |`);
    }
    lines.push('');
    const picked = run.rows.filter((r) => r.selectedBecause.length && !r.smoke);
    if (picked.length) {
      lines.push('<details><summary>Why these flows</summary>', '');
      for (const r of picked) lines.push(`- **${mdSafe(r.id, 80)}**: ${r.selectedBecause.slice(0, 3).map((s) => mdSafe(s, 140)).join('; ')}`);
      lines.push('', '</details>', '');
    }
  } else if (run.nothingToVerify) lines.push('Only docs, tests, images or lockfiles changed: nothing to verify.', '');
  if (run.ledger?.length) { // P2 I1: the statement ledger of the suite's lean session (spec text: escaped)
    const st = run.ledger.filter((r) => r.kind === 'statement');
    lines.push(`<details><summary>Statement ledger: ${mdSafe(countsLine(run.ledger), 140)}</summary>`, '', '| # | Statement | Status | Probes |', '|---|---|---|---|');
    for (const r of st) {
      const probes = run.ledger.filter((p) => p.kind === 'probe' && p.id.slice(0, -1) === r.id);
      const worst = [r, ...probes].some((x) => x.status === 'fail') ? 'fail' : r.status;
      lines.push(`| ${mdSafe(r.id, 8)} | ${mdSafe(r.text, 120)}${r.why ? ` (${mdSafe(r.why, 60)})` : ''} | ${worst} | ${probes.map((p) => `${p.id.slice(-1)} ${p.status}`).join(', ') || '-'} |`);
    }
    lines.push('', '</details>', '');
  }
  const unmapped = run.files.filter((f) => f.kind !== 'other' && !f.mappedTo.length);
  if (unmapped.length || run.notRun.length) {
    lines.push('<details><summary>Not covered</summary>', '');
    for (const f of unmapped.slice(0, 20)) lines.push(`- changed \`${codeSafe(f.path)}\` maps to no flow`);
    if (unmapped.length > 20) lines.push(`- … and ${unmapped.length - 20} more`);
    for (const n of run.notRun.slice(0, 15)) lines.push(`- not run: ${mdSafe(n.id, 80)}: ${mdSafe(n.why, 140)}`);
    lines.push('', '</details>', '');
  }
  if (run.proposedFlows.length) {
    lines.push('<details><summary>Suggested flows (proposed by the operator from the diff, not run)</summary>', '');
    for (const p of run.proposedFlows.slice(0, 5)) lines.push(`- ${mdSafe(p.title, 100)}${p.steps.length ? `: ${p.steps.slice(0, 6).map((s) => mdSafe(s, 80)).join(' → ')}` : ''}`);
    lines.push('', '</details>', '');
  }
  const ev = run.rows.filter((r) => r.verdict !== 'pass' && (r.evidence.screens.length || r.evidence.evidenceFiles.length || r.evidence.runFiles.length));
  if (ev.length) {
    lines.push('<details><summary>Evidence</summary>', '');
    for (const r of ev) {
      const files = [...r.evidence.screens, ...r.evidence.evidenceFiles, ...r.evidence.runFiles, ...r.evidence.reports].map(rel);
      lines.push(`- ${mdSafe(r.id, 80)}: ${files.slice(0, 6).map((f) => `\`${codeSafe(f)}\``).join(', ')}`);
    }
    lines.push('', o.evidenceNote ? mdSafe(o.evidenceNote, 300) : `Files are in the evidence folder on the machine that ran verify.`, '', '</details>');
  }
  let md = lines.join('\n') + '\n';
  if (md.length > MD_LIMIT) md = md.slice(0, MD_LIMIT - 40) + '\n\n… (cut: see verify.md in the evidence)\n';
  return md;
}
