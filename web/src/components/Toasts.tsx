import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { useCockpit, useNow } from '../cockpit';

const SHOW_MS = 6000;
const WINDOW_MS = 10_000;
const LEVEL = {
  info: { cls: 'border-sky-500/50 bg-sky-950/90 text-sky-100', icon: 'ℹ' },
  warn: { cls: 'border-amber-500/60 bg-amber-950/90 text-amber-100', icon: '⚠' },
  error: { cls: 'border-rose-500/60 bg-rose-950/90 text-rose-100', icon: '✗' },
} as const;

export default function Toasts() {
  const { state } = useCockpit();
  const now = useNow();
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const prevLen = useRef(state.toasts.length);

  const dismiss = (id: string) => setDismissed((d) => new Set(d).add(id));

  // Replay restart / live reconnect resets state: toast ids repeat, so forget what we dismissed.
  useEffect(() => {
    if (state.toasts.length < prevLen.current) {
      setDismissed(new Set());
      timers.current.forEach(clearTimeout);
      timers.current.clear();
    }
    prevLen.current = state.toasts.length;
  }, [state.toasts.length]);

  const visible = state.toasts.filter((t) => !dismissed.has(t.id) && now - t.ts < WINDOW_MS);

  // Auto-hide each visible toast SHOW_MS after it first appears.
  useEffect(() => {
    for (const t of visible) {
      if (timers.current.has(t.id)) continue;
      timers.current.set(t.id, setTimeout(() => dismiss(t.id), SHOW_MS));
    }
  });
  useEffect(() => () => { timers.current.forEach(clearTimeout); }, []);

  return (
    <div className="pointer-events-none fixed right-4 bottom-4 z-40 flex w-96 max-w-[calc(100vw-2rem)] flex-col gap-2">
      <AnimatePresence initial={false}>
        {visible.slice().reverse().map((t) => {
          const l = LEVEL[t.level];
          return (
            <motion.div
              key={t.id} layout
              initial={{ opacity: 0, x: 40 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 40 }}
              className={`pointer-events-auto flex items-start gap-3 rounded-xl border px-4 py-3 shadow-xl backdrop-blur ${l.cls}`}
            >
              <span className="text-lg leading-none">{l.icon}</span>
              <span className="flex-1 text-sm font-medium">{t.text}</span>
              <button onClick={() => dismiss(t.id)} className="text-lg leading-none opacity-60 hover:opacity-100" aria-label="Dismiss">×</button>
            </motion.div>
          );
        })}
      </AnimatePresence>
    </div>
  );
}
