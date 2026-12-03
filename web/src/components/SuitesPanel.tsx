// C3: "Site suites" — last suite run per site (autopilot suite run), with pass/fail/blocked counts and what changed
// since the run before. Live mode only (GET /api/suites); refreshes every minute and when a task ends.
import { useEffect, useState } from 'react';
import { useCockpit } from '../cockpit';
import { Badge, Empty, Panel } from './board/ui';

type Counts = { pass: number; fail: number; blocked: number; skipped: number; error: number };
type Suite = {
  site: string; flows: number; enabled: number; scheduled: boolean; overdue?: boolean; error?: string;
  last?: { at: string; finishedAt: string; counts: Counts; exitCode: number; partial: boolean; trigger: string; changes: string[] };
};

const ago = (iso: string) => {
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  return m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};

export default function SuitesPanel() {
  const { mode, api, state } = useCockpit();
  const [suites, setSuites] = useState<Suite[] | null>(null);
  const [err, setErr] = useState('');
  const ended = Object.values(state.tasks ?? {}).filter((t) => t.state === 'done' || t.state === 'failed').length;

  useEffect(() => {
    if (mode !== 'live') return;
    let alive = true;
    const load = () => api('/api/suites')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((j: { suites: Suite[] }) => { if (alive) { setSuites(j.suites); setErr(''); } })
      .catch((e: Error) => { if (alive) setErr(e.message); });
    void load();
    const t = setInterval(load, 60_000);
    return () => { alive = false; clearInterval(t); };
  }, [mode, api, ended]);

  if (mode !== 'live') return null;
  return (
    <Panel title="Site suites">
      {err && <div className="text-xs text-rose-300">{err}</div>}
      {!suites ? <Empty>Loading…</Empty> : suites.length === 0 ? (
        <Empty>No suites yet. <span className="font-mono">autopilot suite init &lt;your-site&gt;</span></Empty>
      ) : (
        <ul className="flex flex-col gap-2">
          {suites.map((s) => {
            const c = s.last?.counts;
            return (
              <li key={s.site} className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2">
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate font-mono text-sm text-zinc-200">{s.site}</span>
                  {s.scheduled && <Badge tone={s.overdue ? 'amber' : 'violet'}>{s.overdue ? 'nightly · overdue' : 'nightly'}</Badge>}
                </div>
                {s.error && <div className="mt-1 text-xs text-rose-300">{s.error}</div>}
                {c ? (
                  <>
                    <div className="mt-1 flex flex-wrap items-center gap-1">
                      <Badge tone="green">{c.pass} pass</Badge>
                      {c.fail + c.error > 0 && <Badge tone="red">{c.fail + c.error} fail</Badge>}
                      {c.blocked > 0 && <Badge tone="amber">{c.blocked} blocked</Badge>}
                      {c.skipped > 0 && <Badge>{c.skipped} skipped</Badge>}
                      <span className="ml-auto text-xs text-zinc-500">{ago(s.last!.finishedAt)}{s.last!.partial ? ' · partial' : ''}</span>
                    </div>
                    {s.last!.changes.slice(0, 3).map((l) => (
                      <div key={l} className={`mt-1 truncate text-xs ${/broke|failing/.test(l) ? 'text-rose-300' : 'text-zinc-400'}`} title={l}>{l}</div>
                    ))}
                  </>
                ) : <div className="mt-1 text-xs text-zinc-500">{s.enabled}/{s.flows} flows enabled · never run</div>}
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}
