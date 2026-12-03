import { useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { useCockpit } from '../cockpit';
import type { Card, CardSet } from '../state';
import { Chip, SectionTitle, prefill } from './action/ui';

type SortKey = 'score' | 'price' | 'title';

function priceNum(p?: string): number {
  if (!p) return Number.POSITIVE_INFINITY;
  const m = p.replace(/\s/g, '').replace(',', '.').match(/\d+(\.\d+)?/);
  return m ? parseFloat(m[0]) : Number.POSITIVE_INFINITY;
}

function ScoreRing({ score }: { score: number }) {
  const v = Math.max(0, Math.min(100, score));
  const r = 18;
  const c = 2 * Math.PI * r;
  const color = v >= 80 ? '#34d399' : v >= 50 ? '#fbbf24' : '#f87171';
  return (
    <svg width="48" height="48" viewBox="0 0 48 48" className="shrink-0" aria-label={`Score ${v}`}>
      <circle cx="24" cy="24" r={r} fill="none" stroke="#27272a" strokeWidth="5" />
      <motion.circle
        cx="24" cy="24" r={r} fill="none" stroke={color} strokeWidth="5" strokeLinecap="round"
        strokeDasharray={c} initial={{ strokeDashoffset: c }} animate={{ strokeDashoffset: c * (1 - v / 100) }}
        transition={{ duration: 0.8, ease: 'easeOut' }} transform="rotate(-90 24 24)"
      />
      <text x="24" y="24" textAnchor="middle" dominantBaseline="central" fill="#f4f4f5" fontSize="13" fontWeight="700">{Math.round(v)}</text>
    </svg>
  );
}

function ResultCard({ c }: { c: Card }) {
  const { send } = useCockpit();
  const act = (prompt: string) => {
    prefill({ text: prompt, mode: 'chat' });
    send({ t: 'send', text: prompt });
  };
  return (
    <motion.div layout initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}
      className="flex flex-col overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900">
      {c.imageUrl && <img src={c.imageUrl} alt="" className="h-32 w-full object-cover" loading="lazy" />}
      <div className="flex flex-1 flex-col gap-2 p-3">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <div className="font-semibold leading-snug text-zinc-50">{c.title}</div>
            {c.subtitle && <div className="text-sm text-zinc-400">{c.subtitle}</div>}
          </div>
          {c.score != null && <ScoreRing score={c.score} />}
        </div>
        {c.price && <div className="text-2xl font-bold tabular-nums text-emerald-300">{c.price}</div>}
        {c.badges && c.badges.length > 0 && (
          <div className="flex flex-wrap gap-1">{c.badges.map((b) => <Chip key={b}>{b}</Chip>)}</div>
        )}
        <div className="mt-auto flex flex-wrap items-center gap-2 pt-1">
          {c.actions?.map((a) => (
            <button key={a.label} onClick={() => act(a.prompt)}
              className="rounded-lg bg-sky-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-sky-500">{a.label}</button>
          ))}
          {c.url && (
            <a href={c.url} target="_blank" rel="noreferrer noopener" className="ml-auto text-sm text-sky-400 hover:underline">Open ↗</a>
          )}
        </div>
      </div>
    </motion.div>
  );
}

function SetView({ set, expanded, onToggle }: { set: CardSet; expanded: boolean; onToggle: () => void }) {
  const [sort, setSort] = useState<SortKey>(() => (set.items.some((i) => i.score != null) ? 'score' : 'price'));
  const [q, setQ] = useState('');
  const items = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = needle
      ? set.items.filter((i) => [i.title, i.subtitle, i.price, ...(i.badges ?? [])].some((s) => s?.toLowerCase().includes(needle)))
      : set.items.slice();
    list.sort((a, b) =>
      sort === 'score' ? (b.score ?? -1) - (a.score ?? -1)
        : sort === 'price' ? priceNum(a.price) - priceNum(b.price)
          : a.title.localeCompare(b.title));
    return list;
  }, [set.items, sort, q]);

  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <button onClick={onToggle} className="flex min-w-0 flex-1 items-center gap-2 text-left">
          <span className={`text-zinc-500 transition-transform ${expanded ? 'rotate-90' : ''}`}>▶</span>
          <span className="truncate text-base font-semibold text-zinc-100">{set.title}</span>
          <Chip>{set.items.length}</Chip>
        </button>
        {expanded && (
          <div className="flex items-center gap-2">
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter…"
              className="w-32 rounded-lg border border-zinc-700 bg-zinc-950 px-2 py-1 text-sm text-zinc-100 outline-none focus:border-sky-500" />
            <div className="flex overflow-hidden rounded-lg border border-zinc-700 text-xs">
              {(['score', 'price', 'title'] as const).map((k) => (
                <button key={k} onClick={() => setSort(k)}
                  className={`px-2 py-1 capitalize ${sort === k ? 'bg-zinc-700 text-white' : 'text-zinc-400 hover:bg-zinc-800'}`}>{k}</button>
              ))}
            </div>
          </div>
        )}
      </div>
      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }}
            className="overflow-hidden">
            {items.length ? (
              <div className="mt-3 grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-3">
                <AnimatePresence>{items.map((c) => <ResultCard key={c.id} c={c} />)}</AnimatePresence>
              </div>
            ) : (
              <div className="mt-3 text-sm text-zinc-500">No cards match “{q}”.</div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

export default function ResultCards() {
  const { state } = useCockpit();
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  if (!state.cards.length) return null;
  const sets = state.cards.slice().reverse(); // newest first
  const newestId = sets[0].id;
  return (
    <section>
      <SectionTitle>Results</SectionTitle>
      <div className="flex flex-col gap-3">
        {sets.map((s) => {
          const expanded = toggled[s.id] ?? s.id === newestId;
          return <SetView key={s.id} set={s} expanded={expanded} onToggle={() => setToggled((t) => ({ ...t, [s.id]: !expanded }))} />;
        })}
      </div>
    </section>
  );
}
