// Human-in-the-loop checkpoint: approvals and hand-offs take over the viewport, answerable from the keyboard.
import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { useCockpit } from '../cockpit';
import { money, openAsks, pendingApprovals, type Approval, type Ask, type Purchase } from '../state';
import { Kbd, useHotkeys } from './ui';
import SetupForm from './SetupForm';

const RISK = {
  low: { label: 'Low risk', cls: 'text-zinc-300 bg-white/[0.06]' },
  med: { label: 'Medium risk', cls: 'text-amber-200 bg-amber-400/10' },
  high: { label: 'High risk', cls: 'text-rose-200 bg-rose-500/15' },
} as const;

function Btn({ k, children, onClick, primary, danger, disabled }: { k: string; children: string; onClick: () => void; primary?: boolean; danger?: boolean; disabled?: boolean }) {
  return (
    <motion.button
      whileTap={{ scale: 0.97 }} onClick={onClick} disabled={disabled}
      className={`flex items-center gap-2 rounded-lg px-3.5 py-2 text-sm font-medium transition disabled:opacity-35
        ${primary ? 'bg-white text-zinc-950 hover:bg-zinc-200' : danger ? 'text-rose-300 hover:bg-rose-500/10' : 'text-zinc-200 hover:bg-white/[0.07]'}`}
    >
      {children}<Kbd className={primary ? 'border-black/10 bg-black/[0.06] text-zinc-600' : ''}>{k}</Kbd>
    </motion.button>
  );
}

function Pulse() {
  return <span className="relative flex h-2 w-2"><span className="absolute inset-0 animate-ping rounded-full bg-amber-400 opacity-60" /><span className="relative h-2 w-2 rounded-full bg-amber-400" /></span>;
}

/** Gate approvals carry `details` as `<tool> <json>` (e.g. `browser_click {"target":"e20","element":"Add … to cart"}`).
 *  Pull out the words a person would use; the raw call stays behind a toggle. Null when details are not that shape. */
