import { useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { useCockpit } from '../cockpit';
import { Empty, Panel } from './board/ui';

const RUNGS = [
  { n: 4, label: 'Named action', hint: 'saved, repeatable' },
  { n: 3, label: 'API / CLI', hint: 'no browser needed' },
  { n: 2, label: 'Playbook', hint: 'follows notes' },
  { n: 1, label: 'Explore', hint: 'first visit' },
] as const;

export default function Ladder() {
  const { state } = useCockpit();
  const domains = Object.keys(state.rungs);

  // Default domain: the current task's domain, else the most recent rung change.
  const preferred = useMemo(() => {
    const t = state.currentTaskId ? state.tasks[state.currentTaskId] : undefined;
    const fromTask = t?.result?.domains.find((d) => d in state.rungs);
    if (fromTask) return fromTask;
    let best: string | undefined; let bestTs = -1;
    for (const [d, ts] of Object.entries(state.rungChangedTs)) if (ts > bestTs) { best = d; bestTs = ts; }
    return best;
  }, [state.currentTaskId, state.tasks, state.rungs, state.rungChangedTs]);

  const [picked, setPicked] = useState<string | undefined>();
  // Follow new activity: whenever the preferred domain changes, drop a manual pick.
  useEffect(() => setPicked(undefined), [preferred]);
  const domain = picked && picked in state.rungs ? picked : preferred;
  const ordered = domain ? [domain, ...domains.filter((d) => d !== domain)] : domains;
  const rung = domain ? state.rungs[domain] : undefined;
  const changedTs = domain ? state.rungChangedTs[domain] : undefined;

  // Detect a climb for this domain (rung went up since we last saw it).
  const seen = useRef<Record<string, number>>({});
  const [climbKey, setClimbKey] = useState(0);
  useEffect(() => {
    if (!domain || rung == null) return;
    const prev = seen.current[domain];
    if (prev != null && rung > prev) setClimbKey((k) => k + 1);
    seen.current[domain] = rung;
  }, [domain, rung, changedTs]);

  return (
    <Panel title="Ladder">
      {!domain || rung == null ? (
        <Empty>No site visited yet.</Empty>
      ) : (
        <>
          {ordered.length > 1 && (
            <div className="mb-3 flex flex-wrap gap-1">
              {ordered.map((d) => (
                <button
                  key={d} type="button" onClick={() => setPicked(d)}
                  className={`rounded-md px-2 py-0.5 text-xs ${d === domain ? 'bg-zinc-100 text-zinc-900' : 'text-zinc-400 hover:bg-zinc-800'}`}
                >
                  {d} <span className="opacity-60">· {state.rungs[d]}</span>
                </button>
              ))}
            </div>
          )}
          {ordered.length === 1 && <div className="mb-3 truncate text-sm font-medium text-zinc-200">{domain}</div>}

          <div className="relative pl-3">
            {/* rails */}
            <div className="absolute bottom-1 left-3 top-1 w-1 rounded bg-zinc-700" />
            <div className="absolute bottom-1 right-0 top-1 w-1 rounded bg-zinc-700" />
            <div className="flex flex-col gap-2">
              {RUNGS.map((r) => {
                const isActive = r.n === rung;
                const below = r.n < rung;
                return (
                  <div key={r.n} className="relative">
                    {isActive && (
                      <motion.div
                        key={`glow-${domain}-${climbKey}`}
                        layoutId={`rung-glow-${domain}`}
                        initial={climbKey ? { y: 40, opacity: 0.4, scale: 0.95 } : false}
                        animate={{ y: 0, opacity: 1, scale: 1 }}
                        transition={{ type: 'spring', stiffness: 260, damping: 18 }}
                        className="absolute inset-0 rounded-lg bg-sky-500/20 shadow-[0_0_24px] shadow-sky-500/40 ring-1 ring-sky-400/70"
                      />
                    )}
                    <div className={`relative flex items-center gap-3 rounded-lg px-3 py-2 ${isActive ? '' : below ? 'opacity-80' : 'opacity-40'}`}>
                      <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-sm font-bold ${
                        isActive ? 'bg-sky-400 text-zinc-950' : below ? 'bg-emerald-500/20 text-emerald-300' : 'bg-zinc-800 text-zinc-500'}`}>
                        {below ? '✓' : r.n}
                      </span>
                      <div className="min-w-0">
                        <div className={`text-sm font-semibold ${isActive ? 'text-sky-100' : 'text-zinc-300'}`}>{r.label}</div>
                        <div className="text-xs text-zinc-500">{r.hint}</div>
                      </div>
                      {isActive && climbKey > 0 && (
                        <motion.span
                          key={`up-${climbKey}`} initial={{ opacity: 1, y: 0 }} animate={{ opacity: 0, y: -16 }} transition={{ duration: 1.6 }}
                          className="ml-auto text-xs font-semibold text-sky-300"
                        >
                          ▲ climbed
                        </motion.span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}
    </Panel>
  );
}
