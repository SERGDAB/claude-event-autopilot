import { useEffect, useState, type ReactNode } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useCockpit, useNow } from '../cockpit';
import { SourceBadges, StatePill, fmtMs } from './board/ui';

function Toggle({ on, onClick, label, title }: { on: boolean; onClick: () => void; label: ReactNode; title: string }) {
  return (
    <button
      type="button" onClick={onClick} title={title} aria-pressed={on}
      className={`rounded-lg px-2.5 py-1 text-xs font-medium ring-1 ring-inset transition ${on ? 'bg-zinc-100 text-zinc-900 ring-zinc-100' : 'text-zinc-300 ring-zinc-700 hover:bg-zinc-800'}`}
    >
      {label}
    </button>
  );
}

function useFullscreen() {
  const [fs, setFs] = useState(() => typeof document !== 'undefined' && !!document.fullscreenElement);
  useEffect(() => {
    const on = () => setFs(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', on);
    return () => document.removeEventListener('fullscreenchange', on);
  }, []);
  const toggle = () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else document.documentElement.requestFullscreen?.().catch(() => {});
  };
  return [fs, toggle] as const;
}

export default function Header() {
  const { state, mode, connected, send, careful, setCareful, bigFont, setBigFont } = useCockpit();
  const now = useNow();
  const [fs, toggleFs] = useFullscreen();
  const task = state.currentTaskId ? state.tasks[state.currentTaskId] : undefined;
  const active = task && (task.state === 'running' || task.state === 'needs_user');
  const elapsed = task ? Math.max(0, (task.endedTs ?? now) - task.startedTs) : 0;

  return (
    <header className="flex flex-wrap items-start justify-between gap-4 rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
      <div className="min-w-0 flex-1">
        <AnimatePresence mode="wait" initial={false}>
          {task ? (
            <motion.div key={task.id} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.2 }}>
              <div className="mb-1.5 flex flex-wrap items-center gap-2">
                <StatePill state={task.state} big />
                <SourceBadges task={task} />
                <span className="font-mono text-sm tabular-nums text-zinc-400">{fmtMs(elapsed)}</span>
              </div>
              <h1 className="truncate text-xl font-semibold leading-tight text-zinc-50" title={task.goal}>{task.goal}</h1>
              {task.note && <p className="mt-1 truncate text-sm text-zinc-400">{task.note}</p>}
            </motion.div>
          ) : (
            <motion.div key="idle" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
              <div className="mb-1.5"><span className="text-xs uppercase tracking-[0.14em] text-zinc-500">Idle</span></div>
              <h1 className="text-xl font-semibold text-zinc-400">No task yet. Waiting for Claude Code or you.</h1>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {active && (
          <button
            type="button" onClick={() => send({ t: 'stop' })}
            className="rounded-lg bg-rose-600 px-3 py-1.5 text-sm font-semibold text-white shadow hover:bg-rose-500"
          >
            ■ Stop
          </button>
        )}
        <Toggle on={careful} onClick={() => setCareful(!careful)} title="Careful mode: every click and type needs approval" label={careful ? 'Careful: on' : 'Careful: off'} />
        <Toggle on={bigFont} onClick={() => setBigFont(!bigFont)} title="Bigger text for the projector" label="A+" />
        <Toggle on={fs} onClick={toggleFs} title="Fullscreen" label={fs ? 'Exit full' : 'Full'} />
        <span className="flex items-center gap-1.5 pl-1 text-xs text-zinc-400" title={connected ? 'Connected' : 'Disconnected'}>
          <span className={`h-2.5 w-2.5 rounded-full ${connected ? 'bg-emerald-400 shadow-[0_0_8px] shadow-emerald-400/70' : 'animate-pulse bg-rose-500'}`} />
          {mode}
        </span>
      </div>
    </header>
  );
}
