// Stage chrome: top bar, side drawers, results sheet, title card and shortcut sheet.
import { useEffect, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { useCockpit, useNow } from '../cockpit';
import { fmtMs } from '../components/board/ui';
import { Icon, IconButton, Kbd, MOOD, moodOf } from './ui';

export function Logo() {
  const { state } = useCockpit();
  const mood = moodOf(state);
  return (
    <div className="flex items-center gap-2.5">
      <div className="relative flex h-6 w-6 items-center justify-center">
        <motion.span className="absolute inset-0 rounded-[7px]" animate={{ backgroundColor: `rgb(${MOOD[mood].rgb} / 0.18)` }} transition={{ duration: 0.6 }} />
        <motion.span className="h-2 w-2 rounded-full" animate={{ backgroundColor: `rgb(${MOOD[mood].rgb})`, scale: mood === 'working' || mood === 'thinking' ? [1, 1.35, 1] : 1 }}
          transition={{ scale: { duration: 1.4, repeat: Infinity }, backgroundColor: { duration: 0.6 } }} />
      </div>
      <span className="text-[15px] font-semibold tracking-tight text-white">Autopilot</span>
    </div>
  );
}

export function TopBar({ onChat, onInspector, onKeys, chat, inspector }: { onChat: () => void; onInspector: () => void; onKeys: () => void; chat: boolean; inspector: boolean }) {
  const { state, mode, connected, send, careful, setCareful } = useCockpit();
  const now = useNow();
  const mood = moodOf(state);
  const task = state.currentTaskId ? state.tasks[state.currentTaskId] : undefined;
  const active = task && (task.state === 'running' || task.state === 'needs_user');
  const elapsed = task ? Math.max(0, (task.endedTs ?? now) - task.startedTs) : 0;

  return (
    <header className="relative z-40 flex h-14 items-center gap-4 px-5">
      <Logo />
      <div className="mx-auto flex min-w-0 max-w-2xl flex-1 items-center justify-center gap-3">
        <AnimatePresence mode="wait" initial={false}>
          <motion.div key={task?.id ?? 'idle'} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.25, ease: [0.22, 1, 0.36, 1] }} className="flex min-w-0 items-center gap-3">
            <motion.span className="shrink-0 text-[11px] font-medium uppercase tracking-[0.12em]" animate={{ color: `rgb(${MOOD[mood].rgb})` }}>{MOOD[mood].label}</motion.span>
            {task ? (
              <>
                <span className="truncate text-sm text-zinc-200" title={task.goal}>{task.goal}</span>
                <span className="shrink-0 rounded-md bg-white/[0.05] px-1.5 py-0.5 text-[11px] text-zinc-500">{task.source === 'claude_code' ? 'via Claude Code' : 'you'}</span>
                <span className="shrink-0 font-mono text-xs tabular-nums text-zinc-500">{fmtMs(elapsed)}</span>
              </>
            ) : <span className="text-sm text-zinc-500">No task running</span>}
          </motion.div>
        </AnimatePresence>
      </div>
      <div className="flex items-center gap-1">
        {active && <IconButton tone="danger" onClick={() => send({ t: 'stop' })} label="Stop the agent"><Icon.stop /></IconButton>}
        <IconButton onClick={() => setCareful(!careful)} active={careful} label={careful ? 'Guardrails: every click is approved' : 'Guardrails: risky actions only'} hotkey="G">
          <Icon.shield /><span className="ml-1.5 text-xs">{careful ? 'Strict' : 'Auto'}</span>
        </IconButton>
        <span className="mx-1 h-4 w-px bg-white/10" />
        <IconButton onClick={onChat} active={chat} label="Transcript" hotkey="C"><Icon.chat /></IconButton>
        <IconButton onClick={onInspector} active={inspector} label="Run details" hotkey="I"><Icon.panel /></IconButton>
        <IconButton onClick={onKeys} label="Shortcuts" hotkey="?"><Icon.keys /></IconButton>
        {mode === 'live' && (
          <span className="ml-2 flex items-center gap-1.5 text-[11px] text-zinc-500" title={connected ? 'Connected' : 'Reconnecting'}>
            <span className={`h-1.5 w-1.5 rounded-full ${connected ? 'bg-emerald-400' : 'animate-pulse bg-rose-400'}`} />{connected ? 'Live' : 'Offline'}
          </span>
        )}
      </div>
    </header>
  );
}

export function Drawer({ open, side, onClose, title, children, width = 420 }: { open: boolean; side: 'left' | 'right'; onClose: () => void; title: string; children: ReactNode; width?: number }) {
  return (
    <AnimatePresence>
      {open && (
        <motion.aside
          initial={{ x: side === 'left' ? -width - 24 : width + 24, opacity: 0.6 }} animate={{ x: 0, opacity: 1 }} exit={{ x: side === 'left' ? -width - 24 : width + 24, opacity: 0.6 }}
          transition={{ type: 'spring', stiffness: 340, damping: 34 }}
          style={{ width }}
          className={`fixed bottom-20 top-16 z-30 flex flex-col overflow-hidden rounded-2xl border border-white/[0.08] bg-zinc-950/85 shadow-[0_30px_80px_-20px_rgba(0,0,0,0.9)] backdrop-blur-xl ${side === 'left' ? 'left-4' : 'right-4'}`}
        >
          <div className="flex h-11 shrink-0 items-center justify-between border-b border-white/[0.06] px-4">
            <span className="text-[11px] font-medium uppercase tracking-[0.12em] text-zinc-500">{title}</span>
            <button onClick={onClose} className="flex items-center gap-1.5 text-zinc-500 hover:text-zinc-200"><Kbd>Esc</Kbd></button>
          </div>
          {children}
        </motion.aside>
      )}
    </AnimatePresence>
  );
}

