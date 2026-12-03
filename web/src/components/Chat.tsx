import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import Markdown from 'react-markdown';
import { useCockpit } from '../cockpit';
import { autoPaidText, money, type ChatItem, type Purchase, type State } from '../state';
import { SUGGESTIONS, prefill } from './chat/prefill';
import VaultText from './VaultText';

type ToolItem = Extract<ChatItem, { kind: 'tool' }>;
type Row = { kind: 'tools'; id: string; items: ToolItem[] } | Exclude<ChatItem, ToolItem>;

const TOOL_ICON: Record<ToolItem['toolKind'], string> = { browser: '🌐', file: '📄', shell: '⌨', ui: '🧩', other: '⚙' };

const fmtMs = (ms: number) => (ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} m ${Math.round((ms % 60_000) / 1000)} s`);

/** Group consecutive tool chips into one row. */
function toRows(chat: ChatItem[]): Row[] {
  const rows: Row[] = [];
  for (const c of chat) {
    if (c.kind === 'tool') {
      const last = rows[rows.length - 1];
      if (last && last.kind === 'tools') last.items.push(c);
      else rows.push({ kind: 'tools', id: `tools:${c.id}`, items: [c] });
    } else rows.push(c);
  }
  return rows;
}

const enter = { initial: { opacity: 0, y: 6 }, animate: { opacity: 1, y: 0 }, transition: { duration: 0.18 } };

function Spinner() {
  return <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-zinc-500 border-t-transparent" />;
}

function ToolChip({ t }: { t: ToolItem }) {
  const [open, setOpen] = useState(false);
  const failed = t.ok === false;
  const running = t.ok === undefined;
  return (
    <div className="max-w-full">
      <button
        onClick={() => setOpen((o) => !o)}
        className={`flex max-w-full items-center gap-1.5 rounded-lg border px-2.5 py-1 text-left text-sm transition-colors ${
          failed
            ? 'border-red-500/50 bg-red-500/10 text-red-300'
            : 'border-zinc-800 bg-zinc-900 text-zinc-300 hover:border-zinc-700 hover:bg-zinc-800/70'
        }`}
      >
        <span aria-hidden>{TOOL_ICON[t.toolKind]}</span>
        <span className="truncate"><VaultText text={t.label} /></span>
        {t.domain && <span className="shrink-0 text-zinc-500">· {t.domain}</span>}
        {t.ms !== undefined && <span className="shrink-0 tabular-nums text-zinc-500">· {fmtMs(t.ms)}</span>}
        {running && <Spinner />}
        {failed && <span className="shrink-0 font-semibold">✕</span>}
        <span className="shrink-0 text-xs text-zinc-600">{open ? '▾' : '▸'}</span>
      </button>
      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }}
            className="overflow-hidden"
          >
            <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-xs text-zinc-400">
              <dt className="text-zinc-500">kind</dt><dd>{t.toolKind}</dd>
              <dt className="text-zinc-500">action</dt><dd className="break-words"><VaultText text={t.label} /></dd>
              {t.domain && (<><dt className="text-zinc-500">domain</dt><dd>{t.domain}</dd></>)}
              <dt className="text-zinc-500">duration</dt><dd>{t.ms !== undefined ? fmtMs(t.ms) : 'running…'}</dd>
              <dt className="text-zinc-500">status</dt><dd>{running ? 'running' : failed ? 'failed' : 'ok'}</dd>
            </dl>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function UserBubble({ text, files }: { text: string; files?: string[] }) {
  return (
    <div className="flex justify-end">
      <div className="max-w-[85%] rounded-2xl rounded-br-md bg-zinc-800 px-4 py-2.5 text-[15px] text-zinc-100">
        <div className="whitespace-pre-wrap break-words">{text}</div>
        {files && files.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {files.map((f) => (
              <span key={f} className="rounded-md border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-xs text-zinc-300">
                📎 {f.split(/[\\/]/).pop()}
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function AssistantMsg({ text, done }: { text: string; done: boolean }) {
  return (
    <div className="prose-chat max-w-full break-words text-[15px] leading-relaxed text-zinc-200">
      <Markdown>{text}</Markdown>
      {!done && <span className="ml-0.5 inline-block h-4 w-2 translate-y-0.5 animate-pulse bg-zinc-300" />}
    </div>
  );
}

function TaskDivider({ state, taskId }: { state: State; taskId: string }) {
  const t = state.tasks[taskId];
  if (!t) return null;
  const fromCC = t.source === 'claude_code';
  return (
    <div className={`rounded-xl border px-4 py-3 ${fromCC ? 'border-violet-500/50 bg-violet-500/10' : 'border-zinc-800 bg-zinc-900/60'}`}>
      <div className="flex flex-wrap items-center gap-2 text-xs uppercase tracking-wide text-zinc-400">
        <span>Task started</span>
        {fromCC ? (
          <span className="rounded-full bg-violet-500 px-2.5 py-0.5 text-xs font-bold normal-case tracking-normal text-white shadow-[0_0_12px_rgba(139,92,246,0.6)]">
            from Claude Code
          </span>
        ) : (
          <span className="rounded-full bg-zinc-700 px-2 py-0.5 normal-case tracking-normal text-zinc-200">you</span>
        )}
        {t.kind === 'scenario' && (
          <span className="rounded-full bg-amber-500/20 px-2 py-0.5 normal-case tracking-normal text-amber-300">scenario test</span>
        )}
      </div>
      <div className="mt-1 text-[15px] font-medium text-zinc-100">{t.goal}</div>
      {t.projectDir && <div className="mt-0.5 truncate font-mono text-xs text-zinc-500">{t.projectDir}</div>}
    </div>
  );
}

function ResultCard({ state, taskId }: { state: State; taskId: string }) {
  const t = state.tasks[taskId];
  if (!t) return null;
  const bad = t.state === 'failed' || t.state === 'cancelled';
  const ms = t.result?.ms ?? (t.endedTs !== undefined ? t.endedTs - t.startedTs : undefined);
  return (
    <div className={`rounded-xl border px-4 py-3 ${bad ? 'border-red-500/40 bg-red-500/10' : 'border-emerald-500/40 bg-emerald-500/10'}`}>
      <div className="flex items-center gap-2 text-sm">
        <span className={`font-semibold ${bad ? 'text-red-300' : 'text-emerald-300'}`}>
          {bad ? (t.state === 'cancelled' ? '■ Cancelled' : '✕ Failed') : '✓ Done'}
        </span>
        {ms !== undefined && <span className="tabular-nums text-zinc-400">· {fmtMs(ms)}</span>}
        {t.result && t.result.domains.length > 0 && <span className="truncate text-zinc-500">· {t.result.domains.join(', ')}</span>}
      </div>
      {t.result?.summary && <div className="prose-chat mt-1 text-[15px] text-zinc-200"><Markdown>{t.result.summary}</Markdown></div>}
      {!t.result && t.note && <div className="mt-1 text-sm text-zinc-300">{t.note}</div>}
    </div>
  );
}

function Receipt({ p }: { p: Purchase }) {
  return (
    <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/[0.06] px-4 py-3">
      <div className="flex items-center gap-2 text-xs uppercase tracking-wide text-emerald-300">
        <span>Receipt</span>
        <span className="rounded-full bg-emerald-400/10 px-2 py-0.5 normal-case tracking-normal text-emerald-200">Autopay</span>
        <span className="ml-auto font-mono text-base normal-case tracking-normal text-zinc-100">{money(p.total, p.currency)}</span>
      </div>
      <div className="mt-1 text-sm text-zinc-300">{autoPaidText(p)}</div>
      <div className="mt-1.5 flex flex-col gap-0.5 text-xs text-zinc-400">
        {p.items.map((it, i) => <div key={i} className="flex gap-2"><span className="flex-1 truncate">{it.qty} × {it.name}</span><span className="font-mono">{money(it.price, p.currency)}</span></div>)}
        {p.shipping != null && <div className="flex gap-2"><span className="flex-1">Shipping</span><span className="font-mono">{money(p.shipping, p.currency)}</span></div>}
        {p.card && <div className="text-zinc-500">{p.card}</div>}
      </div>
    </div>
  );
}

function Thinking({ status }: { status: State['status'] }) {
  if (status !== 'thinking' && status !== 'working') return null;
  return (
    <motion.div {...enter} className="flex items-center gap-2 text-sm text-zinc-400">
      {status === 'thinking' ? (
        <>
          <span className="flex gap-1">
            {[0, 1, 2].map((i) => (
              <motion.span
                key={i} className="h-2 w-2 rounded-full bg-zinc-400"
                animate={{ opacity: [0.25, 1, 0.25], y: [0, -3, 0] }}
                transition={{ duration: 1, repeat: Infinity, delay: i * 0.15 }}
              />
            ))}
          </span>
          <span>thinking</span>
        </>
      ) : (
        <><Spinner /><span>working…</span></>
      )}
    </motion.div>
  );
}

function Empty() {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 px-6 py-16 text-center">
      <div className="text-2xl font-semibold text-zinc-100">Autopilot</div>
      <p className="max-w-sm text-sm text-zinc-400">
        Ask me to do something on the web, or run a scenario test. Tasks Claude Code delegates show up here too.
      </p>
      <div className="flex max-w-md flex-col gap-2">
        {SUGGESTIONS.map((s) => (
          <button
            key={s.text} onClick={() => prefill(s)}
            className="rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2 text-left text-sm text-zinc-300 hover:border-zinc-700 hover:bg-zinc-800"
          >
            {s.mode === 'scenario' && <span className="mr-1.5 rounded bg-amber-500/20 px-1.5 py-0.5 text-xs text-amber-300">scenario</span>}
            {s.text}
          </button>
        ))}
      </div>
    </div>
  );
}

export default function Chat() {
  const { state } = useCockpit();
  const rootRef = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const [showJump, setShowJump] = useState(false);

  // The scroll container is our parent (App.tsx wraps Chat in an overflow-y-auto div).
  const scroller = () => rootRef.current?.parentElement ?? null;

  useEffect(() => {
    const el = scroller();
    if (!el) return;
    const onScroll = () => {
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      stuck.current = atBottom;
      setShowJump(!atBottom);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, []);

  useLayoutEffect(() => {
    const el = scroller();
    if (el && stuck.current) el.scrollTop = el.scrollHeight;
  }, [state.chat, state.status]);

  const jump = () => {
    const el = scroller();
    if (!el) return;
    stuck.current = true;
    setShowJump(false);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  if (state.chat.length === 0 && state.status === 'idle') return <div ref={rootRef} className="h-full"><Empty /></div>;

  const rows = toRows(state.chat);
  return (
    <div ref={rootRef} className="relative mx-auto flex min-h-full max-w-3xl flex-col gap-4 px-4 py-5">
      {rows.map((r) => (
        <motion.div key={r.id} {...enter}>
          {r.kind === 'user' && <UserBubble text={r.text} files={r.files} />}
          {r.kind === 'assistant' && <AssistantMsg text={r.text} done={r.done} />}
          {r.kind === 'tools' && (
            <div className="flex flex-col items-start gap-1.5">{r.items.map((t) => <ToolChip key={t.id} t={t} />)}</div>
          )}
          {r.kind === 'task' && <TaskDivider state={state} taskId={r.taskId} />}
          {r.kind === 'result' && <ResultCard state={state} taskId={r.taskId} />}
          {r.kind === 'receipt' && <Receipt p={r.purchase} />}
        </motion.div>
      ))}
      <Thinking status={state.status} />
      <AnimatePresence>
        {showJump && (
          <motion.button
            initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 8 }}
            onClick={jump}
            className="sticky bottom-3 self-center rounded-full border border-zinc-700 bg-zinc-900/95 px-3 py-1.5 text-sm text-zinc-200 shadow-lg hover:bg-zinc-800"
          >
            ↓ Jump to latest
          </motion.button>
        )}
      </AnimatePresence>
    </div>
  );
}
