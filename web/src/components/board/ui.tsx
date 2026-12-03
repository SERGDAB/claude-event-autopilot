// Shared bits for the mission-board panels (Header, Ladder, PlanStepper, LiveView, TaskQueue, RunStats, PlaybookShelf).
import type { ReactNode } from 'react';
import type { Task, TaskState } from '../../state';

export function Panel({ title, right, children, className = '' }: { title: string; right?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`rounded-xl border border-zinc-800 bg-zinc-900/60 p-4 ${className}`}>
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-zinc-400">{title}</h2>
        {right}
      </div>
      {children}
    </section>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="rounded-lg border border-dashed border-zinc-800 px-3 py-4 text-center text-sm text-zinc-500">{children}</div>;
}

const TONES = {
  zinc: 'bg-zinc-800 text-zinc-300 ring-zinc-700',
  blue: 'bg-sky-500/15 text-sky-300 ring-sky-500/30',
  amber: 'bg-amber-500/15 text-amber-300 ring-amber-500/30',
  green: 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/30',
  red: 'bg-rose-500/15 text-rose-300 ring-rose-500/30',
  violet: 'bg-violet-500/15 text-violet-300 ring-violet-500/30',
} as const;
export type Tone = keyof typeof TONES;

export function Badge({ tone = 'zinc', children, className = '' }: { tone?: Tone; children: ReactNode; className?: string }) {
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${TONES[tone]} ${className}`}>
      {children}
    </span>
  );
}

const STATE_STYLE: Record<TaskState, { tone: Tone; label: string; pulse: boolean }> = {
  running: { tone: 'blue', label: 'Running', pulse: true },
  needs_user: { tone: 'amber', label: 'Needs you', pulse: true },
  done: { tone: 'green', label: 'Done', pulse: false },
  failed: { tone: 'red', label: 'Failed', pulse: false },
  cancelled: { tone: 'zinc', label: 'Cancelled', pulse: false },
  queued: { tone: 'zinc', label: 'Queued', pulse: false },
};
const DOT: Record<Tone, string> = {
  zinc: 'bg-zinc-400', blue: 'bg-sky-400', amber: 'bg-amber-400', green: 'bg-emerald-400', red: 'bg-rose-400', violet: 'bg-violet-400',
};

export function StatePill({ state, big = false }: { state: TaskState; big?: boolean }) {
  const s = STATE_STYLE[state];
  return (
    <Badge tone={s.tone} className={big ? 'px-3 py-1 text-sm' : ''}>
      <span className="relative flex h-2 w-2">
        {s.pulse && <span className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-75 ${DOT[s.tone]}`} />}
        <span className={`relative inline-flex h-2 w-2 rounded-full ${DOT[s.tone]}`} />
      </span>
      {s.label}
    </Badge>
  );
}

export function SourceBadges({ task }: { task: Task }) {
  return (
    <>
      {task.source === 'claude_code' ? <Badge tone="violet">from Claude Code</Badge> : <Badge>you</Badge>}
      {task.kind === 'scenario' && <Badge tone="blue">scenario</Badge>}
    </>
  );
}

/** 2950 -> "2.9 s", 75000 -> "1:15". */
export function fmtMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  if (ms < 60_000) return `${(Math.floor(ms / 100) / 10).toFixed(1)} s`;
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

export function taskDuration(t: Task, now: number): number {
  if (t.result?.ms != null && t.endedTs != null) return t.result.ms;
  return (t.endedTs ?? Math.max(now, t.startedTs)) - t.startedTs;
}

export const fmtTime = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
