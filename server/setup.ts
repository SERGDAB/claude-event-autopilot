// [checkout] One-time setup (plan Decision 3/5): what the first purchase needs (real name, mobile, a wallet card), the
// profile writer, and POST /api/wallet/setup. The endpoint is for the cockpit only: it needs the bearer token AND an
// Origin header from allowedOrigins(); requests without Origin (CLI, scripts, curl) are refused. The request body holds
// card data, so it is never logged, echoed in errors or put on the bus.
import fs from 'node:fs';
import type express from 'express';
import type { SetupAsk, SetupNeed } from '../contracts/events.js';
import type { Redactor } from './types.js';
import { paths } from './config.js';
import { cardAdd, cardForms, getCardSummary, loadPolicy, makeCard, savePolicy, summarize, walletVersion } from './wallet.js'; // P2 K1: summaries, PIN-bound add
import { hasPin } from './approval-pin.js'; // P2 K1

export const TEMPLATE_MARK = 'ALL VALUES ARE FAKE PLACEHOLDERS';
export const DEFAULT_LIMITS = { perPurchaseMax: 2000, dailyMax: 5000, currency: 'NOK' } as const;
const TEMPLATE_VALUES = /^(test person|testperson-demo|test\.person@example\.com)$/i;

/** Fresh profile used when there is none, or when it is still the demo template (all of whose values are fake). */
export const DEFAULT_PROFILE = `# Profile

Facts Autopilot may type into forms. Name and mobile are filled by the one-time setup form in the cockpit.
Never put passwords, card numbers, national ID numbers or API keys here.

- Name:
- Mobile:
- Email for orders and sign-ups: Autopilot's own inbox for each site (inbox_create); receipts are saved to receipts/
- Email for receipts (if a shop rejects Autopilot's inbox):
- Shipping address: Thorvald Meyers gate 14, 0555 Oslo, Norway
- Street: Thorvald Meyers gate 14
- Postal code: 0555
- City: Oslo
- Country: Norway
- Delivery: cheapest home delivery unless told otherwise
- Language for messages: Norwegian on Norwegian sites, otherwise English
`;

export function readProfile(): string | undefined {
  try { return fs.readFileSync(paths.profile, 'utf8'); } catch { return undefined; }
}

const lineRe = (label: string) => new RegExp(`^([ \\t]*-[ \\t]*(?:${label})[ \\t]*:)[ \\t]*(.*)$`, 'im');

function field(text: string, label: string): string {
  const m = lineRe(label).exec(text);
  return (m?.[2] ?? '').trim();
}

/** A profile value that is a template value, a "(leave empty …)" note or blank counts as empty. */
function realValue(v: string): string {
  const s = v.trim();
  if (!s || s.startsWith('(') || TEMPLATE_VALUES.test(s) || /@example\.(com|org|net)$/i.test(s)) return '';
  return s;
}

/** name/mobile missing from the profile text (undefined = no profile). The template marker means nothing is real. */
export function profileNeeds(text: string | undefined): SetupNeed[] {
  if (text === undefined || text.includes(TEMPLATE_MARK)) return ['name', 'mobile'];
  const out: SetupNeed[] = [];
  if (!realValue(field(text, 'Name'))) out.push('name');
  const mobile = realValue(field(text, 'Mobile|Phone'));
  if (mobile.replace(/\D/g, '').length < 8) out.push('mobile');
  return out;
}

/** What the setup form must collect now: profile name/mobile and the default wallet card. */
export async function setupNeeds(): Promise<SetupNeed[]> {
  const out = profileNeeds(readProfile());
  try { if (!(await getCardSummary('default'))) out.push('card'); } catch { /* wallet locked: a card exists but cannot be read */ }
  return out;
}

/** The `setup` payload of an ask event of kind "setup". */
export async function setupAskPayload(): Promise<SetupAsk> {
  const p = loadPolicy();
  return {
    needs: await setupNeeds(),
    limits: {
      perPurchaseMax: p.perPurchaseMax ?? DEFAULT_LIMITS.perPurchaseMax,
      dailyMax: p.dailyMax ?? DEFAULT_LIMITS.dailyMax,
      currency: p.currency ?? DEFAULT_LIMITS.currency,
    },
  };
}

/** Postal code for the card (billing), from the profile: "Postal code:" or the shipping address. */
export function profilePostalCode(text: string | undefined): string | undefined {
  if (!text || text.includes(TEMPLATE_MARK)) text = DEFAULT_PROFILE;
  const pc = field(text, 'Postal code|Postcode|Zip');
  if (/^\d{4,5}$/.test(pc)) return pc;
  return /\b(\d{4,5})\b/.exec(field(text, 'Shipping address|Address'))?.[1];
}

/**
 * Write name/mobile/receipt email into the profile text; every other line (the address) stays. A missing or template
 * profile is replaced by DEFAULT_PROFILE first, so the template marker (and its fake address) never survives.
 */
