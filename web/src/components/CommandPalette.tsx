import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { useCockpit } from '../cockpit';
import { prefill } from './action/ui';

type Command = { id: string; label: string; hint?: string; run: () => void };

const DEMO_SCENARIO = 'Create a test account on cardshop.test, put 3 cards under 20 kr in the cart and stop before paying';

/** Subsequence fuzzy match. Returns a score (higher is better) or -1. */
function fuzzy(query: string, text: string): number {
  const q = query.toLowerCase().replace(/\s+/g, '');
  if (!q) return 0;
  const t = text.toLowerCase();
  if (t.includes(query.toLowerCase().trim())) return 1000 - t.indexOf(query.toLowerCase().trim());
  let ti = 0, score = 0, streak = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, ti);
    if (found < 0) return -1;
    streak = found === ti ? streak + 1 : 0;
    score += 1 + streak * 2 + (found === 0 || t[found - 1] === ' ' ? 3 : 0);
    ti = found + 1;
  }
  return score;
}

function toggleFullscreen() {
  if (document.fullscreenElement) void document.exitFullscreen();
  else void document.documentElement.requestFullscreen?.();
}

export default function CommandPalette() {
  const { send, careful, setCareful, bigFont, setBigFont, mode, replay } = useCockpit();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);

  useEffect(() => { if (open) { setQ(''); setSel(0); setTimeout(() => inputRef.current?.focus(), 0); } }, [open]);

  const commands = useMemo<Command[]>(() => {
    const cmds: Command[] = [
      { id: 'careful', label: 'Toggle careful mode', hint: careful ? 'on' : 'off', run: () => setCareful(!careful) },
      { id: 'bigfont', label: 'Toggle big font', hint: bigFont ? 'on' : 'off', run: () => setBigFont(!bigFont) },
      { id: 'fullscreen', label: 'Toggle fullscreen', run: toggleFullscreen },
      { id: 'stop', label: 'Stop current task', run: () => send({ t: 'stop' }) },
      { id: 'demo', label: 'Run demo scenario: cardshop', hint: 'scenario', run: () => prefill({ text: DEMO_SCENARIO, mode: 'scenario' }) },
      { id: 'title', label: 'Ask: title of example.com', hint: 'chat', run: () => prefill({ text: 'Open example.com and tell me the title', mode: 'chat' }) },
      { id: 'replaydemo', label: 'Open replay demo', run: () => { location.search = '?replay=/demo.jsonl'; } },
    ];
    if (mode === 'replay' && replay) {
      cmds.push({ id: 'restart', label: 'Restart replay', run: replay.restart });
      for (const s of [1, 2, 4] as const) {
        cmds.push({ id: `speed${s}`, label: `Replay speed ${s}×`, hint: replay.speed === s ? 'current' : undefined, run: () => replay.setSpeed(s) });
      }
    }
    return cmds;
  }, [careful, setCareful, bigFont, setBigFont, send, mode, replay]);

  const filtered = useMemo(() => {
    if (!q.trim()) return commands;
    return commands
      .map((c) => ({ c, s: fuzzy(q, c.label) }))
      .filter((x) => x.s >= 0)
      .sort((a, b) => b.s - a.s)
      .map((x) => x.c);
  }, [commands, q]);

  const cur = Math.min(sel, Math.max(0, filtered.length - 1));

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-idx="${cur}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [cur]);

  const run = (c?: Command) => { if (!c) return; setOpen(false); c.run(); };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); setOpen(false); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); setSel((cur + 1) % Math.max(1, filtered.length)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((cur - 1 + filtered.length) % Math.max(1, filtered.length)); }
    else if (e.key === 'Enter') { e.preventDefault(); run(filtered[cur]); }
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 px-4 pt-[15vh]"
          initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
          onMouseDown={(e) => { if (e.target === e.currentTarget) setOpen(false); }}
        >
          <motion.div
            initial={{ scale: 0.96, y: -8 }} animate={{ scale: 1, y: 0 }} exit={{ scale: 0.96, y: -8 }}
            className="w-full max-w-xl overflow-hidden rounded-2xl border border-zinc-700 bg-zinc-900 shadow-2xl"
            onKeyDown={onKey}
          >
            <input
              ref={inputRef} value={q} onChange={(e) => { setQ(e.target.value); setSel(0); }}
              placeholder="Type a command…"
              className="w-full border-b border-zinc-800 bg-transparent px-5 py-4 text-lg text-zinc-50 outline-none placeholder:text-zinc-500"
            />
            <div ref={listRef} className="max-h-80 overflow-y-auto p-2">
              {filtered.length === 0 && <div className="px-3 py-4 text-sm text-zinc-500">No matching commands</div>}
              {filtered.map((c, i) => (
                <button
                  key={c.id} data-idx={i}
                  onMouseMove={() => setSel(i)} onClick={() => run(c)}
                  className={`flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-left text-base ${i === cur ? 'bg-sky-600 text-white' : 'text-zinc-200'}`}
                >
                  <span>{c.label}</span>
                  {c.hint && <span className={`text-xs ${i === cur ? 'text-sky-100' : 'text-zinc-500'}`}>{c.hint}</span>}
                </button>
              ))}
            </div>
            <div className="flex gap-4 border-t border-zinc-800 px-4 py-2 text-xs text-zinc-500">
              <span>↑↓ select</span><span>↵ run</span><span>Esc close</span><span className="ml-auto">Ctrl/⌘ K</span>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
