// Outcome card that lands on the viewport when a task finishes.
import { useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { useCockpit } from '../cockpit';
import { fmtMs } from '../components/board/ui';

export const OPEN_RESULTS = 'autopilot:open-results';

// B4: thumbs up/down go to POST /api/tasks/:id/verdict (runs/outcomes.jsonl). Live cockpit only (not replays).
const params = new URLSearchParams(location.search);
const TOKEN = params.get('token') ?? '';
const LIVE = !!TOKEN && !params.get('replay');

export default function ResultPop() {
  const { state } = useCockpit();
  const [verdicts, setVerdicts] = useState<Record<string, 'up' | 'down'>>({});
  const t = state.currentTaskId ? state.tasks[state.currentTaskId] : undefined;
  const r = t?.result;
  const show = !!r && (t.state === 'done' || t.state === 'failed');
  const report = t ? state.reports[t.id] : undefined;
  const cards = state.cards.filter((c) => c.taskId === t?.id).reduce((n, c) => n + c.items.length, 0);
  const runs = r?.domains[0] ? state.domainRuns[r.domains[0]] ?? [] : [];
  const prev = runs.length > 1 ? runs[runs.length - 2] : undefined;
  const faster = prev && r && r.ms < prev ? Math.round((1 - r.ms / prev) * 100) : 0;
  const ok = t?.state === 'done';
  const verdict = t ? verdicts[t.id] : undefined;

  const vote = (v: 'up' | 'down') => {
    if (!t) return;
    const id = t.id;
    setVerdicts((s) => ({ ...s, [id]: v }));
    fetch(`/api/tasks/${encodeURIComponent(id)}/verdict`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ verdict: v }),
    }).then((res) => { if (!res.ok) throw new Error(String(res.status)); })
      .catch(() => setVerdicts((s) => { const n = { ...s }; delete n[id]; return n; }));
  };

  return (
    <AnimatePresence>
      {show && (
        <motion.div
          key={t.id}
          initial={{ opacity: 0, y: 24, scale: 0.96 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 12 }}
          transition={{ type: 'spring', stiffness: 260, damping: 24, delay: 0.15 }}
          className="absolute bottom-4 right-4 z-20 w-[22rem] rounded-xl border border-white/10 bg-zinc-900/90 p-4 text-left shadow-2xl backdrop-blur-md transition hover:border-white/20"
        >
          <button type="button" onClick={() => window.dispatchEvent(new Event(OPEN_RESULTS))} className="block w-full text-left">
            <span className="flex items-center gap-2">
              <motion.span initial={{ scale: 0 }} animate={{ scale: 1 }} transition={{ type: 'spring', stiffness: 400, damping: 15, delay: 0.3 }}
                className={`flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-bold ${ok ? 'bg-emerald-400 text-emerald-950' : 'bg-rose-400 text-rose-950'}`}>{ok ? '✓' : '✕'}</motion.span>
              <span className="text-sm font-medium text-white">{ok ? 'Completed' : 'Failed'}</span>
              <span className="ml-auto font-mono text-xs tabular-nums text-zinc-400">{fmtMs(r.ms)}</span>
              {faster > 0 && <span className="rounded bg-emerald-400/10 px-1.5 py-0.5 font-mono text-[11px] text-emerald-300">↓{faster}%</span>}
            </span>
            <span className="mt-2 line-clamp-2 block text-[13px] leading-relaxed text-zinc-300">{r.summary}</span>
          </button>
          <div className="mt-3 flex items-center gap-3 text-[11px] text-zinc-500">
            {report && <span className="uppercase tracking-wider">Test report · {report.verdict}</span>}
            {cards > 0 && <span>{cards} results</span>}
            {LIVE && (
              <span className="flex items-center gap-1">
                {(['up', 'down'] as const).map((v) => (
                  <button key={v} type="button" onClick={() => vote(v)} aria-pressed={verdict === v}
                    aria-label={v === 'up' ? 'Good result' : 'Bad result'} title={v === 'up' ? 'Good result' : 'Bad result'}
                    className={`rounded px-1.5 py-0.5 text-[13px] transition ${verdict === v ? 'bg-white/15' : 'opacity-60 hover:opacity-100'}`}>
                    {v === 'up' ? '👍' : '👎'}
                  </button>
                ))}
              </span>
            )}
            <button type="button" onClick={() => window.dispatchEvent(new Event(OPEN_RESULTS))} className="ml-auto text-zinc-400 hover:text-zinc-200">Open ↗</button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
