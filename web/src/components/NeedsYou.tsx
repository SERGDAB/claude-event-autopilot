import { useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { useCockpit } from '../cockpit';
import { openAsks, type Ask } from '../state';

function HandoffCard({ a }: { a: Ask }) {
  const { send } = useCockpit();
  return (
    <motion.div
      layout initial={{ opacity: 0, scale: 0.97 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, height: 0 }}
      className="overflow-hidden rounded-xl border-2 border-amber-400/70 bg-amber-500/10 p-5"
    >
      <div className="mb-2 flex items-center gap-2">
        <span className="relative flex h-3 w-3">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-400 opacity-75" />
          <span className="relative inline-flex h-3 w-3 rounded-full bg-amber-400" />
        </span>
        <span className="text-sm font-bold uppercase tracking-[0.14em] text-amber-300">✋ Needs you</span>
      </div>
      <p className="text-xl font-semibold leading-snug text-zinc-50">{a.question}</p>
      <button
        onClick={() => send({ t: 'answer', id: a.id, text: 'Done' })}
        className="mt-4 rounded-xl bg-amber-400 px-8 py-3 text-lg font-bold text-zinc-950 shadow-lg shadow-amber-500/20 hover:bg-amber-300"
      >Done</button>
    </motion.div>
  );
}

function QuestionCard({ a }: { a: Ask }) {
  const { send } = useCockpit();
  const [text, setText] = useState('');
  const answer = (t: string) => { if (t.trim()) send({ t: 'answer', id: a.id, text: t.trim() }); };
  return (
    <motion.div
      layout initial={{ opacity: 0, scale: 0.97 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, height: 0 }}
      className="overflow-hidden rounded-xl border-2 border-sky-500/50 bg-sky-500/5 p-5"
    >
      <div className="mb-2 text-sm font-bold uppercase tracking-[0.14em] text-sky-300">Question</div>
      <p className="text-lg font-semibold leading-snug text-zinc-50">{a.question}</p>
      {a.options && a.options.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-2">
          {a.options.map((o) => (
            <button key={o} onClick={() => answer(o)}
              className="rounded-lg bg-sky-600 px-4 py-2 text-sm font-semibold text-white hover:bg-sky-500">{o}</button>
          ))}
        </div>
      )}
      <form className="mt-3 flex gap-2" onSubmit={(e) => { e.preventDefault(); answer(text); }}>
        <input
          value={text} onChange={(e) => setText(e.target.value)} placeholder="Type an answer…"
          className="min-w-0 flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 outline-none focus:border-sky-500"
        />
        <button type="submit" disabled={!text.trim()}
          className="rounded-lg bg-zinc-700 px-4 py-2 text-sm font-semibold text-white hover:bg-zinc-600 disabled:opacity-40">Answer</button>
      </form>
    </motion.div>
  );
}

export default function NeedsYou() {
  const { state } = useCockpit();
  const asks = openAsks(state);
  if (!asks.length) return null;
  return (
    <section className="flex flex-col gap-3">
      <AnimatePresence initial={false}>
        {asks.map((a) => (a.kind === 'handoff' ? <HandoffCard key={a.id} a={a} /> : <QuestionCard key={a.id} a={a} />))}
      </AnimatePresence>
    </section>
  );
}
