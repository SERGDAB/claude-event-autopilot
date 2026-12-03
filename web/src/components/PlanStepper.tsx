import { AnimatePresence, motion } from 'framer-motion';
import { useCockpit } from '../cockpit';
import type { StepState } from '../state';
import { Empty, Panel } from './board/ui';

function Icon({ state }: { state: StepState }) {
  if (state === 'done')
    return (
      <motion.span initial={{ scale: 0.4 }} animate={{ scale: 1 }} transition={{ type: 'spring', stiffness: 400, damping: 15 }}
        className="flex h-6 w-6 items-center justify-center rounded-full bg-emerald-500 text-sm font-bold text-zinc-950">✓</motion.span>
    );
  if (state === 'active')
    return (
      <span className="relative flex h-6 w-6 items-center justify-center">
        <span className="absolute inset-0 animate-ping rounded-full bg-sky-400/40" />
        <span className="h-6 w-6 animate-spin rounded-full border-2 border-sky-400 border-t-transparent" />
      </span>
    );
  if (state === 'blocked')
    return <span className="flex h-6 w-6 items-center justify-center rounded-full bg-rose-500 text-sm font-bold text-white">!</span>;
  return <span className="h-6 w-6 rounded-full border-2 border-zinc-700" />;
}

export default function PlanStepper() {
  const { state } = useCockpit();
  const plan = state.plan;
  const done = plan?.steps.filter((s) => s.state === 'done').length ?? 0;

  return (
    <Panel title="Plan" right={plan && <span className="text-xs tabular-nums text-zinc-500">{done}/{plan.steps.length}</span>}>
      {!plan ? (
        <Empty>No plan yet.</Empty>
      ) : (
        <>
          <div className="mb-3 text-sm font-semibold text-zinc-100">{plan.title}</div>
          <ol className="relative flex flex-col">
            <AnimatePresence initial={false}>
              {plan.steps.map((s, i) => (
                <motion.li key={`${plan.title}:${s.id}`} layout initial={{ opacity: 0, x: -8 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: i * 0.04 }}
                  className="relative flex gap-3 pb-3 last:pb-0">
                  {i < plan.steps.length - 1 && (
                    <span className={`absolute left-[11px] top-7 bottom-0 w-0.5 ${s.state === 'done' ? 'bg-emerald-500/50' : 'bg-zinc-800'}`} />
                  )}
                  <Icon state={s.state} />
                  <div className="min-w-0 pt-0.5">
                    <div className={`text-sm ${
                      s.state === 'active' ? 'font-semibold text-sky-100' : s.state === 'done' ? 'text-zinc-300'
                        : s.state === 'blocked' ? 'font-semibold text-rose-300' : 'text-zinc-500'}`}>
                      {s.text}
                    </div>
                    {s.note && <div className={`text-xs ${s.state === 'blocked' ? 'text-rose-400' : 'text-zinc-500'}`}>{s.note}</div>}
                  </div>
                </motion.li>
              ))}
            </AnimatePresence>
          </ol>
        </>
      )}
    </Panel>
  );
}