export function toolDetails(details: string): { label?: string; raw: string } | null {
  const m = /^([A-Za-z][\w.:-]*)\s+(\{[\s\S]*)$/.exec(details.trim());
  if (!m) return null;
  const KEYS = ['element', 'text', 'value', 'url', 'key', 'description', 'label'];
  let label: string | undefined;
  try {
    const o = JSON.parse(m[2]) as Record<string, unknown>;
    for (const k of KEYS) {
      const v = o[k];
      if (typeof v === 'string' && v.trim()) { label = v.trim(); break; }
    }
  } catch {
    // The server truncates long JSON, so it may not parse: fall back to a regex on the known keys.
    for (const k of KEYS) {
      const r = new RegExp(`"${k}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(m[2]);
      if (r && r[1].trim()) { label = r[1].replace(/\\"/g, '"').trim(); break; }
    }
  }
  return { label, raw: details };
}

function Details({ details, action }: { details: string; action: string }) {
  const [open, setOpen] = useState(false);
  const td = toolDetails(details);
  if (!td) return <p className="mt-1.5 text-sm leading-relaxed text-zinc-400">{details}</p>;
  const showLabel = !!td.label && !action.toLowerCase().includes(td.label.toLowerCase());
  return (
    <div className="mt-1.5">
      {showLabel && <p className="text-sm leading-relaxed text-zinc-400">{td.label}</p>}
      {/* Click-only on purpose: D is Deny. */}
      <button type="button" tabIndex={-1} onClick={() => setOpen((v) => !v)} className="mt-1 text-[11px] text-zinc-500 hover:text-zinc-300">
        {open ? '▾' : '▸'} details
      </button>
      {open && <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-md bg-black/30 p-2 font-mono text-[11px] text-zinc-400">{td.raw}</pre>}
    </div>
  );
}

const MODE = {
  handoff: { label: 'Handoff', cls: 'text-sky-200 bg-sky-400/10' },
  card: { label: 'Card', cls: 'text-violet-200 bg-violet-400/10' },
  autopay: { label: 'Autopay', cls: 'text-emerald-200 bg-emerald-400/10' },
} as const;

const PAYMENT: Record<Purchase['payment'], string> = {
  card: 'Card', invoice: 'Invoice', vipps: 'Vipps', klarna: 'Klarna', paypal: 'PayPal', other: 'Other',
};

/** "Limit 500 kr per purchase · 120 of 1000 kr used today" */
export function limitsLine(p: Purchase): string | null {
  const l = p.limits;
  if (!l) return null;
  const parts: string[] = [];
  if (l.perPurchaseMax != null) parts.push(`Limit ${money(l.perPurchaseMax, p.currency)} per purchase`);
  if (l.dailyMax != null) {
    const spent = money(l.spentToday ?? 0, p.currency);
    const max = money(l.dailyMax, p.currency);
    // "120 of 1000 kr", not "120 kr of 1000 kr"
    const unit = max.slice(max.lastIndexOf(' '));
    parts.push(`${spent.endsWith(unit) ? spent.slice(0, -unit.length) : spent} of ${max} used today`);
  } else if (l.spentToday != null) parts.push(`${money(l.spentToday, p.currency)} used today`);
  return parts.length ? parts.join(' · ') : null;
}

function PurchaseCard({ a, p }: { a: Approval; p: Purchase }) {
  const { send, api, mode } = useCockpit();
  // P2: approving a purchase needs the user's approval PIN (checked by the server on every path).
  const [pin, setPin] = useState('');
  const [hasPin, setHasPin] = useState<boolean | null>(null);
  const [pin2, setPin2] = useState('');
  const [err, setErr] = useState('');
  const pinRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (mode !== 'live') { setHasPin(true); return; }
    api('/api/settings').then((r) => r.json()).then((j) => setHasPin(!!j.hasPin)).catch(() => setHasPin(true));
  }, [api, mode]);
  useEffect(() => { pinRef.current?.focus(); }, [hasPin]);
  const approve = async () => {
    setErr('');
    if (hasPin === false) {
      if (pin.length < 6) return setErr('Choose a PIN with at least 6 characters.');
      if (pin !== pin2) return setErr('The two PINs differ.');
      const r = await api('/api/pin', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pin }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return setErr(j.error ?? 'Could not set the PIN.');
      setHasPin(true);
    } else if (mode === 'live' && !pin) return setErr('Type your approval PIN.');
    send({ t: 'approve', id: a.id, decision: 'approved', pin });
  };
  const decide = (decision: 'approved' | 'denied') => (decision === 'approved' ? void approve() : send({ t: 'approve', id: a.id, decision }));
  useHotkeys({ d: () => decide('denied') }, [a.id]);
  const total = money(p.total, p.currency);
  const placeOrder = p.payment === 'invoice' || p.payment === 'vipps';
  const limits = limitsLine(p);
  const method = p.card ?? PAYMENT[p.payment];

  return (
    <>
      <div className="flex items-center gap-2 text-[11px] font-medium uppercase tracking-[0.12em] text-zinc-500">
        <Pulse />
        Purchase approval
        <span className={`ml-auto rounded-full px-2 py-0.5 normal-case tracking-normal ${MODE[p.mode].cls}`}>{MODE[p.mode].label}</span>
      </div>
      <div className="mt-3 flex flex-wrap items-baseline gap-2">
        <h3 className="text-lg font-semibold tracking-tight text-white">{p.merchant}</h3>
        {p.firstOnSite && <span className="rounded-full bg-amber-400/10 px-2 py-0.5 text-[11px] text-amber-200">First purchase on this site</span>}
      </div>
      <div className="mt-3 divide-y divide-white/[0.05] rounded-lg border border-white/[0.06] bg-black/25 text-sm">
        {p.items.map((it, i) => (
          <div key={i} className="flex items-baseline gap-3 px-3 py-2">
            <span className="font-mono text-xs text-zinc-500">{it.qty} ×</span>
            <span className="flex-1 truncate text-zinc-200">{it.name}</span>
            <span className="font-mono tabular-nums text-zinc-300">{money(it.price, p.currency)}</span>
          </div>
        ))}
        {p.shipping != null && (
          <div className="flex items-baseline gap-3 px-3 py-2 text-zinc-400">
            <span className="flex-1">Shipping</span>
            <span className="font-mono tabular-nums">{p.shipping === 0 ? 'Free' : money(p.shipping, p.currency)}</span>
          </div>
        )}
      </div>
      <div className="mt-4 flex items-end justify-between gap-4">
        <div>
          <div className="text-[11px] uppercase tracking-[0.12em] text-zinc-500">Total</div>
          <div className="font-mono text-4xl font-semibold tabular-nums tracking-tight text-white">{total}</div>
        </div>
        <div className="text-right text-sm">
          <div className="text-[11px] uppercase tracking-[0.12em] text-zinc-500">Pay with</div>
          <div className="font-mono text-zinc-200">{method}</div>
        </div>
      </div>
      {limits && <div className="mt-3 text-xs text-zinc-500">{limits}</div>}
      {p.needsCard && <div className="mt-2 text-xs text-amber-200/90">No card saved yet: Autopilot will hand the payment to you. The one-time setup form adds a card.</div>}
      {mode === 'live' && hasPin !== null && (
        <form className="mt-4 flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); void approve(); }}>
          <input ref={pinRef} type="password" autoComplete="off" value={pin} onChange={(e) => setPin(e.target.value)}
            placeholder={hasPin ? 'Approval PIN' : 'Choose an approval PIN (6+)'} aria-label="Approval PIN"
            className="w-48 rounded-lg border border-white/10 bg-black/40 px-3 py-2 font-mono text-sm text-zinc-100 outline-none focus:border-white/25" />
          {hasPin === false && (
            <input type="password" autoComplete="off" value={pin2} onChange={(e) => setPin2(e.target.value)} placeholder="Repeat PIN" aria-label="Repeat PIN"
              className="w-40 rounded-lg border border-white/10 bg-black/40 px-3 py-2 font-mono text-sm text-zinc-100 outline-none focus:border-white/25" />
          )}
          <span className="text-[11px] text-zinc-500">{hasPin ? 'Only you know it. Never type it in a chat.' : 'First purchase: pick a PIN only you know.'}</span>
          {err && <span className="w-full text-xs text-rose-300">{err}</span>}
        </form>
      )}
      <div className="mt-5 flex items-center gap-1">
        <Btn k="↵" primary onClick={() => decide('approved')}>{`${placeOrder ? 'Place order' : 'Pay'} ${total}`}</Btn>
        <div className="flex-1" />
        <Btn k="D" danger onClick={() => decide('denied')}>Deny</Btn>
      </div>
    </>
  );
}

function GenericApproval({ a }: { a: Approval }) {
  const { send } = useCockpit();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(a.draft ?? '');
  const ta = useRef<HTMLTextAreaElement>(null);
  const decide = (decision: 'approved' | 'edited' | 'denied') =>
    send(decision === 'edited' ? { t: 'approve', id: a.id, decision, finalText: text } : { t: 'approve', id: a.id, decision });
  useEffect(() => { if (editing) ta.current?.focus(); }, [editing]);
  useHotkeys({
    Enter: () => decide(text !== (a.draft ?? '') ? 'edited' : 'approved'),
    a: () => decide('approved'),
    d: () => decide('denied'),
    e: () => a.draft != null && setEditing(true),
  }, [a.id, text]);

  return (
    <>
      <div className="flex items-center gap-2 text-[11px] font-medium uppercase tracking-[0.12em] text-zinc-500">
        <Pulse />
        Approval required
        <span className={`ml-auto rounded-full px-2 py-0.5 normal-case tracking-normal ${RISK[a.risk].cls}`}>{RISK[a.risk].label}</span>
      </div>
      <h3 className="mt-3 text-xl font-semibold tracking-tight text-white">{a.action}</h3>
      {a.details && <Details details={a.details} action={a.action} />}
      {a.scope && a.scope.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5">{a.scope.map((s) => <span key={s} className="rounded-md bg-white/[0.05] px-2 py-0.5 font-mono text-[11px] text-zinc-400">{s}</span>)}</div>
      )}
      {a.draft != null && (
        editing
          ? <textarea ref={ta} value={text} onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) decide('edited'); if (e.key === 'Escape') (e.target as HTMLElement).blur(); }}
              rows={Math.min(6, Math.max(2, text.split('\n').length))}
              className="mt-4 w-full resize-none rounded-lg border border-white/10 bg-black/40 p-3 font-mono text-[13px] text-zinc-100 outline-none focus:border-white/25" />
          : <pre onClick={() => setEditing(true)} className="mt-4 cursor-text whitespace-pre-wrap rounded-lg border border-white/[0.06] bg-black/30 p-3 font-mono text-[13px] text-zinc-300 hover:border-white/15">{text}</pre>
      )}
      <div className="mt-5 flex items-center gap-1">
        <Btn k="↵" primary onClick={() => decide(text !== (a.draft ?? '') ? 'edited' : 'approved')}>{text !== (a.draft ?? '') ? 'Approve edit' : 'Approve'}</Btn>
        {a.draft != null && !editing && <Btn k="E" onClick={() => setEditing(true)}>Edit</Btn>}
        <div className="flex-1" />
        <Btn k="D" danger onClick={() => decide('denied')}>Deny</Btn>
      </div>
    </>
  );
}

function ApprovalCard({ a }: { a: Approval }) {
  return a.purchase ? <PurchaseCard a={a} p={a.purchase} /> : <GenericApproval a={a} />;
}

/** Subtle "waiting on your phone" pulse for bank approvals. */
function BankWaiting() {
  return (
    <div className="relative mt-5 flex h-20 items-center justify-center">
      {[0, 1, 2].map((i) => (
        <motion.span key={i} className="absolute h-14 w-14 rounded-full border border-amber-300/25"
          animate={{ scale: [0.6, 1.6], opacity: [0.6, 0] }}
          transition={{ duration: 2.4, repeat: Infinity, delay: i * 0.8, ease: 'easeOut' }} />
      ))}
      <span className="relative flex h-12 w-7 items-start justify-center rounded-[7px] border border-white/25 bg-zinc-800 pt-1">
        <span className="h-0.5 w-2 rounded-full bg-white/25" />
        <motion.span className="absolute bottom-2 h-1.5 w-1.5 rounded-full bg-amber-300"
          animate={{ opacity: [0.3, 1, 0.3] }} transition={{ duration: 1.4, repeat: Infinity }} />
      </span>
    </div>
  );
}

const ASK_HEAD: Record<string, string> = {
  question: 'Question', handoff: 'Your turn', payment: 'Your turn · payment', bank_approval: 'Waiting on your bank', setup: 'One-time setup',
};

function AskCard({ a }: { a: Ask }) {
  const { send } = useCockpit();
  const [text, setText] = useState('');
  const answer = (t: string) => t.trim() && send({ t: 'answer', id: a.id, text: t.trim() });
  const kind = a.kind ?? 'question';
  const doneOnly = kind === 'handoff' || kind === 'payment' || kind === 'bank_approval';
  useHotkeys(doneOnly ? { Enter: () => answer('Done') } : Object.fromEntries((a.options ?? []).slice(0, 9).map((o, i) => [String(i + 1), () => answer(o)])), [a.id]);

  const title = kind === 'payment' ? 'Your turn: type your card in the Autopilot browser window, then press Done'
    : kind === 'bank_approval' ? 'Approve the payment in your bank app'
    : a.question;
  // For the fixed-title kinds, the operator's own question (merchant, amount) becomes the subtitle.
  const sub = (kind === 'payment' || kind === 'bank_approval') && a.question && a.question !== title ? a.question : undefined;

  return (
    <>
      <div className="flex items-center gap-2 text-[11px] font-medium uppercase tracking-[0.12em] text-zinc-500">
        <Pulse />
        {ASK_HEAD[kind] ?? 'Question'}
      </div>
      <h3 className="mt-3 text-xl font-semibold leading-snug tracking-tight text-white">{title}</h3>
      {sub && <p className="mt-1.5 text-sm text-zinc-400">{sub}</p>}
      {kind === 'handoff' && <p className="mt-1.5 text-sm text-zinc-400">This step needs you. Passwords and 2FA codes come from your vault; the AI never sees them.</p>}
      {kind === 'payment' && <p className="mt-1.5 text-sm text-zinc-400">Your card details go from you to the shop. The AI never sees them.</p>}
      {kind === 'bank_approval' && <BankWaiting />}
      {!doneOnly && (
        <>
          {a.options && a.options.length > 0 && (
            <div className="mt-4 flex flex-wrap gap-1">
              {a.options.map((o, i) => <Btn key={o} k={String(i + 1)} onClick={() => answer(o)}>{o}</Btn>)}
            </div>
          )}
          <form className="mt-3" onSubmit={(e) => { e.preventDefault(); answer(text); }}>
            <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Or type an answer and press ↵"
              className="w-full rounded-lg border border-white/10 bg-black/40 px-3 py-2 text-sm text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-white/25" />
          </form>
        </>
      )}
      {doneOnly && <div className="mt-5 flex"><Btn k="↵" primary onClick={() => answer('Done')}>{kind === 'handoff' ? 'Done, continue' : 'Done'}</Btn></div>}
    </>
  );
}

export default function Interrupt() {
  const { state, replay } = useCockpit();
  const ap = pendingApprovals(state)[0];
  const ask = ap ? undefined : openAsks(state)[0];
  const key = ap?.id ?? ask?.id;

  return (
    <AnimatePresence>
      {key && (
        <motion.div key="scrim" className="absolute inset-0 z-30 flex items-center justify-center bg-black/55 p-6 backdrop-blur-[6px]"
          initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.25 }}>
          <motion.div
            key={key}
            initial={{ opacity: 0, y: 16, scale: 0.97 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -10, scale: 0.98 }}
            transition={{ type: 'spring', stiffness: 320, damping: 28 }}
            className="max-h-full w-full max-w-lg overflow-y-auto rounded-2xl border border-white/10 bg-zinc-900/90 p-6 shadow-[0_30px_80px_-20px_rgba(0,0,0,0.8)]"
          >
            {ap ? <ApprovalCard a={ap} /> : ask && (ask.kind === 'setup' ? <SetupForm key={ask.id} a={ask} /> : <AskCard a={ask} />)}
            {replay?.waiting && <div className="mt-4 border-t border-white/[0.06] pt-3 text-[11px] text-zinc-500">Interactive demo: playback continues when you answer.</div>}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
