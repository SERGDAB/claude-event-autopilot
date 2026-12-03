// B4: the site board. Per domain, from runs/outcomes.jsonl: runs, success rate, median time / model calls / cost, last
// failure, verdicts, learned flows on disk (AUTOPILOT_HOME/flows/<domain>/, B2) and walls (AUTOPILOT_HOME/sites/<domain>.json, B3).
import fs from 'node:fs';
import path from 'node:path';
import { paths } from './config.js';
import { readOutcomes, type OutcomeRecord } from './outcomes.js';

export type SiteRow = {
  domain: string;
  runs: number;
  successPct: number;
  medianMs: number;
  medianModelCalls: number;
  medianCostUsd?: number;
  lastRun: string;
  lastFailure?: { at: string; note?: string; taskId: string };
  verdicts: { up: number; down: number };
  flowsKnown: number;
  replayed: number;
  walls?: unknown;
};

export function median(xs: number[]): number {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return 0;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const safeName = (d: string) => d.replace(/[^a-z0-9.-]/gi, '_');

function flowsKnown(home: string, domain: string): number {
  try {
    return fs.readdirSync(path.join(home, 'flows', safeName(domain)), { withFileTypes: true }).filter((e) => e.isFile()).length;
  } catch { return 0; }
}

function walls(home: string, domain: string): unknown {
  try { return JSON.parse(fs.readFileSync(path.join(home, 'sites', `${safeName(domain)}.json`), 'utf8')); } catch { return undefined; }
}

/** Aggregate outcome rows per domain (eval rows left out unless includeEval). Sorted by runs, most first. */
export function siteBoard(rows: OutcomeRecord[], o: { includeEval?: boolean; home?: string; domain?: string } = {}): SiteRow[] {
  const home = o.home ?? paths.home;
  const by = new Map<string, OutcomeRecord[]>();
  for (const r of rows) {
    if (r.eval && !o.includeEval) continue;
    for (const d of new Set(r.domains ?? [])) {
      if (o.domain && d !== o.domain) continue;
      by.set(d, [...(by.get(d) ?? []), r]);
    }
  }
  const out: SiteRow[] = [];
  for (const [domain, rs] of by) {
    const fails = rs.filter((r) => !r.ok);
    const lf = fails[fails.length - 1];
    const costs = rs.map((r) => r.costUsd).filter((c): c is number => typeof c === 'number');
    const w = walls(home, domain);
    out.push({
      domain,
      runs: rs.length,
      successPct: Math.round((100 * (rs.length - fails.length)) / rs.length),
      medianMs: Math.round(median(rs.map((r) => r.ms))),
      medianModelCalls: median(rs.map((r) => r.modelCalls)),
      ...(costs.length ? { medianCostUsd: Math.round(median(costs) * 10000) / 10000 } : {}),
      lastRun: rs[rs.length - 1].at ?? '',
      ...(lf ? { lastFailure: { at: lf.at, taskId: lf.taskId, ...(lf.note ? { note: lf.note } : {}) } } : {}),
      verdicts: { up: rs.filter((r) => r.verdict === 'up').length, down: rs.filter((r) => r.verdict === 'down').length },
      flowsKnown: flowsKnown(home, domain),
      replayed: rs.filter((r) => r.flow?.replayed).length,
      ...(w !== undefined ? { walls: w } : {}),
    });
  }
  return out.sort((a, b) => b.runs - a.runs || a.domain.localeCompare(b.domain));
}

export function loadSiteBoard(o: { includeEval?: boolean; domain?: string } = {}): SiteRow[] {
  return siteBoard(readOutcomes(), o);
}

const secs = (ms: number) => (ms >= 60_000 ? `${(ms / 60_000).toFixed(1)} min` : `${(ms / 1000).toFixed(1)} s`);

/** Plain-text table for `autopilot sites --pretty`. */
export function siteTable(rows: SiteRow[]): string {
  if (!rows.length) return 'No finished tasks yet (runs/outcomes.jsonl is empty).';
  const head = ['Site', 'Runs', 'OK', 'Median time', 'Calls', 'Cost', 'Flows', '👍/👎', 'Walls', 'Last failure'];
  const body = rows.map((r) => [
    r.domain, String(r.runs), `${r.successPct}%`, secs(r.medianMs), String(r.medianModelCalls),
    r.medianCostUsd !== undefined ? `$${r.medianCostUsd.toFixed(3)}` : '-', String(r.flowsKnown),
    `${r.verdicts.up}/${r.verdicts.down}`, r.walls !== undefined ? 'yes' : '-',
    r.lastFailure ? `${r.lastFailure.at.slice(0, 16).replace('T', ' ')} ${(r.lastFailure.note ?? '').slice(0, 50)}` : '-',
  ]);
  return table(head, body);
}

/** Simple aligned text table (shared with the eval report). */
export function table(head: string[], body: string[][]): string {
  const w = head.map((h, i) => Math.max([...h].length, ...body.map((r) => [...(r[i] ?? '')].length)));
  const line = (r: string[]) => r.map((c, i) => c + ' '.repeat(Math.max(0, w[i] - [...c].length))).join('  ').trimEnd();
  return [line(head), w.map((n) => '-'.repeat(n)).join('  '), ...body.map(line)].join('\n');
}
