import { AnimatePresence, motion } from 'framer-motion';
import { useCockpit, useNow } from '../cockpit';
import { Panel, fmtMs } from './board/ui';

const STALE_MS = 10_000;

export default function LiveView() {
  const { state } = useCockpit();
  const now = useNow();
  const frame = state.frame;
  const age = frame ? Math.max(0, now - frame.ts) : 0;
  const stale = !!frame && age > STALE_MS;

  return (
    <Panel
      title="Live view"
      right={frame && (stale
        ? <span className="text-xs font-semibold text-amber-300">stale · {fmtMs(age)} old</span>
        : <span className="flex items-center gap-1.5 text-xs text-emerald-300"><span className="h-2 w-2 animate-pulse rounded-full bg-emerald-400" />live</span>)}
    >
      <div className="overflow-hidden rounded-lg border border-zinc-700 bg-zinc-950">
        {/* fake browser chrome */}
        <div className="flex items-center gap-2 border-b border-zinc-800 bg-zinc-900 px-3 py-2">
          <span className="flex gap-1.5">
            <span className="h-3 w-3 rounded-full bg-rose-500/80" />
            <span className="h-3 w-3 rounded-full bg-amber-400/80" />
            <span className="h-3 w-3 rounded-full bg-emerald-500/80" />
          </span>
          <div className="flex min-w-0 flex-1 items-center gap-2 rounded-md bg-zinc-800 px-3 py-1 text-sm text-zinc-300">
            <span className="text-zinc-500">🔒</span>
            <span className="truncate font-mono">{frame?.domain ?? (frame ? 'about:blank' : '')}</span>
          </div>
        </div>
        <div className="relative aspect-[16/10] w-full">
          <AnimatePresence initial={false}>
            {frame ? (
              <motion.img
                key={frame.ts}
                src={`data:image/jpeg;base64,${frame.jpegBase64}`}
                alt={frame.domain ? `Browser showing ${frame.domain}` : 'Browser view'}
                initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.35 }}
                className={`absolute inset-0 h-full w-full object-contain object-top transition-[filter] ${stale ? 'grayscale-[60%]' : ''}`}
              />
            ) : (
              <motion.div key="empty" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-zinc-500">
                <div className="text-3xl">🌐</div>
                <div className="text-sm">The browser will appear here when a task opens a page.</div>
              </motion.div>
            )}
          </AnimatePresence>
          {stale && (
            <div className="pointer-events-none absolute inset-0 flex items-start justify-end bg-zinc-950/30 p-3">
              <span className="rounded-md bg-amber-500/90 px-2 py-1 text-xs font-bold uppercase tracking-wide text-zinc-950">Stale</span>
            </div>
          )}
        </div>
      </div>
    </Panel>
  );
}
