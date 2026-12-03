// The Claude Code side of the story (replay only): the user types /autopilot in their project, Claude Code delegates,
// and the result comes back. Driven by `cc_*` lines in the recording, which the reducer ignores.
import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { useCockpit } from '../cockpit';

type Cc = { t: 'cc_prompt' | 'cc_say' | 'cc_tool' | 'cc_result'; text: string; ts: number };

function Typed({ text, ms = 1800 }: { text: string; ms?: number }) {
  const [n, setN] = useState(0);
  useEffect(() => {
    setN(0);
    const step = Math.max(12, ms / text.length);
    const id = setInterval(() => setN((v) => (v >= text.length ? (clearInterval(id), v) : v + 1)), step);
    return () => clearInterval(id);
  }, [text, ms]);
  const shown = text.slice(0, n);
  const [cmd, ...rest] = shown.split(' ');
  return (
    <span>
      <span className="text-[#d97757]">{cmd}</span>{rest.length ? ' ' + rest.join(' ') : ''}
      {n < text.length && <span className="ml-px inline-block h-4 w-2 translate-y-0.5 animate-pulse bg-zinc-300" />}
    </span>
  );
}

function Line({ e, waiting }: { e: Cc; waiting: boolean }) {
  if (e.t === 'cc_prompt') return <div className="flex gap-2 text-zinc-100"><span className="text-zinc-500">&gt;</span><Typed text={e.text} /></div>;
  if (e.t === 'cc_say') return <div className="flex gap-2 text-zinc-300"><span className="text-zinc-500">⏺</span><span>{e.text}</span></div>;
  if (e.t === 'cc_tool') return (
    <div>
      <div className="flex gap-2"><span className="text-emerald-400">⏺</span><span className="text-zinc-200"><b className="font-semibold">Bash</b>(<span className="text-zinc-400">{e.text}</span>)</span></div>
      {waiting && (
        <div className="ml-5 flex items-center gap-2 text-zinc-500">⎿ <span className="shimmer-text">Autopilot is working in the browser…</span></div>
      )}
    </div>
  );
  return <div className="ml-5 break-all text-zinc-500">⎿ {e.text}</div>;
}

export default function ClaudeCodePane() {
  const { replay, state } = useCockpit();
  if (!replay) return null;
  const lines = replay.events.slice(0, replay.pos).filter((e) => (e as { t: string }).t.startsWith('cc_')) as unknown as Cc[];
  if (!lines.length) return null;
  const handedOff = state.taskOrder.length > 0;
  const hasResult = lines.some((l) => l.t === 'cc_result');
  const finished = hasResult && lines[lines.length - 1].t === 'cc_say';
  const big = !handedOff || finished;
  const visible = lines;

  return (
    <>
      <AnimatePresence>
        {big && (
          <motion.div key="dim" className="fixed inset-0 z-30 bg-black/55 backdrop-blur-[3px]" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} />
        )}
      </AnimatePresence>
      <div className={`pointer-events-none fixed inset-0 z-40 flex ${big ? 'items-center justify-center' : 'items-start justify-start pl-4 pt-16'}`}>
      <motion.div
        layout
        transition={{ type: 'spring', stiffness: 220, damping: 30 }}
        className={`pointer-events-auto overflow-hidden rounded-xl border border-white/10 bg-[#141413] font-mono shadow-[0_30px_90px_-20px_rgba(0,0,0,0.9)]
          ${big ? 'w-[min(760px,90vw)] text-[14px]' : 'w-[164px] text-[11px]'}`}
      >
        <motion.div layout="position" className="flex items-center gap-2 border-b border-white/[0.06] px-3 py-2 text-[11px] text-zinc-500">
          {big && <span className="flex gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-[#ff5f57]" /><span className="h-2.5 w-2.5 rounded-full bg-[#febc2e]" /><span className="h-2.5 w-2.5 rounded-full bg-[#28c840]" /></span>}
          <span className={big ? 'ml-2 text-[#d97757]' : 'text-[#d97757]'}>✻</span><span className="text-zinc-400">Claude Code</span>{big && <span>· ~/code/mug-store</span>}
        </motion.div>
        {!big && (
          <motion.div layout="position" className="px-3 py-2 leading-snug">
            <div className="text-zinc-500">⎿ delegated</div>
            <div className="shimmer-text">waiting on Autopilot…</div>
          </motion.div>
        )}
        {big && <motion.div layout="position" className="flex flex-col gap-3 p-5 leading-relaxed">
          <AnimatePresence initial={false}>
            {visible.map((l) => (
              <motion.div key={l.ts} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}>
                <Line e={l} waiting={l.t === 'cc_tool' && !hasResult} />
              </motion.div>
            ))}
          </AnimatePresence>
          {finished && (
            <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay: 0.6 }} className="mt-2 flex items-center gap-3 border-t border-white/[0.06] pt-3 font-sans text-xs text-zinc-500">
              <span>One prompt in Claude Code. One approval from you. Zero passwords typed by hand.</span>
              <button onClick={replay.restart} className="ml-auto rounded-md bg-white/[0.06] px-2.5 py-1 text-zinc-300 hover:bg-white/10">Replay</button>
            </motion.div>
          )}
        </motion.div>}
      </motion.div>
      </div>
    </>
  );
}