export function writeProfile(text: string | undefined, f: { name: string; mobile: string; receiptEmail?: string }): string {
  let t = text === undefined || text.includes(TEMPLATE_MARK) ? DEFAULT_PROFILE : text;
  const set = (label: string, display: string, value: string) => {
    const re = lineRe(label);
    if (re.test(t)) t = t.replace(re, () => `- ${display}: ${value}`); // function: "$&" in a value stays literal
    else {
      // after the last "- …:" line, or at the end
      const lines = t.replace(/\s+$/, '').split(/\r?\n/);
      let at = -1;
      lines.forEach((l, i) => { if (/^[ \t]*-[ \t]*[^:]+:/.test(l)) at = i; });
      lines.splice(at >= 0 ? at + 1 : lines.length, 0, `- ${display}: ${value}`);
      t = lines.join('\n') + '\n';
    }
  };
  set('Name', 'Name', f.name);
  set('Mobile|Phone', 'Mobile', f.mobile);
  if (f.receiptEmail) set('Email for receipts[^:\\n]*', 'Email for receipts (if a shop rejects Autopilot\'s inbox)', f.receiptEmail);
  return t;
}

// ---------- POST /api/wallet/setup ----------

export interface SetupBody {
  name: string; mobile: string; receiptEmail?: string;
  card?: { number: string; exp: string; cvc: string; nameOnCard: string; zip?: string };
  limits: { perPurchaseMax: number; dailyMax: number; currency: string };
  askId: string;
  /** P2 K1: the approval PIN, needed to add a card once a PIN is set (the card is locked with it). Never logged. */
  pin?: string;
}

const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
const LINE_BREAKS = [10, 13, 0x85, 0x2028, 0x2029];
const oneLine = (s: string) => ![...s].some((ch) => LINE_BREAKS.includes(ch.codePointAt(0) ?? 0));

/** Shape and value checks. Error messages never contain the submitted values. */
export function validateSetup(raw: unknown): { ok: true; body: SetupBody } | { ok: false; error: string } {
  const b = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const bad = (error: string) => ({ ok: false as const, error });
  const askId = str(b.askId)?.trim();
  if (!askId) return bad('askId is missing');
  const name = str(b.name)?.trim() ?? '';
  if (name.length < 2 || name.length > 100 || !oneLine(name) || TEMPLATE_VALUES.test(name)) return bad('Enter your full name (as on parcels).');
  const mobileRaw = str(b.mobile)?.trim() ?? '';
  const mobile = mobileRaw.replace(/[\s\-().]/g, '');
  if (!/^\+?\d{8,15}$/.test(mobile)) return bad('Mobile must be 8 to 15 digits, optionally starting with +.');
  const receiptEmail = str(b.receiptEmail)?.trim() || undefined;
  if (receiptEmail && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(receiptEmail) || receiptEmail.length > 200 || /@example\./i.test(receiptEmail)))
    return bad('Email for receipts does not look like an email address.');
  const l = (b.limits && typeof b.limits === 'object' ? b.limits : {}) as Record<string, unknown>;
  const per = Number(l.perPurchaseMax);
  const daily = Number(l.dailyMax);
  const currency = (str(l.currency) ?? '').trim().toUpperCase();
  if (!Number.isFinite(per) || per <= 0 || per > 1_000_000) return bad('Per-order limit must be a positive amount.');
  if (!Number.isFinite(daily) || daily <= 0 || daily > 1_000_000) return bad('Daily limit must be a positive amount.');
  if (daily < per) return bad('Daily limit must be at least the per-order limit.');
  if (!/^[A-Z]{3}$/.test(currency)) return bad('Currency must be a 3-letter code such as NOK.');
  let card: SetupBody['card'];
  if (b.card !== undefined && b.card !== null) {
    const c = (typeof b.card === 'object' ? b.card : {}) as Record<string, unknown>;
    const number = str(c.number) ?? '';
    const exp = str(c.exp) ?? '';
    const cvc = (str(c.cvc) ?? '').trim();
    const nameOnCard = (str(c.nameOnCard) ?? '').trim();
    const zip = str(c.zip)?.trim() || undefined;
    if (!/^\d{3,4}$/.test(cvc)) return bad('CVC must be 3 or 4 digits.');
    if (!nameOnCard || !oneLine(nameOnCard) || nameOnCard.length > 100) return bad('Name on card is required.');
    if (zip && (!oneLine(zip) || zip.length > 12)) return bad('Postal code is not valid.');
    card = { number, exp, cvc, nameOnCard, ...(zip ? { zip } : {}) };
  }
  const pin = str(b.pin); // P2 K1
  return { ok: true, body: { name, mobile,...(receiptEmail ? { receiptEmail } : {}), ...(card ? { card } : {}), limits: { perPurchaseMax: per, dailyMax: daily, currency }, askId, ...(pin ? { pin } : {}) } };
}

export interface SetupDeps {
  tokenOk: (t: string | undefined) => boolean;
  /** The cockpit origins (index.ts allowedOrigins); a thunk because the port is known only after listen. */
  allowedOrigins: () => Set<string>;
  isPendingSetup: (askId: string) => boolean;
  resolveAsk: (askId: string, text: string) => boolean;
  redactor: Redactor;
}

