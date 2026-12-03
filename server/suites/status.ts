// C3: suite status for `autopilot suite list` and the cockpit (GET /api/suites): last run per site, counts, changes,
// whether a nightly run is installed and whether it is overdue.
import { lastRuns, type IndexRow } from './report.js';
import { listSuiteSites, loadSuite } from './schema.js';
import { scheduled } from './schedule.js';

export type SuiteStatus = {
  site: string; flows: number; enabled: number; scheduled: boolean; error?: string;
  last?: IndexRow;
  /** Scheduled, but the last run is older than 26 h (laptop asleep, user logged off, or the run failed to start). */
  overdue?: boolean;
};

export function suiteStatus(now = Date.now()): SuiteStatus[] {
  const last = new Map(lastRuns().map((r) => [r.site, r]));
  const sites = [...new Set([...listSuiteSites(), ...last.keys()])].sort();
  return sites.map((site) => {
    let flows = 0, enabled = 0, error: string | undefined;
    try { const { suite } = loadSuite(site); flows = suite.flows.length; enabled = suite.flows.filter((f) => f.enabled).length; } catch (e) { error = (e as Error).message; }
    const sch = scheduled(site);
    const l = last.get(site);
    const overdue = sch && (!l || now - Date.parse(l.finishedAt) > 26 * 3600_000);
    return { site, flows, enabled, scheduled: sch, ...(error ? { error } : {}), ...(l ? { last: l } : {}), ...(overdue ? { overdue } : {}) };
  });
}
