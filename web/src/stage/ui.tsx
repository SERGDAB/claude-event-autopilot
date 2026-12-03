// Small shared primitives for the stage layout.
import { useEffect, type ReactNode } from 'react';
import type { State } from '../state';

export type Mood = 'idle' | 'thinking' | 'working' | 'needs_you' | 'done' | 'failed';

/** One word for the whole screen: drives the aurora colour and the status orb. */
export function moodOf(s: State): Mood {
  const t = s.currentTaskId ? s.tasks[s.currentTaskId] : undefined;
  if (s.status === 'needs_you' || t?.state === 'needs_user' || s.approvals.some((a) => !a.decision) || s.asks.some((a) => !a.resolved)) return 'needs_you';
  if (s.status === 'working') return 'working';
  if (s.status === 'thinking') return 'thinking';
  if (t?.state === 'failed') return 'failed';
  if (t?.state === 'done') return 'done';
  return 'idle';
}

export const MOOD: Record<Mood, { rgb: string; label: string }> = {
  idle: { rgb: '113 113 122', label: 'Idle' },
  thinking: { rgb: '167 139 250', label: 'Thinking' },
  working: { rgb: '56 189 248', label: 'Working' },
  needs_you: { rgb: '251 191 36', label: 'Needs you' },
  done: { rgb: '52 211 153', label: 'Done' },
  failed: { rgb: '251 113 133', label: 'Failed' },
};

export function Kbd({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <kbd className={`inline-flex h-5 min-w-5 items-center justify-center rounded-[5px] border border-white/10 bg-white/[0.06] px-1 font-mono text-[10px] font-medium text-zinc-400 shadow-[inset_0_-1px_0_rgba(255,255,255,0.06)] ${className}`}>
      {children}
    </kbd>
  );
}

export function IconButton({ onClick, label, hotkey, active, children, tone }: {
  onClick: () => void; label: string; hotkey?: string; active?: boolean; children: ReactNode; tone?: 'danger';
}) {
  return (
    <button
      type="button" onClick={onClick} aria-label={label} aria-pressed={active}
      className={`group relative flex h-8 items-center justify-center rounded-lg px-2 transition
        ${tone === 'danger' ? 'bg-rose-500/15 text-rose-300 hover:bg-rose-500/25' : active ? 'bg-white/10 text-zinc-100' : 'text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100'}`}
    >
      {children}
      <span className="pointer-events-none absolute top-full z-50 mt-2 flex translate-y-1 items-center gap-1.5 whitespace-nowrap rounded-md border border-white/10 bg-zinc-900/95 px-2 py-1 text-[11px] text-zinc-300 opacity-0 shadow-xl backdrop-blur transition group-hover:translate-y-0 group-hover:opacity-100">
        {label}{hotkey && <Kbd>{hotkey}</Kbd>}
      </span>
    </button>
  );
}

const isTyping = (t: EventTarget | null) =>
  t instanceof HTMLElement && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName));

/** Global single-key shortcuts, ignored while typing or with Ctrl/⌘/Alt held. */
export function useHotkeys(map: Record<string, (e: KeyboardEvent) => void>, deps: unknown[]) {
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return;
      const key = e.key === ' ' ? 'Space' : e.key.length === 1 ? e.key.toLowerCase() : e.key;
      const fn = map[(e.shiftKey && e.key.length > 1 ? 'Shift+' : '') + key] ?? map[key];
      if (fn) { e.preventDefault(); fn(e); }
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

// Minimal 16px stroke icons.
const I = ({ d, className = '' }: { d: string; className?: string }) => (
  <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className={className}>
    <path d={d} />
  </svg>
);
export const Icon = {
  chat: () => <I d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z" />,
  panel: () => <I d="M2.5 2.5h11v11h-11zM10 2.5v11" />,
  shield: () => <I d="M8 1.75 13 3.5v4c0 3-2.2 5.3-5 6.75C5.2 12.8 3 10.5 3 7.5v-4z" />,
  stop: () => <svg viewBox="0 0 16 16" width="14" height="14"><rect x="3.5" y="3.5" width="9" height="9" rx="1.5" fill="currentColor" /></svg>,
  play: () => <svg viewBox="0 0 16 16" width="14" height="14"><path d="M4.5 3v10l8-5z" fill="currentColor" /></svg>,
  pause: () => <svg viewBox="0 0 16 16" width="14" height="14"><rect x="4" y="3" width="3" height="10" rx="1" fill="currentColor" /><rect x="9" y="3" width="3" height="10" rx="1" fill="currentColor" /></svg>,
  restart: () => <I d="M3 8a5 5 0 1 0 1.5-3.5M3 2.5v2.5h2.5" />,
  expand: () => <I d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" />,
  keys: () => <I d="M1.5 4.5h13v7h-13zM4 7h.01M6.5 7h.01M9 7h.01M11.5 7h.01M5 9.5h6" />,
  results: () => <I d="M2.5 13.5h11M4 11V7M8 11V3.5M12 11V6" />,
  lock: () => <I d="M4.5 7V5a3.5 3.5 0 0 1 7 0v2M3.5 7h9v6.5h-9z" />,
};