/** The cockpit check: a browser page on an allowed origin. No Origin (CLI, curl, scripts) or "null" -> refused. */
export function originAllowed(origin: string | undefined, allowed: Set<string>): boolean {
  return typeof origin === 'string' && origin !== 'null' && allowed.has(origin);
}

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2));

/** Apply a validated setup. Order: card (may fail) -> profile -> policy, so a bad card leaves everything unchanged. */
export async function applySetup(b: SetupBody, redactor: Redactor): Promise<string> {
  const hadCard = !!(await getCardSummary('default').catch(() => undefined));
  if (!b.card && !hadCard) throw new SetupError('Add a card: none is saved yet.');
  let cardLine = '';
  if (b.card) {
    const zip = b.card.zip ?? profilePostalCode(readProfile());
    if (!zip) throw new SetupError('Postal code for the card is missing (add it to the form or the profile).');
    let card;
    try {
      card = makeCard({ label: 'default', number: b.card.number, exp: b.card.exp, name: b.card.nameOnCard, zip, cvc: b.card.cvc });
    } catch (e) {
      throw new SetupError((e as Error).message.replace(/^./, (c) => c.toUpperCase()) + '.'); // makeCard messages never contain the number
    }
    if ((hasPin() || walletVersion() === 2) && !b.pin) throw new SetupError('Type your approval PIN to save the card (saved cards are locked with it).'); // P2 K1
    try { await cardAdd(card, b.pin); } catch (e) { throw new SetupError((e as Error).message); } // P2 K1: wrong PIN etc. (messages never hold the number)
    for (const f of cardForms(card).long) redactor.add(f); // the running task masks the new card from now on
    cardLine = `card ${summarize(card).display}`;
  } else {
    const c = await getCardSummary('default').catch(() => undefined);
    cardLine = c ? `card ${c.display} (kept)` : 'card kept';
  }
  fs.mkdirSync(paths.home, { recursive: true });
  fs.writeFileSync(paths.profile, writeProfile(readProfile(), b));
  savePolicy({ mode: 'autopay', allowSites: ['*'], perPurchaseMax: b.limits.perPurchaseMax, dailyMax: b.limits.dailyMax, currency: b.limits.currency });
  const saved = ['name', 'mobile', ...(b.receiptEmail ? ['receipt email'] : []), cardLine];
  return `Setup saved: ${saved.join(', ')}, autopay up to ${fmt(b.limits.perPurchaseMax)}/${fmt(b.limits.dailyMax)} ${b.limits.currency}` +
    ' per order/per day on the shop this task is for (the first order still shows the purchase card).';
}

export class SetupError extends Error {}

/** Express handler for POST /api/wallet/setup. Every failure answers with a fixed message; the body is never logged. */
export function setupHandler(deps: SetupDeps): express.RequestHandler {
  return async (req, res) => {
    const origin = req.headers.origin;
    if (!originAllowed(origin, deps.allowedOrigins())) {
      res.status(403).json({ ok: false, error: 'Setup is only accepted from the Autopilot cockpit (the user fills the form there).' });
      return;
    }
    const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '');
    if (!m || !deps.tokenOk(m[1].trim())) { res.status(401).json({ ok: false, error: 'unauthorized' }); return; }
    const v = validateSetup(req.body);
    if (!v.ok) { res.status(400).json({ ok: false, error: v.error }); return; }
    if (!deps.isPendingSetup(v.body.askId)) {
      res.status(409).json({ ok: false, error: 'This setup form is no longer waiting (the task ended or it was already saved).' });
      return;
    }
    try {
      const text = await applySetup(v.body, deps.redactor);
      deps.resolveAsk(v.body.askId, text);
      res.json({ ok: true, text });
    } catch (e) {
      const msg = e instanceof SetupError ? e.message : 'Could not save the setup (wallet or profile error).';
      if (!(e instanceof SetupError)) console.error(new Date().toISOString(), '[server] wallet setup failed:', (e as Error)?.name ?? 'error');
      res.status(e instanceof SetupError ? 400 : 500).json({ ok: false, error: msg });
    }
  };
}

/**
 * Final error handler: logs method, path and error type only. body-parser errors carry the raw body (and the JSON
 * SyntaxError message quotes part of it), so neither is ever logged; bad JSON is a 400.
 */
export function requestErrorHandler(log: (...a: unknown[]) => void): express.ErrorRequestHandler {
  return (err, req, res, _next) => {
    const e = (err ?? {}) as { type?: string; name?: string; status?: number; message?: string };
    const parseErr = typeof e.type === 'string' && e.type.startsWith('entity.');
    const sensitive = parseErr || req.path.startsWith('/api/wallet');
    log('request error', req.method, req.path, e.type ?? e.name ?? 'error', ...(sensitive ? [] : [String(e.message ?? '').slice(0, 300)]));
    if (res.headersSent) return;
    if (parseErr) res.status(e.status && e.status < 500 ? e.status : 400).json({ error: 'invalid request body' });
    else res.status(500).json({ error: 'internal error' });
  };
}
