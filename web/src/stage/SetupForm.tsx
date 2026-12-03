// [checkout] One-time setup form (ask kind "setup"): name, mobile, optional receipt email, card, autopay limits.
// Card fields live in this component's local state only (never in the cockpit store, events or replays) and are
// cleared after submit. Submit goes to POST /api/wallet/setup, which also requires this page's Origin.
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useCockpit } from '../cockpit';
import type { Ask } from '../state';

const input = 'w-full rounded-lg border border-white/10 bg-black/40 px-3 py-2 text-sm text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-white/25';
const label = 'block text-[11px] uppercase tracking-[0.12em] text-zinc-500';

function Field({ name, children }: { name: string; children: ReactNode }) {
  return <label className="block"><span className={label}>{name}</span><div className="mt-1">{children}</div></label>;
}

const fmtKr = (n: number) => (Number.isFinite(n) ? n.toLocaleString('nb-NO').replace(/ /g, ' ') : '–');

export default function SetupForm({ a }: { a: Ask }) {
  const { api, send, mode } = useCockpit();
  const setup = a.setup ?? { needs: ['name', 'mobile', 'card'] as const, limits: { perPurchaseMax: 2000, dailyMax: 5000, currency: 'NOK' } };
  const needsCard = setup.needs.includes('card');
  const [name, setName] = useState('');
  const [mobile, setMobile] = useState('');
  const [email, setEmail] = useState('');
  const [card, setCard] = useState({ number: '', exp: '', cvc: '', nameOnCard: '', zip: '' });
  const [per, setPer] = useState(String(setup.limits.perPurchaseMax));
  const [daily, setDaily] = useState(String(setup.limits.dailyMax));
  const [busy, setBusy] = useState(false);
  // P2 K1: once a PIN is set, a card is saved locked with it, so the form asks for the PIN (never stored here)
  const [pin, setPin] = useState('');
  const [hasPin, setHasPin] = useState(false);
  useEffect(() => {
    if (mode !== 'live') return;
    api('/api/settings').then((r) => r.json()).then((j: { hasPin?: boolean }) => setHasPin(!!j.hasPin)).catch(() => setHasPin(false));
  }, [api, mode]);
  const [error, setError] = useState<string | null>(null);
  const cur = setup.limits.currency;
  const unit = cur === 'NOK' ? 'kr' : cur;
  const anyCard = Object.values(card).some((v) => v.trim());

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError(null);
    if (mode === 'replay') { setError('This is a replay: nothing is saved.'); return; }
    setBusy(true);
    try {
      const body = {
        askId: a.id, name, mobile, ...(email.trim() ? { receiptEmail: email.trim() } : {}),
        ...(needsCard || anyCard ? { card: { number: card.number, exp: card.exp, cvc: card.cvc, nameOnCard: card.nameOnCard, ...(card.zip.trim() ? { zip: card.zip.trim() } : {}) } } : {}),
        limits: { perPurchaseMax: Number(per), dailyMax: Number(daily), currency: cur },
        ...(hasPin && (needsCard || anyCard) && pin ? { pin } : {}),
      };
      const r = await api('/api/wallet/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const j = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!r.ok || !j.ok) { setError(j.error ?? `Could not save (HTTP ${r.status}).`); return; }
      setCard({ number: '', exp: '', cvc: '', nameOnCard: '', zip: '' }); // the ask resolves and this card closes
      setPin('');
    } catch {
      setError('Could not reach Autopilot. Is the server running?');
    } finally {
      setBusy(false);
    }
  }

  const skip = () => send({ t: 'answer', id: a.id, text: 'The user skipped the setup form. Do not pay by card; hand off with ask_user kind "payment" if needed.' });

  return (
    <form onSubmit={submit} autoComplete="on">
      <div className="flex items-center gap-2 text-[11px] font-medium uppercase tracking-[0.12em] text-zinc-500">
        <span className="relative flex h-2 w-2"><span className="absolute inset-0 animate-ping rounded-full bg-amber-400 opacity-60" /><span className="relative h-2 w-2 rounded-full bg-amber-400" /></span>
        One-time setup
      </div>
      <h3 className="mt-3 text-xl font-semibold leading-snug tracking-tight text-white">Before the first order</h3>
      {a.question && <p className="mt-1.5 text-sm text-zinc-400">{a.question}</p>}

      <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field name="Name (for delivery)"><input className={input} value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" required /></Field>
        <Field name="Mobile"><input className={input} value={mobile} onChange={(e) => setMobile(e.target.value)} autoComplete="tel" inputMode="tel" placeholder="+47 …" required /></Field>
        <div className="sm:col-span-2">
          <Field name="Email for receipts (optional)"><input className={input} type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" placeholder="Only used if a shop rejects Autopilot's own inbox" /></Field>
        </div>
      </div>

      <div className="mt-4 rounded-lg border border-white/[0.06] bg-black/20 p-3">
        <div className="text-[11px] uppercase tracking-[0.12em] text-zinc-500">{needsCard ? 'Card' : 'Card (saved — fill to replace)'}</div>
        <div className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="col-span-2 sm:col-span-4">
            <Field name="Card number"><input className={`${input} font-mono`} value={card.number} onChange={(e) => setCard({ ...card, number: e.target.value })} autoComplete="cc-number" inputMode="numeric" style={{ WebkitTextSecurity: 'disc' } as React.CSSProperties} required={needsCard} /></Field>
          </div>
          <Field name="Expiry"><input className={`${input} font-mono`} value={card.exp} onChange={(e) => setCard({ ...card, exp: e.target.value })} autoComplete="cc-exp" placeholder="MM/YY" required={needsCard || anyCard} /></Field>
          <Field name="CVC"><input className={`${input} font-mono`} value={card.cvc} onChange={(e) => setCard({ ...card, cvc: e.target.value })} autoComplete="cc-csc" inputMode="numeric" style={{ WebkitTextSecurity: 'disc' } as React.CSSProperties} maxLength={4} required={needsCard || anyCard} /></Field>
          <div className="col-span-2">
            <Field name="Name on card"><input className={input} value={card.nameOnCard} onChange={(e) => setCard({ ...card, nameOnCard: e.target.value })} autoComplete="cc-name" required={needsCard || anyCard} /></Field>
          </div>
          <div className="col-span-2">
            <Field name="Billing postal code (optional)"><input className={input} value={card.zip} onChange={(e) => setCard({ ...card, zip: e.target.value })} autoComplete="postal-code" placeholder="From your profile if empty" /></Field>
          </div>
        </div>
        {hasPin && (needsCard || anyCard) && (
          <div className="mt-3">
            <Field name="Your approval PIN"><input className={input} type="password" autoComplete="off" value={pin} onChange={(e) => setPin(e.target.value)} aria-label="Approval PIN" required /></Field>
          </div>
        )}
        <p className="mt-2 text-[11px] text-zinc-500">Stored encrypted on this computer and locked with your approval PIN. The AI never sees the card.</p>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-3">
        <Field name={`Per order (${unit})`}><input className={`${input} font-mono`} value={per} onChange={(e) => setPer(e.target.value)} inputMode="numeric" required /></Field>
        <Field name={`Per day (${unit})`}><input className={`${input} font-mono`} value={daily} onChange={(e) => setDaily(e.target.value)} inputMode="numeric" required /></Field>
      </div>
      <p className="mt-3 text-sm leading-relaxed text-zinc-300">
        Limits: up to {fmtKr(Number(per))} {unit} per order and {fmtKr(Number(daily))} {unit} per day, only on the shop you ask it to buy from. Every payment with the saved card still asks for your approval PIN.
      </p>

      {error && <p role="alert" className="mt-3 rounded-md bg-rose-500/10 px-3 py-2 text-sm text-rose-200">{error}</p>}

      <div className="mt-5 flex items-center gap-1">
        <button type="submit" disabled={busy} className="rounded-lg bg-white px-3.5 py-2 text-sm font-medium text-zinc-950 transition hover:bg-zinc-200 disabled:opacity-35">
          {busy ? 'Saving…' : 'Save and continue'}
        </button>
        <div className="flex-1" />
        <button type="button" onClick={skip} className="rounded-lg px-3.5 py-2 text-sm font-medium text-zinc-400 hover:bg-white/[0.07]">Skip</button>
      </div>
    </form>
  );
}