export function Sheet({ open, onClose, children }: { open: boolean; onClose: () => void; children: ReactNode }) {
  return (
    <AnimatePresence>
      {open && (
        <>
          <motion.div className="fixed inset-0 z-40 bg-black/50 backdrop-blur-sm" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={onClose} />
          <motion.div initial={{ y: '100%' }} animate={{ y: 0 }} exit={{ y: '100%' }} transition={{ type: 'spring', stiffness: 300, damping: 34 }}
            className="fixed inset-x-0 bottom-0 z-50 mx-auto max-h-[78vh] max-w-5xl overflow-y-auto rounded-t-2xl border border-b-0 border-white/10 bg-zinc-950 p-6 shadow-2xl">
            <div className="mx-auto mb-5 h-1 w-10 rounded-full bg-white/15" />
            <div className="flex flex-col gap-6">{children}</div>
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}

const SHORTCUTS: [string, string][] = [
  ['Space', 'Play / pause'], ['← →', 'Step through events'], ['1 2 3', 'Speed 1× 2× 4×'], ['R', 'Restart'],
  ['↵', 'Approve / continue'], ['D', 'Deny'], ['E', 'Edit the draft'],
  ['/', 'Message the agent'], ['C', 'Transcript'], ['I', 'Run details'], ['O', 'Results'], ['G', 'Guardrails'], ['F', 'Full screen'], ['Ctrl K', 'Command palette'],
];

export function Shortcuts({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <AnimatePresence>
      {open && (
        <motion.div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={onClose}>
          <motion.div initial={{ scale: 0.96, y: 10 }} animate={{ scale: 1, y: 0 }} exit={{ scale: 0.97 }} onClick={(e) => e.stopPropagation()}
            className="w-[30rem] rounded-2xl border border-white/10 bg-zinc-900 p-5 shadow-2xl">
            <div className="mb-4 text-[11px] font-medium uppercase tracking-[0.12em] text-zinc-500">Keyboard first</div>
            <div className="grid grid-cols-2 gap-x-6 gap-y-2.5">
              {SHORTCUTS.map(([k, l]) => (
                <div key={l} className="flex items-center justify-between gap-3 text-sm text-zinc-300">
                  <span>{l}</span><span className="flex gap-1">{k.split(' ').map((x) => <Kbd key={x}>{x}</Kbd>)}</span>
                </div>
              ))}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** Replay title card: one line on what it is, one CTA. */
export function TitleCard() {
  const { replay } = useCockpit();
  const [open, setOpen] = useState(() => !!replay && !replay.playing && replay.pos === 0);
  const start = () => { setOpen(false); if (replay && !replay.playing) replay.toggle(); };
  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopImmediatePropagation(); start(); } };
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
  });
  return (
    <AnimatePresence>
      {open && (
        <motion.div className="fixed inset-0 z-[60] flex items-center justify-center bg-[#07070a]" exit={{ opacity: 0, transition: { duration: 0.5 } }}>
          <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_60%_40%_at_50%_0%,rgba(56,189,248,0.10),transparent)]" />
          <div className="grid-bg pointer-events-none absolute inset-0 opacity-40" />
          <motion.div className="relative max-w-3xl px-6 text-center" initial="h" animate="s"
            variants={{ s: { transition: { staggerChildren: 0.09 } } }}>
            {[
              <div key="tag" className="mx-auto inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/[0.03] px-3 py-1 text-xs text-zinc-400">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />Agentic browser layer for Claude Code
              </div>,
              <h1 key="h" className="mt-6 text-5xl font-semibold leading-[1.05] tracking-[-0.035em] text-white md:text-6xl">
                Your coding agent,<br /><span className="text-zinc-500">now with hands on the web.</span>
              </h1>,
              <p key="p" className="mx-auto mt-5 max-w-xl text-[17px] leading-relaxed text-zinc-400">
                Autopilot gives Claude Code a real browser for sign-ups, API keys and end-to-end QA.
                Human-in-the-loop by default: it stops for you before anything risky, handles passwords and 2FA codes from a local vault the AI never sees, and learns every site it touches.
              </p>,
              <div key="cta" className="mt-9 flex items-center justify-center gap-4">
                <motion.button whileHover={{ scale: 1.03 }} whileTap={{ scale: 0.97 }} onClick={start}
                  className="flex items-center gap-2.5 rounded-full bg-white px-6 py-3 text-[15px] font-medium text-zinc-950 shadow-[0_0_40px_-8px_rgba(255,255,255,0.5)]">
                  <Icon.play /> Watch it run <Kbd className="border-black/10 bg-black/5 text-zinc-500">↵</Kbd>
                </motion.button>
              </div>,
              <div key="proof" className="mt-12 flex items-center justify-center gap-8 text-xs text-zinc-500">
                <span><b className="font-mono text-zinc-300">0</b> passwords seen</span>
                <span className="h-3 w-px bg-white/10" />
                <span><b className="font-mono text-zinc-300">1 command</b> to install</span>
                <span className="h-3 w-px bg-white/10" />
                <span>Server on <b className="font-mono text-zinc-300">127.0.0.1</b>, token-gated</span>
              </div>,
            ].map((el, i) => (
              <motion.div key={i} variants={{ h: { opacity: 0, y: 14, filter: 'blur(6px)' }, s: { opacity: 1, y: 0, filter: 'blur(0px)', transition: { duration: 0.6, ease: [0.22, 1, 0.36, 1] } } }}>{el}</motion.div>
            ))}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
