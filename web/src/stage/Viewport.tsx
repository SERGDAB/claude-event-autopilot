// The hero: the operator's browser, tilting gently toward the cursor, with plan progress on top and a live ticker below.
import { useRef, type PointerEvent } from 'react';
import { AnimatePresence, motion, useMotionValue, useSpring, useTransform } from 'framer-motion';
import { useCockpit, useNow } from '../cockpit';
import { autoPaidText, type ChatItem, type State } from '../state';
import { Icon, MOOD, moodOf } from './ui';
import Interrupt from './Interrupt';
import ResultPop from './ResultPop';
import VaultText from '../components/VaultText';

const STALE_MS = 10_000;

function PlanBar({ s }: { s: State }) {
  const plan = s.plan;
  if (!plan) return <div className="h-1" />;
  return (
    <div className="flex gap-1">
      {plan.steps.map((st, i) => (
        <div key={st.id} className="group relative h-1 flex-1">
          <div className="absolute inset-0 overflow-hidden rounded-full bg-white/[0.07]">
            <motion.div
              className={`h-full rounded-full ${st.state === 'blocked' ? 'bg-amber-400' : 'bg-sky-400'}`}
              initial={false}
              animate={{ width: st.state === 'pending' ? '0%' : st.state === 'active' ? '55%' : '100%' }}
              transition={{ type: 'spring', stiffness: 120, damping: 20 }}
            />
            {st.state === 'active' && <div className="shimmer absolute inset-0" />}
          </div>
          {/* hover target + tooltip */}
          <div className="absolute -inset-y-2 inset-x-0" />
          <div className="pointer-events-none absolute left-0 top-4 z-30 w-max max-w-64 translate-y-1 rounded-md border border-white/10 bg-zinc-900/95 px-2 py-1 text-[11px] text-zinc-300 opacity-0 shadow-xl backdrop-blur transition group-hover:translate-y-0 group-hover:opacity-100">
            <span className="mr-1.5 font-mono text-zinc-500">{i + 1}/{plan.steps.length}</span>{st.text}
            {st.note && <div className="text-zinc-500">{st.note}</div>}
          </div>
        </div>
      ))}
    </div>
  );
}

function RungDots({ rung }: { rung?: number }) {
  if (!rung) return null;
  return (
    <span className="flex items-center gap-0.5" title={`Rung ${rung} of 4: how well Autopilot knows this site`}>
      {[1, 2, 3, 4].map((n) => (
        <motion.span key={n} initial={false} animate={{ opacity: n <= rung ? 1 : 0.2, scale: n === rung ? [1, 1.6, 1] : 1 }}
          className="h-1 w-1 rounded-full bg-emerald-300" />
      ))}
    </span>
  );
}

type Line = { id: string; text: string; sub?: string; running?: boolean; failed?: boolean; warn?: boolean };

