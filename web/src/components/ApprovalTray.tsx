import { useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { useCockpit } from '../cockpit';
import { pendingApprovals, type Approval } from '../state';
import { Chip, Lightbox, RISK_LABEL, RISK_TONE, SectionTitle, jpegSrc } from './action/ui';

const RING: Record<Approval['risk'], string> = {
  low: 'rgba(161,161,170,0.45)',
  med: 'rgba(245,158,11,0.55)',
  high: 'rgba(244,63,94,0.6)',
};
const BORDER: Record<Approval['risk'], string> = {
  low: 'border-zinc-700',
  med: 'border-amber-500/50',
  high: 'border-rose-500/60',
};

function PendingCard({ a }: { a: Approval }) {
  const { send } = useCockpit();
  const [text, setText] = useState(a.draft ?? '');
  const [zoom, setZoom] = useState<string | null>(null);
  const changed = text !== (a.draft ?? '');
  const hasDraft = a.draft != null;

  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: -8 }}
      animate={{ opacity: 1, y: 0, boxShadow: [`0 0 0 0 ${RING[a.risk]}`, `0 0 0 10px rgba(0,0,0,0)`] }}
      exit={{ opacity: 0, height: 0, marginTop: 0 }}
      transition={{ boxShadow: { duration: 1.6, repeat: Infinity, ease: 'easeOut' }, default: { duration: 0.25 } }}
      className={`overflow-hidden rounded-xl border-2 bg-zinc-900 p-4 ${BORDER[a.risk]}`}
    >
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <div className="mb-1 flex flex-wrap items-center gap-2">
            <Chip tone={RISK_TONE[a.risk]}>{RISK_LABEL[a.risk]}</Chip>
            <span className="text-xs uppercase tracking-wider text-zinc-500">Approval needed</span>
          </div>
          <h3 className="text-lg font-semibold leading-snug text-zinc-50">{a.action}</h3>
          {a.details && <p className="mt-1 whitespace-pre-wrap text-sm text-zinc-300">{a.details}</p>}
          {a.scope && a.scope.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {a.scope.map((s) => <Chip key={s} tone="blue">{s}</Chip>)}
            </div>
          )}
        </div>
        {a.frame && (
          <button onClick={() => setZoom(jpegSrc(a.frame!))} className="shrink-0 cursor-zoom-in" title="Current screen">
            <img src={jpegSrc(a.frame)} alt="Current screen" className="h-24 w-40 rounded-md object-cover ring-1 ring-zinc-700" />
          </button>
        )}
      </div>

      {hasDraft && (
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={Math.min(8, Math.max(2, text.split('\n').length))}
          className="mt-3 w-full resize-y rounded-lg border border-zinc-700 bg-zinc-950 p-2 font-mono text-sm text-zinc-100 outline-none focus:border-sky-500"
        />
      )}

      <div className="mt-3 flex flex-wrap gap-2">
        <button
          onClick={() => send({ t: 'approve', id: a.id, decision: 'approved' })}
          className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-500"
        >Approve</button>
        {hasDraft && (
          <button
            disabled={!changed}
            onClick={() => send({ t: 'approve', id: a.id, decision: 'edited', finalText: text })}
            className="rounded-lg bg-sky-600 px-4 py-2 text-sm font-semibold text-white hover:bg-sky-500 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
          >Edit &amp; approve</button>
        )}
        <button
          onClick={() => send({ t: 'approve', id: a.id, decision: 'denied' })}
          className="rounded-lg border border-rose-500/50 px-4 py-2 text-sm font-semibold text-rose-300 hover:bg-rose-500/10"
        >Deny</button>
      </div>
      <Lightbox src={zoom} onClose={() => setZoom(null)} />
    </motion.div>
  );
}

const RECEIPT = {
  approved: { icon: '✓', label: 'Approved', cls: 'text-emerald-300' },
  edited: { icon: '✎', label: 'Edited & approved', cls: 'text-sky-300' },
  denied: { icon: '✗', label: 'Denied', cls: 'text-rose-400' },
} as const;

export default function ApprovalTray() {
  const { state } = useCockpit();
  const pending = pendingApprovals(state);
  const receipts = state.approvals.filter((a) => a.decision).slice(-3).reverse();
  if (!pending.length && !receipts.length) return null;

  return (
    <section>
      {pending.length > 0 && <SectionTitle>Approvals</SectionTitle>}
      <div className="flex flex-col gap-3">
        <AnimatePresence initial={false}>
          {pending.map((a) => <PendingCard key={a.id} a={a} />)}
        </AnimatePresence>
        {receipts.length > 0 && (
          <div className="flex flex-col gap-1">
            <AnimatePresence initial={false}>
              {receipts.map((a) => {
                const r = RECEIPT[a.decision!];
                return (
                  <motion.div
                    key={a.id} layout
                    initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }}
                    className={`truncate rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-1.5 text-sm ${r.cls}`}
                  >
                    <span className="font-semibold">{r.icon} {r.label}:</span> <span className="text-zinc-300">{a.action}</span>
                  </motion.div>
                );
              })}
            </AnimatePresence>
          </div>
        )}
      </div>
    </section>
  );
}
