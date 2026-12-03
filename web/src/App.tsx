import { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { CockpitProvider, useCockpit } from './cockpit';
import Chat from './components/Chat';
import Composer from './components/Composer';
import Ladder from './components/Ladder';
import PlanStepper from './components/PlanStepper';
import TaskQueue from './components/TaskQueue';
import RunStats from './components/RunStats';
import PlaybookShelf from './components/PlaybookShelf';
import ResultCards from './components/ResultCards';
import TestReport from './components/TestReport';
import SuitesPanel from './components/SuitesPanel'; // C3
import TaskSwitcher from './components/TaskSwitcher'; // P2 F2
import Toasts from './components/Toasts';
import CommandPalette from './components/CommandPalette';
import Viewport from './stage/Viewport';
import Timeline from './stage/Timeline';
import Metrics from './stage/Metrics';
import ClaudeCodePane from './stage/ClaudeCodePane';
import { OPEN_RESULTS } from './stage/ResultPop';
import { Drawer, Sheet, Shortcuts, TitleCard, TopBar } from './stage/Chrome';
import { MOOD, moodOf, useHotkeys } from './stage/ui';

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else document.documentElement.requestFullscreen?.().catch(() => {});
}

function Stage() {
  const { state, replay, careful, setCareful } = useCockpit();
  const [chat, setChat] = useState(false);
  const [inspector, setInspector] = useState(false);
  const [results, setResults] = useState(false);
  const [keys, setKeys] = useState(false);
  const mood = moodOf(state);
  const hasResults = state.cards.length > 0 || Object.keys(state.reports).length > 0;

  useEffect(() => {
    const on = () => setResults(true);
    window.addEventListener(OPEN_RESULTS, on);
    return () => window.removeEventListener(OPEN_RESULTS, on);
  }, []);
  // Anything that prefills the composer (result card actions, palette) opens the transcript.
  useEffect(() => {
    const on = () => setChat(true);
    window.addEventListener('autopilot:prefill', on);
    return () => window.removeEventListener('autopilot:prefill', on);
  }, []);

  const focusComposer = () => { setChat(true); setTimeout(() => document.querySelector<HTMLTextAreaElement>('aside textarea')?.focus(), 60); };
  useHotkeys({
    Space: () => replay?.toggle(),
    ArrowRight: () => replay && replay.seek(replay.pos + 1),
    ArrowLeft: () => replay && replay.seek(replay.pos - 1),
    'Shift+ArrowRight': () => replay && replay.seek(replay.pos + 10),
    'Shift+ArrowLeft': () => replay && replay.seek(replay.pos - 10),
    '1': () => replay?.setSpeed(1), '2': () => replay?.setSpeed(2), '3': () => replay?.setSpeed(4),
    r: () => replay?.restart(),
    c: () => setChat((v) => !v),
    i: () => setInspector((v) => !v),
    o: () => hasResults && setResults((v) => !v),
    g: () => setCareful(!careful),
    f: toggleFullscreen,
    '/': focusComposer,
    '?': () => setKeys((v) => !v),
    Escape: () => { setChat(false); setInspector(false); setResults(false); setKeys(false); },
  }, [replay, careful, hasResults]);

  return (
    <div className="relative flex h-screen flex-col overflow-hidden text-zinc-100">
      {/* ambient light keyed to agent state */}
      <motion.div className="pointer-events-none absolute inset-0"
        animate={{ background: `radial-gradient(ellipse 55% 45% at 50% 42%, rgb(${MOOD[mood].rgb} / 0.09), transparent 70%)` }}
        transition={{ duration: 1.2 }} />
      <div className="grid-bg pointer-events-none absolute inset-0 opacity-30" />

      <TopBar chat={chat} inspector={inspector} onChat={() => setChat((v) => !v)} onInspector={() => setInspector((v) => !v)} onKeys={() => setKeys(true)} />

      <main className="relative z-10 flex min-h-0 flex-1 items-center justify-center px-8 pb-2">
        <motion.div layout className="flex w-full max-w-[1100px] flex-col gap-4" style={{ maxHeight: '100%' }}>
          <TaskSwitcher />
          <div className="mx-auto w-full" style={{ maxWidth: 'min(1100px, calc((100vh - 15rem) * 1.6))' }}>
            <Viewport />
          </div>
          <div className="mx-auto w-full" style={{ maxWidth: 'min(1100px, calc((100vh - 15rem) * 1.6))' }}>
            <Metrics />
          </div>
        </motion.div>
      </main>

      <footer className="relative z-20 h-16 shrink-0 px-6 pt-3">
        {replay ? <div className="mx-auto max-w-[1100px]"><Timeline /></div> : (
          <button onClick={focusComposer}
            className="mx-auto flex h-10 w-full max-w-xl items-center gap-3 rounded-xl border border-white/[0.08] bg-white/[0.03] px-4 text-sm text-zinc-500 transition hover:border-white/15 hover:text-zinc-300">
            Tell Autopilot what to do…<span className="ml-auto font-mono text-[11px]">/</span>
          </button>
        )}
      </footer>

      <Drawer open={chat} side="left" title="Transcript" onClose={() => setChat(false)}>
        <div className="min-h-0 flex-1 overflow-y-auto"><Chat /></div>
        <Composer />
      </Drawer>
      <Drawer open={inspector} side="right" title="Run details" width={380} onClose={() => setInspector(false)}>
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
          <PlanStepper /><Ladder /><TaskQueue /><PlaybookShelf /><RunStats /><SuitesPanel />
        </div>
      </Drawer>
      <Sheet open={results} onClose={() => setResults(false)}>
        <TestReport />
        <ResultCards />
      </Sheet>
      <ClaudeCodePane />
      <Shortcuts open={keys} onClose={() => setKeys(false)} />
      <TitleCard />
      <Toasts />
      <CommandPalette />
    </div>
  );
}

export default function App() {
  return <CockpitProvider><Stage /></CockpitProvider>;
}