function lines(chat: ChatItem[], noops: State['noops'] = {}): Line[] {
  const out: Line[] = [];
  for (let i = chat.length - 1; i >= 0 && out.length < 3; i--) {
    const c = chat[i];
    // P2 B3: evidence says the click changed nothing
    if (c.kind === 'tool' && noops[c.id]) out.push({ id: c.id, text: c.label, sub: 'no change', warn: true });
    else if (c.kind === 'tool') out.push({ id: c.id, text: c.label, sub: c.domain, running: c.ok === undefined, failed: c.ok === false });
    else if (c.kind === 'assistant' && c.text.trim()) out.push({ id: c.id, text: c.text.replace(/[#*_`>]/g, '').split('\n').find((l) => l.trim()) ?? '' });
    else if (c.kind === 'user') out.push({ id: c.id, text: `You: ${c.text}` });
    else if (c.kind === 'receipt') out.push({ id: c.id, text: autoPaidText(c.purchase) });
  }
  return out;
}

function Ticker({ s }: { s: State }) {
  // P2 B3: an open hand-off (bot check, login, payment) is the line that matters most
  const handoff = s.asks.filter((a) => !a.resolved && a.kind === 'handoff').at(-1);
  const ls = [...(handoff ? [{ id: `ask:${handoff.id}`, text: `Waiting for you: ${handoff.question}`, warn: true } as Line] : []), ...lines(s.chat, s.noops)].slice(0, 3);
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col-reverse gap-1 bg-gradient-to-t from-black/85 via-black/50 to-transparent px-5 pb-4 pt-16">
      <AnimatePresence initial={false}>
        {ls.map((l, i) => (
          <motion.div
            key={l.id} layout
            initial={{ opacity: 0, y: 14, filter: 'blur(4px)' }}
            animate={{ opacity: i === 0 ? 1 : i === 1 ? 0.45 : 0.2, y: 0, filter: 'blur(0px)' }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ type: 'spring', stiffness: 260, damping: 26 }}
            className={`flex items-center gap-2 truncate ${i === 0 ? 'text-[15px] text-zinc-50' : 'text-[13px] text-zinc-300'}`}
          >
            {l.running ? <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-sky-400" />
              : l.failed ? <span className="shrink-0 text-rose-400">✕</span>
              : l.warn ? <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-amber-400" />
              : <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-white/30" />}
            <span className={`truncate ${l.running && i === 0 ? 'shimmer-text' : ''} ${l.warn ? 'text-amber-200' : ''}`}><VaultText text={l.text} /></span>
            {l.sub && <span className={`shrink-0 font-mono text-[11px] ${l.warn ? 'text-amber-400/80' : 'text-zinc-500'}`}>{l.sub}</span>}
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}

function EmptyStage({ s }: { s: State }) {
  const thinking = s.status === 'thinking';
  const busy = s.status === 'working';
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-5">
      <div className="relative h-16 w-16">
        {[0, 1, 2].map((i) => (
          <motion.span key={i} className="absolute inset-0 rounded-full border border-white/15"
            animate={{ scale: [0.4, 1.4], opacity: [0.7, 0] }}
            transition={{ duration: thinking ? 1.4 : 2.8, repeat: Infinity, delay: i * (thinking ? 0.45 : 0.9), ease: 'easeOut' }} />
        ))}
        <span className="absolute inset-[26px] rounded-full bg-white/40" />
      </div>
      <div className="text-center">
        <div className="text-sm text-zinc-300">{thinking ? 'Planning…' : busy ? 'Working without a page' : 'Ready for the next task'}</div>
        <div className="mt-1 text-xs text-zinc-600">{busy ? 'Files and shell steps run here; the browser shows up when a page opens' : 'Delegate from Claude Code, or press / to ask'}</div>
      </div>
    </div>
  );
}

export default function Viewport() {
  const { state } = useCockpit();
  const now = useNow();
  const frame = state.frame;
  const age = frame ? Math.max(0, now - frame.ts) : 0;
  // P2 B3: the screencast only sends frames when the page paints, so a still page during a task is not stale
  const stale = !!frame && age > STALE_MS && (state.status === 'idle' || !state.currentTaskId || !['running', 'needs_user'].includes(state.tasks[state.currentTaskId]?.state ?? ''));
  const mood = moodOf(state);
  const domain = frame?.domain;

  // Gentle 3D tilt toward the pointer.
  const ref = useRef<HTMLDivElement>(null);
  const mx = useMotionValue(0), my = useMotionValue(0);
  const rx = useSpring(useTransform(my, [-0.5, 0.5], [2.2, -2.2]), { stiffness: 150, damping: 20 });
  const ry = useSpring(useTransform(mx, [-0.5, 0.5], [-2.8, 2.8]), { stiffness: 150, damping: 20 });
  const glareX = useTransform(mx, [-0.5, 0.5], ['20%', '80%']);
  const glareY = useTransform(my, [-0.5, 0.5], ['10%', '90%']);
  const glare = useTransform([glareX, glareY], ([x, y]) => `radial-gradient(600px circle at ${x} ${y}, rgba(255,255,255,0.06), transparent 40%)`);
  const onMove = (e: PointerEvent) => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    mx.set((e.clientX - r.left) / r.width - 0.5);
    my.set((e.clientY - r.top) / r.height - 0.5);
  };
  const onLeave = () => { mx.set(0); my.set(0); };

  return (
    <div className="flex w-full flex-col gap-3" style={{ perspective: 1600 }}>
      <PlanBar s={state} />
      <motion.div
        ref={ref} onPointerMove={onMove} onPointerLeave={onLeave}
        style={{ rotateX: rx, rotateY: ry, transformStyle: 'preserve-3d', ['--mood' as string]: MOOD[mood].rgb }}
        className="relative overflow-hidden rounded-2xl bg-zinc-950 shadow-[0_40px_120px_-30px_rgba(var(--mood),0.45),0_0_0_1px_rgba(255,255,255,0.08)] transition-shadow duration-700"
      >
        {/* address strip */}
        <div className="relative z-20 flex h-9 items-center gap-2 border-b border-white/[0.06] bg-white/[0.02] px-3 text-xs text-zinc-400">
          <span className="flex gap-1.5 opacity-60"><span className="h-2 w-2 rounded-full bg-white/20" /><span className="h-2 w-2 rounded-full bg-white/20" /><span className="h-2 w-2 rounded-full bg-white/20" /></span>
          <div className="mx-auto flex items-center gap-2 rounded-md bg-white/[0.04] px-3 py-0.5">
            <span className="text-zinc-600"><Icon.lock /></span>
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.span key={domain ?? 'none'} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }}
                className="font-mono text-zinc-300">{domain ?? (frame ? 'about:blank' : 'no page')}</motion.span>
            </AnimatePresence>
            <RungDots rung={domain ? state.rungs[domain] : undefined} />
          </div>
          {frame ? (stale
            ? <span className="font-medium text-amber-300">stale</span>
            : <span className="flex items-center gap-1.5 text-emerald-300/80"><span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />live</span>)
            : <span className="w-8" />}
        </div>

        <div className="relative aspect-[16/10] w-full">
          <AnimatePresence initial={false}>
            {frame ? (
              <motion.img
                key={domain ?? 'page'} /* P2 B3: screencast frames swap in place; a new site still fades in */
                src={`data:image/jpeg;base64,${frame.jpegBase64}`}
                alt={domain ? `Browser showing ${domain}` : 'Browser view'}
                initial={{ opacity: 0, scale: 1.015, filter: 'blur(6px)' }}
                animate={{ opacity: 1, scale: 1, filter: stale ? 'grayscale(0.7) blur(0px)' : 'grayscale(0) blur(0px)' }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.5, ease: [0.22, 1, 0.36, 1] }}
                className="absolute inset-0 h-full w-full object-contain object-top"
              />
            ) : (
              <motion.div key="empty" className="absolute inset-0" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
                <EmptyStage s={state} />
              </motion.div>
            )}
          </AnimatePresence>
          {frame && <Ticker s={state} />}
          <motion.div className="pointer-events-none absolute inset-0" style={{ background: glare }} />
          <Interrupt />
          <ResultPop />
        </div>
      </motion.div>
    </div>
  );
}
