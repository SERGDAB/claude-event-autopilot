/** Renders a tool label, turning `{{vault:<site>/<key>}}` placeholders into a small lock badge. The placeholder is
 *  what the AI typed; the real value only exists server-side, so there is never a secret to show here. */
import type { ReactNode } from 'react';

const VAULT = /(?:🔒\s*)?\{\{vault:([^}]+)\}\}/g;

export default function VaultText({ text }: { text: string }) {
  if (!text.includes('{{vault:')) return <>{text}</>;
  const parts: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(VAULT)) {
    if (m.index! > last) parts.push(text.slice(last, m.index));
    parts.push(
      <span key={m.index} title="Filled from the local vault; the AI never sees the value"
        className="mx-0.5 inline-flex items-center gap-1 rounded-md border border-emerald-400/25 bg-emerald-400/10 px-1.5 py-px align-middle font-mono text-[0.8em] text-emerald-300">
        🔒 vault · {m[1]}
      </span>,
    );
    last = m.index! + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}
