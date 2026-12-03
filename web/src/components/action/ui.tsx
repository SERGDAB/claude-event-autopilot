// Shared bits for the action panels (ApprovalTray, NeedsYou, ResultCards, TestReport, Toasts, CommandPalette).
import { useEffect, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'framer-motion';

export type PrefillDetail = { text: string; mode?: 'chat' | 'scenario' };

/** Put text into the composer (the Composer listens for this event). */
export function prefill(detail: PrefillDetail) {
  window.dispatchEvent(new CustomEvent<PrefillDetail>('autopilot:prefill', { detail }));
}

/** base64 JPEG (or an already-usable URL) -> img src. */
export function jpegSrc(b64: string): string {
  if (/^(data:|https?:|blob:)/.test(b64)) return b64;
  return `data:image/jpeg;base64,${b64}`;
}

export function SectionTitle({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className="mb-3 flex items-center justify-between gap-2">
      <h2 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-zinc-400">{children}</h2>
      {right}
    </div>
  );
}

const CHIP_TONES = {
  zinc: 'bg-zinc-800 text-zinc-300 ring-zinc-700',
  amber: 'bg-amber-500/15 text-amber-300 ring-amber-500/30',
  red: 'bg-rose-500/15 text-rose-300 ring-rose-500/30',
  green: 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/30',
  blue: 'bg-sky-500/15 text-sky-300 ring-sky-500/30',
} as const;
export type ChipTone = keyof typeof CHIP_TONES;

export function Chip({ tone = 'zinc', children, className = '' }: { tone?: ChipTone; children: ReactNode; className?: string }) {
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${CHIP_TONES[tone]} ${className}`}>
      {children}
    </span>
  );
}

export const RISK_TONE: Record<'low' | 'med' | 'high', ChipTone> = { low: 'zinc', med: 'amber', high: 'red' };
export const RISK_LABEL: Record<'low' | 'med' | 'high', string> = { low: 'Low risk', med: 'Medium risk', high: 'High risk' };

/** Full-screen image viewer. Click anywhere or Esc to close. */
export function Lightbox({ src, onClose }: { src: string | null; onClose: () => void }) {
  useEffect(() => {
    if (!src) return;
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [src, onClose]);
  return (
    <AnimatePresence>
      {src && (
        <motion.div
          className="fixed inset-0 z-50 flex cursor-zoom-out items-center justify-center bg-black/85 p-6"
          initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={onClose}
        >
          <motion.img
            src={src} alt="Screenshot"
            className="max-h-full max-w-full rounded-lg shadow-2xl ring-1 ring-zinc-700"
            initial={{ scale: 0.95 }} animate={{ scale: 1 }} exit={{ scale: 0.95 }}
          />
        </motion.div>
      )}
    </AnimatePresence>
  );
}
