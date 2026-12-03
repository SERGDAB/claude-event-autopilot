// P2 F2: several tasks run at once: one tab per active task picks whose live view, plan and transcript the stage shows.
// Hidden while at most one task is active (the stage then follows that task, as before). A dot marks a task that waits
// for the user (its approval or question is answerable from any view).
import { useCockpit } from '../cockpit';
import { activeTaskIds, openAsks, pendingApprovals } from '../state';

export default function TaskSwitcher() {
  const { all, focus, setFocus } = useCockpit();
  const ids = activeTaskIds(all);
  if (ids.length < 2) return null;
  const shown = focus ?? all.currentTaskId;
  const waiting = new Set<string>([
    ...pendingApprovals(all).map((a) => a.taskId).filter((x): x is string => !!x),
    ...openAsks(all).map((a) => a.taskId),
  ]);
  return (
    <div className="mx-auto flex w-full max-w-[1100px] flex-wrap items-center gap-2" role="tablist" aria-label="Running tasks">
      <span className="text-xs text-zinc-500">{ids.length} tasks running</span>
      {ids.map((id) => {
        const t = all.tasks[id];
        const on = id === shown;
        return (
          <button key={id} type="button" role="tab" aria-selected={on} onClick={() => setFocus(id)} title={t.goal}
            className={`flex max-w-[260px] items-center gap-2 rounded-lg border px-3 py-1.5 text-xs transition ${on ? 'border-sky-500/60 bg-sky-500/15 text-zinc-100' : 'border-white/10 bg-white/[0.03] text-zinc-400 hover:text-zinc-200'}`}>
            {(t.state === 'needs_user' || waiting.has(id)) && <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-amber-400" aria-label="needs you" />}
            <span className="truncate">{t.goal}</span>
          </button>
        );
      })}
    </div>
  );
}
