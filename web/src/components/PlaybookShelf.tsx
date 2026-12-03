import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { useCockpit } from '../cockpit';
import { Badge, Empty, Panel, fmtTime } from './board/ui';

type Info = { domain: string; ts: number; loading?: boolean; path?: string; updatedAt?: string; error?: string };

export default function PlaybookShelf() {
  const { state, mode, api } = useCockpit();
  const [open, setOpen] = useState<Info | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const items = [...state.playbooks].reverse(); // newest first

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(null); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(null); };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [open]);

  const show = async (domain: string, ts: number) => {
    if (open?.domain === domain) { setOpen(null); return; }
    if (mode !== 'live') { setOpen({ domain, ts }); return; }
    setOpen({ domain, ts, loading: true });
    try {
      const r = await api('/api/playbooks');
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const list = (await r.json()) as { domain: string; path: string; updatedAt: string | number }[];
      const hit = list.find((p) => p.domain === domain);
      setOpen((cur) => cur?.domain === domain
        ? { domain, ts, path: hit?.path, updatedAt: hit ? String(hit.updatedAt) : undefined, error: hit ? undefined : 'Not found on server' }
        : cur);
    } catch (e) {
      setOpen((cur) => (cur?.domain === domain ? { domain, ts, error: (e as Error).message } : cur));
    }
  };

  const replayHref = `${location.pathname}?replay=/demo.jsonl`;

  return (
    <Panel title="Playbooks" right={<a href={replayHref} className="rounded-md px-2 py-0.5 text-xs text-zinc-400 ring-1 ring-zinc-700 hover:bg-zinc-800 hover:text-zinc-200">▶ Replay demo</a>}>
      {items.length === 0 ? (
        <Empty>Playbooks appear here as sites are learned.</Empty>
      ) : (
        <div ref={boxRef} className="relative">
          <ul className="flex flex-col gap-2">
            <AnimatePresence initial={false}>
              {items.map((p) => (
                <motion.li key={p.domain} layout initial={{ opacity: 0, x: 40 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0 }}
                  transition={{ type: 'spring', stiffness: 260, damping: 24 }}>
                  <button type="button" onClick={() => show(p.domain, p.ts)}
                    className={`flex w-full items-center gap-2 rounded-lg border px-3 py-2 text-left transition hover:border-zinc-600 ${
                      open?.domain === p.domain ? 'border-zinc-500 bg-zinc-800' : 'border-zinc-800 bg-zinc-950/40'}`}>
                    <span className="text-base">📄</span>
                    <span className="min-w-0 flex-1 truncate font-mono text-sm text-zinc-200">playbooks/{p.domain}.md</span>
                    {p.isNew && <Badge tone="green">NEW</Badge>}
                  </button>
                  <AnimatePresence>
                    {open?.domain === p.domain && (
                      <motion.div initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }}
                        className="mt-1 rounded-lg border border-zinc-700 bg-zinc-900 p-3 text-xs text-zinc-300 shadow-xl">
                        <div className="font-semibold text-zinc-100">{open.domain}</div>
                        <div className="text-zinc-500">{p.isNew ? 'Created' : 'Updated'} at {fmtTime(open.ts)}</div>
                        {open.loading && <div className="mt-1 text-zinc-500">Looking up file…</div>}
                        {open.path && <div className="mt-1 break-all font-mono text-zinc-300">{open.path}</div>}
                        {open.updatedAt && <div className="text-zinc-500">updated {open.updatedAt}</div>}
                        {open.error && <div className="mt-1 text-rose-300">{open.error}</div>}
                        {mode === 'replay' && <div className="mt-1 text-zinc-500">Replay: file details need the live server.</div>}
                      </motion.div>
                    )}
                  </AnimatePresence>
                </motion.li>
              ))}
            </AnimatePresence>
          </ul>
        </div>
      )}
    </Panel>
  );
}
