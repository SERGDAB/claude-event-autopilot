// P2: the approval PIN. Money moves only when a person proves they are the user: a PIN only they know (never typed
// into chat), checked here on every path that can approve a purchase (cockpit WebSocket, HTTP API, CLI, MCP).
// A coding agent runs in a real terminal (TTY), can read server.json and can fake an Origin header, so none of those
// count as "a person". Stored as scrypt(salt, pin) in AUTOPILOT_HOME/approval-pin.json, which the operator's file,
// shell and browser tools cannot touch (wallet.ts protected names). Wrong PINs lock approvals for a while.
// P2 K1 (WAVE-IJL B1): outside Claude Code an agent with a shell CAN replace this file. So the file alone never releases
// a saved card: the wallet's card key is wrapped with a key derived from the PIN (wallet.ts), and a purchase approval
// must open it with the typed PIN. The hash here uses the same scrypt cost as the wallet wrap (no cheaper guessing
// target), older files keep their cost until `autopilot pin set` (a re-hash would
// void test-order grants and the real-Chrome consent, which stamp the PIN record), and failed wallet opens count toward the same lock.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { paths } from './config.js';

export const PIN_FILE = () => path.join(paths.home, 'approval-pin.json');
const MAX_TRIES = 5;
const LOCK_MS = 5 * 60_000;
let failures = 0;
let lockedUntil = 0;

type Kdf = { N: number; r: number; p: number };
type Stored = { salt: string; hash: string; set: string; kdf?: Kdf }; // P2 K1: kdf (absent = Node's default N=2^14)

function read(): Stored | null {
  try {
    const j = JSON.parse(fs.readFileSync(PIN_FILE(), 'utf8'));
    return typeof j?.salt === 'string' && typeof j?.hash === 'string' ? j : null;
  } catch { return null; }
}

// P2 K1: scrypt cost shared with the wallet wrap. N=2^17, r=8 needs 128 MiB (maxmem raised). The test runner
// (AUTOPILOT_TEST=1 with a temp AUTOPILOT_HOME) uses 2^14 so the suite stays fast; the cost is stored per file.
export function kdfParams(): Kdf { return process.env.AUTOPILOT_TEST === '1' && process.env.AUTOPILOT_HOME ? { N: 2 ** 14, r: 8, p: 1 } : { N: 2 ** 17, r: 8, p: 1 }; }
const LEGACY: Kdf = { N: 2 ** 14, r: 8, p: 1 };
/** Sane bounds for a cost read from a file (a hostile file must not make the daemon allocate gigabytes). */
export function kdfOk(k: unknown): k is Kdf {
  const x = k as Kdf;
  return !!x && Number.isInteger(x.N) && x.N >= 2 ** 14 && x.N <= 2 ** 20 && (x.N & (x.N - 1)) === 0 && x.r === 8 && x.p === 1;
}
export const scryptMaxmem = (k: Kdf) => 128 * k.N * k.r * 2 + 16 * 1024 * 1024;
const derive = (pin: string, salt: string, k: Kdf = LEGACY) => scryptSync(pin, Buffer.from(salt, 'hex'), 32, { N: k.N, r: k.r, p: k.p, maxmem: scryptMaxmem(k) });

export function hasPin(): boolean { return read() !== null; }

/** 6+ characters; digits-only PINs need 6+ digits. */
export function pinProblem(pin: string): string | null {
  if (typeof pin !== 'string' || pin.length < 6) return 'Use at least 6 characters.';
  if (/^(\d)\1+$/.test(pin) || pin === '123456' || pin === '654321') return 'Too easy to guess.';
  return null;
}

export type PinCheck = { ok: true } | { ok: false; reason: 'no_pin' | 'wrong' | 'locked'; retryInMs?: number };

export function verifyPin(pin: unknown): PinCheck {
  const s = read();
  if (!s) return { ok: false, reason: 'no_pin' };
  const now = Date.now();
  if (now < lockedUntil) return { ok: false, reason: 'locked', retryInMs: lockedUntil - now };
  if (typeof pin !== 'string' || !pin) return { ok: false, reason: 'wrong' };
  const k = s.kdf === undefined ? LEGACY : s.kdf;
  if (!kdfOk(k) || !/^[0-9a-f]{64}$/i.test(s.hash)) return { ok: false, reason: 'wrong' }; // P2 K1: a damaged or hostile file never throws
  const good = timingSafeEqual(derive(pin, s.salt, k), Buffer.from(s.hash, 'hex'));
  if (good) {
    failures = 0;
    return { ok: true };
  }
  return wrongPin();
}

