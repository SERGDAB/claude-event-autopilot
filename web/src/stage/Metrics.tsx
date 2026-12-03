// Outcome metrics strip: what the agent did for you, counting up live.
import { useEffect } from 'react';
import { animate, motion, useMotionValue, useTransform } from 'framer-motion';
import { useCockpit, useNow } from '../cockpit';
import { TERMINAL, humanDecided, type State } from '../state';

function Count({ value, format = (v: number) => String(Math.round(v)) }: { value: number; format?: (v: number) => string }) {
  const mv = useMotionValue(value);
  const text = useTransform(mv, format);
  useEffect(() => { const c = animate(mv, value, { duration: 0.6, ease: 'easeOut' }); return () => c.stop(); }, [value, mv]);
  return <motion.span>{text}</motion.span>;
}

/** `now` = event clock (recorded time in replay, wall time live) so running tasks count up. */
export function metrics(s: State, now = s.now) {
  const tasks = Object.values(s.tasks);
  const actions = s.chat.filter((c) => c.kind === 'tool' && c.ok).length;
  const approvals = s.approvals.filter(humanDecided).length + s.asks.filter((a) => a.resolved).length;
  // Shipped = finished tasks that actually started; one that failed before it ever ran is not a shipped attempt.
  const finished = tasks.filter((t) => TERMINAL.includes(t.state) && t.runningTs !== undefined);
  const done = finished.filter((t) => t.state === 'done').length;
  const total = finished.length;
  // Agent time from the task clock: first 'running' to terminal state, or to now while still running.
  const agentMs = tasks.reduce((n, t) => {
    if (t.runningTs === undefined) return n;
    const end = t.endedTs ?? (TERMINAL.includes(t.state) ? t.runningTs : Math.max(now, t.runningTs));
    return n + Math.max(0, end - t.runningTs);
  }, 0);
  return { actions, approvals, done, total, sites: s.playbooks.length, agentMs };
}

const fmtAgent = (v: number) => (v < 60 ? `${v.toFixed(1)}s` : `${Math.floor(v / 60)}:${String(Math.floor(v % 60)).padStart(2, '0')}`);

export default function Metrics() {
  const { state } = useCockpit();
  const now = useNow();
  const m = metrics(state, now);
  const items = [
    { label: 'Tasks shipped', node: <><Count value={m.done} /><span className="text-zinc-600">/{m.total}</span></> },
    { label: 'Browser actions', node: <Count value={m.actions} /> },
    { label: 'Human checkpoints', node: <Count value={m.approvals} /> },
    { label: 'Playbooks learned', node: <Count value={m.sites} /> },
    { label: 'Agent time', node: <Count value={m.agentMs / 1000} format={fmtAgent} /> },
  ];
  return (
    <div className="grid grid-cols-5 divide-x divide-white/[0.06] rounded-xl border border-white/[0.06] bg-white/[0.02]">
      {items.map((it) => (
        <div key={it.label} className="px-4 py-3">
          <div className="font-mono text-lg tabular-nums text-white">{it.node}</div>
          <div className="mt-0.5 text-[11px] text-zinc-500">{it.label}</div>
        </div>
      ))}
    </div>
  );
}
