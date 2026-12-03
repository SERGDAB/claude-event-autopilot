// Scrubbable replay timeline: drag or click to seek, markers for every key moment, hover to preview.
import { useMemo, useRef, useState, type PointerEvent } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { useCockpit } from '../cockpit';
import { money, type Stamped } from '../state';
import { Icon, Kbd } from './ui';

type Mark = { i: number; tone: string; label: string };

function markOf(e: Stamped, i: number): Mark | null {
  switch (e.t) {
    case 'task_new': return { i, tone: 'bg-white', label: `Task · ${e.goal}` };
    case 'approval':
      if (e.purchase?.autoApproved) return { i, tone: 'bg-emerald-400', label: `Auto-paid · ${money(e.purchase.total, e.purchase.currency)} at ${e.purchase.merchant}` };
      if (e.purchase) return { i, tone: 'bg-amber-400', label: `Purchase · ${money(e.purchase.total, e.purchase.currency)} at ${e.purchase.merchant}` };
      return { i, tone: 'bg-amber-400', label: `Approval · ${e.action}` };
    case 'ask': return { i, tone: 'bg-amber-400', label:
      e.kind === 'handoff' ? 'Hand-off to you'
      : e.kind === 'payment' ? 'Your turn · type your card'
      : e.kind === 'bank_approval' ? 'Approve in your bank app'
      : e.kind === 'setup' ? 'One-time setup · name, mobile, card'
      : `Question · ${e.question}` };
    case 'task_result': return { i, tone: 'bg-emerald-400', label: `Done · ${e.summary}` };
    case 'report': return { i, tone: 'bg-emerald-400', label: `Test report · ${e.verdict}` };
    case 'playbook': return { i, tone: 'bg-sky-400', label: `${e.isNew ? 'Learned' : 'Updated'} playbook · ${e.domain}` };
    case 'toast': return e.level === 'error' ? { i, tone: 'bg-rose-400', label: e.text } : null;
    default: return null;
  }
}

export default function Timeline() {
  const { replay } = useCockpit();
  const bar = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<{ x: number; i: number } | null>(null);
  const dragging = useRef(false);
  const marks = useMemo(() => (replay?.events ?? []).map(markOf).filter((m): m is Mark => !!m), [replay?.events]);
  if (!replay) return null;
  const n = replay.events.length || 1;

  const idxAt = (clientX: number) => {
    const r = bar.current!.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    return { i: Math.round(f * n), x: f * r.width };
  };
  const nearMark = (i: number) => marks.reduce<Mark | null>((best, m) => (Math.abs(m.i - i) <= n * 0.015 && (!best || Math.abs(m.i - i) < Math.abs(best.i - i)) ? m : best), null);
  const down = (e: PointerEvent) => { dragging.current = true; (e.target as HTMLElement).setPointerCapture(e.pointerId); replay.seek(idxAt(e.clientX).i); };
  const move = (e: PointerEvent) => { const p = idxAt(e.clientX); setHover(p); if (dragging.current) replay.seek(p.i); };
  const up = () => { dragging.current = false; };
  const hm = hover && nearMark(hover.i);

  return (
    <div className="flex items-center gap-3">
      <button onClick={replay.toggle} aria-label={replay.playing ? 'Pause' : 'Play'}
        className="flex h-8 w-8 items-center justify-center rounded-full bg-white text-zinc-950 transition hover:scale-105 active:scale-95">
        {replay.playing ? <Icon.pause /> : <Icon.play />}
      </button>

      <div className="relative flex-1">
        <div ref={bar} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerLeave={() => { setHover(null); up(); }}
          className="group relative flex h-6 cursor-pointer items-center">
          <div className="relative h-[3px] w-full overflow-hidden rounded-full bg-white/10 transition-all group-hover:h-[5px]">
            <motion.div className="absolute inset-y-0 left-0 rounded-full bg-white/80" animate={{ width: `${replay.progress * 100}%` }} transition={{ type: 'tween', duration: 0.2 }} />
          </div>
          {marks.map((m) => (
            <span key={m.i} className={`pointer-events-none absolute h-2 w-[3px] -translate-x-1/2 rounded-full ${m.tone} ${m.i <= replay.pos ? 'opacity-100' : 'opacity-50'}`}
              style={{ left: `${(m.i / n) * 100}%` }} />
          ))}
          <motion.span className="pointer-events-none absolute h-3 w-3 -translate-x-1/2 rounded-full bg-white shadow-[0_0_0_4px_rgba(255,255,255,0.12)] opacity-0 transition-opacity group-hover:opacity-100"
            animate={{ left: `${replay.progress * 100}%` }} transition={{ type: 'tween', duration: 0.2 }} />
        </div>
        <AnimatePresence>
          {hover && (
            <motion.div initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}
              className="pointer-events-none absolute bottom-8 z-40 max-w-72 -translate-x-1/2 truncate rounded-md border border-white/10 bg-zinc-900/95 px-2 py-1 text-[11px] text-zinc-300 shadow-xl backdrop-blur"
              style={{ left: hover.x }}>
              {hm ? hm.label : `Event ${hover.i} / ${n}`}
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      <div className="flex items-center gap-0.5 rounded-lg bg-white/[0.04] p-0.5">
        {([1, 2, 4] as const).map((s) => (
          <button key={s} onClick={() => replay.setSpeed(s)}
            className={`rounded-md px-2 py-1 font-mono text-[11px] transition ${replay.speed === s ? 'bg-white/10 text-white' : 'text-zinc-500 hover:text-zinc-200'}`}>{s}×</button>
        ))}
      </div>
      <button onClick={replay.restart} aria-label="Restart" className="rounded-lg p-1.5 text-zinc-500 transition hover:bg-white/[0.06] hover:text-zinc-100"><Icon.restart /></button>
      <span className="hidden items-center gap-1 text-[11px] text-zinc-600 lg:flex"><Kbd>Space</Kbd><Kbd>←</Kbd><Kbd>→</Kbd></span>
    </div>
  );
}