function wrongPin(): PinCheck & { ok: false } {
  if (++failures >= MAX_TRIES) { failures = 0; lockedUntil = Date.now() + LOCK_MS; return { ok: false, reason: 'locked', retryInMs: LOCK_MS }; }
  return { ok: false, reason: 'wrong' };
}

// P2 K1: a PIN that passes this file but does not open the wallet. Counted apart from `failures` (a forged file makes
// every verifyPin succeed, which resets that counter), reset only when the wallet really opens: guessing the real PIN
// through the approval API (forge the file per guess) locks after MAX_TRIES like typing wrong PINs does.
let walletFailures = 0;
export function notePinFailure(): PinCheck & { ok: false } {
  if (++walletFailures >= MAX_TRIES) { walletFailures = 0; lockedUntil = Date.now() + LOCK_MS; return { ok: false, reason: 'locked', retryInMs: LOCK_MS }; }
  return { ok: false, reason: 'wrong' };
}
/** P2 K1: the wallet opened with the PIN. */
export function notePinOpenedWallet() { walletFailures = 0; }

function writePin(pin: string) {
  const salt = randomBytes(16).toString('hex');
  const kdf = kdfParams();
  fs.mkdirSync(paths.home, { recursive: true });
  const tmp = `${PIN_FILE()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ salt, hash: derive(pin, salt, kdf).toString('hex'), kdf, set: new Date().toISOString() }), { mode: 0o600 });
  fs.renameSync(tmp, PIN_FILE());
}

/** Set or change the PIN. Changing needs the current PIN. */
export function setPin(pin: string, current?: string): { ok: boolean; error?: string } {
  const problem = pinProblem(pin);
  if (problem) return { ok: false, error: problem };
  if (hasPin()) {
    const v = verifyPin(current);
    if (!v.ok) return { ok: false, error: v.reason === 'locked' ? 'Too many wrong PINs; try again later.' : 'The current PIN is wrong.' };
  }
  writePin(pin);
  return { ok: true };
}

export function pinMessage(c: PinCheck): string {
  if (c.ok) return 'ok';
  if (c.reason === 'no_pin') return 'No approval PIN is set. The user sets one once with `autopilot pin set` in their own terminal (or in the cockpit setup form).';
  if (c.reason === 'locked') return `Too many wrong PINs. Purchase approvals are locked for ${Math.ceil((c.retryInMs ?? LOCK_MS) / 60000)} min.`;
  return 'Wrong PIN.';
}

/**
 * P2 G1 (S2): may the FIRST PIN be set over the daemon's HTTP API? Only while a purchase approval is pending (the cockpit's
 * first-purchase form). Otherwise the user runs `autopilot pin set` in their own terminal, which writes the file itself.
 * P2 M6 (WAVE-M S3): a purchase raised by an MCP client that cannot show the user the approval page (Codex exec,
 * Cursor: no elicitation or an instant answer, and no hook that keeps the agent's shell off this route) never opens
 * that window; without a PIN such a purchase is denied at once (server/hands.ts `/api/hands/no-ask`). Open purchases
 * also expire (server/tasks.ts purchaseApprovalMs), so the window is never unlimited.
 */
export function firstPinOverHttpAllowed(tm: { list(): { id: string }[]; pendingPurchase(taskId: string): boolean; pendingPurchaseNoAsk?(taskId: string): boolean }): boolean {
  return tm.list().some((t) => tm.pendingPurchase(t.id) && !tm.pendingPurchaseNoAsk?.(t.id));
}

/** P2 M6 (WAVE-M S3): why a purchase from a client that cannot ask the user is denied when no PIN is set. */
export const NO_PIN_NO_ASK_REASON = 'no approval PIN is set yet, and this agent cannot show the user Autopilot\'s approval page. ' +
  'The user sets a PIN once with `autopilot pin set` in their own terminal (never through the agent, never in chat), then asks for the purchase again.';
/** P2 M6 (review): the first PIN arrived over HTTP while a purchase from such an agent waited: Autopilot cannot tell it was the user. */
export const FIRST_PIN_RACE_REASON = 'the first approval PIN was set while this purchase waited, and this agent cannot show the user Autopilot\'s approval page, ' +
  'so Autopilot cannot tell that the user set it. If that was not the user, they stop Autopilot now and run `autopilot pin reset`, then `autopilot pin set`, in their own terminal.';

/** P2 K1: the PIN file uses the older, cheaper hash (set before K1): doctor suggests `autopilot pin set`. */
export function pinHashOutdated(): boolean { const s = read(); return !!s && (s.kdf?.N ?? LEGACY.N) < kdfParams().N; }

/** Test hook. */
export function _resetPinLock() { failures = 0; walletFailures = 0; lockedUntil = 0; }
