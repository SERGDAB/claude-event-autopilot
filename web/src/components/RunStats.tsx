import { motion } from 'framer-motion';
import { useCockpit } from '../cockpit';
import { Empty, Panel, fmtMs } from './board/ui';

export default function RunStats() {
  const { state } = useCockpit();
  const rows = Object.entries(state.domainRuns).filter(([, runs]) => runs.length > 0);

  return (
    <Panel title="Run stats">
      {rows.length === 0 ? (
        <Empty>Finish a task to see timings.</Empty>
      ) : (
        <ul className="flex flex-col gap-3">
          {rows.map(([domain, runs]) => {
            const first = runs[0];
            const latest = runs[runs.length - 1];
            const max = Math.max(first, latest, 1);
            const pct = runs.length >= 2 && first > 0 ? Math.round(((first - latest) / first) * 100) : null;
            return (
              <li key={domain}>
                <div className="mb-1 flex items-baseline justify-between gap-2">
                  <span className="truncate text-sm font-medium text-zinc-200">{domain}</span>
                  {pct == null ? (
                    <span className="text-xs text-zinc-500">1 run · {fmtMs(first)}</span>
                  ) : pct > 0 ? (
                    <span className="text-sm font-bold text-emerald-300">{pct}% faster</span>
                  ) : (
                    <span className="text-xs text-zinc-400">{pct === 0 ? 'same speed' : `${-pct}% slower`}</span>
                  )}
                </div>
                <div className="flex flex-col gap-1">
                  <Bar label={runs.length >= 2 ? 'first' : 'run'} ms={first} max={max} cls="bg-zinc-500" />
                  {runs.length >= 2 && <Bar label={`#${runs.length}`} ms={latest} max={max} cls="bg-emerald-400" />}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}

function Bar({ label, ms, max, cls }: { label: string; ms: number; max: number; cls: string }) {
  return (
    <div className="flex items-center gap-2 text-xs">
      <span className="w-9 shrink-0 text-zinc-500">{label}</span>
      <div className="h-2 flex-1 overflow-hidden rounded bg-zinc-800">
        <motion.div className={`h-full rounded ${cls}`} initial={{ width: 0 }} animate={{ width: `${Math.max(3, (ms / max) * 100)}%` }}
          transition={{ type: 'spring', stiffness: 120, damping: 20 }} />
      </div>
      <span className="w-14 shrink-0 text-right font-mono tabular-nums text-zinc-400">{fmtMs(ms)}</span>
    </div>
  );
}
