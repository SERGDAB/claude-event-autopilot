import { AnimatePresence, motion } from 'framer-motion';
import { useCockpit, useNow } from '../cockpit';
import { Empty, Panel, SourceBadges, StatePill, fmtMs, taskDuration } from './board/ui';

export default function TaskQueue() {
  const { all: state, focus, setFocus } = useCockpit(); // P2 F2: every task; click one to watch it
  const now = useNow();
  const ids = [...state.taskOrder].reverse();

  return (
    <Panel title="Tasks" right={ids.length > 0 && <span className="text-xs text-zinc-500">{ids.length}</span>}>
      {ids.length === 0 ? (
        <Empty>No tasks yet.</Empty>
      ) : (
        <ul className="flex max-h-80 flex-col gap-2 overflow-y-auto pr-1">
          <AnimatePresence initial={false}>
            {ids.map((id) => {
              const t = state.tasks[id];
              if (!t) return null;
              const current = id === (focus ?? state.currentTaskId);
              return (
                <motion.li key={id} layout initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} onClick={() => setFocus(id)} title="Show this task"
                  className={`rounded-lg border p-2.5 ${current ? 'border-sky-500/50 bg-sky-500/10' : 'border-zinc-800 bg-zinc-950/40'}`}>
                  <div className="mb-1 line-clamp-2 text-sm font-medium text-zinc-100" title={t.goal}>{t.goal}</div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <StatePill state={t.state} />
                    <SourceBadges task={t} />
                    <span className="ml-auto font-mono text-xs tabular-nums text-zinc-500">
                      {t.state === 'queued' ? '' : fmtMs(taskDuration(t, now))}
                    </span>
                  </div>
                  {t.note && (t.state === 'failed' || t.state === 'cancelled' || t.state === 'needs_user' || t.state === 'queued' /* P2 E2: waiting_limit */) && (
                    <div className="mt-1 truncate text-xs text-zinc-500">{t.note}</div>
                  )}
                </motion.li>
              );
            })}
          </AnimatePresence>
        </ul>
      )}
    </Panel>
  );
}
