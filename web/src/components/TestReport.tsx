import { useState } from 'react';
import { motion } from 'framer-motion';
import { useCockpit } from '../cockpit';
import type { Report } from '../state';
import { Lightbox, SectionTitle, jpegSrc } from './action/ui';

const VERDICT = {
  pass: { label: 'PASS', cls: 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300' },
  partial: { label: 'PARTIAL', cls: 'border-amber-500/50 bg-amber-500/15 text-amber-300' },
  blocked: { label: 'BLOCKED', cls: 'border-rose-500/50 bg-rose-500/15 text-rose-300' },
} as const;

type Result = Report['steps'][number]['result'];
const RESULT: Record<Result, { icon: string; label: string; dot: string; text: string }> = {
  pass: { icon: '✓', label: 'pass', dot: 'bg-emerald-500 text-zinc-950', text: 'text-emerald-300' },
  fail: { icon: '✗', label: 'fail', dot: 'bg-rose-500 text-white', text: 'text-rose-300' },
  handoff: { icon: '✋', label: 'handoff', dot: 'bg-amber-400 text-zinc-950', text: 'text-amber-300' },
  skipped: { icon: '⏭', label: 'skipped', dot: 'bg-zinc-700 text-zinc-200', text: 'text-zinc-400' },
};
const ORDER: Result[] = ['pass', 'fail', 'handoff', 'skipped'];

function ReportView({ r, onZoom }: { r: Report; onZoom: (src: string) => void }) {
  const { state } = useCockpit();
  const goal = state.tasks[r.taskId]?.goal;
  const v = VERDICT[r.verdict];
  const counts = ORDER.map((k) => [k, r.steps.filter((s) => s.result === k).length] as const).filter(([, n]) => n > 0);

  return (
    <motion.div layout initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}
      className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/60">
      <div className={`flex flex-wrap items-center gap-3 border-b px-4 py-3 ${v.cls}`}>
        <span className="text-xl font-black tracking-wider">{v.label}</span>
        <span className="text-sm">
          {counts.map(([k, n], i) => (
            <span key={k}>{i > 0 && ' · '}{n} {RESULT[k].label}</span>
          ))}
        </span>
      </div>
      <div className="p-4">
        {goal && <p className="mb-4 text-base font-medium text-zinc-200">{goal}</p>}
        <ol className="relative flex flex-col gap-3">
          {r.steps.map((s, i) => {
            const res = RESULT[s.result];
            return (
              <li key={i} className="relative flex gap-3">
                {i < r.steps.length - 1 && <span className="absolute top-8 bottom-[-12px] left-[13px] w-px bg-zinc-800" />}
                <span className={`z-10 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-sm font-bold ${res.dot}`}>{res.icon}</span>
                <div className="min-w-0 flex-1 pt-0.5">
                  <div className="text-zinc-100">{s.text}</div>
                  {s.note && <div className={`text-sm ${res.text}`}>{s.note}</div>}
                </div>
                {s.frame && (
                  <button onClick={() => onZoom(jpegSrc(s.frame!))} className="shrink-0 cursor-zoom-in" title="View screenshot">
                    <img src={jpegSrc(s.frame)} alt="" className="h-14 w-24 rounded object-cover ring-1 ring-zinc-700 hover:ring-sky-500" />
                  </button>
                )}
              </li>
            );
          })}
        </ol>
      </div>
    </motion.div>
  );
}

export default function TestReport() {
  const { state } = useCockpit();
  const [zoom, setZoom] = useState<string | null>(null);
  const reports = Object.values(state.reports).sort((a, b) => b.ts - a.ts);
  if (!reports.length) return null;
  return (
    <section>
      <SectionTitle>Test report</SectionTitle>
      <div className="flex flex-col gap-3">
        {reports.map((r) => <ReportView key={r.taskId} r={r} onZoom={setZoom} />)}
      </div>
      <Lightbox src={zoom} onClose={() => setZoom(null)} />
    </section>
  );
}
